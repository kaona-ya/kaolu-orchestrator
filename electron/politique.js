'use strict';
// Politique de sécurité de l'application de bureau « Kaona Orchestrator » (Electron), sans aucune dépendance à Electron :
// ces règles sont testées telles quelles par `node --test` (test-bureau.js), puis appliquées par coquille.js.
//
// Une seule page : la fenêtre du cockpit, qui charge la page du serveur local (http://127.0.0.1:<port>/) dans sa propre
// session (persist:cockpit), sans preload, sans canal IPC, sans API Node, en sandbox. Elle ne joint que l'origine du
// serveur et son WebSocket ; un lien vers un autre site part dans le navigateur par défaut (adresse http(s) publique
// seulement). (07/12) La vue Gemini intégrée et sa session persist:gemini sont retirées : Google refuse la connexion
// dans une vue embarquée ; Gemini Web s'ouvre dans le navigateur par défaut, par le serveur.
// (08/12, audit P1-1) Le jeton de session n'est plus dans la page : le serveur le donne à la coquille (message « pret »
// du canal IPC Node, entre les deux processus), et la session du cockpit le pose elle-même (en-tête X-Lanceur-Jeton,
// webRequest.onBeforeSendHeaders) sur les requêtes vers l'origine exacte du serveur et son WebSocket, rien d'autre.
// Ni le DOM, ni /sante, ni un preload ne le voient.

const path = require('path');

const PARTITION_COCKPIT = 'persist:cockpit';
const TITRE = 'Kaona Orchestrator';
// (08/12) Bascule Français / English : le nom de l'application suit la langue de la page. Liste fermée : la page ne peut
// donner à la fenêtre que l'un de ces deux titres (document.title), jamais un autre texte ; la coquille en déduit la
// langue de ses textes natifs (menu contextuel, confirmation de fermeture, menu du Mac), sans preload ni canal IPC.
const LANGUES = Object.freeze(['fr', 'en']);
const TITRES = Object.freeze({ fr: 'Kaona Orchestrateur', en: TITRE });
// Barre de titre intégrée : la barre du haut de la page (48 px, filet du bas compris : .kad-top de style.css) remplace
// celle du système. Mêmes couleurs que le fond du cockpit ; sous Windows, les boutons du système (réduire, agrandir,
// fermer) sont dessinés par-dessus le coin droit de la page, au-dessus du filet ; sur le Mac, les feux tricolores à
// gauche (hiddenInset).
const BARRE_HAUTEUR = 48;
const ZONE_CONTROLES = BARRE_HAUTEUR - 1;
// (09/12) Design de la suite Kaona : thème Sombre (par défaut, fond --k-bg #0b0c10) ou Clair (#f3f4f8), choisi dans
// Paramètres. Les contrôles de Windows prennent le fond et les symboles du thème : la page annonce sa couleur par
// <meta name="theme-color"> (did-change-theme-color, côté coquille), et seules ces deux couleurs sont acceptées.
const THEMES = Object.freeze(['sombre', 'clair']);
const COULEURS_BARRE = Object.freeze({
  sombre: Object.freeze({ color: '#0b0c10', symbolColor: '#c9cdd9' }),
  clair: Object.freeze({ color: '#f3f4f8', symbolColor: '#3a3d48' }),
});
const themeValide = (t) => (THEMES.includes(t) ? t : 'sombre');
// AppUserModelID (Windows) : regroupe la fenêtre et le raccourci épinglé dans la barre des tâches.
const ID_APPLICATION = 'local.kaona.orchestrator';

// Réglages de la page, figés : contextIsolation, sandbox, aucune intégration Node, webSecurity.
const BASE_WEB = Object.freeze({
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  experimentalFeatures: false,
  enableBlinkFeatures: '',
  navigateOnDragDrop: false,
  safeDialogs: true,
});

// Aucun preload : la page du cockpit ne reçoit rien de l'application (elle parle à son serveur, comme dans un navigateur).
function preferencesCockpit() {
  return Object.freeze({ ...BASE_WEB, partition: PARTITION_COCKPIT, spellcheck: false, devTools: true });
}

// ---------------------------------------------------------------------------
// Barre de titre intégrée et langue de la fenêtre

// Options de BrowserWindow pour la barre intégrée, selon la plateforme. titleBarOverlay active aussi, dans la page,
// les variables CSS env(titlebar-area-x / -width) : la page y réserve la place des contrôles natifs (feux du Mac au-dessus
// de la barre latérale, boutons de Windows à droite de la barre de titre du contenu).
function optionsBarre(plateforme = process.platform, theme = 'sombre') {
  if (plateforme === 'darwin') {
    const haut = Math.round((ZONE_CONTROLES - 16) / 2);
    return Object.freeze({ titleBarStyle: 'hiddenInset', trafficLightPosition: Object.freeze({ x: 16, y: haut }), titleBarOverlay: Object.freeze({ height: ZONE_CONTROLES }) });
  }
  return Object.freeze({ titleBarStyle: 'hidden', titleBarOverlay: Object.freeze({ ...COULEURS_BARRE[themeValide(theme)], height: ZONE_CONTROLES }) });
}

// Fond de la fenêtre avant le chargement de la page (aucun éclair de l'autre thème).
function fondDuTheme(theme) {
  return COULEURS_BARRE[themeValide(theme)].color;
}

// Le thème d'une couleur annoncée par la page (<meta name="theme-color">), ou null : toute autre couleur est ignorée.
function themeDeCouleur(couleur) {
  if (typeof couleur !== 'string') return null;
  return THEMES.find((t) => COULEURS_BARRE[t].color === couleur.trim().toLowerCase()) || null;
}

const langueValide = (l) => (LANGUES.includes(l) ? l : 'fr');

// Le titre d'une langue ; la langue d'un titre (null : titre hors liste, refusé).
function titreDe(langue) {
  return TITRES[langueValide(langue)];
}
function langueDuTitre(titre) {
  return LANGUES.find((l) => TITRES[l] === titre) || null;
}

// Textes natifs de la coquille (menus, dialogues), en liste fermée par langue.
const NATIFS = Object.freeze({
  fr: Object.freeze({
    couper: 'Couper', copier: 'Copier', coller: 'Coller', toutSelectionner: 'Tout sélectionner',
    masquer: `Masquer ${TITRES.fr}`, masquerAutres: 'Masquer les autres', quitter: `Quitter ${TITRES.fr}`,
    edition: 'Édition', annuler: 'Annuler', retablir: 'Rétablir', fenetre: 'Fenêtre', reduire: 'Réduire', zoom: 'Zoom', premierPlan: 'Tout ramener au premier plan',
    fermeture: `${TITRES.fr} : fermeture…`,
    serveurArrete: (code, journal) => `Le serveur local du cockpit s'est arrêté (code ${code}).\n\nJournal : ${journal}`,
    pasDemarre: (raison, journal) => `Le cockpit n'a pas démarré : ${raison}\n\nJournal : ${journal}`,
  }),
  en: Object.freeze({
    couper: 'Cut', copier: 'Copy', coller: 'Paste', toutSelectionner: 'Select All',
    masquer: `Hide ${TITRES.en}`, masquerAutres: 'Hide Others', quitter: `Quit ${TITRES.en}`,
    edition: 'Edit', annuler: 'Undo', retablir: 'Redo', fenetre: 'Window', reduire: 'Minimize', zoom: 'Zoom', premierPlan: 'Bring All to Front',
    fermeture: `${TITRES.en}: closing…`,
    serveurArrete: (code, journal) => `The cockpit's local server stopped (code ${code}).\n\nLog: ${journal}`,
    pasDemarre: (raison, journal) => `The cockpit did not start: ${raison}\n\nLog: ${journal}`,
  }),
});
function textesNatifs(langue) {
  return NATIFS[langueValide(langue)];
}

// ---------------------------------------------------------------------------
// Adresses

function lireUrl(texte) {
  try {
    return new URL(String(texte));
  } catch {
    return null;
  }
}

// Nom d'hôte sans crochets IPv6 ni point final, en minuscules (URL le normalise déjà : 0x7f.1 -> 127.0.0.1).
function hoteNormalise(u) {
  return u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function ipv4(hote) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hote);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

// IPv6 écrite sous forme IPv4 (::ffff:127.0.0.1, ou ::ffff:7f00:1 après normalisation) : l'adresse IPv4 qu'elle porte.
function ipv4DansIpv6(hote) {
  const point = /^(?:0*:)*:?(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(hote);
  if (point) return ipv4(point[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(hote);
  if (hex) {
    const a = parseInt(hex[1], 16);
    const b = parseInt(hex[2], 16);
    return [a >> 8, a & 255, b >> 8, b & 255];
  }
  return null;
}

// La boucle locale, sous toutes ses formes : jamais confiée au navigateur par défaut (le serveur du cockpit y écoute).
function estBoucleLocale(hote) {
  const h = String(hote).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::' || h === '::1' || /^0*:(0*:)*0*1$/.test(h)) return true;
  const v4 = ipv4(h) || ipv4DansIpv6(h);
  return Boolean(v4 && (v4[0] === 127 || (v4[0] === 0)));
}

// Réseau local et adresses réservées (serveur domestique, box, lien local) : jamais confiés non plus au navigateur par défaut.
function estReseauPrive(hote) {
  const h = String(hote).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (estBoucleLocale(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home') || h.endsWith('.internal') || !h.includes('.') && !h.includes(':')) return true;
  const v4 = ipv4(h) || ipv4DansIpv6(h);
  if (v4) {
    const [a, b] = v4;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  // IPv6 : unique local (fc00::/7), lien local (fe80::/10).
  return /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h);
}

// Adresse qu'on peut confier au navigateur par défaut (lien cliqué dans le cockpit) : http(s) publique, sans
// identifiant. Jamais file:, ni un protocole d'application (ms-…, vscode:…), ni la boucle locale ou le réseau local.
function adresseExterneAutorisee(adresse) {
  const u = lireUrl(adresse);
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return false;
  if (u.username || u.password) return false;
  const hote = hoteNormalise(u);
  if (!hote || estReseauPrive(hote)) return false;
  return String(adresse).length <= 2048;
}

// ---------------------------------------------------------------------------
// Fenêtre du cockpit

// Origine du serveur local, telle que le serveur l'annonce (http://127.0.0.1:<port>).
const ORIGINE_LOCALE = /^http:\/\/127\.0\.0\.1:(\d{2,5})$/;

function validerOrigine(origine) {
  const m = ORIGINE_LOCALE.exec(String(origine));
  if (!m || Number(m[1]) < 1024 || Number(m[1]) > 65535) throw new Error(`origine du serveur refusée : ${String(origine).slice(0, 60)}`);
  return origine;
}

// Jeton de session du serveur local : 64 caractères hex.
const JETON = /^[0-9a-f]{64}$/;
const ENTETE_JETON = 'X-Lanceur-Jeton';

function validerJeton(jeton) {
  if (!JETON.test(String(jeton))) throw new Error('jeton du serveur refusé');
  return jeton;
}

// Requête vers le serveur du cockpit lui-même : l'origine exacte (http://127.0.0.1:<port>) ou son WebSocket
// (ws://127.0.0.1:<port>), sans identifiant dans l'adresse.
function requeteServeurCockpit(adresse, origine) {
  const u = lireUrl(adresse);
  if (!u || u.username || u.password) return false;
  if (u.protocol === 'http:') return u.origin === origine;
  return u.protocol === 'ws:' && `ws://${u.host}` === origine.replace(/^http:/, 'ws:');
}

// En-têtes d'une requête de la session du cockpit (onBeforeSendHeaders) : tout X-Lanceur-Jeton déjà présent (posé par
// la page, quelle qu'en soit la casse) est retiré ; le vrai jeton n'est ajouté que vers le serveur du cockpit.
function entetesCockpit(adresse, entetes, origine, jeton) {
  const r = {};
  for (const [k, v] of Object.entries(entetes || {})) if (k.toLowerCase() !== ENTETE_JETON.toLowerCase()) r[k] = v;
  if (JETON.test(String(jeton)) && requeteServeurCockpit(adresse, origine)) r[ENTETE_JETON] = jeton;
  return r;
}

// Requêtes de la session du cockpit : l'origine du serveur (http) et son WebSocket, rien d'autre.
function requeteCockpitAutorisee(adresse, origine) {
  const u = lireUrl(adresse);
  if (!u) return false;
  if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'devtools:') return true;
  const ws = origine.replace(/^http:/, 'ws:');
  return u.origin === origine || `${u.protocol}//${u.host}` === ws;
}

function navigationCockpitAutorisee(adresse, origine) {
  const u = lireUrl(adresse);
  return Boolean(u && u.origin === origine);
}

// Permissions de la page du cockpit : lire et écrire le presse-papiers (import du lot, copies pour Gemini), rien d'autre.
function permissionCockpit(permission, origineDemandeur, origine) {
  const u = lireUrl(origineDemandeur);
  if (!u || u.origin !== origine) return false;
  return permission === 'clipboard-read' || permission === 'clipboard-sanitized-write';
}

// ---------------------------------------------------------------------------
// Serveur local, démarré par la coquille

// Node du système (pas celui d'Electron) : node-pty reste chargé par le Node des tests, et aucune variable
// ELECTRON_RUN_AS_NODE ne peut fuir vers claude.exe et les applications qu'il lance. Emplacements connus d'abord,
// partout : sur le Mac, une application ouverte depuis le Finder n'a pas le PATH du shell ; (08/12, audit P1-3) sous
// Windows, un node.exe posé dans un dossier du PATH modifiable par l'utilisateur ne passe plus avant celui de
// C:\Program Files\nodejs. Le PATH ne sert qu'à défaut.
function candidatsNode({ plateforme = process.platform, env = process.env, maison = require('os').homedir() } = {}) {
  const p = plateforme === 'win32' ? path.win32 : path.posix;
  const nom = plateforme === 'win32' ? 'node.exe' : 'node';
  // (Audit P2-5) KAONA_NODE : le Node trouvé par creer-app-macos.sh (nvm, fnm, asdf, mise, Homebrew…), écrit dans
  // l'application ; une application ouverte depuis le Finder n'a que le PATH minimal du système.
  const choisi = env.KAONA_NODE && p.isAbsolute(env.KAONA_NODE) ? [env.KAONA_NODE] : [];
  const fixes = plateforme === 'win32'
    ? [p.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs', nom), p.join(env.LOCALAPPDATA || p.join(maison, 'AppData', 'Local'), 'Programs', 'nodejs', nom)]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', p.join(maison, '.volta', 'bin', 'node'), p.join(maison, '.local', 'bin', 'node')];
  const chemin = String(env.PATH || env.Path || '').split(plateforme === 'win32' ? ';' : ':').filter((d) => d && p.isAbsolute(d)).map((d) => p.join(d, nom));
  return [...new Set([...choisi, ...fixes, ...chemin])];
}

function trouverNode({ plateforme = process.platform, env = process.env, maison, existe = require('fs').existsSync } = {}) {
  const candidats = candidatsNode({ plateforme, env, ...(maison ? { maison } : {}) });
  const trouve = candidats.find((c) => existe(c));
  if (!trouve) throw new Error(`Node.js introuvable (cherché dans ${candidats.slice(0, 6).join(' ; ')}…) : installe Node.js 22.12 ou plus`);
  return trouve;
}

// (Audit P2-1) Node.js 22.12.0 ou plus : le minimum d'Electron 45 (son installation charge un module ESM par require()).
const NODE_MIN = Object.freeze([22, 12, 0]);
function versionNodeSuffisante(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim());
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (v[i] !== NODE_MIN[i]) return v[i] > NODE_MIN[i];
  return true;
}

// Environnement du serveur : celui de la coquille, sans les variables propres à Electron (ELECTRON_RUN_AS_NODE…), qui
// changeraient le comportement de toute application Electron lancée plus tard par Claude Code.
// (Audit P2-5) Avec `node`, le dossier de ce Node passe en tête du PATH : les sessions voient le même Node que le
// serveur, donc un `claude` installé par npm (#!/usr/bin/env node) démarre aussi depuis une application du Finder.
function envServeur(env = process.env, node = null, plateforme = process.platform) {
  const r = {};
  for (const [k, v] of Object.entries(env)) if (!/^ELECTRON_/i.test(k)) r[k] = v;
  if (node) {
    const p = plateforme === 'win32' ? path.win32 : path.posix;
    const sep = plateforme === 'win32' ? ';' : ':';
    const cle = Object.keys(r).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    const dossier = p.dirname(node);
    const actuel = String(r[cle] || '').split(sep).filter(Boolean);
    if (!actuel.includes(dossier)) r[cle] = [dossier, ...actuel].join(sep);
  }
  return r;
}

// Messages du serveur (canal IPC), en liste fermée.
function lireMessageServeur(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const cles = Object.keys(m).sort().join(',');
  // (08/12, audit P1-1) « pret » porte le jeton de session (64 hex), que la coquille pose elle-même sur ses requêtes.
  if (m.t === 'pret' && cles === 'jeton,origine,pid,t' && Number.isInteger(m.pid)) {
    try { return { t: 'pret', origine: validerOrigine(m.origine), pid: m.pid, jeton: validerJeton(m.jeton) }; } catch { return null; }
  }
  if ((m.t === 'etat' || m.t === 'refus') && cles === 't,terminaux' && Number.isInteger(m.terminaux) && m.terminaux >= 0) return { t: m.t, terminaux: m.terminaux };
  if (m.t === 'erreur' && cles === 'message,t' && typeof m.message === 'string') return { t: 'erreur', message: m.message.slice(0, 600) };
  return null;
}

// Fermeture de la fenêtre : rien à demander sans terminal actif ; sinon, la confirmation native décide.
function texteConfirmation(n, langue = 'fr') {
  const s = n > 1;
  if (langueValide(langue) === 'en') {
    const t = n === 1 ? 'terminal' : 'terminals';
    return {
      message: `${n} built-in ${t} ${n === 1 ? 'is' : 'are'} still running.`,
      detail: `Quitting cleanly stops ${n === 1 ? 'this' : 'these'} Claude Code ${n === 1 ? 'session' : 'sessions'} (Ctrl+C, then the whole process tree) before closing ${TITRES.en}.`,
      boutons: ['Cancel', `Stop ${n} ${t} and quit`],
    };
  }
  return {
    message: `${n} ${s ? 'terminaux' : 'terminal'} intégré${s ? 's' : ''} ${s ? 'tournent' : 'tourne'} encore.`,
    detail: `Quitter arrête proprement ${s ? 'ces sessions' : 'cette session'} Claude Code (Ctrl+C, puis arrêt de tout ${s ? 'leur' : 'son'} arbre de processus) avant de fermer ${TITRES.fr}.`,
    boutons: ['Annuler', `Arrêter ${n} ${s ? 'terminaux' : 'terminal'} et quitter`],
  };
}

module.exports = {
  PARTITION_COCKPIT,
  TITRE,
  TITRES,
  LANGUES,
  ID_APPLICATION,
  BARRE_HAUTEUR,
  THEMES,
  COULEURS_BARRE,
  optionsBarre,
  fondDuTheme,
  themeDeCouleur,
  titreDe,
  langueDuTitre,
  textesNatifs,
  BASE_WEB,
  preferencesCockpit,
  estBoucleLocale,
  estReseauPrive,
  adresseExterneAutorisee,
  validerOrigine,
  validerJeton,
  ENTETE_JETON,
  requeteServeurCockpit,
  entetesCockpit,
  requeteCockpitAutorisee,
  navigationCockpitAutorisee,
  permissionCockpit,
  candidatsNode,
  trouverNode,
  envServeur,
  versionNodeSuffisante,
  NODE_MIN,
  lireMessageServeur,
  texteConfirmation,
};
