'use strict';
// Tests de l'application de bureau (Electron) et de la compatibilité Windows / macOS : `node --test test-bureau.js` (ou
// `npm test`, avec test.js).
// - Politique de sécurité (electron/politique.js) : réglages de la page (sandbox, isolation, aucune API Node, aucun
//   preload), liens confiés au navigateur par défaut (jamais la boucle locale ni le réseau local), permissions. (07/12)
//   Plus de vue Gemini intégrée : les tests vérifient qu'il n'en reste rien.
// - Chemins des dépôts tapés dans Paramètres (absolus ou ~/…), Windows et Mac.
// - Terminaux : node-pty chargé selon le système (ConPTY sous Windows, PTY Unix sur le Mac, jamais conpty.dll sur darwin),
//   arrêt d'un arbre de processus.
// - Canal IPC du serveur (--coquille) et fermeture propre, sans orphelin, avec un vrai serveur et un vrai ConPTY.
// - Essai réel dans Electron (fixtures/essai-bureau.js) : sauté si le binaire d'Electron n'est pas installé.
// Aucun test ne joint Google, Internet ni le réseau local.
// Tests hermétiques : le dossier de données de l'application est un dossier temporaire, posé avant de charger noyau.js
// et transmis aux processus enfants ; le vrai dossier de données de ce poste n'est jamais créé ni modifié.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { spawnSync, spawn } = require('child_process');

const DONNEES_ESSAI = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaona-orch-bureau-')));
process.on('exit', () => fs.rmSync(DONNEES_ESSAI, { recursive: true, force: true }));
process.env.KAONA_ORCHESTRATOR_DATA_DIR = path.join(DONNEES_ESSAI, 'donnees');
const noyau = require('./noyau');
const VRAI_DOSSIER_DONNEES = noyau.dossierDonneesAppli({ env: { ...process.env, KAONA_ORCHESTRATOR_DATA_DIR: '' } });
const VRAI_DOSSIER_EXISTAIT = fs.existsSync(VRAI_DOSSIER_DONNEES);
const terminauxModule = require('./terminaux');
const serveurCockpit = require('./serveur');
const politique = require('./electron/politique');
const serveurLocal = require('./electron/serveur-local');

const MOTEUR = terminauxModule.chargerMoteur();
const SANS_MOTEUR = MOTEUR.pty ? false : `node-pty ou ws absent (${MOTEUR.diagnostic.raison})`;
let ELECTRON = null;
try { ELECTRON = require('electron'); } catch { /* paquet absent (npm ci --omit=dev) */ }
const SANS_ELECTRON = typeof ELECTRON === 'string' && fs.existsSync(ELECTRON) ? false : 'binaire d\'Electron absent (npm ci dans ce dossier)';
const vivant = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---------------------------------------------------------------------------
// Politique de sécurité de l'application

test('bureau : page du cockpit en sandbox, isolée, sans API Node, un seul pont minimal (boutons de la fenêtre) ; plus de vue Gemini (07/12)', () => {
  const p = politique.preferencesCockpit();
  assert.equal(p.contextIsolation, true);
  assert.equal(p.sandbox, true);
  assert.equal(p.nodeIntegration, false);
  assert.equal(p.nodeIntegrationInWorker, false);
  assert.equal(p.nodeIntegrationInSubFrames, false);
  assert.equal(p.webSecurity, true);
  assert.equal(p.allowRunningInsecureContent, false);
  assert.equal(p.webviewTag, false);
  assert.equal(p.preload, path.join(__dirname, 'electron', 'preload-cockpit.js'), 'un seul préchargement : les boutons de la fenêtre');
  assert.equal(p.partition, 'persist:cockpit');
  assert.ok(Object.isFrozen(p));
  // Plus rien de la vue Gemini intégrée (Google refuse la connexion dans une vue embarquée).
  for (const nom of ['PARTITION_GEMINI', 'preferencesGemini', 'decisionRequeteGemini', 'decisionNavigationGemini', 'permissionGemini', 'validerBornes', 'nettoyerUserAgent']) {
    assert.equal(politique[nom], undefined, nom);
  }
  // Le préchargement n'expose que la fenêtre : aucun module Node de plus, aucune API de fichiers ou de processus.
  const preload = fs.readFileSync(path.join(__dirname, 'electron', 'preload-cockpit.js'), 'utf8');
  assert.deepEqual([...preload.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]), ['electron']);
  assert.deepEqual([...preload.matchAll(/exposeInMainWorld\('([^']+)'/g)].map((m) => m[1]), ['kaonaFenetre']);
  assert.doesNotMatch(preload, /child_process|\bfs\b|shell\.|process\.env|eval\(/);
});

// La plage privée de classe C (RFC 1918), écrite en deux nombres : aucune adresse d'un réseau réel dans les sources.
const PLAGE_C = [192, 168].join('.');

test('bureau : liens confiés au navigateur par défaut : jamais 127.0.0.1 (ni localhost, ::1, formes détournées), ni le réseau local, ni file:', () => {
  const refuse = (u) => assert.equal(politique.adresseExterneAutorisee(u), false, u);
  for (const u of [
    'http://127.0.0.1:5300/api/profils', 'https://127.0.0.1/', 'ws://127.0.0.1:5300/ws/terminaux', 'wss://127.0.0.1/',
    'http://localhost:5300/', 'https://localhost/', 'https://foo.localhost/', 'https://LOCALHOST./', 'http://[::1]:5300/',
    'https://[::ffff:127.0.0.1]/', 'https://[0:0:0:0:0:0:0:1]/', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/',
    'http://127.1/', 'https://0.0.0.0/', 'https://127.255.255.254/',
    `https://${PLAGE_C}.1.10/`, 'https://10.0.0.2/', 'https://172.16.5.4/', 'https://169.254.1.1/', 'https://100.64.1.1/',
    'https://serveur/', 'https://serveur.local/', 'https://box.lan/', 'https://[fd00::1]/', 'https://[fe80::1]/',
    'file:///C:/Windows/win.ini', 'ms-msdt:/id', 'vscode://x', 'chrome://settings', 'javascript:alert(1)', 'ftp://example.com/',
    'https://u:p@github.com/', 'pas une adresse',
  ]) refuse(u);
  for (const h of ['127.0.0.1', 'localhost', 'foo.localhost', '::1', '[::1]', '::ffff:7f00:1', '0.0.0.0', '127.255.255.254']) assert.ok(politique.estBoucleLocale(h), h);
  for (const h of [`${PLAGE_C}.1.10`, '10.0.0.2', 'serveur', 'serveur.local', 'fd00::1', 'fe80::1']) assert.ok(politique.estReseauPrive(h), h);
  assert.ok(!politique.estBoucleLocale('gemini.google.com'));
  assert.ok(!politique.estReseauPrive('gemini.google.com'));
  for (const u of ['https://github.com/exemple/depot', 'http://example.com/', 'https://gemini.google.com/app']) assert.equal(politique.adresseExterneAutorisee(u), true, u);
  assert.equal(politique.adresseExterneAutorisee(`https://x.fr/${'a'.repeat(3000)}`), false);
});

test('bureau : permissions du cockpit (presse-papiers, son origine seulement)', () => {
  const o = 'http://127.0.0.1:54321';
  assert.equal(politique.permissionCockpit('clipboard-read', `${o}/`, o), true);
  assert.equal(politique.permissionCockpit('clipboard-sanitized-write', `${o}/`, o), true);
  assert.equal(politique.permissionCockpit('clipboard-read', 'http://127.0.0.1:1234/', o), false);
  assert.equal(politique.permissionCockpit('clipboard-read', 'https://gemini.google.com/', o), false);
  for (const p of ['media', 'notifications', 'geolocation', 'openExternal', 'fullscreen', 'midi', 'display-capture', 'hid', 'serial']) {
    assert.equal(politique.permissionCockpit(p, `${o}/`, o), false, p);
  }
});

test('bureau : la fenêtre du cockpit ne charge que son serveur ; messages du serveur en liste fermée', () => {
  const o = politique.validerOrigine('http://127.0.0.1:54321');
  for (const bad of ['http://localhost:54321', 'https://127.0.0.1:54321', 'http://127.0.0.1:80', 'http://127.0.0.1:54321/', 'http://127.0.0.2:5000']) {
    assert.throws(() => politique.validerOrigine(bad), /origine/, bad);
  }
  assert.ok(politique.requeteCockpitAutorisee(`${o}/api/profils`, o));
  assert.ok(politique.requeteCockpitAutorisee('ws://127.0.0.1:54321/ws/terminaux', o));
  for (const u of ['https://gemini.google.com/', 'http://127.0.0.1:1234/', 'ws://127.0.0.1:1234/', 'https://cdn.example/x.js']) assert.equal(politique.requeteCockpitAutorisee(u, o), false, u);
  assert.ok(politique.navigationCockpitAutorisee(`${o}/#terminaux`, o));
  assert.equal(politique.navigationCockpitAutorisee('https://gemini.google.com/', o), false);
  assert.equal(politique.navigationCockpitAutorisee('http://localhost:54321/', o), false);
  // (08/12, audit P1-1) « pret » porte le jeton de session (64 hex), jamais autre chose.
  const j = 'ab'.repeat(32);
  assert.deepEqual(politique.lireMessageServeur({ t: 'pret', origine: o, pid: 12, jeton: j }), { t: 'pret', origine: o, pid: 12, jeton: j });
  assert.equal(politique.lireMessageServeur({ t: 'pret', origine: 'http://evil.example:5000', pid: 12, jeton: j }), null);
  for (const mauvais of ['x', 'AB'.repeat(32), `${j}0`, 42, null]) assert.equal(politique.lireMessageServeur({ t: 'pret', origine: o, pid: 12, jeton: mauvais }), null, String(mauvais));
  assert.equal(politique.lireMessageServeur({ t: 'pret', origine: o, pid: 12 }), null, 'sans jeton');
  assert.equal(politique.lireMessageServeur({ t: 'pret', origine: o, pid: 12, jeton: j, x: 1 }), null, 'clé en trop');
  assert.deepEqual(politique.lireMessageServeur({ t: 'etat', terminaux: 2 }), { t: 'etat', terminaux: 2 });
  assert.equal(politique.lireMessageServeur({ t: 'etat', terminaux: -1 }), null);
  assert.equal(politique.lireMessageServeur({ t: 'executer', commande: 'calc' }), null);
  const c = politique.texteConfirmation(2);
  assert.match(c.message, /2 terminaux intégrés tournent encore/);
  assert.deepEqual(c.boutons, ['Annuler', 'Arrêter 2 terminaux et quitter']);
  assert.match(politique.texteConfirmation(1).boutons[1], /Arrêter 1 terminal et quitter/);
});

test('bureau : jeton posé par la session sur le serveur du cockpit seulement (page et WebSocket), jamais confié ailleurs (audit P1-1)', () => {
  const o = 'http://127.0.0.1:54321';
  const j = 'cd'.repeat(32);
  const vers = (u, entetes = { Accept: '*/*' }) => politique.entetesCockpit(u, entetes, o, j);
  for (const u of [`${o}/`, `${o}/api/profils`, `${o}/app.js`, 'ws://127.0.0.1:54321/ws/terminaux']) assert.equal(vers(u)['X-Lanceur-Jeton'], j, u);
  for (const u of ['http://127.0.0.1:1234/api/profils', 'ws://127.0.0.1:1234/ws/terminaux', 'http://localhost:54321/', 'http://[::1]:54321/', 'https://127.0.0.1:54321/', 'wss://127.0.0.1:54321/ws/terminaux', 'https://gemini.google.com/', 'http://u:p@127.0.0.1:54321/', 'data:text/plain,x', 'pas une adresse']) {
    assert.equal(vers(u)['X-Lanceur-Jeton'], undefined, u);
  }
  // Un X-Lanceur-Jeton posé par la page (toute casse) est retiré, puis remplacé par le vrai vers le serveur seulement.
  assert.deepEqual(vers(`${o}/api/profils`, { 'x-lanceur-jeton': '0'.repeat(64), Accept: 'a' }), { Accept: 'a', 'X-Lanceur-Jeton': j });
  assert.deepEqual(vers('https://example.com/', { 'X-LANCEUR-JETON': j, Accept: 'a' }), { Accept: 'a' });
  // Jeton invalide : jamais posé ; la session refuse de se monter.
  assert.equal(politique.entetesCockpit(`${o}/`, {}, o, 'x')['X-Lanceur-Jeton'], undefined);
  assert.throws(() => politique.validerJeton('x'), /jeton/);
  assert.equal(politique.validerJeton(j), j);
  const coquilleJs = fs.readFileSync(path.join(__dirname, 'electron', 'coquille.js'), 'utf8');
  assert.match(coquilleJs, /onBeforeSendHeaders\(\(details, rappel\) => rappel\(\{ requestHeaders: politique\.entetesCockpit\(details\.url, details\.requestHeaders, origine, jeton\) \}\)\)/);
  assert.match(coquilleJs, /politique\.validerJeton\(jeton\)/);
  // Le jeton ne part jamais au journal de la coquille.
  for (const nom of ['main.js', 'serveur-local.js', 'coquille.js']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'electron', nom), 'utf8'), /journal\([^)]*jeton/, nom);
});

test('bureau : fenêtre sans cadre (boutons dessinés par la page), fond du thème #0b0c10 ou #f3f4f8, titre et textes natifs en FR / EN', () => {
  // Fenêtre sans cadre sur tous les systèmes : la page dessine ses boutons (Windows : traits fins ; macOS : pastilles).
  assert.deepEqual(JSON.parse(JSON.stringify(politique.optionsBarre('win32'))), { frame: false });
  assert.deepEqual(politique.optionsBarre('darwin', 'clair'), politique.optionsBarre('win32'));
  // Windows : fenêtre transparente dont la page dessine les coins ; macOS arrondit déjà ses fenêtres.
  assert.equal(politique.fenetreArrondie('win32'), true);
  assert.equal(politique.fenetreArrondie('darwin'), false);
  assert.equal(politique.fenetreArrondie('linux'), false);
  assert.equal(politique.fondDuTheme('sombre'), '#0b0c10');
  assert.equal(politique.fondDuTheme('clair'), '#f3f4f8');
  assert.equal(politique.fondDuTheme(undefined), '#0b0c10');
  // La couleur annoncée par la page (<meta name="theme-color">) : les deux couleurs des thèmes seulement.
  assert.equal(politique.themeDeCouleur('#0b0c10'), 'sombre');
  assert.equal(politique.themeDeCouleur('#F3F4F8'), 'clair');
  for (const c of ['#ff0000', 'red', '', null, 42, {}, 'url(x)']) assert.equal(politique.themeDeCouleur(c), null, String(c));
  // Mêmes couleurs que la page et le serveur.
  assert.deepEqual({ ...require('./noyau').COULEURS_THEME }, { sombre: politique.fondDuTheme('sombre'), clair: politique.fondDuTheme('clair') });
  assert.equal(politique.BARRE_HAUTEUR, 48);
  assert.match(fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8'), /--barre-h: 48px;/, 'même hauteur que la barre du haut');
  assert.ok(Object.isFrozen(politique.optionsBarre('win32')));
  // Le titre de la fenêtre : les deux noms de l'application seulement ; la page n'en impose aucun autre.
  assert.equal(politique.titreDe('fr'), 'Kaona Orchestrateur');
  assert.equal(politique.titreDe('en'), 'Kaona Orchestrator');
  assert.equal(politique.titreDe('de'), 'Kaona Orchestrateur');
  assert.equal(politique.langueDuTitre('Kaona Orchestrator'), 'en');
  assert.equal(politique.langueDuTitre('Kaona Orchestrateur'), 'fr');
  for (const t of ['', 'kaona orchestrator', 'Kaona Orchestrator ', 'Mise à jour urgente', null, 42, {}]) assert.equal(politique.langueDuTitre(t), null, String(t));
  // Textes natifs (menu contextuel, menu du Mac, dialogues) dans les deux langues, mêmes clés.
  const fr = politique.textesNatifs('fr');
  const en = politique.textesNatifs('en');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(fr).sort());
  assert.equal(fr.copier, 'Copier');
  assert.equal(en.copier, 'Copy');
  assert.equal(politique.textesNatifs('xx').copier, 'Copier', 'français par défaut');
  assert.match(en.serveurArrete(1, 'C:/journal.log'), /C:\/journal\.log/);
  assert.match(en.pasDemarre('raison', 'C:/journal.log'), /raison/);
  const c = politique.texteConfirmation(2, 'en');
  assert.match(c.message, /2 built-in terminals are still running/);
  assert.deepEqual(c.boutons, ['Cancel', 'Stop 2 terminals and quit']);
  assert.match(politique.texteConfirmation(1, 'en').boutons[1], /Stop 1 terminal and quit/);
  assert.match(politique.texteConfirmation(1, 'en').message, /1 built-in terminal is still running/);
  // La coquille garde ses garde-fous : fenêtre sans cadre, page en sandbox et isolée, pont limité à la fenêtre ; le titre est filtré.
  const coquilleJs = fs.readFileSync(path.join(__dirname, 'electron', 'coquille.js'), 'utf8');
  assert.match(coquilleJs, /\.\.\.politique\.optionsBarre\(plateforme\)/);
  assert.match(coquilleJs, /backgroundColor: politique\.fondDuTheme\(theme\)/);
  assert.match(coquilleJs, /did-change-theme-color[\s\S]{0,120}politique\.themeDeCouleur\(couleur\)/);
  assert.match(coquilleJs, /politique\.fenetreArrondie\(plateforme\) \? \{ transparent: true, backgroundColor: '#00000000', hasShadow: false \}/);
  assert.match(coquilleJs, /page-title-updated/);
  assert.match(coquilleJs, /politique\.langueDuTitre\(titre\)/);
  assert.match(coquilleJs, /e\.preventDefault\(\)/);
});

test('bureau : environnement du serveur sans ELECTRON_*', () => {
  const env = politique.envServeur({ PATH: 'x', ELECTRON_RUN_AS_NODE: '1', electron_no_attach_console: '1', CLAUDE_CONFIG_DIR: 'y' });
  assert.deepEqual(env, { PATH: 'x', CLAUDE_CONFIG_DIR: 'y' });
});

test('bureau : Node du serveur trouvé à des chemins fixes d\'abord (Windows : Program Files avant le PATH, audit P1-3 ; Mac : Homebrew avant le PATH)', () => {
  const win = politique.candidatsNode({ plateforme: 'win32', env: { PATH: 'C:\\outils;relatif;C:\\Program Files\\nodejs', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\l\\AppData\\Local' }, maison: 'C:\\Users\\l' });
  assert.deepEqual(win.slice(0, 3), ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\l\\AppData\\Local\\Programs\\nodejs\\node.exe', 'C:\\outils\\node.exe']);
  assert.equal(win.filter((c) => c === 'C:\\Program Files\\nodejs\\node.exe').length, 1, 'sans doublon');
  // Un node.exe planté dans un dossier du PATH n'est pris que si aucun emplacement fixe n'existe.
  const existe = (c) => c === 'C:\\outils\\node.exe' || c === 'C:\\Program Files\\nodejs\\node.exe';
  assert.equal(politique.trouverNode({ plateforme: 'win32', env: { PATH: 'C:\\outils', ProgramFiles: 'C:\\Program Files' }, maison: 'C:\\Users\\l', existe }), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(politique.trouverNode({ plateforme: 'win32', env: { PATH: 'C:\\outils', ProgramFiles: 'C:\\Program Files' }, maison: 'C:\\Users\\l', existe: (c) => c === 'C:\\outils\\node.exe' }), 'C:\\outils\\node.exe');
  assert.ok(!win.some((c) => c.startsWith('relatif')));
  const mac = politique.candidatsNode({ plateforme: 'darwin', env: { PATH: '/usr/bin:/bin' }, maison: '/Users/user' });
  assert.deepEqual(mac.slice(0, 2), ['/opt/homebrew/bin/node', '/usr/local/bin/node']);
  assert.ok(mac.every((c) => c.endsWith('/node')));
  assert.equal(politique.trouverNode({ plateforme: 'darwin', env: {}, maison: '/Users/user', existe: (c) => c === '/usr/local/bin/node' }), '/usr/local/bin/node');
  assert.throws(() => politique.trouverNode({ plateforme: 'darwin', env: {}, maison: '/Users/user', existe: () => false }), /Node\.js introuvable/);
});

test('bureau : Node 22.12 minimum, Node de creer-app-macos.sh (KAONA_NODE) en premier et son dossier dans le PATH des sessions (audit P2-1, P2-5)', () => {
  for (const [v, ok] of [['v22.12.0', true], ['22.12.0', true], ['v22.11.9', false], ['v20.18.0', false], ['v23.0.0', true], ['v24.1.2', true], ['v22.13.1', true], ['n’importe quoi', false]]) {
    assert.equal(politique.versionNodeSuffisante(v), ok, v);
  }
  const env = { PATH: '/usr/bin:/bin', KAONA_NODE: '/Users/user/.nvm/versions/node/v22.14.0/bin/node' };
  assert.equal(politique.candidatsNode({ plateforme: 'darwin', env, maison: '/Users/user' })[0], env.KAONA_NODE);
  assert.equal(politique.trouverNode({ plateforme: 'darwin', env, maison: '/Users/user', existe: (c) => c === env.KAONA_NODE }), env.KAONA_NODE);
  assert.ok(!politique.candidatsNode({ plateforme: 'darwin', env: { KAONA_NODE: 'relatif/node' }, maison: '/Users/user' }).includes('relatif/node'), 'chemin relatif refusé');
  const sess = politique.envServeur(env, env.KAONA_NODE, 'darwin');
  assert.equal(sess.PATH, '/Users/user/.nvm/versions/node/v22.14.0/bin:/usr/bin:/bin');
  assert.equal(politique.envServeur({ PATH: '/a:/b' }, '/a/node', 'darwin').PATH, '/a:/b', 'sans doublon');
  assert.equal(politique.envServeur({ Path: 'C:\\x' }, 'C:\\Program Files\\nodejs\\node.exe', 'win32').Path, 'C:\\Program Files\\nodejs;C:\\x');
});

// ---------------------------------------------------------------------------
// Chemins des dépôts sur chaque système (dossier tapé dans Paramètres)

test('dépôts : chemin tapé dans Paramètres, Mac et Windows (absolu ou ~/, normalisé, jamais réseau ni variable)', () => {
  const mac = { plateforme: 'darwin', maison: '/Users/user' };
  const win = { plateforme: 'win32', maison: 'C:\\Users\\user' };
  assert.equal(noyau.cheminLocal('~/code/appli', 'dossier', mac), '/Users/user/code/appli');
  assert.equal(noyau.cheminLocal('/Volumes/Travail/appli/', 'dossier', mac), '/Volumes/Travail/appli');
  assert.equal(noyau.cheminLocal('~\\code\\appli', 'dossier', win), 'C:\\Users\\user\\code\\appli');
  assert.equal(noyau.cheminLocal('d:/depots/appli', 'dossier', win), 'D:\\depots\\appli');
  assert.equal(noyau.cheminLocal('  C:\\Projets\\appli  ', 'dossier', win), 'C:\\Projets\\appli');
  for (const [brut, opts, motif] of [
    ['code/appli', mac, /absolu/], ['~/../etc', mac, /normalisé/], ['/Users//x', mac, /normalisé/], ['~/a;b', mac, /interdit/],
    ['~/a\\b', mac, /interdit/], ['', mac, /chemin/], [42, mac, /texte/], ['%USERPROFILE%\\x', win, /interdit/],
    ['relatif\\x', win, /absolu/], ['C:\\Projets\\.\\x', win, /normalisé/], ['C:\\a"b', win, /interdit/],
  ]) assert.throws(() => noyau.cheminLocal(brut, 'dossier', opts), motif, JSON.stringify(brut));
  // Forme gardée dans config.json : un chemin local de ce système, jamais un partage réseau ni la racine d'un disque.
  for (const [d, opts] of [['\\\\serveur\\partage\\x', win], ['C:\\', win], ['/', mac], ['/Users/user/', mac]]) {
    assert.throws(() => noyau.verifierFormeDossier(d, 'dossier', opts), noyau.ErreurLanceur, d);
  }
  assert.doesNotThrow(() => noyau.verifierFormeDossier('/Users/user/code/appli', 'dossier', mac));
  assert.doesNotThrow(() => noyau.verifierFormeDossier('C:\\Projets\\appli', 'dossier', win));
  // Sur le disque (le Mac simulé) : dossier réel, avec .git ; un lien qui mène ailleurs est refusé.
  const disque = { ...mac, realpath: (d) => d, estDossier: () => true, existe: (c) => c.endsWith('/.git') };
  assert.doesNotThrow(() => noyau.verifierDossier('/Users/user/code/appli', 'appli', disque));
  assert.throws(() => noyau.verifierDossier('/Users/user/code/appli', 'appli', { ...disque, realpath: () => '/Users/user/ailleurs' }), /mène ailleurs/);
  assert.throws(() => noyau.verifierDossier('/Users/user/code/appli', 'appli', { ...disque, realpath: () => { throw new Error('ENOENT'); } }), /introuvable/);
  assert.throws(() => noyau.verifierDossier('/Users/user/code/appli', 'appli', { ...disque, existe: () => false }), /pas un dépôt Git/);
  // Le macOS compare la casse telle quelle ; Windows sans tenir compte de la casse.
  assert.doesNotThrow(() => noyau.verifierDossier('C:\\Projets\\Appli', 'appli', { plateforme: 'win32', realpath: () => 'C:\\projets\\appli', estDossier: () => true, existe: () => true }));
  // Un dépôt écrit pour l'autre système est refusé à la lecture de config.json.
  assert.throws(() => noyau.validerProfil({ id: 'appli', label: 'Appli', dossier: 'C:\\Projets\\appli', modele: 'opus', effort: 'high', worktree: false }, ['opus'], mac), /absolu/);
  assert.throws(() => noyau.validerProfil({ id: 'appli', label: 'Appli', dossier: '/Users/user/appli', modele: 'opus', effort: 'high', worktree: false }, ['opus'], win), /chemin/);
});

// ---------------------------------------------------------------------------
// Compatibilité macOS : claude, console, ouverture d'adresse, node-pty

test('macOS : claude cherché aux chemins du Mac, pas de console externe, ouverture par open, cockpit accepté', () => {
  const cands = noyau.candidatsClaude({ plateforme: 'darwin', maison: '/Users/user' });
  assert.deepEqual(cands.slice(0, 4), ['/Users/user/.local/bin/claude', '/Users/user/.claude/local/claude', '/opt/homebrew/bin/claude', '/usr/local/bin/claude']);
  // Installations npm globales et Volta, après les chemins de l'installateur officiel ; toujours des chemins absolus.
  assert.deepEqual(cands.slice(4), ['/Users/user/.npm-global/bin/claude', '/Users/user/.volta/bin/claude']);
  assert.ok(cands.every((c) => c.startsWith('/')));
  assert.equal(noyau.trouverClaude({ plateforme: 'darwin', maison: '/Users/user', existe: (c) => c === '/opt/homebrew/bin/claude' }), '/opt/homebrew/bin/claude');
  assert.throws(() => noyau.trouverClaude({ plateforme: 'darwin', maison: '/Users/user', existe: () => false }), /claude introuvable/);
  assert.ok(noyau.candidatsClaude({ plateforme: 'win32', maison: 'C:\\Users\\l' }).every((c) => c.endsWith('claude.exe')));
  assert.throws(() => noyau.trouverTerminal({ plateforme: 'darwin' }), (e) => e.statut === 501 && /terminal intégré/.test(e.message));
  assert.deepEqual(noyau.commandeOuvrir('https://gemini.google.com/app', 'darwin'), { exe: '/usr/bin/open', args: ['https://gemini.google.com/app'] });
  // (08/12, audit P1-3) rundll32 par son chemin absolu, jamais par le PATH ou le dossier courant.
  assert.deepEqual(noyau.commandeOuvrir('https://gemini.google.com/app', 'win32'), { exe: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', 'https://gemini.google.com/app'] });
  assert.ok(path.win32.isAbsolute(noyau.RUNDLL32) && /\\System32\\rundll32\.exe$/i.test(noyau.RUNDLL32));
  assert.equal(noyau.refusModeLocal({ platform: 'darwin', env: {}, existe: () => false }), null);
  assert.deepEqual(noyau.trouverNavigateurs(() => true, 'darwin').map((n) => n.type), ['edge', 'chrome']);
});

test('node-pty : chargement selon le système (ConPTY sous Windows, PTY Unix sur le Mac, Linux refusé), spawn-helper vérifié', () => {
  const fauxPty = { spawn() {} };
  const fauxWs = { WebSocketServer: function WebSocketServer() {} };
  const requerir = (m) => (m === 'node-pty' ? fauxPty : m === 'ws' ? fauxWs : m === 'node-pty/package.json' ? { version: '1.1.0' } : null);
  requerir.resolve = () => path.join('/x', 'node_modules', 'node-pty', 'package.json');
  const mac = terminauxModule.chargerMoteur({ requerir, plateforme: 'darwin', version: '24.1.0', arch: 'arm64', executable: () => true });
  assert.equal(mac.diagnostic.etat, 'a-verifier');
  assert.equal(mac.pty, fauxPty);
  assert.equal(mac.diagnostic.systeme, 'darwin');
  // Sur le Mac, aucune build Windows exigée (la version est celle du noyau Darwin).
  assert.equal(mac.diagnostic.windows, undefined);
  const bloque = terminauxModule.chargerMoteur({ requerir, plateforme: 'darwin', version: '24.1.0', arch: 'arm64', executable: () => false });
  assert.equal(bloque.diagnostic.etat, 'indisponible');
  assert.match(bloque.diagnostic.raison, /spawn-helper/);
  assert.match(bloque.diagnostic.correction, /chmod \+x .*prebuilds[\\/]darwin-arm64[\\/]spawn-helper/);
  assert.match(terminauxModule.chargerMoteur({ requerir, plateforme: 'linux' }).diagnostic.raison, /linux/);
  assert.match(terminauxModule.chargerMoteur({ requerir, plateforme: 'win32', version: '10.0.17134' }).diagnostic.raison, /17763/);
  assert.equal(terminauxModule.chargerMoteur({ requerir, plateforme: 'win32', version: '10.0.19045' }).diagnostic.etat, 'a-verifier');
});

test('node-pty : options du pseudo-terminal (darwin sans useConpty ni conpty.dll ; win32 avec), essai du moteur Unix seul sur le Mac', async () => {
  const mac = terminauxModule.optionsPty({ cols: 80, rows: 24, cwd: '/tmp', env: {}, dll: true, plateforme: 'darwin' });
  assert.deepEqual(Object.keys(mac).sort(), ['cols', 'cwd', 'env', 'name', 'rows']);
  const win = terminauxModule.optionsPty({ cols: 80, rows: 24, cwd: 'C:\\', env: {}, dll: true, plateforme: 'win32' });
  assert.equal(win.useConpty, true);
  assert.equal(win.useConptyDll, true);
  // Mac : un seul essai, sans dll ; le diagnostic dit « PTY Unix ».
  const essais = [];
  const t = terminauxModule.creerTerminaux({
    chargement: { pty: { spawn() {} }, ws: null, diagnostic: { etat: 'a-verifier' } },
    plateforme: 'darwin',
    essaiMoteur: async (_pty, dll) => { essais.push(dll); return { ok: true }; },
  });
  const d = await t.verifier();
  assert.deepEqual(essais, [false]);
  assert.equal(d.mode, 'PTY Unix');
  assert.equal(d.etat, 'pret');
  // Le pseudo-terminal ouvert sur le Mac ne reçoit aucune option ConPTY, même si la page croyait au mode conpty.dll.
  let options = null;
  const p = { spawn: (_f, _a, o) => { options = o; return { onData() {}, onExit() {}, pid: 1 }; } };
  terminauxModule.creerTerminaux({ chargement: { pty: p, ws: null, diagnostic: {} }, plateforme: 'darwin', essaiMoteur: async () => ({ ok: true }) });
  const src = fs.readFileSync(path.join(__dirname, 'terminaux.js'), 'utf8');
  assert.match(src, /if \(plateforme !== 'win32'\) dll = false;/);
  // Windows : l'ordre historique (conpty.dll, puis ConPTY de Windows) est inchangé.
  const essaisWin = [];
  const tw = terminauxModule.creerTerminaux({
    chargement: { pty: { spawn() {} }, ws: null, diagnostic: { etat: 'a-verifier' } },
    plateforme: 'win32',
    essaiMoteur: async (_pty, dll) => { essaisWin.push(dll); return { ok: !dll ? true : false, erreur: 'refusé' }; },
  });
  assert.equal((await tw.verifier()).mode, 'ConPTY de Windows');
  assert.deepEqual(essaisWin, [true, false]);
  assert.equal(options, null);
});

test('arrêt d\'arbre sur le Mac : descendants relevés par ps (enfants, petits-enfants, sans boucle)', () => {
  const ps = ' 100     1\n 200   100\n 300   200\n 301   200\n 400   999\n 500   300\n garbage\n 200   500\n';
  assert.deepEqual(terminauxModule.descendants(ps, 100).sort((a, b) => a - b), [200, 300, 301, 500]);
  assert.deepEqual(terminauxModule.descendants(ps, 999), [400]);
  assert.deepEqual(terminauxModule.descendants('', 1), []);
});

test('arrêt d\'arbre : seul un pid précis (entier > 1, jamais le cockpit) ; jamais de 0, 1, négatif ni texte', async () => {
  const { pidCiblable } = terminauxModule;
  for (const mauvais of [0, 1, -1, -4242, process.pid, 1.5, NaN, '4242', null, undefined]) assert.equal(pidCiblable(mauvais), false, String(mauvais));
  assert.equal(pidCiblable(4242, 1000), true);
  assert.equal(pidCiblable(1000, 1000), false, 'le processus courant');
  // La coquille refuse sans rien lancer (ni taskkill, ni ps, ni signal).
  for (const mauvais of [0, 1, -1, process.pid, '4242']) assert.equal(await serveurLocal.tuerArbre(mauvais), false, String(mauvais));
  // Un terminal dont le pid est douteux : l'arrêt d'arbre est refusé et noté, le reste de l'arrêt continue.
  const notes = [];
  const sortie = { exit: null };
  const faux = {
    spawn: () => ({ pid: 1, onData() {}, onExit(f) { sortie.exit = f; }, write() {}, kill() {}, resize() {} }),
  };
  const t = terminauxModule.creerTerminaux({ chargement: { pty: faux, ws: null, diagnostic: {} }, plateforme: 'darwin', essaiMoteur: async () => ({ ok: true }), journal: (l) => notes.push(l) });
  const v = await t.lancer({ fichier: process.execPath, args: [], cwd: os.tmpdir(), env: {} }, { profil: 'app-web' });
  const arret = t.arreter(v.id, { douxMs: 10, forceMs: 10 });
  await new Promise((ok) => setTimeout(ok, 60));
  sortie.exit({ exitCode: 0 });
  await arret;
  assert.ok(notes.some((l) => /arrêt d'arbre refusé : pid 1 invalide/.test(l)), notes.join('\n'));
});

test('arrêt de processus : aucun fichier du cockpit (tests compris) ne tue par nom d\'image (claude.exe, node.exe…)', () => {
  const fichiers = ['test.js', 'test-bureau.js', 'terminaux.js', 'serveur.js', 'noyau.js', 'relais.js', 'electron/serveur-local.js', 'electron/main.js', 'fixtures/essai-bureau.js', 'fixtures/essai-serveur.js', 'creer-app-macos.sh', 'start-macos.command', 'lancer.cmd', 'start-windows.vbs', 'creer-raccourci.vbs'];
  // Écrits en morceaux : ce test ne se trouve pas lui-même.
  const interdits = new RegExp(['/' + 'IM\\b', '\\bkill' + 'all\\b', '\\bpki' + 'll\\b', 'Stop-' + 'Process\\s+-(Name|ProcessName)', 'wmic\\b[^\\n]*\\bdel' + 'ete', 'Get-' + 'Process\\s+(claude|node)'].join('|'), 'i');
  for (const f of fichiers) {
    const texte = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.doesNotMatch(texte, interdits, f);
    // taskkill : toujours avec /PID.
    for (const m of texte.matchAll(/taskkill(?:\.exe)?['"]?\s*,\s*\[([^\]]*)\]/g)) assert.match(m[1], /'\/PID'/, `${f} : ${m[0]}`);
  }
});

test('Fermer les terminés : une session finie en erreur (code non nul) est retirée, comme une terminée ; une vivante reste', async () => {
  const sorties = [];
  const faux = {
    spawn: () => {
      const s = { pid: 4242 + sorties.length, onData() {}, onExit(f) { s.fin = f; }, write() {}, kill() {}, resize() {} };
      sorties.push(s);
      return s;
    },
  };
  const t = terminauxModule.creerTerminaux({ chargement: { pty: faux, ws: null, diagnostic: {} }, plateforme: 'win32', essaiMoteur: async () => ({ ok: true }) });
  const commande = { fichier: process.execPath, args: [], cwd: os.tmpdir(), env: {} };
  const enErreur = await t.lancer(commande, { profil: 'app-web' });
  const reussie = await t.lancer(commande, { profil: 'app-web' });
  const vivante = await t.lancer(commande, { profil: 'app-web' });
  sorties[0].fin({ exitCode: 1 });
  sorties[1].fin({ exitCode: 0 });
  const statuts = Object.fromEntries(t.liste().map((v) => [v.id, v.statut]));
  assert.equal(statuts[enErreur.id], 'erreur');
  assert.equal(statuts[reussie.id], 'terminee');
  assert.notEqual(statuts[vivante.id], 'erreur');
  assert.equal(t.retirerTerminees(), 2, 'la session en erreur part avec la terminée');
  assert.deepEqual(t.liste().map((v) => v.id), [vivante.id]);
  // Côté page : « Fermer les terminées » (Accueil) et « Fermer les terminés » (Terminaux) comptent aussi les erreurs.
  const accueil = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  assert.match(accueil, /const estTerminee = \(t, v\) => v\.fin !== null \|\| t\.tourFini\(v\);/);
  const vueTerminaux = fs.readFileSync(path.join(__dirname, 'public', 'terminaux-vue.js'), 'utf8');
  assert.match(vueTerminaux, /const finies = \[\.\.\.sessions\.values\(\)\]\.filter\(\(s\) => !vivante\(s\.vue\)\)\.length;/);
  assert.match(vueTerminaux, /const vivante = \(v\) => v\.fin === null;/);
  for (const s of sorties.slice(2)) s.fin({ exitCode: 0 });
});

// ---------------------------------------------------------------------------
// Canal IPC du serveur (--coquille) et fermeture propre

test('coquille : canal IPC en liste fermée (état, quitter confirmé, refus sans confirmation, déconnexion = arrêt)', () => {
  const canal = new EventEmitter();
  const envois = [];
  canal.connected = true;
  canal.send = (m) => envois.push(m);
  let actifs = 2;
  const arrets = [];
  const journal = [];
  const jeton = 'ef'.repeat(32);
  serveurCockpit.brancherCoquille({ arreter: (r) => arrets.push(r), terminaux: { nbVivantes: () => actifs }, origine: 'http://127.0.0.1:5555', jeton }, canal, { journal: (l) => journal.push(l), pid: 42 });
  // (08/12, audit P1-1) Le jeton part à la coquille par ce canal IPC Node (jamais à la page), et rien d'autre.
  assert.deepEqual(envois.shift(), { t: 'pret', origine: 'http://127.0.0.1:5555', pid: 42, jeton });
  canal.emit('message', { t: 'etat' });
  assert.deepEqual(envois.shift(), { t: 'etat', terminaux: 2 });
  canal.emit('message', { t: 'quitter', arreterTerminaux: false });
  assert.deepEqual(envois.shift(), { t: 'refus', terminaux: 2 });
  assert.equal(arrets.length, 0);
  for (const m of [{ t: 'etat', x: 1 }, { t: 'quitter' }, { t: 'quitter', arreterTerminaux: 'oui' }, { t: 'lancer', profil: 'api' }, 'quitter', null, []]) canal.emit('message', m);
  assert.equal(arrets.length, 0);
  assert.equal(envois.length, 0);
  assert.equal(journal.length, 7);
  canal.emit('message', { t: 'quitter', arreterTerminaux: true });
  assert.equal(arrets.length, 1);
  actifs = 0;
  canal.emit('message', { t: 'quitter', arreterTerminaux: false });
  assert.equal(arrets.length, 2);
  canal.emit('disconnect');
  assert.match(arrets[2], /fermée/);
});

test('coquille : vrai serveur et vrai pseudo-terminal, confirmation, puis déconnexion de l\'application = tout s\'arrête, sans orphelin', { skip: SANS_MOTEUR, timeout: 90000 }, async () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-coquille-'));
  const s = serveurLocal.demarrerServeur({ node: process.execPath, script: path.join(__dirname, 'fixtures', 'essai-serveur.js'), args: [dossier] });
  try {
    const { origine, pid, jeton } = await s.pret;
    assert.match(origine, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(jeton, /^[0-9a-f]{64}$/, 'jeton reçu par le canal IPC');
    assert.equal(pid, s.pid);
    assert.equal(await s.etat(), 0);
    // Lancement d'un terminal intégré (faux relais qui ignore Ctrl+C et lance un petit-enfant), par la vraie route.
    const u = new URL(origine);
    const get = (chemin) => new Promise((ok, ko) => http.get({ host: '127.0.0.1', port: u.port, path: chemin, headers: { Host: u.host } }, (res) => {
      let t = ''; res.setEncoding('utf8'); res.on('data', (m) => { t += m; }); res.on('end', () => ok(t));
    }).on('error', ko));
    // (08/12, audit P1-1) La page ne porte plus le jeton.
    assert.ok(!(await get('/')).includes(jeton));
    const corps = JSON.stringify({ profil: 'essai', prompt: 'Objectif : essai de la coquille.' });
    const statut = await new Promise((ok, ko) => {
      const req = http.request({ host: '127.0.0.1', port: u.port, path: '/api/terminal/lancer', method: 'POST', headers: { Host: u.host, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corps) } }, (res) => { res.resume(); res.on('end', () => ok(res.statusCode)); });
      req.on('error', ko);
      req.end(corps);
    });
    assert.equal(statut, 200);
    let pids = null;
    for (let i = 0; i < 200 && !pids; i += 1) {
      try { pids = JSON.parse(fs.readFileSync(path.join(dossier, 'pids.json'), 'utf8')); } catch { await pause(100); }
    }
    assert.ok(pids, 'le faux relais a démarré');
    assert.equal(await s.etat(), 1);
    // Fermeture refusée par la boîte de confirmation : tout continue.
    const annulee = await serveurLocal.fermerProprement(s, { confirmer: async (n) => { assert.equal(n, 1); return false; } });
    assert.deepEqual(annulee, { ferme: false, terminaux: 1 });
    assert.equal(s.estSorti(), false);
    assert.ok(vivant(pids.relais) && vivant(pids.petitEnfant));
    // L'application disparaît (canal coupé) : le serveur arrête son terminal (Ctrl+C ignoré, arbre tué) et sort.
    s.enfant.disconnect();
    const fin = await Promise.race([s.fini, pause(30000).then(() => null)]);
    assert.ok(fin, 'le serveur est sorti');
    assert.equal(fin.code, 0);
    await pause(500);
    assert.deepEqual([pid, pids.relais, pids.petitEnfant].filter(vivant), [], 'aucun processus restant');
  } finally {
    if (!s.estSorti()) await serveurLocal.tuerArbre(s.pid);
    fs.rmSync(dossier, { recursive: true, force: true });
  }
});

test('coquille : un serveur qui ne démarre pas est signalé (message d\'erreur), jamais attendu indéfiniment', async () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-coquille-ko-'));
  try {
    const s = serveurLocal.demarrerServeur({ node: process.execPath, script: path.join(__dirname, 'fixtures', 'essai-serveur.js'), args: [path.join(dossier, 'absent')], delaiPretMs: 20000 });
    await assert.rejects(s.pret, /arrêté au démarrage|usage/);
    await s.fini;
    // Sans canal IPC, --coquille est refusé.
    const r = spawnSync(process.execPath, [path.join(__dirname, 'serveur.js'), '--coquille', '--essai'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: { ...process.env, TEMP: dossier, TMP: dossier, KAONA_ORCHESTRATOR_DATA_DIR: path.join(dossier, 'donnees') } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--coquille sans canal IPC/);
  } finally {
    fs.rmSync(dossier, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Fichiers de l'application

test('bureau : fichiers de l\'application (aucun shell, processus cachés, instance unique, données hors du dépôt, Electron épinglé)', () => {
  const paquet = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  assert.equal(paquet.main, 'electron/main.js');
  assert.deepEqual(paquet.devDependencies, { electron: '45.6.1' }, 'version exacte');
  assert.equal(paquet.scripts.postinstall, 'node electron/installer-electron.js');
  assert.match(paquet.scripts.test, /test\.js test-bureau\.js/);
  assert.deepEqual(fs.readdirSync(path.join(__dirname, 'electron')).filter((f) => f.endsWith('.js')).sort(), ['coquille.js', 'installer-electron.js', 'main.js', 'politique.js', 'preload-cockpit.js', 'serveur-local.js']);
  for (const nom of ['main.js', 'coquille.js', 'serveur-local.js', 'politique.js', 'installer-electron.js']) {
    const texte = fs.readFileSync(path.join(__dirname, 'electron', nom), 'utf8');
    assert.doesNotMatch(texte, /shell:\s*true|(?<![\w.])exec(Sync)?\(|spawnSync\(|\bfork\(|nodeIntegration:\s*true|contextIsolation:\s*false|sandbox:\s*false|webSecurity:\s*false|allowRunningInsecureContent:\s*true/, nom);
    const appels = texte.match(/\b(spawn|execFile)\((?:[^;]|;(?!\s*\n))*?windowsHide:\s*true/g) || [];
    assert.equal(appels.length, (texte.match(/\b(spawn|execFile)\(/g) || []).length, `${nom} : chaque spawn/execFile caché`);
  }
  const main = fs.readFileSync(path.join(__dirname, 'electron', 'main.js'), 'utf8');
  assert.match(main, /requestSingleInstanceLock\(\)/);
  assert.match(main, /app\.setPath\('userData', dossierDonnees\(\)\)/);
  assert.match(main, /path\.join\(noyau\.DOSSIER_DONNEES, 'electron'\)/, 'profil Chromium dans le dossier de données de l\'application');
  assert.match(main, /before-quit/);
  assert.match(main, /fenetre\.on\('close'/);
  // Aucune adresse Google ni autre écrite en dur dans la coquille : l'adresse de l'orchestrateur Web vient de config.json (Paramètres).
  const sansCommentaires = (t) => t.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
  for (const nom of ['main.js', 'coquille.js']) assert.doesNotMatch(sansCommentaires(fs.readFileSync(path.join(__dirname, 'electron', nom), 'utf8')), /https?:\/\/(?!127\.0\.0\.1)/, nom);
  // (07/12) Plus de vue Gemini intégrée : ni vue embarquée, ni partition Gemini. Le seul pont avec la page est celui des
  // boutons de la fenêtre (coquille.js et preload-cockpit.js) ; main.js et le serveur n'en ont aucun.
  for (const nom of ['main.js', 'coquille.js', 'politique.js', 'serveur-local.js']) {
    const code = sansCommentaires(fs.readFileSync(path.join(__dirname, 'electron', nom), 'utf8'));
    assert.doesNotMatch(code, /WebContentsView|BrowserView|webviewTag:\s*true|persist:gemini|'gemini:|adresseGemini|urlGemini/, nom);
    if (nom !== 'coquille.js') assert.doesNotMatch(code, /ipcMain|ipcRenderer|contextBridge/, nom);
  }
  assert.doesNotMatch(sansCommentaires(fs.readFileSync(path.join(__dirname, 'electron', 'main.js'), 'utf8')), /preload/);
  // Messages de la fenêtre : de la page de cette fenêtre seulement, bords en liste fermée.
  const code = sansCommentaires(fs.readFileSync(path.join(__dirname, 'electron', 'coquille.js'), 'utf8'));
  assert.match(code, /e\.sender === wc/);
  assert.match(code, /BORDS = \/\^\(n\|s\|e\|w\|ne\|nw\|se\|sw\)\$\//);
  // Le dossier de données de l'application n'est jamais dans le dépôt.
  const ignore = spawnSync('git', ['check-ignore', '-q', path.join(__dirname, 'Kaona Orchestrateur.lnk')], { cwd: __dirname, windowsHide: true });
  assert.equal(ignore.status, 0, 'le raccourci reste hors de git');
  // Le script macOS reste en LF (bash refuse les CRLF), forcé par .gitattributes.
  const attributs = fs.readFileSync(path.join(__dirname, '.gitattributes'), 'utf8');
  assert.match(attributs, /\*\.sh text eol=lf/);
  const mac = fs.readFileSync(path.join(__dirname, 'creer-app-macos.sh'), 'utf8');
  assert.match(mac, /^#!\/bin\/bash/);
  assert.match(mac, /chmod \+x .*spawn-helper/);
  assert.match(mac, /CFBundleIdentifier/);
  assert.doesNotMatch(mac, /sudo|curl|https?:\/\//);
});

// ---------------------------------------------------------------------------
// Essai réel dans Electron

test('Electron : essai réel (isolation, une seule page sans pont, session limitée au serveur, fermeture confirmée, aucun processus restant)', { skip: SANS_ELECTRON || SANS_MOTEUR, timeout: 150000 }, async () => {
  // Profil Chromium d'essai : un dossier court et réutilisé (KAONA_ORCHESTRATOR_PROFILS_ESSAI s'il est posé, sinon dans
  // le dossier temporaire), effacé à la fin ; jamais le dossier de données de l'application.
  const racineProfils = process.env.KAONA_ORCHESTRATOR_PROFILS_ESSAI || path.join(os.tmpdir(), 'chrome-profiles');
  const donnees = path.join(racineProfils, 'kaona-bureau-essai');
  const essai = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-bureau-'));
  fs.mkdirSync(donnees, { recursive: true });
  try {
    const sortie = await new Promise((ok, ko) => {
      const e = spawn(ELECTRON, [path.join(__dirname, 'fixtures', 'essai-bureau.js'), donnees, essai], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, env: politique.envServeur() });
      let t = '';
      e.stdout.setEncoding('utf8');
      e.stdout.on('data', (m) => { t += m; });
      e.stderr.resume();
      const minuterie = setTimeout(() => { e.kill(); ko(new Error('Electron : délai dépassé')); }, 140000);
      e.on('exit', () => { clearTimeout(minuterie); ok(t); });
      e.on('error', ko);
    });
    const ligne = sortie.split(/\r?\n/).find((l) => l.startsWith('RESULTAT '));
    assert.ok(ligne, `résultat absent : ${sortie.slice(-500)}`);
    const r = JSON.parse(ligne.slice('RESULTAT '.length));
    assert.equal(r.erreur, undefined, r.erreur);
    // (08/12, audit P1-1) Jeton reçu par la coquille, absent de la page, des cookies et de /sante ; la page joint l'API
    // et le WebSocket (en-tête posé par la session, un faux jeton de la page remplacé) ; sans la coquille, 403.
    assert.equal(r.jetonRecu, true);
    assert.equal(r.jetonDansPage, false);
    assert.equal(r.cookiesPage, '');
    assert.equal(r.apiPage, 200);
    assert.equal(r.apiFauxJeton, 200);
    assert.equal(r.wsPage, 'ouvert');
    assert.equal(r.jetonDansSante, false);
    assert.equal(r.pageDirecte, false);
    assert.equal(r.apiSansCoquille, 403);
    // Page du cockpit : rien de Node ; sandbox et isolation effectives, seul pont : kaonaFenetre.
    assert.equal(r.cockpit, 'undefined/undefined/undefined/undefined');
    assert.equal(r.pont, 'agrandir,estAgrandie,fermer,plateforme,raccourcisGlobaux,redimDebut,redimFin,redimMouvement,reduire,surAgrandie,surRaccourci');
    assert.equal(r.prefsCockpit.contextIsolation, true);
    assert.equal(r.prefsCockpit.sandbox, true);
    assert.equal(r.prefsCockpit.nodeIntegration, false);
    assert.equal(r.prefsCockpit.nodeIntegrationInSubFrames, false);
    assert.equal(r.prefsCockpit.webSecurity, true);
    // La page s'initialise sans erreur ; « Ouvrir Gemini Web ↗ » est là, le panneau Gemini n'existe plus.
    assert.deepEqual(r.erreursChargement, []);
    assert.equal(r.boutonGemini, 'Ouvrir Gemini Web');
    assert.equal(r.panneauGemini, false);
    // (09/12) Le code QR d'appairage (SVG en data:) s'affiche dans la fenêtre Electron.
    assert.ok(Number(r.qrMobile) > 0, `code QR : ${r.qrMobile}`);
    // Une seule page dans l'application (celle du serveur) ; window.open refusé.
    assert.equal(r.fenetreOuverte, 'null');
    assert.deepEqual(r.pages.map((u) => new URL(u).origin), [r.origine]);
    // Session du cockpit : son serveur, ni localhost, ni [::1], ni un site extérieur.
    assert.equal(r.fetchLocal, 'ouvert 200');
    for (const k of ['fetchLocalhost', 'fetchIpv6', 'fetchExterne']) assert.equal(r[k], 'bloque', k);
    // Navigations (hors CSP) : refusées par le filtre de la session.
    assert.match(r.navigationLocalhost, /^bloquee ERR_BLOCKED_BY_CLIENT/);
    assert.match(r.navigationIpv6, /^bloquee ERR_BLOCKED_BY_CLIENT/);
    // Fermeture : un terminal actif, question posée deux fois (refusée, puis acceptée), arrêt propre, rien ne reste.
    assert.equal(r.lancement, 200);
    assert.equal(r.etatAvant, 1);
    assert.deepEqual(r.annulee, { ferme: false, terminaux: 1 });
    assert.equal(r.vivantApresAnnulation, true);
    assert.deepEqual(r.fermee, { ferme: true, terminaux: 1, force: false });
    assert.deepEqual(r.questions, [1, 1]);
    assert.deepEqual(r.restants, []);
    // (08/12) Fenêtre sans cadre : la barre du haut fait 48 px, se glisse, et laisse la place des boutons de la fenêtre ; un seul
    // cadre défile, sous elle.
    assert.equal(r.titreFenetre, 'Kaona Orchestrateur');
    assert.equal(r.barre.hauteur, 48);
    assert.equal(r.barre.glisser, 'drag');
    assert.equal(r.barre.defile, 'hidden/auto');
    assert.equal(r.barre.boutons, 3, `boutons de la fenêtre dessinés par la page : ${JSON.stringify(r.barre)}`);
    assert.ok(r.barre.droite >= r.barre.largeur - r.barre.boutonsGauche, `place des boutons réservée : ${JSON.stringify(r.barre)}`);
    // Bascule FR / EN : page, onglets et fenêtre en anglais, rien de manquant ; titre pirate refusé ; langue relue au
    // rechargement (serveur), puis retour au français.
    assert.deepEqual(r.anglais.manquants, []);
    assert.equal(r.anglais.lang, 'en');
    assert.equal(r.anglais.titre, 'Kaona Orchestrator');
    assert.equal(r.anglais.onglet, 'Home');
    assert.equal(r.anglais.tout, 'Launch all');
    assert.equal(r.titreFenetreEn, 'Kaona Orchestrator');
    assert.equal(r.langueFenetre, 'en');
    assert.equal(r.preferenceEcrite, 'en');
    assert.equal(r.titrePirate, 'Kaona Orchestrator');
    assert.equal(r.recharge.lang, 'en');
    assert.equal(r.recharge.onglet, 'Home');
    assert.equal(r.recharge.attente, false);
    assert.deepEqual(r.recharge.manquants, []);
    assert.equal(r.francais.lang, 'fr');
    assert.equal(r.francais.onglet, 'Accueil');
    assert.equal(r.francais.tout, 'Tout lancer');
    assert.equal(r.titreFenetreFr, 'Kaona Orchestrateur');
    assert.deepEqual(r.languesVues, ['en', 'fr']);
    assert.deepEqual(r.erreursLangue, []);
    // Une donnée égale à une traduction (l'effort « medium » d'une carte) n'est jamais reprise pour sa clé française.
    assert.deepEqual(r.effortsAvant, ['low', 'medium', 'high', 'max']);
    assert.deepEqual(r.effortsApres, r.effortsAvant);
    // En anglais, session vivante, carte, panneau Claude et formulaire d'ordre ouverts, chaque onglet vu : aucun texte
    // d'interface d'allure française. Le même relevé sur la page en français en trouve (témoin).
    assert.ok(r.temoinFrancais > 50, `témoin : ${r.temoinFrancais} textes français relevés`);
    assert.equal(r.sessionsVues, 1);
    assert.deepEqual(r.francaisRestant, []);
    assert.deepEqual(r.manquantsFin, []);
    // Paramètres ouverts dans la vraie fenêtre : le dépôt d'essai, le compte par défaut et sa commande de connexion (copiée
    // au clic, jamais exécutée), pas d'accueil de premier lancement (un dépôt est configuré).
    assert.equal(r.parametres.ouvert, true);
    assert.equal(r.parametres.depots, 1, JSON.stringify(r.parametres));
    assert.equal(r.parametres.comptes, 1, JSON.stringify(r.parametres));
    assert.match(r.parametres.connexion, /CLAUDE_CONFIG_DIR/);
    assert.match(r.parametres.connexion, /claude/);
    assert.equal(r.parametres.accueil, true);
  } finally {
    fs.rmSync(essai, { recursive: true, force: true });
    fs.rmSync(donnees, { recursive: true, force: true });
  }
});

// Dernier test du fichier (node --test garde l'ordre) : rien n'a touché le vrai dossier de données de ce poste.
test('tests hermétiques : le vrai dossier de données de ce poste n\'est jamais créé ni modifié par ces tests', () => {
  assert.ok(noyau.DOSSIER_DONNEES.startsWith(DONNEES_ESSAI));
  assert.equal(fs.existsSync(VRAI_DOSSIER_DONNEES), VRAI_DOSSIER_EXISTAIT);
});
