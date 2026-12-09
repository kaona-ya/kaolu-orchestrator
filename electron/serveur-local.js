'use strict';
// Le serveur local du cockpit, vu de l'application de bureau : `node serveur.js --coquille`, un processus à part, lancé
// par le Node du système (voir politique.trouverNode), avec un canal IPC. Aucune dépendance à Electron : les tests le
// pilotent aussi depuis Node.
// - La coquille reçoit l'origine du serveur (http://127.0.0.1:<port>) et, depuis le 08/12 (audit P1-1), le jeton de
//   session, par ce canal IPC Node (jamais la page) : sa session le pose sur les requêtes vers le serveur. Le jeton
//   n'est ni écrit au journal, ni montré.
// - Fermeture : la coquille demande le nombre de terminaux vivants ; s'il y en a, elle demande confirmation (boîte native),
//   puis l'arrêt ({ t: 'quitter', arreterTerminaux }) : le serveur arrête chaque session (Ctrl+C, puis arbre de processus
//   tué) et sort. S'il ne sort pas à temps, son arbre de processus est tué. Aucun orphelin.
// - Si la coquille disparaît (fermée, plantée, tuée), le canal se coupe et le serveur s'arrête de lui-même.

const path = require('path');
const { spawn, execFile } = require('child_process');
const politique = require('./politique');
const { descendants, pidCiblable } = require('../terminaux');

const ICI = path.join(__dirname, '..');
const SERVEUR = path.join(ICI, 'serveur.js');
const DELAI_PRET_MS = 30000;
const DELAI_ETAT_MS = 3000;
// Arrêt des terminaux : 4 s de Ctrl+C, puis arbre tué et 5 s pour le confirmer, en parallèle pour toutes les sessions.
const DELAI_ARRET_MS = 30000;
const DELAI_FORCE_MS = 8000;
const TASKKILL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');

// Tue un arbre de processus (le serveur et tout ce qu'il a lancé), sans shell ni fenêtre.
// Jamais un nom d'image ni un pid douteux (0, 1, négatif, le processus courant) : voir terminaux.pidCiblable.
function tuerArbre(pid, plateforme = process.platform) {
  if (!pidCiblable(pid)) return Promise.resolve(false);
  return new Promise((ok) => {
    if (plateforme === 'win32') {
      execFile(TASKKILL, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 10000 }, () => ok(true));
      return;
    }
    execFile('/bin/ps', ['-A', '-o', 'pid=,ppid='], { shell: false, windowsHide: true, timeout: 10000, encoding: 'utf8' }, (err, sortie) => {
      for (const c of [...(err ? [] : descendants(sortie, pid).filter((x) => pidCiblable(x))), pid]) {
        try { process.kill(c, 'SIGKILL'); } catch { /* déjà fini */ }
      }
      ok(true);
    });
  });
}

// `script` et `args` ne sont changés que par les tests (un serveur d'essai), jamais depuis une page.
function demarrerServeur({ node, script = SERVEUR, args = [], essai = false, journal = () => {}, env = politique.envServeur(), delaiPretMs = DELAI_PRET_MS } = {}) {
  if (typeof node !== 'string' || !path.isAbsolute(node)) throw new Error('Node.js : chemin absolu attendu');
  const enfant = spawn(node, [script, '--coquille', ...(essai ? ['--essai'] : []), ...args], {
    cwd: ICI, env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, shell: false,
  });
  let erreurs = '';
  enfant.stderr.setEncoding('utf8');
  enfant.stderr.on('data', (t) => { if (erreurs.length < 4000) erreurs += t; });

  const attentes = new Set();
  enfant.on('message', (brut) => {
    const m = politique.lireMessageServeur(brut);
    if (!m) {
      journal('[bureau] message du serveur ignoré (hors liste)');
      return;
    }
    for (const a of [...attentes]) a(m);
  });
  const attendre = (filtre, ms) => new Promise((ok, ko) => {
    const a = (m) => {
      const r = filtre(m);
      if (r === undefined) return;
      attentes.delete(a);
      clearTimeout(t);
      ok(r);
    };
    const t = setTimeout(() => { attentes.delete(a); ko(new Error('le serveur ne répond pas')); }, ms);
    attentes.add(a);
  });

  const fini = new Promise((ok) => {
    enfant.once('exit', (code, signal) => {
      for (const a of [...attentes]) a({ t: 'sortie', code, signal });
      ok({ code, signal });
    });
  });
  let sorti = false;
  fini.then(() => { sorti = true; });

  const pret = new Promise((ok, ko) => {
    enfant.once('error', (e) => ko(new Error(`Node.js n'a pas démarré le serveur : ${e.message}`)));
    attendre((m) => {
      if (m.t === 'pret') return { origine: m.origine, pid: m.pid, jeton: m.jeton };
      if (m.t === 'erreur') return { erreur: m.message };
      if (m.t === 'sortie') return { erreur: `le serveur s'est arrêté au démarrage (code ${m.code})${erreurs ? ` : ${erreurs.split(/\r?\n/).filter(Boolean).slice(-2).join(' / ')}` : ''}` };
      return undefined;
    }, delaiPretMs).then((r) => (r.erreur ? ko(new Error(r.erreur)) : ok(r)), ko);
  });

  const envoyer = (m) => {
    if (sorti || !enfant.connected) return false;
    try { enfant.send(m); return true; } catch { return false; }
  };

  // Nombre de terminaux intégrés vivants (0 si le serveur est déjà parti).
  async function etat() {
    if (!envoyer({ t: 'etat' })) return 0;
    return attendre((m) => (m.t === 'etat' ? m.terminaux : m.t === 'sortie' ? 0 : undefined), DELAI_ETAT_MS);
  }

  // Arrêt propre ; { refus: n } si des terminaux tournent et que leur arrêt n'a pas été confirmé ; { force: true } si
  // l'arbre du serveur a dû être tué.
  async function arreter({ arreterTerminaux = false, delaiMs = DELAI_ARRET_MS } = {}) {
    if (sorti) return { arrete: true, force: false };
    const reponse = envoyer({ t: 'quitter', arreterTerminaux })
      ? attendre((m) => (m.t === 'refus' ? { refus: m.terminaux } : m.t === 'sortie' ? { arrete: true } : undefined), delaiMs).catch(() => null)
      : Promise.resolve(null);
    const r = await reponse;
    if (r && r.refus !== undefined) return r;
    if (r && r.arrete) return { arrete: true, force: false };
    journal(`[bureau] le serveur (pid ${enfant.pid}) ne s'arrête pas : arbre de processus tué`);
    await tuerArbre(enfant.pid);
    await Promise.race([fini, new Promise((ok) => setTimeout(ok, DELAI_FORCE_MS))]);
    return { arrete: sorti, force: true };
  }

  return { enfant, pid: enfant.pid, pret, fini, etat, arreter, estSorti: () => sorti, erreurs: () => erreurs };
}

// Fermeture de l'application : sans terminal vivant, arrêt direct ; sinon `confirmer(n)` (la boîte native) décide.
// Un terminal lancé entre la question et l'arrêt fait reposer la question (une fois).
async function fermerProprement(serveur, { confirmer, essais = 2 } = {}) {
  let n = 0;
  try { n = await serveur.etat(); } catch { n = 0; }
  if (n > 0 && !(await confirmer(n))) return { ferme: false, terminaux: n };
  const r = await serveur.arreter({ arreterTerminaux: n > 0 });
  if (r.refus !== undefined) {
    if (essais > 1) return fermerProprement(serveur, { confirmer, essais: essais - 1 });
    return { ferme: false, terminaux: r.refus };
  }
  return { ferme: true, terminaux: n, force: Boolean(r.force) };
}

module.exports = { SERVEUR, demarrerServeur, fermerProprement, tuerArbre };
