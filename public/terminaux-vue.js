'use strict';
// Terminaux intégrés du cockpit : une instance xterm.js par session Claude Code, reliée au serveur local par un seul
// WebSocket (authentifié par l'application de bureau ou le cookie de session, jamais par un jeton de la page). Deux
// vues : « Onglets » (une session en plein cadre) et « Grille »
// (jusqu'à 12 sessions côte à côte, dispositions 2×2, 3×2, 4×2 ou 4×3, « Tout afficher » et taille du texte réglable ;
// ces deux réglages restent sur ce PC, dans le localStorage de la page). Tout texte venu des sessions passe par xterm ou par textContent, jamais par innerHTML.
// Les sessions vivent sur le serveur : recharger ou fermer la page ne les arrête pas, l'historique récent revient à la
// reconnexion (tampon circulaire), sans que les questions qu'il contient (DA1, position du curseur…) repartent vers
// Claude Code.

(function () {
  // xterm.js crée des <style> à l'exécution : la CSP de la page n'accepte que ceux qui portent le nonce de cette réponse.
  const nonceStyle = (document.querySelector('meta[name="style-nonce"]') || {}).content || '';
  if (nonceStyle) {
    const creer = Document.prototype.createElement;
    Document.prototype.createElement = function (nom, options) {
      const el = creer.call(this, nom, options);
      if (String(nom).toLowerCase() === 'style') el.nonce = nonceStyle;
      return el;
    };
  }
  // xterm.js pose aussi les couleurs 24 bits (celles de Claude Code) par setAttribute('style', …), que la CSP refuse
  // sans 'unsafe-inline'. La même valeur passe par le CSSOM (style.cssText), que la CSP permet aux scripts de la page :
  // la CSP reste stricte, et une balise injectée ne pourrait toujours pas porter de style.
  const poserAttribut = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (nom, valeur) {
    if (String(nom).toLowerCase() === 'style' && this.style) {
      this.style.cssText = String(valeur);
      return undefined;
    }
    return poserAttribut.call(this, nom, valeur);
  };

  const $ = (id) => document.getElementById(id);
  const PROTOCOLE = 'kaona-terminaux';
  const LIGNES_COPIEES = 80;
  // Autant de terminaux dans la grille que de sessions intégrées possibles (noyau.TOUT_LANCER_MAX).
  const GRILLE_MAX = 12;
  // Dispositions de la grille : [colonnes, lignes]. La grille n'occupe que les cases utiles (5 sessions en 4×3 : 4 + 1).
  const DISPOSITIONS = { '2x2': [2, 2], '3x2': [3, 2], '4x2': [4, 2], '4x3': [4, 3] };
  const DISPOSITION_DEFAUT = '2x2';
  // Taille du texte des terminaux (px) : plus petite pour lire une grille de 12 tuiles.
  const POLICES = [9, 10, 11, 12, 13, 14, 15, 16];
  const POLICE_DEFAUT = 13;
  const CLE_DISPOSITION = 'terminaux-disposition';
  const CLE_POLICE = 'terminaux-police';

  const capacite = (d) => { const [c, l] = DISPOSITIONS[d] || DISPOSITIONS[DISPOSITION_DEFAUT]; return c * l; };
  // La plus petite disposition qui montre n terminaux d'un coup (4×3 au-delà).
  const dispositionPour = (n) => Object.keys(DISPOSITIONS).find((d) => capacite(d) >= n) || '4x3';
  // Colonnes et lignes occupées par n terminaux dans la disposition d.
  function gabarit(d, n) {
    const [c] = DISPOSITIONS[d] || DISPOSITIONS[DISPOSITION_DEFAUT];
    const cols = Math.max(1, Math.min(c, n));
    return { cols, rows: Math.max(1, Math.ceil(n / cols)) };
  }
  // Les sessions de la grille : celles qui existent encore, les dernières choisies gardées, complétées jusqu'à 2 (une
  // grille d'une seule tuile n'apporte rien).
  function composerGrille(choisies, ids, cap) {
    const g = choisies.filter((x) => ids.includes(x)).slice(-cap);
    for (const x of ids) if (g.length < Math.min(cap, 2) && !g.includes(x)) g.push(x);
    return g;
  }
  // « Tout afficher » : toutes les sessions (12 au plus), dans la plus petite disposition qui les contient.
  const toutAfficher = (ids) => ({ disposition: dispositionPour(Math.min(ids.length, GRILLE_MAX)), grille: ids.slice(-GRILLE_MAX) });
  const bornerPolice = (n) => (POLICES.includes(Number(n)) ? Number(n) : POLICE_DEFAUT);
  // localStorage peut être refusé (navigation privée, page d'essai) : les réglages par défaut s'appliquent alors.
  function lireReglage(cle) {
    try { return window.localStorage.getItem(cle); } catch { return null; }
  }
  function ecrireReglage(cle, valeur) {
    try { window.localStorage.setItem(cle, String(valeur)); } catch { /* stockage refusé */ }
  }
  // Sans i18n.js (tests sans DOM), le texte français tel quel. Les libellés ci-dessous restent en français (clés de tx,
  // et texte du bilan copié pour Gemini) : ils sont traduits à l'affichage.
  const tx = (texte, vars) => (window.KaonaLangue ? window.KaonaLangue.t(texte, vars)
    : texte.replace(/\{(\w+)(?:\|([^|{}]*)\|([^{}]*))?\}/g, (tout, k, un, plus) => (vars && k in vars ? (un === undefined ? String(vars[k]) : Number(vars[k]) > 1 ? plus : un) : tout)));
  const siConnu = (texte) => (window.KaonaLangue ? window.KaonaLangue.siConnu(texte) : texte);
  const STATUTS = {
    'en-cours': ['en cours', 'accent'],
    attente: ['en attente', 'warn'],
    terminee: ['terminé', 'ok'],
    arretee: ['arrêté', 'na'],
    erreur: ['erreur', 'alert'],
  };
  // Étapes d'un chantier, déduites de la sortie par le serveur (suivi.js) : elles ne reculent jamais.
  const ETAPES = ['Analyse', 'Code', 'Tests / Build', 'PR / Merge', 'Terminé'];
  const ATTENTES = { choix: 'menu à choix', question: 'question posée', fini: 'tour fini', fond: 'agents de fond', silence: 'silencieuse' };
  // Une attente qui demande une vraie réponse : un menu ou une question (bordure jaune-orange, alerte dans l'onglet
  // Orchestrateur). Un tour fini sans question n'en est pas une : le travail est rendu, la session va dans « Terminées ».
  const attendReponse = (v) => v.fin === null && v.statut === 'attente' && !!v.attente && (v.attente.type === 'choix' || v.attente.type === 'question');
  const tourFini = (v) => v.fin === null && v.statut === 'attente' && !!v.attente && v.attente.type === 'fini';
  const titreDe = (v) => v.titre || v.label;

  // Jauge à cinq pas : ceux faits, le pas en cours, puis le nom de l'étape.
  function creerJauge(el) {
    el.replaceChildren();
    el.classList.add('jauge');
    for (const nom of ETAPES) {
      const pas = document.createElement('span');
      pas.className = 'jauge__pas';
      pas.title = nom;
      el.append(pas);
    }
    const nom = document.createElement('span');
    nom.className = 'jauge__nom';
    el.append(nom);
    return el;
  }

  function majJauge(el, v) {
    if (!el.querySelector('.jauge__pas')) creerJauge(el);
    const n = Number.isInteger(v.etape) ? v.etape : 0;
    el.querySelectorAll('.jauge__pas').forEach((pas, i) => {
      pas.classList.toggle('fait', i < n || (i === n && n === ETAPES.length - 1));
      pas.classList.toggle('courant', i === n && n < ETAPES.length - 1);
      pas.title = tx(ETAPES[i]);
    });
    const nom = ETAPES[n] ? tx(ETAPES[n]) : '';
    el.querySelector('.jauge__nom').textContent = `${n + 1}/${ETAPES.length} · ${nom}`;
    el.setAttribute('aria-label', tx('Étape {n} sur {total} : {nom}', { n: n + 1, total: ETAPES.length, nom }));
  }

  // À l'écran : statut et type d'attente dans la langue de l'interface.
  const statutAffiche = (v) => (tourFini(v) ? tx('tour fini') : STATUTS[v.statut] ? tx(STATUTS[v.statut][0]) : v.statut);
  const attenteAffichee = (type) => (ATTENTES[type] ? tx(ATTENTES[type]) : type);

  // La ligne sous le titre : ce qu'attend la session, sinon sa dernière action.
  function texteSuivi(v) {
    if (attendReponse(v)) return tx('En attente ({attente}) : {texte}', { attente: attenteAffichee(v.attente.type), texte: siConnu(v.attente.texte) });
    if (tourFini(v)) return tx('Tour fini : {bilan}', { bilan: v.bilan || siConnu(v.attente.texte) });
    // Tour principal fini, agents de fond encore au travail : la session est en cours, pas en attente.
    if (v.fin === null && v.fond) return tx('Agents de fond au travail : {fond}', { fond: v.fond });
    if (v.fin !== null && v.bilan) return tx('Bilan : {bilan}', { bilan: v.bilan });
    if (v.action) return tx('Dernière action : {action}', { action: v.action });
    return v.fin === null ? tx('Démarrage…') : '';
  }
  // (09/12) Thèmes de la suite Kaona : Sombre (par défaut) et Clair, choisis dans Paramètres. Le fond est celui du cadre
  // du terminal (--kad-term-bg de style.css) ; le thème de la page (<html data-theme>) choisit, et un changement de thème
  // repeint tous les terminaux ouverts (appliquerTheme).
  const THEMES = {
    sombre: {
      background: '#0b0c10',
      foreground: '#eef0f6',
      cursor: '#c4a8ff',
      cursorAccent: '#0b0c10',
      selectionBackground: 'rgba(196, 168, 255, 0.3)',
      black: '#14161e', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
      blue: '#6f93ff', magenta: '#c4a8ff', cyan: '#8fd3ff', white: '#c9cdd9',
      brightBlack: '#6b7280', brightRed: '#fca5a5', brightGreen: '#6ee7b7', brightYellow: '#fcd34d',
      brightBlue: '#93adff', brightMagenta: '#dccbff', brightCyan: '#b5e3ff', brightWhite: '#ffffff',
    },
    clair: {
      background: '#fbfbfd',
      foreground: '#1f2128',
      cursor: '#6d4fd6',
      cursorAccent: '#fbfbfd',
      selectionBackground: 'rgba(109, 79, 214, 0.22)',
      black: '#1f2128', red: '#c42b2b', green: '#0e8a5c', yellow: '#a35a00',
      blue: '#2f5fd0', magenta: '#6d4fd6', cyan: '#0b78ad', white: '#868b98',
      brightBlack: '#6b7280', brightRed: '#d9443f', brightGreen: '#139a68', brightYellow: '#b86b00',
      brightBlue: '#4a72e0', brightMagenta: '#8462e6', brightCyan: '#1489c0', brightWhite: '#3a3d48',
    },
  };
  const themeDeLaPage = () => (document.documentElement.dataset.theme === 'clair' ? THEMES.clair : THEMES.sombre);

  let ws = null;
  let reconnexion = null;
  let essais = 0;
  let arrete = false;
  let moteur = null;
  let mode = sessionStorage.getItem('terminaux-mode') === 'grille' ? 'grille' : 'onglets';
  let active = null;
  // Sessions à montrer dans la grille (ordre de sélection), autant que la disposition en contient (12 au plus).
  let grille = [];
  let disposition = DISPOSITIONS[lireReglage(CLE_DISPOSITION)] ? lireReglage(CLE_DISPOSITION) : DISPOSITION_DEFAUT;
  let police = bornerPolice(lireReglage(CLE_POLICE));
  // id -> { vue, term, fit, panneau, onglet, rejeu, taille, observe }
  const sessions = new Map();
  const ecouteursChangement = new Set();

  function signalerChangement() {
    for (const f of ecouteursChangement) f();
  }

  function envoyer(objet) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(objet));
  }

  function chrono(v) {
    const fin = v.fin || Date.now();
    let s = Math.max(0, Math.floor((fin - v.debut) / 1000));
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    const z = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${z(m)}:${z(s)}` : `${z(m)}:${z(s)}`;
  }

  const vivante = (v) => v.fin === null;

  function message(texte, ko = false) {
    const m = $('term-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  // ---------------------------------------------------------------------------
  // Une session : panneau, onglet, xterm

  function creerSession(v) {
    const panneau = $('modele-terminal').content.firstElementChild.cloneNode(true);
    panneau.dataset.id = v.id;
    panneau.querySelector('.term-titre').textContent = titreDe(v);
    panneau.querySelector('.term-titre').title = titreDe(v);
    panneau.querySelector('.term-details').textContent = `${v.label} · ${v.profil} · ${v.compte} · ${v.modele}/${v.effort}${v.worktree ? ' · worktree' : ''}`;
    panneau.querySelector('.term-details').title = v.dossier;
    creerJauge(panneau.querySelector('.jauge'));
    const ecran = panneau.querySelector('.term-ecran');

    const term = new window.Terminal({
      theme: themeDeLaPage(),
      fontFamily: '"Cascadia Mono", Consolas, ui-monospace, monospace',
      fontSize: police,
      lineHeight: 1.12,
      cursorBlink: true,
      scrollback: 8000,
      allowProposedApi: false,
      macOptionIsMeta: false,
      // Les fenêtres de commande (titre, taille…) ne sont jamais exécutées.
      windowOptions: {},
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(ecran);

    const s = { vue: v, term, fit, panneau, onglet: null, rejeu: false, taille: null, observe: null };
    // Ctrl+C avec une sélection : copie (comme Windows Terminal) ; sans sélection, il part vers Claude Code.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === 'keydown' && ev.ctrlKey && !ev.altKey && (ev.code === 'KeyC') && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      return true;
    });
    const transmettre = (d) => {
      if (s.rejeu || !vivante(s.vue)) return;
      envoyer({ t: 'entree', id: v.id, d });
    };
    term.onData(transmettre);
    term.onBinary(transmettre);

    panneau.querySelector('.term-copier').addEventListener('click', () => copierDernieresLignes(s));
    const arreter = panneau.querySelector('.term-arreter');
    let confirmation = null;
    arreter.addEventListener('click', async () => {
      if (!confirmation) {
        arreter.textContent = tx("Confirmer l'arrêt");
        confirmation = setTimeout(() => { arreter.textContent = tx('Arrêter'); confirmation = null; }, 4000);
        return;
      }
      clearTimeout(confirmation);
      confirmation = null;
      arreter.disabled = true;
      arreter.textContent = tx('Arrêt…');
      try {
        await window.KaonaApi('/api/terminal/arreter', { id: v.id });
      } catch (e) {
        message(tx('Arrêt refusé : {raison}', { raison: e.message }), true);
        arreter.disabled = false;
        arreter.textContent = tx('Arrêter');
      }
    });
    panneau.querySelector('.term-fermer').addEventListener('click', async () => {
      try {
        await window.KaonaApi('/api/terminal/retirer', { id: v.id });
      } catch (e) {
        message(tx('Fermeture refusée : {raison}', { raison: e.message }), true);
      }
    });
    // « Arrêter & fermer » : un clic quand Claude Code attend (ou a fini), deux quand il est en plein travail.
    const arreterFermer = panneau.querySelector('.term-arreter-fermer');
    arreterFermer.addEventListener('click', () => arreterEtFermer(s, arreterFermer));
    panneau.querySelector('.term-agrandir').addEventListener('click', () => { choisirMode('onglets'); choisir(v.id); });

    // Le terminal suit la taille de son cadre ; seuls les cadres visibles comptent.
    s.observe = new ResizeObserver(() => ajuster(s));
    s.observe.observe(ecran);

    const onglet = document.createElement('button');
    onglet.type = 'button';
    onglet.className = 'term-onglet';
    onglet.setAttribute('role', 'tab');
    onglet.dataset.id = v.id;
    const point = document.createElement('span'); point.className = 'kad-dot';
    const nom = document.createElement('span'); nom.className = 'term-onglet__nom'; nom.textContent = titreDe(v);
    const temps = document.createElement('span'); temps.className = 'term-onglet__chrono';
    onglet.append(point, nom, temps);
    onglet.addEventListener('click', () => {
      if (mode === 'grille') basculerGrille(v.id); else choisir(v.id);
    });
    s.onglet = onglet;

    $('term-zone').append(panneau);
    $('term-liste').append(onglet);
    sessions.set(v.id, s);
    if (grille.length < capacite(disposition)) grille.push(v.id);
    envoyer({ t: 'suivre', id: v.id });
    return s;
  }

  function ajuster(s) {
    const ecran = s.panneau.querySelector('.term-ecran');
    if (!ecran.offsetWidth || !ecran.offsetHeight) return;
    try { s.fit.fit(); } catch { return; }
    const { cols, rows } = s.term;
    if (vivante(s.vue) && (!s.taille || s.taille.cols !== cols || s.taille.rows !== rows)) {
      s.taille = { cols, rows };
      envoyer({ t: 'taille', id: s.vue.id, cols, rows });
    }
  }

  function majSession(s, v) {
    s.vue = v;
    const classe = tourFini(v) ? 'ok' : STATUTS[v.statut] ? STATUTS[v.statut][1] : 'na';
    const texte = statutAffiche(v);
    const pill = s.panneau.querySelector('.term-etat');
    pill.className = `term-etat kad-pill kad-pill--${classe}`;
    s.panneau.querySelector('.term-etat-texte').textContent = v.fin !== null && v.code !== null ? `${texte} · code ${v.code}` : texte;
    s.panneau.querySelector('.term-arreter').hidden = !vivante(v);
    s.panneau.querySelector('.term-arreter-fermer').hidden = !vivante(v);
    s.panneau.querySelector('.term-fermer').hidden = vivante(v);
    majJauge(s.panneau.querySelector('.jauge'), v);
    const suivi = texteSuivi(v);
    const action = s.panneau.querySelector('.term-action');
    action.textContent = suivi;
    action.title = suivi;
    const question = attendReponse(v);
    s.panneau.classList.toggle('term-panneau--attente', question);
    s.onglet.className = `term-onglet term-onglet--${question ? 'question' : classe}`;
    s.onglet.title = `${titreDe(v)} (${v.label}) : ${texte} · ${tx('étape {nom}', { nom: tx(ETAPES[v.etape] || ETAPES[0]) })}${question ? ` · ${siConnu(v.attente.texte)}` : ''}`;
    majChronos();
  }

  async function arreterEtFermer(s, bouton) {
    const enPleinTravail = s.vue.statut === 'en-cours';
    if (enPleinTravail && !bouton.dataset.confirmer) {
      bouton.dataset.confirmer = '1';
      bouton.textContent = tx('Confirmer (en plein travail)');
      setTimeout(() => { delete bouton.dataset.confirmer; bouton.textContent = tx('Arrêter & fermer'); }, 4000);
      return;
    }
    delete bouton.dataset.confirmer;
    bouton.disabled = true;
    bouton.textContent = tx('Arrêt…');
    try {
      await window.KaonaApi('/api/terminal/arreter-fermer', { id: s.vue.id });
    } catch (e) {
      message(tx('Arrêter & fermer refusé : {raison}', { raison: e.message }), true);
      bouton.disabled = false;
      bouton.textContent = tx('Arrêter & fermer');
    }
  }

  // Les 80 (ou n) dernières lignes affichées par le terminal, sans les lignes vides de la fin.
  // (09/12) Suggestion fantôme de Claude Code : après l'invite (« ❯ » ou « > » en début de ligne), un texte grisé (dim,
  // gris 256 couleurs ou 24 bits), parfois précédé de la case du curseur en vidéo inverse. Ce n'est pas du texte tapé :
  // il est retiré des lignes copiées pour Gemini. `cellules` : [{ c, gris, inverse }] (une case par colonne). Le texte
  // tapé (couleur par défaut ou blanc) et un menu (« ❯ 1. Yes », en couleur) restent tels quels.
  function sansSuggestion(cellules) {
    const texte = cellules.map((x) => x.c).join('');
    const invite = /^\s*[❯>]\s?/.exec(texte);
    // Pas d'invite, ou une option de menu (« ❯ 3. Type something. », toute en gris) : rien n'est retiré.
    if (!invite || /^\d+\.\s/.test(texte.slice(invite[0].length))) return texte.replace(/\s+$/, '');
    let fin = cellules.length;
    let fantome = false;
    // Depuis la fin : les cases vides et grisées partent ; la case du curseur en inverse juste avant elles aussi.
    for (let i = cellules.length - 1; i >= invite[0].length; i--) {
      const x = cellules[i];
      if (!x.c.trim() && !x.inverse) { fin = i; continue; }
      if (x.gris) { fin = i; fantome = true; continue; }
      if (x.inverse && fantome && i === fin - 1) { fin = i; continue; }
      break;
    }
    return fantome ? cellules.slice(0, fin).map((x) => x.c).join('').replace(/\s+$/, '') : texte.replace(/\s+$/, '');
  }

  // Couleur grise d'une case xterm (palette 8 ou 240 à 250, ou un gris 24 bits), ou texte en dim.
  function caseGrise(cell) {
    if (cell.isDim()) return true;
    if (cell.isFgPalette()) { const n = cell.getFgColor(); return n === 8 || (n >= 240 && n <= 250); }
    if (cell.isFgRGB()) {
      const c = cell.getFgColor();
      const r = (c >> 16) & 255; const g = (c >> 8) & 255; const b = c & 255;
      return r === g && g === b && r >= 90 && r <= 180;
    }
    return false;
  }

  // Une ligne du tampon, sans la suggestion fantôme d'une invite.
  function ligneLisible(l) {
    const brute = l.translateToString(true);
    if (!/^\s*[❯>]/.test(brute) || typeof l.getCell !== 'function') return brute;
    const cellules = [];
    let cell;
    for (let x = 0; x < l.length; x++) {
      cell = l.getCell(x, cell);
      if (!cell || cell.getWidth() === 0) continue;
      cellules.push({ c: cell.getChars() || ' ', gris: caseGrise(cell), inverse: Boolean(cell.isInverse()) });
    }
    return sansSuggestion(cellules);
  }

  // Ce qui ressemble à un secret, ligne par ligne (mêmes motifs que bilan-session.js et noyau.js côté serveur) : longues
  // suites hexadécimales, préfixes de jetons, IP privées, ligne de .env, mot de passe (aussi collé à « _ », après une
  // option ou dans une phrase), Bearer et Authorization, JWT, codes à usage unique, clé privée, identifiant dans une
  // adresse, jeton base64.
  const MOTIFS_SECRETS = [
    /[0-9a-f]{32,}/i,
    /\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{8,}/,
    /\b(10\.\d{1,3}|127\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
    /^\s*(?:export\s{1,80})?[A-Z][A-Z0-9_]{1,80}\s{0,80}=\s{0,80}\S/,
    // Mot-clé (guillemet de clé échappé admis, JSON imbriqué), option, phrase, Bearer, Authorization : voir bilan-session.js.
    /(?:api[_-]?key|secret|token|password|passwd|pwd|passphrase|mot de passe|client[_-]?secret|access[_-]?key|[_-]pass)[A-Za-z0-9_-]{0,40}\\{0,8}["']?\s{0,80}[:=]\s{0,80}\S/i,
    /(?:^|\s)--?(?:password|passwd|pass|pwd|token|secret|api-?key)(?:=|\s{1,80})\S/i,
    /--(?:password|passwd|pass|token|secret|api-key)(?:\s{1,8}|=)\S/i,
    /(?<![A-Za-z0-9])(?:password|passwd|passphrase|mot de passe|token|secret)\s{1,80}(?:is|was|est|était)\s{1,80}\S/i,
    /\bBearer\s{1,80}[A-Za-z0-9._~+/=-]{8,}/i,
    /\bauthorization\\{0,8}["']?\s{0,8}:/i,
    /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\./,
    /(?<![A-Za-z0-9])(?:glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{30,}|whsec_[A-Za-z0-9+/=]{16,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{16,})/,
    /(?<![A-Za-z0-9])(?:otp|totp|2fa|mfa|pin|code de vérification|verification code)(?![A-Za-z0-9])[^\d\n]{0,12}\d{4,8}(?!\d)/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]+:[^\s/@]+@/i,
    // En-tête Cookie ou Set-Cookie (jetons de session).
    /\b(?:set-)?cookie\\{0,8}["']?\s{0,8}:/i,
    // curl -u / --user : identifiant et mot de passe sur la ligne de commande.
    /\bcurl\b[^\n]{0,500}?\s(?:-u|--user)(?:\s{1,8}|=)?\S/i,
    // -p <secret> : le mot de passe de mysql, mariadb, sshpass…, ou un -p suivi d'un mot qui ressemble à un secret (8 à
    // 128 caractères, lettres et chiffres mêlés, ni / ni \ ni point) : mkdir -p, ssh -p 22 et git add -p restent lisibles.
    /\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump|sshpass)\b[^\n]{0,500}?\s-p\s?[^\s-]/i,
    /(?:^|\s)-p\s?["']?(?=[^\s/\\.'"]{0,128}\d)(?=[^\s/\\.'"]{0,128}[A-Za-z])[^\s/\\.'"]{8,128}(?=[\s'"]|$)/,
    // Adresse ou nom d'un réseau privé (100.64.0.0/10, *.ts.net).
    /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
    /\b[\w-]{1,63}\.ts\.net\b/i,
  ];
  // Chemins du dossier personnel remplacés par « ~ », comme côté serveur (src/users/x.js et /api/users/42 restent tels quels).
  const CHEMIN_PERSONNEL = /(?:\b[A-Za-z]:|(?<![\w.~-])\/mnt\/[A-Za-z]|(?<![\w.~-])\/[A-Za-z](?=\/(?:Users|home)\/)|(?<![\w.~:\\/-]))(?:\\{1,4}|\/)(?:Users|home)(?:\\{1,4}|\/)[^\\/\s"'`<>|:*?;,()[\]{}]{1,64}|(?<![A-Za-z])[A-Za-z]--Users-[^-\s\\/"'`<>|:*?;,()[\]{}]{1,64}/gi;
  const MASQUE = '(ligne masquée)';
  const ressembleAUnJeton = (l) => (l.match(/[A-Za-z0-9+/_-]{32,}={0,2}/g) || []).some((x) => /[a-z]/.test(x) && /[A-Z]/.test(x) && /\d/.test(x));

  function masquerSecrets(texte) {
    let dansCle = false;
    return String(texte).split('\n').map((brute) => {
      const l = brute.replace(CHEMIN_PERSONNEL, '~');
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(l)) dansCle = true;
      if (dansCle) {
        if (/-----END [A-Z ]*PRIVATE KEY-----/.test(l)) dansCle = false;
        return MASQUE;
      }
      return MOTIFS_SECRETS.some((m) => m.test(l)) || ressembleAUnJeton(l) ? MASQUE : l;
    }).join('\n');
  }

  function dernieresLignes(s, n = LIGNES_COPIEES) {
    const tampon = s.term.buffer.active;
    const lignes = [];
    // Un menu attend un choix : ses lignes (« ❯ » sur l'option surlignée) restent telles quelles.
    const menu = Boolean(s.vue && s.vue.attente && s.vue.attente.type === 'choix');
    for (let i = 0; i < tampon.length; i++) {
      const l = tampon.getLine(i);
      lignes.push(l ? (menu ? l.translateToString(true) : ligneLisible(l)) : '');
    }
    while (lignes.length && !lignes[lignes.length - 1].trim()) lignes.pop();
    return lignes.slice(-n).join('\n');
  }

  function retirerSession(id) {
    const s = sessions.get(id);
    if (!s) return;
    s.observe.disconnect();
    s.term.dispose();
    s.panneau.remove();
    s.onglet.remove();
    sessions.delete(id);
    grille = grille.filter((x) => x !== id);
    if (active === id) active = null;
  }

  async function copierDernieresLignes(s) {
    // Ces lignes partent vers le presse-papiers puis vers un site web : même filtre de secrets que les autres copies.
    const extrait = masquerSecrets(dernieresLignes(s));
    if (!extrait.trim()) return message(tx("Rien à copier pour l'instant."), true);
    const texte = `Bilan ${titreDe(s.vue)} (${s.vue.profil}, ${STATUTS[s.vue.statut] ? STATUTS[s.vue.statut][0] : s.vue.statut}, étape ${ETAPES[s.vue.etape] || ETAPES[0]}, ${chrono(s.vue)}) :\n\n${extrait}\n`;
    try {
      await navigator.clipboard.writeText(texte);
      message(tx('{n} dernières lignes de {titre} copiées : colle-les dans Gemini.', { n: extrait.split('\n').length, titre: titreDe(s.vue) }));
    } catch (e) {
      message(tx('Copie refusée par le navigateur ({raison}) : sélectionne le texte dans le terminal.', { raison: e.message }), true);
    }
  }

  // ---------------------------------------------------------------------------
  // Vues « Onglets » et « Grille »

  function choisir(id) {
    if (!sessions.has(id)) return;
    active = id;
    afficher();
    const s = sessions.get(id);
    requestAnimationFrame(() => { ajuster(s); s.term.focus(); });
  }

  function basculerGrille(id) {
    if (grille.includes(id)) {
      if (grille.length > 1) grille = grille.filter((x) => x !== id);
    } else {
      grille.push(id);
      if (grille.length > capacite(disposition)) grille.shift();
    }
    afficher();
  }

  function choisirDisposition(d) {
    if (!DISPOSITIONS[d]) return;
    disposition = d;
    ecrireReglage(CLE_DISPOSITION, d);
    // Une disposition plus petite garde les dernières sessions choisies.
    grille = grille.slice(-capacite(d));
    afficher();
  }

  // Toutes les sessions dans la grille, dans la plus petite disposition qui les contient.
  function afficherTout() {
    const ids = [...sessions.keys()];
    if (!ids.length) return;
    const t = toutAfficher(ids);
    disposition = t.disposition;
    ecrireReglage(CLE_DISPOSITION, disposition);
    grille = t.grille;
    if (ids.length > GRILLE_MAX) message(tx('{max} terminaux au plus côte à côte : les {max} plus récents sont affichés.', { max: GRILLE_MAX }));
    choisirMode('grille');
  }

  // Taille du texte : tous les terminaux, puis réajustement (colonnes et lignes changent, le serveur suit).
  function choisirPolice(n) {
    police = bornerPolice(n);
    ecrireReglage(CLE_POLICE, police);
    for (const s of sessions.values()) s.term.options.fontSize = police;
    majPolice();
    afficher();
  }

  function majPolice() {
    $('term-police-valeur').textContent = `${police} px`;
    $('term-police-moins').disabled = police <= POLICES[0];
    $('term-police-plus').disabled = police >= POLICES[POLICES.length - 1];
  }

  function choisirMode(m) {
    mode = m === 'grille' ? 'grille' : 'onglets';
    sessionStorage.setItem('terminaux-mode', mode);
    afficher();
  }

  function afficher() {
    const zone = $('term-zone');
    const ids = [...sessions.keys()];
    if (!active || !sessions.has(active)) active = ids[ids.length - 1] || null;
    grille = composerGrille(grille, ids, capacite(disposition));
    const visibles = mode === 'grille' ? grille : (active ? [active] : []);
    zone.dataset.mode = mode;
    zone.dataset.n = String(visibles.length);
    // Gabarit de la grille par attributs (style.css) : aucune règle de style écrite par le script (CSP).
    const g = gabarit(disposition, visibles.length);
    zone.dataset.disposition = disposition;
    zone.dataset.cols = String(g.cols);
    zone.dataset.rows = String(g.rows);
    zone.dataset.dense = mode === 'grille' && g.cols >= 3 ? '1' : '0';
    for (const [id, s] of sessions) {
      s.panneau.hidden = !visibles.includes(id);
      s.panneau.querySelector('.term-agrandir').hidden = mode !== 'grille';
      const choisi = mode === 'grille' ? grille.includes(id) : id === active;
      s.onglet.setAttribute('aria-selected', String(choisi));
      s.onglet.classList.toggle('dans-grille', mode === 'grille' && choisi);
    }
    // L'ordre de la grille suit l'ordre de sélection.
    for (const id of visibles) zone.append(sessions.get(id).panneau);
    for (const b of document.querySelectorAll('#term-mode button')) {
      const oui = b.dataset.mode === mode;
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
    }
    for (const b of document.querySelectorAll('#term-disposition button')) {
      const oui = b.dataset.disposition === disposition;
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
    }
    $('term-disposition').hidden = mode !== 'grille';
    $('term-tout-afficher').disabled = sessions.size < 2;
    $('term-vide').hidden = sessions.size > 0;
    $('term-aide-grille').hidden = mode !== 'grille' || sessions.size < 2;
    $('term-aide-grille').textContent = tx("Grille {grille} : clique sur un terminal de la liste pour l'ajouter ou le retirer ({n} au plus côte à côte ; « Tout afficher » les montre tous, {max} au plus).", { grille: disposition.replace('x', '×'), n: capacite(disposition), max: GRILLE_MAX });
    requestAnimationFrame(() => { for (const id of visibles) ajuster(sessions.get(id)); });
  }

  function majChronos() {
    for (const s of sessions.values()) {
      const t = chrono(s.vue);
      s.panneau.querySelector('.term-chrono').textContent = t;
      s.onglet.querySelector('.term-onglet__chrono').textContent = t;
    }
  }

  function majMoteur() {
    const puce = $('term-moteur');
    const diag = $('term-diagnostic');
    if (!moteur) {
      puce.textContent = tx('moteur : lecture…');
      puce.className = 'kad-chip kad-chip--subtle';
      diag.textContent = '';
      return;
    }
    if (moteur.etat === 'pret') {
      puce.textContent = moteur.systeme === 'win32' ? tx('ConPTY prêt · {mode}', { mode: siConnu(moteur.mode) }) : tx('Terminal prêt · {mode}', { mode: siConnu(moteur.mode) });
      puce.className = 'kad-chip kad-chip--accent';
      diag.textContent = moteur.raison ? tx('Note : {raison}', { raison: siConnu(moteur.raison) }) : '';
      diag.className = moteur.raison ? 'kad-note' : 'kad-error';
    } else if (moteur.etat === 'indisponible') {
      puce.textContent = tx('terminal intégré indisponible');
      puce.className = 'kad-chip kad-chip--alert';
      diag.className = 'kad-error';
      diag.textContent = `${tx('{raison}. Pour réparer : {correction}. En attendant, « Ouvrir en console externe » marche comme avant.', { raison: siConnu(moteur.raison), correction: siConnu(moteur.correction) })} (Node ${moteur.node}, ABI ${moteur.abi}, ${moteur.systeme === 'win32' ? `Windows ${moteur.windows}` : `${moteur.systeme === 'darwin' ? 'macOS' : siConnu(moteur.systeme)} (noyau ${siConnu(moteur.noyau)})`}${moteur.nodePty ? `, node-pty ${moteur.nodePty}` : ''})`;
    } else {
      puce.textContent = tx('moteur : vérification…');
      puce.className = 'kad-chip kad-chip--subtle';
      diag.textContent = '';
    }
  }

  // ---------------------------------------------------------------------------
  // Pont WebSocket

  function recevoirEtat(e) {
    moteur = e.moteur;
    majMoteur();
    const vus = new Set();
    for (const v of e.sessions) {
      vus.add(v.id);
      const s = sessions.get(v.id) || creerSession(v);
      majSession(s, v);
    }
    for (const id of [...sessions.keys()]) if (!vus.has(id)) retirerSession(id);
    majFermerTermines();
    afficher();
    signalerChangement();
  }

  function majFermerTermines() {
    const finies = [...sessions.values()].filter((s) => !vivante(s.vue)).length;
    const bouton = $('term-fermer-termines');
    bouton.disabled = finies === 0;
    bouton.textContent = finies ? tx('Fermer les terminés ({n})', { n: finies }) : tx('Fermer les terminés');
  }

  // « Fermer les terminés » : retire d'un coup les sessions finies (terminées, arrêtées, en erreur), jamais une vivante.
  async function fermerTerminees() {
    try {
      const { retires } = await window.KaonaApi('/api/terminal/retirer-termines', {});
      message(retires ? tx('{n} {n|terminal terminé fermé|terminaux terminés fermés}.', { n: retires }) : tx('Aucun terminal terminé à fermer.'));
      return retires;
    } catch (e) {
      message(tx('Fermeture refusée : {raison}', { raison: e.message }), true);
      throw e;
    }
  }

  function connecter() {
    if (arrete) return;
    clearTimeout(reconnexion);
    const adresse = `ws://${location.host}/ws/terminaux`;
    ws = new WebSocket(adresse, [PROTOCOLE]);
    ws.addEventListener('open', () => {
      essais = 0;
      // Reconnexion : chaque terminal repart de l'historique gardé par le serveur.
      for (const id of sessions.keys()) envoyer({ t: 'suivre', id });
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      const s = m.id ? sessions.get(m.id) : null;
      if (m.t === 'etat') recevoirEtat(m);
      else if (m.t === 'tampon' && s) {
        // Rejeu de l'historique : les réponses automatiques de xterm (DA1, position du curseur…) ne partent pas.
        s.rejeu = true;
        s.term.reset();
        s.term.write(m.d, () => {
          s.rejeu = false;
          s.taille = null;
          ajuster(s);
        });
      } else if (m.t === 'sortie' && s) s.term.write(m.d);
    });
    ws.addEventListener('close', () => {
      ws = null;
      if (arrete) return;
      essais++;
      reconnexion = setTimeout(connecter, Math.min(8000, 500 * essais));
    });
  }

  // ---------------------------------------------------------------------------
  // API pour app.js

  window.KaonaTerminaux = {
    masquerSecrets,
    // `options.moteur` : diagnostic lu par /api/terminaux.
    initialiser(options) {
      moteur = options.moteur || null;
      majMoteur();
      for (const b of document.querySelectorAll('#term-mode button')) {
        b.addEventListener('click', () => choisirMode(b.dataset.mode));
      }
      $('term-mode').addEventListener('keydown', (ev) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
        choisirMode(mode === 'grille' ? 'onglets' : 'grille');
        document.querySelector(`#term-mode button[data-mode="${mode}"]`).focus();
        ev.preventDefault();
      });
      $('term-fermer-termines').addEventListener('click', () => { fermerTerminees().catch(() => {}); });
      for (const b of document.querySelectorAll('#term-disposition button')) {
        b.addEventListener('click', () => choisirDisposition(b.dataset.disposition));
      }
      $('term-disposition').addEventListener('keydown', (ev) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
        const noms = Object.keys(DISPOSITIONS);
        const i = noms.indexOf(disposition) + (ev.key === 'ArrowRight' ? 1 : -1);
        choisirDisposition(noms[(i + noms.length) % noms.length]);
        document.querySelector(`#term-disposition button[data-disposition="${disposition}"]`).focus();
        ev.preventDefault();
      });
      $('term-tout-afficher').addEventListener('click', afficherTout);
      $('term-police-moins').addEventListener('click', () => choisirPolice(POLICES[Math.max(0, POLICES.indexOf(police) - 1)]));
      $('term-police-plus').addEventListener('click', () => choisirPolice(POLICES[Math.min(POLICES.length - 1, POLICES.indexOf(police) + 1)]));
      majPolice();
      setInterval(majChronos, 1000);
      // Changement de langue : états, jauges, infobulles et boutons des terminaux se redessinent.
      if (window.KaonaLangue) {
        window.KaonaLangue.surChangement(() => {
          majMoteur();
          for (const s of sessions.values()) {
            majSession(s, s.vue);
            if (!s.panneau.querySelector('.term-arreter').disabled) s.panneau.querySelector('.term-arreter').textContent = tx('Arrêter');
          }
          majFermerTermines();
          afficher();
        });
      }
      afficher();
      if (moteur && moteur.etat !== 'indisponible') connecter();
    },
    disponible: () => Boolean(moteur && moteur.etat === 'pret'),
    diagnostic: () => moteur,
    nbVivantes: () => [...sessions.values()].filter((s) => vivante(s.vue)).length,
    // Après un lancement : montre la ou les nouvelles sessions (grille si plusieurs).
    montrer(ids) {
      const voir = () => {
        const presents = ids.filter((id) => sessions.has(id));
        if (presents.length < ids.length) return false;
        if (ids.length > 1) {
          // Un lot plus grand que la disposition : la plus petite qui le contient (12 au plus).
          if (ids.length > capacite(disposition)) {
            disposition = dispositionPour(Math.min(ids.length, GRILLE_MAX));
            ecrireReglage(CLE_DISPOSITION, disposition);
          }
          grille = ids.slice(-capacite(disposition));
          choisirMode('grille');
        } else if (ids.length === 1) {
          if (mode === 'grille') {
            if (!grille.includes(ids[0])) { grille.push(ids[0]); if (grille.length > capacite(disposition)) grille.shift(); }
            afficher();
          } else choisir(ids[0]);
        }
        return true;
      };
      if (!voir()) {
        const essai = () => { if (voir()) ecouteursChangement.delete(essai); };
        ecouteursChangement.add(essai);
      }
    },
    surChangement: (f) => ecouteursChangement.add(f),
    // Grille : réglages et règles pures, exposés pour les tests (sans DOM).
    grilleMax: GRILLE_MAX,
    dispositions: DISPOSITIONS,
    polices: POLICES,
    capacite,
    dispositionPour,
    gabarit,
    composerGrille,
    toutAfficher,
    bornerPolice,
    // Le cockpit s'arrête : plus de reconnexion.
    arreter() {
      arrete = true;
      clearTimeout(reconnexion);
      if (ws) ws.close();
    },
    // Pour la page : réajuste les terminaux visibles quand l'onglet Terminaux s'affiche.
    reafficher: () => afficher(),
    // (09/12) Thème choisi dans Paramètres (app.js) : tous les terminaux ouverts prennent ses couleurs.
    appliquerTheme(nom) {
      const theme = THEMES[nom] || THEMES.sombre;
      for (const s of sessions.values()) s.term.options.theme = theme;
    },
    // Pour l'onglet Orchestrateur : l'état de chaque session (statut, étape, action, attente), ses dernières lignes,
    // la jauge, et les mêmes gestes que dans Terminaux (Arrêter & fermer, Fermer les terminés).
    sessions: () => [...sessions.values()].map((s) => s.vue),
    dernieresLignes: (id, n) => (sessions.has(id) ? dernieresLignes(sessions.get(id), n) : ''),
    // Exposé pour les tests : la ligne d'invite sans la suggestion fantôme.
    sansSuggestion,
    chrono,
    statuts: STATUTS,
    etapes: ETAPES,
    attentes: ATTENTES,
    attendReponse,
    tourFini,
    titreDe,
    creerJauge,
    majJauge,
    texteSuivi,
    arreterEtFermer: (id, bouton) => { if (sessions.has(id)) arreterEtFermer(sessions.get(id), bouton); },
    fermerTerminees,
  };
})();
