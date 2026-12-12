'use strict';
// Terminaux intégrés du cockpit : des sessions Claude Code dans un vrai pseudo-terminal (ConPTY sous Windows, PTY Unix
// sur le Mac, par node-pty), un tampon circulaire par session et un pont WebSocket vers la page (xterm.js).
// - Sur le Mac (darwin), node-pty passe par son PTY Unix (forkpty, spawn-helper) : ni conpty.dll, ni ConPTY, ni DA1, ni
//   taskkill ; l'arbre de processus d'une session est arrêté par signaux (groupe de processus et descendants, via ps).
// - Chargé à la demande : sans node-pty ou sans ws (npm install pas fait, binaire refusé, Windows trop ancien), le cockpit
//   marche comme avant avec les consoles externes, et le diagnostic dit pourquoi et comment réparer.
// - Ce qui tourne dans le pseudo-terminal est fixé par le serveur : `node relais.js <tâche> --integre`, la même chaîne que
//   la console externe (tâche à usage unique, profil, compte et réglages revérifiés, marqueur de session). Aucun shell.
// - WebSocket : les contrôles des routes /api sont refaits à l'upgrade (appelant 127.0.0.1, Host exact, Origin exact,
//   protocole kaona-terminaux, authentification). (08/12, audit P1-1) La page ne connaît plus le jeton : l'application
//   de bureau pose X-Lanceur-Jeton sur la poignée de main WebSocket (session Electron) ; en mode navigateur, le cookie
//   de session suffit (noyau.authentifierRequete). Plus de jeton dans Sec-WebSocket-Protocol.
// - Les sessions ne meurent qu'à l'arrêt demandé (bouton Arrêter, Quitter confirmé, fermeture du cockpit) : une page
//   rechargée ou fermée retrouve ses terminaux et leur historique récent à la reconnexion.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const noyau = require('./noyau');
const suivi = require('./suivi');

const CHEMIN_WS = '/ws/terminaux';
const PROTOCOLE = 'kaona-terminaux';
const ID_SESSION = /^[0-9a-f]{16}$/;
// Historique gardé par session (caractères) : de quoi changer d'onglet ou recharger la page sans rien perdre de récent.
const TAMPON_MAX = 512 * 1024;
const SESSIONS_MAX = noyau.TOUT_LANCER_MAX;
const CLIENTS_MAX = 8;
const MESSAGE_MAX = 64 * 1024;
const ENTREE_MAX = 16 * 1024;
// Réponse rapide (onglet Orchestrateur) : une ligne de texte, puis Entrée dans une écriture à part. Claude Code traite
// « texte + Entrée » reçus d'un coup comme un collage et retire l'Entrée (vérifié le 04/12 sur Claude Code 2.1).
const REPONSE_MAX = 4000;
const DELAI_ENTREE_MS = 200;
const CONTROLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;
// Sans sortie depuis ce délai, une session vivante est « en attente » (Claude Code attend une réponse).
const INACTIF_MS = 4000;
const COLONNES = [20, 400];
const LIGNES = [5, 200];
const TAILLE_DEFAUT = { cols: 120, rows: 32 };
// Arrêt propre : Ctrl+C (deux fois, comme au clavier), puis arbre de processus tué au-delà de ce délai.
const ARRET_DOUX_MS = 4000;
const ARRET_FORCE_MS = 5000;
// conpty.dll (OpenConsole) interroge le terminal au démarrage (DA1) et attend 3 s sans réponse : le serveur répond.
const DA1 = '\x1b[c';
const REPONSE_DA1 = '\x1b[?61;4c';
const FENETRE_DA1_MS = 5000;
const BUILD_CONPTY_MIN = 17763;
const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const PS = '/bin/ps';
const PLATEFORMES_PTY = ['win32', 'darwin'];

// ---------------------------------------------------------------------------
// Moteur : node-pty et ws, chargés sans jamais faire tomber le cockpit.

function premiereLigne(e) {
  return String((e && e.message) || e).split(/\r?\n/)[0].slice(0, 300);
}

// `requerir` : require, ou un faux dans les tests. Renvoie { pty, ws, diagnostic } ; pty et ws valent null si absents.
// `executable` : sur le Mac, dit si spawn-helper (le programme que node-pty lance pour ouvrir chaque PTY) peut s'exécuter.
function spawnHelperExecutable(fichier) {
  try {
    fs.accessSync(fichier, fs.constants.X_OK);
    return true;
  } catch {
    return !fs.existsSync(fichier);
  }
}

function chargerMoteur({ requerir = require, plateforme = process.platform, version = os.release(), dossier = __dirname, arch = process.arch, executable = spawnHelperExecutable } = {}) {
  const reparer = `npm install dans ${dossier}`;
  const base = { node: process.version, abi: process.versions.modules, systeme: plateforme, ...(plateforme === 'win32' ? { windows: version } : { noyau: version }) };
  const indisponible = (raison, correction) => ({ pty: null, ws: null, diagnostic: { etat: 'indisponible', raison, correction, mode: null, ...base } });
  if (!PLATEFORMES_PTY.includes(plateforme)) return indisponible(`système ${plateforme} : terminaux intégrés seulement sous Windows (ConPTY) et macOS (PTY Unix)`, 'aucune (consoles externes seulement)');
  if (plateforme === 'win32') {
    const build = Number(String(version).split('.')[2]);
    if (!(build >= BUILD_CONPTY_MIN)) {
      return indisponible(`Windows build ${version} : ConPTY demande la build ${BUILD_CONPTY_MIN} (Windows 10 1809) au moins`, 'mettre Windows à jour ; en attendant, « Ouvrir en console externe »');
    }
  }
  let pty;
  try {
    pty = requerir('node-pty');
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND' && /node-pty/.test(e.message)) return indisponible('node-pty n\'est pas installé', reparer);
    return indisponible(`node-pty ne se charge pas : ${premiereLigne(e)}`, `${reparer} (Node ${process.version}, ABI ${process.versions.modules}, ${process.arch})`);
  }
  if (!pty || typeof pty.spawn !== 'function') return indisponible('node-pty chargé mais sans fonction spawn', reparer);
  // Mac : le spawn-helper fourni doit être exécutable (une copie ou une archive peut perdre ce droit).
  if (plateforme === 'darwin') {
    let helper = null;
    try { helper = path.join(path.dirname(requerir.resolve('node-pty/package.json')), 'prebuilds', `darwin-${arch}`, 'spawn-helper'); } catch { /* chemin inconnu */ }
    if (helper && !executable(helper)) return indisponible(`spawn-helper de node-pty n'est pas exécutable (${helper})`, `chmod +x "${helper}" (ou scripts creer-app-macos.sh)`);
  }
  let ws;
  try {
    ws = requerir('ws');
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND') return indisponible('ws (pont WebSocket) n\'est pas installé', reparer);
    return indisponible(`ws ne se charge pas : ${premiereLigne(e)}`, reparer);
  }
  if (!ws || typeof ws.WebSocketServer !== 'function') return indisponible('ws chargé mais sans WebSocketServer', reparer);
  let versionPty = null;
  try { versionPty = requerir('node-pty/package.json').version; } catch { /* version inconnue */ }
  return { pty, ws, diagnostic: { etat: 'a-verifier', raison: null, correction: null, mode: null, nodePty: versionPty, ...base } };
}

// Ouvre un pseudo-terminal et répond une seule fois à la question DA1 de conpty.dll, qui ne part donc jamais vers la page.
// `surSortie(texte)` reçoit la sortie, `surFin(code)` la fin du processus.
// Sur le Mac, ni useConpty ni useConptyDll : node-pty prend son PTY Unix et ne charge jamais conpty.dll.
function optionsPty({ cols, rows, cwd, env, dll, plateforme = process.platform }) {
  const base = { name: 'xterm-256color', cols, rows, cwd, env };
  return plateforme === 'win32' ? { ...base, useConpty: true, useConptyDll: Boolean(dll) } : base;
}

function ouvrirPty(pty, { fichier, args, cwd, env, cols, rows, dll, plateforme = process.platform }, surSortie, surFin) {
  if (plateforme !== 'win32') dll = false;
  // windowsHide : sans effet ici (un pseudo-terminal n'a jamais de fenêtre), écrit pour la règle « chaque spawn le précise ».
  const p = pty.spawn(fichier, args, { ...optionsPty({ cols, rows, cwd, env, dll, plateforme }), windowsHide: true });
  const debut = Date.now();
  let da1Fait = !dll;
  p.onData((texte) => {
    if (!da1Fait) {
      const i = texte.indexOf(DA1);
      if (i !== -1) {
        da1Fait = true;
        texte = texte.slice(0, i) + texte.slice(i + DA1.length);
        try { p.write(REPONSE_DA1); } catch { /* déjà fini */ }
      } else if (Date.now() - debut > FENETRE_DA1_MS) {
        da1Fait = true;
      }
    }
    if (texte) surSortie(texte);
  });
  p.onExit(({ exitCode }) => surFin(exitCode));
  return p;
}

// Ferme un pseudo-terminal et libère tout ce qu'il tient. Avec conpty.dll, node-pty 1.1.0 ne termine le thread qui lit
// la sortie (conoutSocketWorker) que si un octet arrive encore après kill() : sans cela, le thread reste ouvert, un par
// session terminée, et le processus du cockpit ne peut plus finir seul. On le libère donc nous-mêmes (version figée).
function fermerPty(p) {
  if (!p) return;
  try { p.kill(); } catch { /* déjà fermé */ }
  const lecteur = p._agent && p._agent._conoutSocketWorker;
  if (lecteur && typeof lecteur.dispose === 'function') {
    try { lecteur.dispose(); } catch { /* déjà libéré */ }
  }
}

// Essai réel du moteur, une fois : un petit processus Node dans un pseudo-terminal, d'abord avec conpty.dll (fourni par
// node-pty, s'arrête proprement), sinon avec le ConPTY de Windows. Le diagnostic dit lequel marche, ou pourquoi aucun.
function essayerMode(pty, dll, delaiMs = 15000, plateforme = process.platform) {
  return new Promise((ok) => {
    let sortie = '';
    let fini = false;
    let p;
    const finir = (r) => {
      if (fini) return;
      fini = true;
      clearTimeout(minuterie);
      fermerPty(p);
      ok(r);
    };
    const minuterie = setTimeout(() => finir({ ok: false, erreur: `aucune réponse en ${delaiMs / 1000} s` }), delaiMs);
    try {
      p = ouvrirPty(pty, {
        fichier: process.execPath,
        args: ['-e', 'process.stdout.write("kaona-pty-" + "ok")'],
        cwd: __dirname,
        // Essai du moteur : l'environnement du cockpit, sans clé API ni jeton hérités.
        env: noyau.envSansCleApi(),
        cols: 80,
        rows: 10,
        dll,
        plateforme,
      }, (t) => { sortie += t; }, (code) => {
        // Un peu de sortie peut arriver juste après la fin : on la laisse arriver.
        setTimeout(() => finir(code === 0 && sortie.includes('kaona-pty-ok') ? { ok: true } : { ok: false, erreur: `code ${code}, sortie ${JSON.stringify(sortie.slice(-120))}` }), 150);
      });
    } catch (e) {
      finir({ ok: false, erreur: premiereLigne(e) });
    }
  });
}

// ---------------------------------------------------------------------------
// Tampon circulaire : les derniers TAMPON_MAX caractères de la sortie. Une coupe tombe après un saut de ligne quand c'est
// possible, pour ne pas commencer au milieu d'une séquence d'échappement.

function creerTampon(max = TAMPON_MAX) {
  let morceaux = [];
  let taille = 0;
  return {
    ajouter(texte) {
      morceaux.push(texte);
      taille += texte.length;
      while (taille > max && morceaux.length) {
        const exces = taille - max;
        const premier = morceaux[0];
        if (premier.length <= exces) {
          morceaux.shift();
          taille -= premier.length;
        } else {
          const nl = premier.indexOf('\n', exces);
          const coupe = nl !== -1 && nl - exces < 4096 ? nl + 1 : exces;
          morceaux[0] = premier.slice(coupe);
          taille -= coupe;
        }
      }
    },
    texte() {
      if (morceaux.length > 1) morceaux = [morceaux.join('')];
      return morceaux[0] || '';
    },
    taille: () => taille,
  };
}

// ---------------------------------------------------------------------------
// Sessions

function entier(v, [min, max]) {
  return Number.isInteger(v) && v >= min && v <= max;
}

// Seul un processus précis peut être tué : un entier plus grand que 1, jamais le cockpit lui-même. Sur le Mac,
// process.kill(-1) ou process.kill(0) viserait tous les processus de l'utilisateur ou le groupe du cockpit ; sous
// Windows, taskkill ne reçoit jamais qu'un /PID, jamais un nom d'image (claude.exe, node.exe…).
function pidCiblable(pid, soi = process.pid) {
  return Number.isInteger(pid) && pid > 1 && pid !== soi;
}

// Descendants d'un processus, d'après la sortie de `ps -A -o pid=,ppid=` (Mac) : enfants, petits-enfants…
function descendants(sortiePs, racine) {
  const enfants = new Map();
  for (const ligne of String(sortiePs).split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(ligne);
    if (!m) continue;
    const [pid, ppid] = [Number(m[1]), Number(m[2])];
    if (!enfants.has(ppid)) enfants.set(ppid, []);
    enfants.get(ppid).push(pid);
  }
  const vus = new Set();
  const pile = [racine];
  while (pile.length) {
    for (const e of enfants.get(pile.pop()) || []) {
      if (!vus.has(e) && e !== racine) { vus.add(e); pile.push(e); }
    }
  }
  return [...vus];
}

// `horloge` : l'heure en millisecondes (Date.now ; remplacée dans les tests pour rejouer un silence sans attendre).
// `enrichir` (09/12) : facultatif, (vue) -> champs en plus pour le bilan de Gemini (bilan-session.js : `resume`, lu dans
// le journal de la session, et `depot` : branche, worktree, PR, CI). Lecture seule, avec son propre cache ; un échec
// n'empêche jamais la vue de partir.
function creerTerminaux({ chargement = chargerMoteur(), journal = () => {}, essaiMoteur = essayerMode, plateforme = process.platform, horloge = Date.now, enrichir = null } = {}) {
  const { pty, ws } = chargement;
  let diagnostic = { ...chargement.diagnostic };
  let verification = null;
  const sessions = new Map();
  const ecouteurs = new Set();

  function signaler(evenement) {
    for (const e of ecouteurs) {
      try { e(evenement); } catch (err) { journal(`[terminaux] écouteur : ${premiereLigne(err)}`); }
    }
  }

  // Vérifie le moteur une fois (au premier besoin) : dll d'abord, ConPTY du système ensuite.
  function verifier() {
    if (!pty) return Promise.resolve(diagnostic);
    if (!verification) {
      diagnostic = { ...diagnostic, etat: 'verification' };
      verification = (async () => {
        // Mac : un seul essai, le PTY Unix (conpty.dll n'existe pas, et n'est jamais chargé).
        if (plateforme !== 'win32') {
          const unix = await essaiMoteur(pty, false);
          diagnostic = unix.ok
            ? { ...diagnostic, etat: 'pret', mode: 'PTY Unix', raison: null, correction: null }
            : { ...diagnostic, etat: 'indisponible', mode: null, raison: `le pseudo-terminal ne démarre pas (PTY Unix : ${unix.erreur})`, correction: `npm install dans ${__dirname}, puis relancer le cockpit` };
          journal(`[terminaux] moteur ${diagnostic.etat}${diagnostic.mode ? ` (${diagnostic.mode})` : ''}${diagnostic.raison ? ` : ${diagnostic.raison}` : ''}`);
          signaler({ type: 'etat' });
          return diagnostic;
        }
        const dll = await essaiMoteur(pty, true);
        if (dll.ok) {
          diagnostic = { ...diagnostic, etat: 'pret', mode: 'conpty.dll', raison: null, correction: null };
        } else {
          const sys = await essaiMoteur(pty, false);
          diagnostic = sys.ok
            ? { ...diagnostic, etat: 'pret', mode: 'ConPTY de Windows', raison: `conpty.dll refusé (${dll.erreur}) : chaque session terminée garde un conhost.exe jusqu'à la fermeture du cockpit`, correction: null }
            : { ...diagnostic, etat: 'indisponible', mode: null, raison: `le pseudo-terminal ne démarre pas (conpty.dll : ${dll.erreur} ; ConPTY de Windows : ${sys.erreur})`, correction: `npm install dans ${__dirname}, puis relancer le cockpit` };
        }
        journal(`[terminaux] moteur ${diagnostic.etat}${diagnostic.mode ? ` (${diagnostic.mode})` : ''}${diagnostic.raison ? ` : ${diagnostic.raison}` : ''}`);
        signaler({ type: 'etat' });
        return diagnostic;
      })();
    }
    return verification;
  }

  function statut(s, maintenant = horloge()) {
    if (s.fin === null) {
      if (maintenant - s.derniereSortie < INACTIF_MS) return 'en-cours';
      // Silencieuse, mais des agents de fond travaillent encore (« Waiting for 2 background agents to finish ») : en cours.
      return s.suivi.enFond() ? 'en-cours' : 'attente';
    }
    if (s.arretDemande) return 'arretee';
    return s.code === 0 ? 'terminee' : 'erreur';
  }

  function vue(s, maintenant = horloge()) {
    const st = statut(s, maintenant);
    // Étape du chantier, dernière action et ce qu'attend une session silencieuse, lus dans sa sortie (suivi.js).
    const lu = s.suivi.etat({ vivante: s.fin === null, inactive: st === 'attente', code: s.code, arretDemande: s.arretDemande });
    const v = {
      id: s.id,
      ...s.meta,
      statut: st,
      etape: lu.etape,
      etapeNom: lu.etapeNom,
      action: lu.action,
      attente: lu.attente,
      // Agents de fond au travail après la fin du tour principal : affiché sous le titre, jamais une attente.
      fond: s.fin === null ? s.suivi.fond() : null,
      bilan: lu.bilan,
      // Numéro de la dernière PR vue dans la sortie (…/pull/<n>), pour le bilan.
      pr: lu.pr,
      debut: s.debut,
      fin: s.fin,
      code: s.code,
      pid: s.pid,
      cols: s.cols,
      rows: s.rows,
    };
    if (!enrichir) return v;
    try {
      const extra = enrichir(v);
      if (extra && typeof extra === 'object') {
        if ('resume' in extra) v.resume = extra.resume;
        if ('depot' in extra) v.depot = extra.depot;
      }
    } catch (e) {
      // Le bilan enrichi est un plus : la vue part sans lui.
    }
    return v;
  }

  const vivantes = () => [...sessions.values()].filter((s) => s.fin === null);

  // `commande` : { fichier, args, cwd, env } fixés par le serveur ; `meta` : ce que la page affiche.
  // L'environnement passé est encore purgé ici de toute clé API ou jeton hérités (toutes casses) : un pseudo-terminal ne
  // porte jamais de clé ; seul le relais pose celle d'un compte API, pour claude.
  async function lancer(commande, meta) {
    const d = await verifier();
    if (d.etat !== 'pret') throw new noyau.ErreurLanceur(`terminal intégré indisponible : ${d.raison}${d.correction ? ` (${d.correction})` : ''}`, 503);
    if (vivantes().length >= SESSIONS_MAX) throw new noyau.ErreurLanceur(`${SESSIONS_MAX} terminaux intégrés au plus en même temps : arrête-en un, ou ouvre celui-ci en console externe`, 409);
    const id = crypto.randomBytes(8).toString('hex');
    const s = {
      id,
      meta,
      tampon: creerTampon(),
      suivi: suivi.creerSuivi(),
      debut: Date.now(),
      derniereSortie: horloge(),
      fin: null,
      code: null,
      arretDemande: false,
      cols: TAILLE_DEFAUT.cols,
      rows: TAILLE_DEFAUT.rows,
      pty: null,
      pid: null,
      attendus: [],
    };
    s.pty = ouvrirPty(pty, { ...commande, env: noyau.envSansCleApi(commande.env || process.env), cols: s.cols, rows: s.rows, dll: d.mode === 'conpty.dll', plateforme }, (texte) => {
      s.tampon.ajouter(texte);
      signaler({ type: 'sortie', id, texte });
      const change = s.suivi.ajouter(texte);
      // Le silence se compte depuis le dernier travail visible : un redessin de l'invite, du pied de page ou d'un avis
      // (« Resize your terminal… », dans une tuile étroite) ne remet pas une session finie « en cours ».
      if (s.suivi.activite()) s.derniereSortie = horloge();
      if (change) signaler({ type: 'suivi' });
    }, (code) => {
      s.fin = Date.now();
      s.code = code;
      // Ferme le pseudo-terminal (OpenConsole / conhost) : sans cela il resterait jusqu'à la fin du cockpit.
      setTimeout(() => fermerPty(s.pty), 100);
      journal(`[terminaux] ${meta.profil} terminé (code ${code}${s.arretDemande ? ', arrêt demandé' : ''})`);
      for (const ok of s.attendus.splice(0)) ok();
      signaler({ type: 'fin', id, code });
      signaler({ type: 'etat' });
    });
    s.pid = s.pty.pid;
    sessions.set(id, s);
    journal(`[terminaux] ${meta.profil} lancé dans le cockpit (pid ${s.pid})`);
    signaler({ type: 'etat' });
    return vue(s);
  }

  function trouver(id) {
    if (typeof id !== 'string' || !ID_SESSION.test(id)) throw new noyau.ErreurLanceur('terminal : id invalide');
    const s = sessions.get(id);
    if (!s) throw new noyau.ErreurLanceur('terminal inconnu', 404);
    return s;
  }

  function ecrire(id, texte) {
    const s = trouver(id);
    if (typeof texte !== 'string' || texte.length === 0 || texte.length > ENTREE_MAX) throw new noyau.ErreurLanceur('terminal : entrée invalide');
    if (s.fin !== null) return false;
    s.pty.write(texte);
    return true;
  }

  // Réponse rapide : une ligne de texte (« 1 », « oui », une phrase), puis Entrée à part. Aucun caractère de contrôle :
  // ni Échap, ni Ctrl+C, ni saut de ligne (qui enverrait la réponse en deux fois). Résolu quand Entrée est partie.
  // Un texte vide envoie Entrée seule (valider le choix surligné d'un menu). `entree: false` envoie la touche seule : dans
  // un menu de Claude Code, un chiffre choisit déjà l'option, et une Entrée de plus validerait l'écran suivant.
  async function repondre(id, texte, { entree = true } = {}) {
    const s = trouver(id);
    if (typeof texte !== 'string' || texte.length > REPONSE_MAX) throw new noyau.ErreurLanceur(`réponse : texte de ${REPONSE_MAX} caractères au plus attendu`);
    if (CONTROLE.test(texte)) throw new noyau.ErreurLanceur('réponse : une seule ligne, sans caractère de contrôle');
    if (!entree && !texte) throw new noyau.ErreurLanceur('réponse : rien à envoyer');
    if (s.fin !== null) throw new noyau.ErreurLanceur('terminal terminé : plus de réponse possible', 409);
    if (texte) s.pty.write(texte);
    if (!entree) return true;
    if (texte) {
      await new Promise((ok) => setTimeout(ok, DELAI_ENTREE_MS));
      if (s.fin !== null) return false;
    }
    s.pty.write('\r');
    return true;
  }

  function redimensionner(id, cols, rows) {
    const s = trouver(id);
    if (!entier(cols, COLONNES) || !entier(rows, LIGNES)) throw new noyau.ErreurLanceur('terminal : taille hors bornes');
    if (s.fin !== null || (s.cols === cols && s.rows === rows)) return false;
    s.pty.resize(cols, rows);
    s.cols = cols;
    s.rows = rows;
    return true;
  }

  function attendreFin(s, ms) {
    if (s.fin !== null) return Promise.resolve(true);
    return new Promise((ok) => {
      const t = setTimeout(() => ok(false), ms);
      s.attendus.push(() => { clearTimeout(t); ok(true); });
    });
  }

  // Tue tout l'arbre de processus de la session (relais, claude.exe et ce qu'il a lancé), sans shell ni fenêtre.
  // Mac : SIGKILL au groupe du relais (node-pty le rend chef de session) et à chacun de ses descendants (ceux qui ont
  // changé de groupe compris), relevés par ps.
  function tuerArbre(pid) {
    if (!pidCiblable(pid)) {
      journal(`[terminaux] arrêt d'arbre refusé : pid ${String(pid).slice(0, 20)} invalide`);
      return Promise.resolve();
    }
    if (plateforme !== 'win32') return tuerArbreUnix(pid);
    return new Promise((ok) => {
      execFile(TASKKILL, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 10000 }, () => ok());
    });
  }

  function tuerArbreUnix(pid) {
    return new Promise((ok) => {
      execFile(PS, ['-A', '-o', 'pid=,ppid='], { shell: false, windowsHide: true, timeout: 10000, encoding: 'utf8' }, (err, sortie) => {
        const cibles = err ? [] : descendants(sortie, pid).filter((c) => pidCiblable(c));
        try { process.kill(-pid, 'SIGKILL'); } catch { /* groupe déjà parti */ }
        for (const c of [pid, ...cibles]) {
          try { process.kill(c, 'SIGKILL'); } catch { /* déjà fini */ }
        }
        ok();
      });
    });
  }

  // Arrêt propre : Ctrl+C deux fois (Claude Code quitte au second), puis, s'il tient encore, l'arbre de processus est tué
  // (taskkill /T /F) et le pseudo-terminal fermé. Résolu quand le processus est vraiment terminé.
  async function arreter(id, { douxMs = ARRET_DOUX_MS, forceMs = ARRET_FORCE_MS } = {}) {
    const s = trouver(id);
    if (s.fin !== null) return vue(s);
    s.arretDemande = true;
    signaler({ type: 'etat' });
    const ctrlC = () => { if (s.fin === null) { try { s.pty.write('\x03'); } catch { /* fini entre-temps */ } } };
    ctrlC();
    const second = setTimeout(ctrlC, 400);
    let fini = await attendreFin(s, douxMs);
    clearTimeout(second);
    if (!fini) {
      journal(`[terminaux] ${s.meta.profil} ne s'arrête pas à Ctrl+C : arbre de processus tué (pid ${s.pid})`);
      await tuerArbre(s.pid);
      fermerPty(s.pty);
      fini = await attendreFin(s, forceMs);
    }
    if (!fini) journal(`[terminaux] ${s.meta.profil} : fin non confirmée après l'arrêt forcé (pid ${s.pid})`);
    return vue(s);
  }

  function arreterTout(options) {
    return Promise.all(vivantes().map((s) => arreter(s.id, options).catch(() => null)));
  }

  // Une session terminée peut être retirée de la liste (onglet fermé) ; une session vivante, jamais.
  function retirer(id) {
    const s = trouver(id);
    if (s.fin === null) throw new noyau.ErreurLanceur('terminal encore actif : arrête-le d\'abord', 409);
    sessions.delete(id);
    signaler({ type: 'etat' });
  }

  // « Arrêter & fermer » en un clic : même arrêt propre que « Arrêter » (Ctrl+C, puis arbre de processus tué), et la
  // session n'est retirée qu'une fois sa fin confirmée. Une session déjà finie est simplement retirée.
  async function arreterEtRetirer(id, options) {
    const s = trouver(id);
    if (s.fin === null) await arreter(id, options);
    if (s.fin === null) throw new noyau.ErreurLanceur('fin non confirmée après l\'arrêt forcé : réessaie « Arrêter & fermer »', 500);
    sessions.delete(id);
    signaler({ type: 'etat' });
    return vue(s);
  }

  // « Fermer les terminés » : retire toutes les sessions finies (terminées, arrêtées, en erreur), jamais une vivante.
  function retirerTerminees() {
    const finies = [...sessions.values()].filter((s) => s.fin !== null);
    for (const s of finies) sessions.delete(s.id);
    if (finies.length) signaler({ type: 'etat' });
    return finies.length;
  }

  // Dernier recours à la sortie du processus Node : fermer chaque pseudo-terminal (les processus attachés en meurent).
  function fermerToutSync() {
    for (const s of vivantes()) {
      fermerPty(s.pty);
    }
  }

  return {
    ws,
    verifier,
    diagnostic: () => ({ ...diagnostic }),
    disponible: () => Boolean(pty && ws),
    liste: () => { const m = horloge(); return [...sessions.values()].map((s) => vue(s, m)); },
    nbVivantes: () => vivantes().length,
    // Pour l'anti-collision : les sessions vivantes, comme les marqueurs des relais. L'Orchestrateur Claude (lecture seule)
    // n'écrit rien dans son dossier : il n'y compte pas.
    actives: () => vivantes().filter((s) => !s.meta.orchestrateur).map((s) => ({ profil: s.meta.profil, dossier: s.meta.dossier, worktree: s.meta.worktree, tache: s.meta.tache, depuis: s.debut, pid: s.pid, integre: true })),
    tampon: (id) => trouver(id).tampon.texte(),
    lancer,
    ecrire,
    repondre,
    redimensionner,
    arreter,
    arreterTout,
    retirer,
    arreterEtRetirer,
    retirerTerminees,
    fermerToutSync,
    ecouter: (f) => { ecouteurs.add(f); return () => ecouteurs.delete(f); },
  };
}

// ---------------------------------------------------------------------------
// Pont WebSocket

// Contrôles de l'upgrade, dans l'ordre des routes /api. Renvoie null (accepté) ou { statut, erreur }.
function verifierUpgrade(req, { hote, origine, jeton, cookie = null }) {
  if (!noyau.adresseLocale(req.socket && req.socket.remoteAddress)) return { statut: 403, erreur: 'appelant refusé' };
  if (req.headers.host !== hote) return { statut: 421, erreur: 'hôte refusé' };
  if (req.url !== CHEMIN_WS) return { statut: 404, erreur: 'introuvable' };
  if (req.headers.origin !== origine) return { statut: 403, erreur: 'origine refusée' };
  const protocoles = String(req.headers['sec-websocket-protocol'] || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!protocoles.includes(PROTOCOLE)) return { statut: 403, erreur: 'protocole refusé' };
  if (!noyau.authentifierRequete(req, { jeton, cookie, origine })) return { statut: 403, erreur: 'jeton refusé' };
  return null;
}

const RAISONS_HTTP = { 403: 'Forbidden', 404: 'Not Found', 421: 'Misdirected Request', 503: 'Service Unavailable' };

function refuserUpgrade(socket, statut, erreur) {
  const corps = JSON.stringify({ erreur });
  try {
    socket.end(
      `HTTP/1.1 ${statut} ${RAISONS_HTTP[statut] || 'Refused'}\r\nConnection: close\r\nCache-Control: no-store\r\n` +
      `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(corps)}\r\n\r\n${corps}`,
    );
  } catch { /* déjà fermé */ }
  setTimeout(() => socket.destroy(), 50).unref();
}

// Messages acceptés de la page, en liste fermée :
//   { t: 'suivre', id }               reçoit l'historique (tampon) puis la sortie en direct
//   { t: 'lacher', id }               ne reçoit plus la sortie
//   { t: 'entree', id, d }            texte tapé (touches, Maj+Tab, Échap…), 16 Ko au plus
//   { t: 'taille', id, cols, rows }   redimensionnement (entiers bornés)
// Le serveur envoie { t: 'etat', moteur, sessions }, { t: 'tampon', id, d }, { t: 'sortie', id, d }, { t: 'fin', id, code }.
const MESSAGES = { suivre: ['t', 'id'], lacher: ['t', 'id'], entree: ['t', 'id', 'd'], taille: ['t', 'id', 'cols', 'rows'] };

function lireMessage(brut, estBinaire) {
  if (estBinaire) throw new noyau.ErreurLanceur('message binaire refusé');
  let m;
  try { m = JSON.parse(String(brut)); } catch { throw new noyau.ErreurLanceur('message : JSON invalide'); }
  if (!m || typeof m !== 'object' || Array.isArray(m) || !Object.prototype.hasOwnProperty.call(MESSAGES, m.t)) throw new noyau.ErreurLanceur('message : type inconnu');
  noyau.clesExactes(m, MESSAGES[m.t], 'message');
  if (typeof m.id !== 'string' || !ID_SESSION.test(m.id)) throw new noyau.ErreurLanceur('message : id invalide');
  return m;
}

// Branche le pont sur le serveur HTTP du cockpit. `controle()` donne { hote, origine, jeton, cookie } (connus après listen).
function brancherPont(serveur, terminaux, controle, { journal = () => {} } = {}) {
  const clients = new Set();
  const wss = terminaux.disponible()
    ? new terminaux.ws.WebSocketServer({ noServer: true, maxPayload: MESSAGE_MAX, perMessageDeflate: false, clientTracking: false, handleProtocols: (p) => (p.has(PROTOCOLE) ? PROTOCOLE : false) })
    : null;

  const envoyer = (client, objet) => {
    if (client.socket.readyState === 1) client.socket.send(JSON.stringify(objet));
  };
  const etat = () => ({ t: 'etat', moteur: terminaux.diagnostic(), sessions: terminaux.liste() });

  // Sortie regroupée par session (une trame toutes les 10 ms au plus) pour ne pas noyer la page.
  const enAttente = new Map();
  let minuterieSortie = null;
  function viderSortie() {
    minuterieSortie = null;
    for (const [id, texte] of enAttente) {
      for (const c of clients) if (c.suivis.has(id)) envoyer(c, { t: 'sortie', id, d: texte });
    }
    enAttente.clear();
  }

  // L'état (statuts, chrono côté page) part à chaque changement, et chaque seconde si un statut a changé tout seul
  // (en cours <-> en attente).
  let dernierEtat = '';
  function diffuserEtat(force = false) {
    if (!clients.size) return;
    const e = etat();
    // L'étape, la dernière action, l'attente et le bilan comptent aussi : sans eux, la page ne verrait pas une question
    // arriver ni un tour se finir.
    const cle = JSON.stringify([e.moteur, e.sessions.map((s) => [s.id, s.statut, s.fin, s.cols, s.rows, s.etape, s.action, s.attente, s.fond, s.bilan])]);
    if (!force && cle === dernierEtat) return;
    dernierEtat = cle;
    for (const c of clients) envoyer(c, e);
  }
  const battement = setInterval(() => diffuserEtat(), 1000);
  battement.unref();

  terminaux.ecouter((ev) => {
    if (ev.type === 'sortie') {
      enAttente.set(ev.id, (enAttente.get(ev.id) || '') + ev.texte);
      if (!minuterieSortie) minuterieSortie = setTimeout(viderSortie, 10);
    } else if (ev.type === 'fin') {
      viderSortie();
      for (const c of clients) if (c.suivis.has(ev.id)) envoyer(c, { t: 'fin', id: ev.id, code: ev.code });
    } else if (ev.type === 'etat') {
      diffuserEtat(true);
    } else if (ev.type === 'suivi') {
      diffuserEtat();
    }
  });

  serveur.on('upgrade', (req, socket, tete) => {
    socket.on('error', () => {});
    const refus = verifierUpgrade(req, controle());
    if (refus) return refuserUpgrade(socket, refus.statut, refus.erreur);
    if (!wss) return refuserUpgrade(socket, 503, `terminal intégré indisponible : ${terminaux.diagnostic().raison}`);
    if (clients.size >= CLIENTS_MAX) return refuserUpgrade(socket, 503, 'trop de fenêtres connectées');
    wss.handleUpgrade(req, socket, tete, (ws) => {
      const client = { socket: ws, suivis: new Set() };
      clients.add(client);
      ws.on('close', () => clients.delete(client));
      ws.on('error', () => clients.delete(client));
      ws.on('message', (brut, estBinaire) => {
        let m;
        try {
          m = lireMessage(brut, estBinaire);
          if (m.t === 'suivre') {
            const tampon = terminaux.tampon(m.id);
            client.suivis.add(m.id);
            envoyer(client, { t: 'tampon', id: m.id, d: tampon });
          } else if (m.t === 'lacher') {
            client.suivis.delete(m.id);
          } else if (m.t === 'entree') {
            terminaux.ecrire(m.id, m.d);
          } else if (m.t === 'taille') {
            if (terminaux.redimensionner(m.id, m.cols, m.rows)) diffuserEtat(true);
          }
        } catch (e) {
          // Session retirée entre-temps : sans gravité. Message hors liste : la connexion est coupée.
          if (e instanceof noyau.ErreurLanceur && e.statut === 404) return;
          journal(`[terminaux] message refusé : ${premiereLigne(e)}`);
          ws.close(1008, 'message refusé');
        }
      });
      envoyer(client, etat());
      terminaux.verifier().then(() => diffuserEtat(true));
    });
  });

  return {
    nbClients: () => clients.size,
    fermer() {
      clearInterval(battement);
      for (const c of clients) { try { c.socket.close(1001, 'cockpit arrêté'); } catch { /* déjà fermé */ } }
      clients.clear();
    },
  };
}

module.exports = {
  CHEMIN_WS,
  PROTOCOLE,
  TAMPON_MAX,
  SESSIONS_MAX,
  INACTIF_MS,
  COLONNES,
  LIGNES,
  REPONSE_DA1,
  REPONSE_MAX,
  DELAI_ENTREE_MS,
  chargerMoteur,
  essayerMode,
  optionsPty,
  descendants,
  pidCiblable,
  creerTampon,
  creerTerminaux,
  verifierUpgrade,
  lireMessage,
  brancherPont,
};
