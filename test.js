'use strict';
// Tests de Kaolu Orchestrator : `node --test test.js`. Rien n'est lancé pour de vrai : les terminaux intégrés font
// tourner un faux relais (écrit dans un dossier temporaire) dans un vrai pseudo-terminal (ConPTY ou PTY Unix). Sans
// node-pty ni ws (npm install pas fait), les tests qui en ont besoin sont sautés et le disent ; les autres passent.
// Tests hermétiques : le dossier de données de l'application (config.json, tâches, ordres, captures) est un dossier
// temporaire, posé AVANT de charger noyau.js ; les douze dépôts d'essai sont de vrais dossiers Git vides, créés ici.
// Rien ne touche le vrai dossier de données de ce poste.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RACINE_ESSAI = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaona-orch-essai-')));
process.on('exit', () => fs.rmSync(RACINE_ESSAI, { recursive: true, force: true }));
process.env.KAONA_ORCHESTRATOR_DATA_DIR = path.join(RACINE_ESSAI, 'donnees');
const DOSSIER_DEPOTS = path.join(RACINE_ESSAI, 'depots');

const PROFILS_ATTENDUS = [
  'app-web', 'api', 'mobile', 'docs', 'outils', 'site',
  'bureau', 'capture', 'lens', 'portfolio', 'boutique', 'boutique-app',
];
const LABELS = {
  'app-web': 'Application web', api: 'api', mobile: 'Mobile', docs: 'Docs', outils: 'Outils', site: 'Site', bureau: 'Bureau',
  capture: 'Capture', lens: 'Lens', portfolio: 'Portfolio', boutique: 'Boutique', 'boutique-app': 'Boutique App',
};
const dossierDepot = (id) => path.join(DOSSIER_DEPOTS, id);
// Douze dépôts Git vides (git init : chantiers.js y lit un vrai `git status`).
for (const id of PROFILS_ATTENDUS) {
  fs.mkdirSync(dossierDepot(id), { recursive: true });
  const r = spawnSync('git', ['init', '-q', dossierDepot(id)], { windowsHide: true });
  if (r.status !== 0) fs.mkdirSync(path.join(dossierDepot(id), '.git'), { recursive: true });
}
const CONFIG_ESSAI = {
  version: 1,
  langue: 'fr',
  depots: PROFILS_ATTENDUS.map((id) => ({
    id, label: LABELS[id], dossier: dossierDepot(id), worktree: false,
    modele: ['portfolio', 'boutique'].includes(id) ? 'sonnet' : 'opus', effort: ['portfolio', 'boutique'].includes(id) ? 'medium' : 'high',
  })),
  comptes: [
    { id: 'principal', label: 'Principal — exécution', dossierConfig: null },
    { id: 'second', label: 'Second — audits & secours', dossierConfig: '.claude-second' },
  ],
  compteDefaut: 'principal',
};
fs.mkdirSync(process.env.KAONA_ORCHESTRATOR_DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'config.json'), `${JSON.stringify(CONFIG_ESSAI, null, 2)}\n`);

const noyau = require('./noyau');
const serveurCockpit = require('./serveur');
assert.equal(noyau.DOSSIER_DONNEES, process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'dossier de données d\'essai');

// Chaque serveur d'essai lit ses sessions en cours dans un dossier vide : une vraie session Claude Code lancée par le
// cockpit (son marqueur) ne doit pas changer le résultat des tests.
const DOSSIER_ACTIFS_ESSAI = noyau.DOSSIER_TACHES;
// Les ordres perso et les images des consignes aussi : un fichier ou un dossier par serveur d'essai.
let ordresEssai = 0;
const demarrer = (options = {}) => serveurCockpit.demarrer({
  dossierActifs: DOSSIER_ACTIFS_ESSAI,
  fichierOrdresLocaux: path.join(RACINE_ESSAI, `ordres-${++ordresEssai}.json`),
  dossierCaptures: path.join(RACINE_ESSAI, `captures-${ordresEssai}`),
  ...options,
});

const PROMPT_PIEGE = '-x « a "b" ; & | %PATH% ^ !x! `$(calc)` »\nligne 2\t漢字 \\"fin\\';

// (09/12) Tests sur le Mac : la console externe n'existe que sous Windows (noyau.trouverTerminal répond 501 ailleurs).
// Sur le Mac, un lancement passe par le terminal intégré (/api/terminal/lancer, /api/terminal/lancer-tout), qui ajoute
// `--session-id <uuid>` aux arguments ; sous Windows, les tests gardent la console externe et toutes leurs assertions.
const ESTWIN = process.platform === 'win32';
const cheminLancer = (tout = false) => {
  if (ESTWIN) return tout ? '/api/lancer-tout' : '/api/lancer';
  return tout ? '/api/terminal/lancer-tout' : '/api/terminal/lancer';
};
// Arguments attendus d'un lancement : sur le Mac, `--session-id <uuid>` (vérifié) après --name, comme le fait noyau.construireArgs.
function argsLances(args, attendus) {
  if (ESTWIN) return assert.deepEqual(args, attendus);
  const i = attendus.indexOf('--name') + 2;
  assert.equal(args[i], '--session-id');
  assert.match(args[i + 1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  return assert.deepEqual(args, [...attendus.slice(0, i), '--session-id', args[i + 1], ...attendus.slice(i)]);
}

function profilType(modif = {}) {
  return { id: 'essai', label: 'Essai', dossier: dossierDepot('app-web'), worktree: false, modele: 'opus', effort: 'high', ...modif };
}

test('config.json : les 12 dépôts d\'essai, tous valides', () => {
  const profils = noyau.chargerProfils();
  assert.deepEqual(profils.map((p) => p.id), PROFILS_ATTENDUS);
  for (const p of profils) assert.equal(p.worktree, false);
});

test('dépôts : clé inconnue, modèle, effort et dossiers hors règle refusés', () => {
  const modeles = noyau.MODELES_STANDARD;
  const v = (p) => () => noyau.validerProfil(p, modeles);
  const d = (p) => () => noyau.verifierDossier(p.dossier, p.id);
  assert.doesNotThrow(v(profilType()));
  assert.doesNotThrow(d(profilType()));
  assert.throws(v({ ...profilType(), commande: 'x' }), /clés attendues/);
  assert.throws(v(profilType({ modele: 'gpt' })), /modèle hors liste/);
  assert.throws(v(profilType({ effort: 'extreme' })), /effort hors liste/);
  assert.throws(v(profilType({ dossier: 'relatif\\x' })), /absolu/);
  assert.throws(v(profilType({ dossier: '\\\\serveur\\partage' })), /absolu|réseau|normalisé/);
  assert.throws(v(profilType({ dossier: `${dossierDepot('app-web')}${path.sep}..${path.sep}api` })), /normalisé/);
  assert.throws(v(profilType({ dossier: `${dossierDepot('app-web')}%USERPROFILE%` })), /caractère interdit/);
  assert.throws(d(profilType({ dossier: path.join(DOSSIER_DEPOTS, 'nexiste-pas-du-tout') })), /introuvable/);
  assert.throws(d(profilType({ dossier: RACINE_ESSAI })), /\.git/);
  assert.throws(v(profilType({ label: 'a;b' })), /nom invalide/);
  assert.throws(v(profilType({ worktree: 'non' })), /worktree/);
  assert.throws(() => noyau.validerProfils([profilType(), profilType()], modeles), /en double/);
  assert.throws(() => noyau.trouverProfil(noyau.chargerProfils(), '..\\api'), /profil inconnu/);
});

test('arguments : flags fixes, prompt en dernier après --', () => {
  const args = noyau.construireArgs(profilType(), PROMPT_PIEGE);
  assert.deepEqual(args, ['--model', 'opus', '--effort', 'high', '--name', 'Essai (lanceur)', '--', PROMPT_PIEGE]);
  for (const a of args.slice(0, -2)) assert.ok(!noyau.FLAGS_INTERDITS.includes(a), a);
});

test('arguments : worktree collé à son nom, le prompt reste un argument à part', () => {
  const quand = new Date(2026, 11, 4, 9, 5, 7);
  const args = noyau.construireArgs(profilType({ worktree: true }), '-w ne pas avaler', quand);
  assert.ok(args.includes('--worktree=lanceur-essai-20261204-090507'));
  assert.ok(!args.includes('--worktree') && !args.includes('-w'));
  assert.deepEqual(args.slice(-2), ['--', '-w ne pas avaler']);
});

test('prompt : vide, caractère nul et longueur refusés', () => {
  assert.throws(() => noyau.construireArgs(profilType(), '   '), /vide/);
  assert.throws(() => noyau.construireArgs(profilType(), 'a\u0000b'), /nul/);
  assert.throws(() => noyau.construireArgs(profilType(), 'x'.repeat(noyau.PROMPT_MAX + 1)), /trop long/);
  // Au pire, chaque guillemet double la longueur sur la ligne de commande.
  assert.throws(() => noyau.construireArgs(profilType(), '"'.repeat(20000)), /ligne de commande/);
});

test('arguments : transmis octet pour octet sans shell', () => {
  const dump = path.join(os.tmpdir(), `lanceur-dump-${process.pid}.js`);
  fs.writeFileSync(dump, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  try {
    const args = noyau.construireArgs(profilType({ worktree: true }), PROMPT_PIEGE);
    const r = spawnSync(process.execPath, [dump, ...args], { shell: false, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(r.stdout), args);
  } finally {
    fs.unlinkSync(dump);
  }
});

test('terminal : seulement des chemins fixes, jamais le prompt', () => {
  const tache = path.join(noyau.DOSSIER_TACHES, `tache-${'a'.repeat(32)}.json`);
  const conhost = noyau.argsTerminal({ type: 'conhost', exe: 'conhost.exe' }, profilType(), tache);
  assert.deepEqual(conhost, [process.execPath, noyau.RELAIS, tache]);
  const wt = noyau.argsTerminal({ type: 'wt', exe: 'wt.exe' }, profilType(), tache);
  assert.deepEqual(wt.slice(-3), [process.execPath, noyau.RELAIS, tache]);
  assert.throws(() => noyau.argsTerminal({ type: 'conhost' }, profilType(), 'C:\\%TEMP%\\x'), /refusé/);
});

test('tâche : lue une seule fois, chemin et âge vérifiés', () => {
  const quand = new Date();
  const chemin = noyau.ecrireTache('api', 'second', PROMPT_PIEGE, quand.getTime());
  const t = noyau.lireTache(chemin);
  assert.equal(t.prompt, PROMPT_PIEGE);
  assert.equal(t.compte, 'second');
  // Le relais refait les mêmes arguments que ceux renvoyés au clic, nom du worktree compris.
  const p = profilType({ worktree: true });
  assert.deepEqual(noyau.construireArgs(p, t.prompt, new Date(t.cree)), noyau.construireArgs(p, PROMPT_PIEGE, quand));
  assert.equal(fs.existsSync(chemin), false);
  assert.throws(() => noyau.lireTache(chemin), /ENOENT/);
  assert.throws(() => noyau.lireTache(path.join(os.tmpdir(), 'autre.json')), /chemin refusé/);
  assert.throws(() => noyau.lireTache(path.join(noyau.DOSSIER_TACHES, '..', 'x.json')), /chemin refusé/);
  const vieille = path.join(noyau.DOSSIER_TACHES, `tache-${'b'.repeat(32)}.json`);
  fs.writeFileSync(vieille, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now() - 10 * 60 * 1000, reglages: {} }));
  assert.throws(() => noyau.lireTache(vieille), /périmée/);
  assert.equal(fs.existsSync(vieille), false);
  // Une tâche sans compte (ancien format) est refusée : le relais ne devine pas le compte.
  const ancienne = path.join(noyau.DOSSIER_TACHES, `tache-${'c'.repeat(32)}.json`);
  fs.writeFileSync(ancienne, JSON.stringify({ v: 1, profil: 'api', prompt: 'x', cree: Date.now() }));
  assert.throws(() => noyau.lireTache(ancienne), /clés attendues/);
  assert.equal(fs.existsSync(ancienne), false);
  // L'ancien format v2 (sans réglages) est refusé aussi : le relais ne devine pas les réglages de la carte.
  const v2 = path.join(noyau.DOSSIER_TACHES, `tache-${'d'.repeat(32)}.json`);
  fs.writeFileSync(v2, JSON.stringify({ v: 2, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now() }));
  assert.throws(() => noyau.lireTache(v2), /clés attendues/);
});

const PROFILS_ESSAI = PROFILS_ATTENDUS.map((id) => ({ id, label: id }));

test('import : tableau extrait d\'une réponse avec texte et bloc ```json autour', () => {
  const reponse = [
    'Voici les chantiers proposés [2 au total] :',
    '',
    '```json',
    '[',
    '  {"profil": "api", "prompt": "Corrige [la route] /v2 ; ajoute un test } ] \\" piège"},',
    '  {"profil": "mobile", "prompt": "Ligne 1\\nLigne 2"}',
    ']',
    '```',
    '',
    'Dis-moi si tu veux [autre chose].',
  ].join('\r\n');
  assert.deepEqual(noyau.extraireLot(reponse, PROFILS_ESSAI), [
    { profil: 'api', compte: 'principal', prompt: 'Corrige [la route] /v2 ; ajoute un test } ] " piège' },
    { profil: 'mobile', compte: 'principal', prompt: 'Ligne 1\nLigne 2' },
  ]);
  // Sans bloc de code, collé au texte, avec un BOM ; un même tableau répété ne compte qu'une fois.
  const lot = '[{"profil":"boutique","prompt":"x"}]';
  assert.deepEqual(noyau.extraireLot(`\uFEFFRéponse :${lot} fin. Rappel : ${lot}`, PROFILS_ESSAI), [{ profil: 'boutique', compte: 'principal', prompt: 'x' }]);
});

test('import : profil inconnu, clé en trop, ambiguïté et texte sans lot refusés', () => {
  const ext = (t) => () => noyau.extraireLot(t, PROFILS_ESSAI);
  assert.throws(
    ext('Bien sûr !\n```json\n[{"profil":"api","prompt":"a"},{"profil":"kaona-serveur","prompt":"b"}]\n```'),
    (e) => e instanceof noyau.ErreurLanceur && /profil inconnu, lot refusé en entier : entrée 2 « kaona-serveur »/.test(e.message) &&
      e.message.includes('Profils valides : app-web, api'),
  );
  assert.throws(ext('[{"profil":"..\\\\api","prompt":"a"}]'), /profil inconnu/);
  assert.throws(ext('[{"profil":"api","prompt":"a","args":["--dangerously-skip-permissions"]}]'), /clés attendues/);
  assert.throws(ext('[{"profil":"api","prompt":"a"}] puis [{"profil":"boutique","prompt":"b"}]'), /2 tableaux JSON différents/);
  assert.throws(ext('Aucun chantier aujourd\'hui. [voir plus tard]'), /aucun tableau JSON/);
  assert.throws(ext('[{"profil":"api","prompt":"a",}]'), /aucun tableau JSON/);
  assert.throws(ext('   '), /vide/);
  assert.throws(ext('[{"profil":"api","prompt":"   "}]'), /entrée 1 : prompt vide/);
  assert.throws(ext(JSON.stringify(Array.from({ length: noyau.LOT_MAX + 1 }, () => ({ profil: 'boutique', prompt: 'x' })))), /lot trop long/);
  assert.throws(ext('x'.repeat(noyau.IMPORT_MAX + 1)), /trop long/);
  // Beaucoup de crochets ouverts : la recherche s'arrête vite, sans rien trouver.
  const debut = Date.now();
  assert.throws(ext('['.repeat(150000)), /aucun tableau JSON/);
  assert.throws(ext(`${'['.repeat(60000)}x${']'.repeat(60000)}`), /aucun tableau JSON/);
  assert.throws(ext(`${'[x'.repeat(50000)}${']'.repeat(50000)}`), /aucun tableau JSON/);
  assert.ok(Date.now() - debut < 2000);
  // Beaucoup de crochets ordinaires avant le bloc ne l'empêchent pas d'être trouvé.
  const bavard = `${'Voir [ce point]. '.repeat(500)}
\`\`\`json
[{"profil":"lens","prompt":"ok"}]
\`\`\``;
  assert.deepEqual(noyau.extraireLot(bavard, PROFILS_ESSAI), [{ profil: 'lens', compte: 'principal', prompt: 'ok' }]);
});

const ETAT_PIEGE = [
  '# Tableau d\'état',
  '> Dernière mise à jour : 04/12, orchestrateur Web',
  '',
  '## Les applis',
  '| Logiciel | Dépôt | Prochaine étape |',
  '| :--- | :--- | :--- |',
  '| **Appli Photo** | `C:\\Projets\\lens` | TestFlight 1.0.3, rien soumis |',
  '| **Appli Cadre** | `C:\\Projets\\site` | P1-1 à P1-5 de l\'audit du 02/12 |',
  '| **Appli Roue** | `x` | corriger le P0 |',
  'Ligne propre : la vitrine affiche la 2.6.1.',
  'Le jeton de publication est dans le coffre.',
  'Token GitHub renouvelé.',
  'La clé de signature reste sur le Mac.',
  'Copier le fichier .env avant le build.',
  'Transcription de la réunion jointe.',
  'Empreinte 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.',
  'Valeur aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5b collée ici.',
  'Le serveur répond sur 10.0.0.20.',
  '',
  '## Audit de sécurité du 02/12',
  'Rien de grave en apparence.',
  '### Détail',
  'Une ligne anodine qui reste masquée avec sa section.',
  '',
  '## Mot de passe et secrets',
  'Une autre ligne anodine.',
  '',
  '## Prochaines étapes',
  'Publier Appli Photo 1.0.3 sur l\'App Store.',
].join('\r\n');

test('contexte propre : audits, P0/P1/P2, jetons, clés, .env et transcriptions écartés', () => {
  const { texte, masquees } = noyau.expurgerEtat(ETAT_PIEGE);
  assert.equal(texte, [
    '# Tableau d\'état',
    '> Dernière mise à jour : 04/12, orchestrateur Web',
    '',
    '## Les applis',
    '- **Appli Photo** · `C:\\Projets\\lens` · TestFlight 1.0.3, rien soumis',
    '- **Appli Cadre** · (détails masqués)',
    '- **Appli Roue** · (détails masqués)',
    'Ligne propre : la vitrine affiche la 2.6.1.',
    '',
    '## Prochaines étapes',
    'Publier Appli Photo 1.0.3 sur l\'App Store.',
  ].join('\n'));
  assert.equal(masquees, 16);
  for (const mot of [/audit/i, /P[0-3]\b/, /jeton/i, /token/i, /clé/i, /\.env/, /transcri/i, /secret/i, /9f86d081/, /aB3dE5/, /10\.0\.0\.20/, /anodine/, /grave/]) {
    assert.doesNotMatch(texte, mot);
  }
});

// Le résumé du document de coordination seul, sans l'en-tête fixe (qui nomme ce qu'il écarte).
function partieEtat(texte) {
  return texte.slice(texte.indexOf('DOCUMENT DE COORDINATION ('), texte.indexOf('RÈGLES DE RÉPONSE')).replace(/^.*\n/, '');
}

test('contexte propre : prompt Gemini avec les 12 ids exacts, sans dossiers ni modèles', () => {
  const profils = noyau.chargerProfils();
  const c = noyau.construireContexte(profils, ETAT_PIEGE);
  for (const id of PROFILS_ATTENDUS) assert.ok(c.texte.includes(`\n- ${id} : `), id);
  assert.ok(!c.texte.includes(DOSSIER_DEPOTS), 'aucun dossier de dépôt');
  // La liste des profils ne dit rien de leur modèle ; seules les règles citent les valeurs permises des clés
  // facultatives "modele" et "effort" du lot (jamais xhigh, qui ne se choisit pas sur une carte).
  const listeProfils = c.texte.split('PROFILS VALIDES')[1].split('COMPTES CLAUDE CODE')[0];
  assert.doesNotMatch(listeProfils, /\b(opus|sonnet|haiku|xhigh|high|medium)\b/);
  assert.doesNotMatch(c.texte, /\bxhigh\b/);
  assert.doesNotMatch(partieEtat(c.texte), /audit|jeton|\.env|transcri|anodine/i);
  assert.ok(c.texte.includes('```json'));
  assert.ok(c.texte.includes('\n- principal : Principal — exécution (par défaut)\n'));
  assert.ok(c.texte.includes('\n- second : Second — audits & secours\n'));
  assert.doesNotMatch(c.texte, /claude-second|CLAUDE_CONFIG_DIR/);
  assert.ok(c.texte.includes('[{"profil": "<id d\'un profil valide>", "titre": "<titre court du chantier>", "prompt": "<consigne complète du chantier>"}]'));
  // La clé facultative « titre » est annoncée à Gemini, avec sa borne, et chaque prompt commence par « Objectif : ».
  assert.match(c.texte, /"titre" \(titre court affiché sur le terminal, une ligne, 80 caractères au plus\)/);
  assert.match(c.texte, /commence par « Objectif : <une phrase> »/);
  assert.equal(c.masquees, 16);
  assert.ok(c.etatTrouve);
  assert.match(noyau.construireContexte(profils, null).texte, /DOCUMENT DE COORDINATION : aucun\./);
  // Sans fichier choisi (module éteint), rien n'est lu.
  assert.equal(noyau.lireEtat(null), null);
  // En anglais : mêmes listes fermées, consignes traduites, clés JSON gardées en français.
  const en = noyau.construireContexte(profils, ETAT_PIEGE, noyau.chargerComptes(), { langue: 'en' }).texte;
  assert.match(en, /VALID PROFILES/);
  assert.match(en, /"modele" \(opus, sonnet, haiku\)/);
  for (const id of PROFILS_ATTENDUS) assert.ok(en.includes(`\n- ${id} : `), id);
});

function requete(port, { methode = 'GET', chemin = '/', entetes = {}, corps } = {}) {
  return new Promise((ok, ko) => {
    const headers = Object.fromEntries(Object.entries(entetes).filter(([, v]) => v !== undefined));
    const req = http.request({ host: '127.0.0.1', port, method: methode, path: chemin, headers }, (res) => {
      let texte = '';
      res.setEncoding('utf8');
      res.on('data', (m) => { texte += m; });
      res.on('end', () => ok({ statut: res.statusCode, entetes: res.headers, texte }));
    });
    req.on('error', ko);
    if (corps !== undefined) req.write(corps);
    req.end();
  });
}

test('serveur : 127.0.0.1 seulement, jeton, Host, Origin et liste fermée', async () => {
  const { serveur, port, origine, jeton } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    assert.equal(serveur.address().address, '127.0.0.1');
    const hote = `127.0.0.1:${port}`;
    const bons = { Host: hote, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
    const poster = (corps, entetes = bons, chemin = cheminLancer()) =>
      requete(port, { methode: 'POST', chemin, entetes, corps: typeof corps === 'string' ? corps : JSON.stringify(corps) });

    let r = await requete(port, { entetes: { Host: `localhost:${port}` } });
    assert.equal(r.statut, 421);
    r = await requete(port, { entetes: { Host: `evil.example:${port}` } });
    assert.equal(r.statut, 421);

    r = await requete(port, { entetes: { Host: hote } });
    assert.equal(r.statut, 200);
    // (08/12, audit P1-1) Le jeton n'est plus jamais écrit dans la page.
    assert.ok(!r.texte.includes(jeton));
    assert.doesNotMatch(r.texte, /lanceur-jeton|__JETON__/);
    assert.equal(r.entetes['set-cookie'], undefined, 'aucun cookie sans secret d\'ouverture');
    assert.match(r.entetes['content-security-policy'], /default-src 'none'/);
    assert.equal(r.entetes['access-control-allow-origin'], undefined);

    r = await requete(port, { chemin: '/api/profils', entetes: { Host: hote } });
    assert.equal(r.statut, 403);
    r = await requete(port, { chemin: '/api/profils', entetes: { Host: hote, 'X-Lanceur-Jeton': 'x'.repeat(64) } });
    assert.equal(r.statut, 403);
    r = await requete(port, { chemin: '/api/profils', entetes: { Host: hote, 'X-Lanceur-Jeton': jeton } });
    assert.equal(r.statut, 200);
    assert.deepEqual(JSON.parse(r.texte).profils.map((p) => p.id), PROFILS_ATTENDUS);
    assert.deepEqual(JSON.parse(r.texte).comptes.map((c) => c.id), ['principal', 'second']);
    assert.equal(JSON.parse(r.texte).compteDefaut, 'principal');

    r = await requete(port, { chemin: '/../profils.json', entetes: { Host: hote } });
    assert.equal(r.statut, 404);

    const bon = { profil: 'api', prompt: PROMPT_PIEGE };
    r = await poster(bon, { ...bons, Origin: undefined });
    assert.equal(r.statut, 403);
    r = await poster(bon, { ...bons, Origin: 'https://kaona.Portfolio' });
    assert.equal(r.statut, 403);
    r = await poster(bon, { ...bons, 'X-Lanceur-Jeton': undefined });
    assert.equal(r.statut, 403);
    r = await poster(bon, { ...bons, 'Content-Type': 'text/plain' });
    assert.equal(r.statut, 415);
    r = await poster({ profil: 'inconnu', prompt: 'x' });
    assert.equal(r.statut, 400);
    r = await poster({ profil: 'C:\\Projets\\api', prompt: 'x' });
    assert.equal(r.statut, 400);
    r = await poster({ ...bon, dossier: 'C:\\Windows' });
    assert.equal(r.statut, 400);
    r = await poster({ ...bon, modele: 'opus', args: ['--dangerously-skip-permissions'] });
    assert.equal(r.statut, 400);
    r = await poster('{pas du json');
    assert.equal(r.statut, 400);
    r = await poster(JSON.stringify({ profil: 'api', prompt: 'x'.repeat(300 * 1024) }));
    assert.equal(r.statut, 413);

    r = await poster(bon, bons, '/api/apercu');
    assert.equal(r.statut, 200);
    assert.deepEqual(JSON.parse(r.texte).args.slice(-2), ['--', PROMPT_PIEGE]);

    r = await poster(bon);
    assert.equal(r.statut, 200);
    const lance = JSON.parse(r.texte);
    assert.equal(lance.essai, true);
    assert.equal(lance.profil.dossier, dossierDepot('api'));
    argsLances(lance.args, ['--model', 'opus', '--effort', 'high', '--name', 'api (lanceur)', '--', PROMPT_PIEGE]);
    // Sans « compte » (anciens clients, anciens lots) : le compte par défaut, sans variable ajoutée.
    assert.equal(lance.compte.id, 'principal');
    assert.deepEqual(lance.env, {});
    assert.ok(!lance.args.some((a) => /dangerously|permission-mode/.test(a)));

    r = await poster(bon);
    assert.equal(r.statut, 409, 'double clic refusé');

    // Pont presse-papiers : contexte et extraction derrière le jeton et l'Origin, rien n'est lancé.
    r = await requete(port, { chemin: '/api/contexte', entetes: { Host: hote } });
    assert.equal(r.statut, 403);
    r = await requete(port, { chemin: '/api/contexte', entetes: { Host: hote, 'X-Lanceur-Jeton': jeton } });
    assert.equal(r.statut, 200);
    assert.ok(JSON.parse(r.texte).texte.includes('- api : api'));
    const reponseGemini = 'Voici :\n```json\n[{"profil":"docs","prompt":"Ajoute un test"}]\n```';
    r = await poster({ texte: reponseGemini }, bons, '/api/extraire');
    assert.equal(r.statut, 200);
    assert.deepEqual(JSON.parse(r.texte), { lot: [{ profil: 'docs', compte: 'principal', prompt: 'Ajoute un test' }] });
    r = await poster({ texte: '[{"profil":"inconnu","prompt":"x"}]' }, bons, '/api/extraire');
    assert.equal(r.statut, 400);
    assert.match(JSON.parse(r.texte).erreur, /profil inconnu/);
    r = await poster({ texte: reponseGemini }, { ...bons, Origin: 'https://kaona.Portfolio' }, '/api/extraire');
    assert.equal(r.statut, 403);
    r = await poster({ texte: reponseGemini }, { ...bons, 'X-Lanceur-Jeton': undefined }, '/api/extraire');
    assert.equal(r.statut, 403);
    r = await poster({ texte: reponseGemini, profil: 'api' }, bons, '/api/extraire');
    assert.equal(r.statut, 400);
  } finally {
    serveur.close();
  }
});

// ---------------------------------------------------------------------------
// Comptes Claude Code (config.json : un dossier de configuration par compte, jamais de clé API ni de mot de passe)

const MAISON_ESSAI = path.join(os.tmpdir(), `lanceur-maison-${process.pid}`);

function comptesType(modif = {}) {
  return {
    defaut: 'principal',
    comptes: [
      { id: 'principal', label: 'Principal — exécution', dossierConfig: null },
      { id: 'second', label: 'Second — audits & secours', dossierConfig: '.claude-second' },
    ],
    ...modif,
  };
}

test('comptes : principal (par défaut, ~/.claude) et second (.claude-second), lus dans config.json', () => {
  const comptes = noyau.chargerComptes();
  assert.equal(comptes.defaut, 'principal');
  assert.deepEqual(comptes.liste.map((c) => [c.id, c.label, c.dossierConfig]), [
    ['principal', 'Principal — exécution', null],
    ['second', 'Second — audits & secours', '.claude-second'],
  ]);
  assert.equal(noyau.dossierConfigCompte(comptes.liste[1]), path.join(os.homedir(), '.claude-second'));
  assert.equal(noyau.dossierConfigCompte(comptes.liste[0]), null);
  // Sans config.json : le seul compte par défaut (~/.claude), prêt tout de suite.
  const vide = noyau.validerConfig({ version: 1 });
  assert.deepEqual(vide.comptes.map((c) => c.dossierConfig), [null]);
  assert.equal(vide.compteDefaut, vide.comptes[0].id);
  assert.deepEqual(vide.depots, []);
});

test('comptes : clé en trop, dossier de config hors règle, doublon et défaut absent refusés', () => {
  const v = (d) => () => noyau.validerComptes(d);
  const avec = (modif) => comptesType({ comptes: [comptesType().comptes[0], { ...comptesType().comptes[1], ...modif }] });
  assert.doesNotThrow(v(comptesType()));
  assert.throws(v({ ...comptesType(), extra: 1 }), /clés attendues/);
  assert.throws(v(avec({ env: { PATH: 'x' } })), /clés attendues/);
  for (const dossier of ['..\\.claude-x', 'C:\\Users\\x\\.claude-x', '%USERPROFILE%\\.claude-x', '.claude', '.claude-X', '.claude-a/b', '.claude-a;b', '', 5]) {
    assert.throws(v(avec({ dossierConfig: dossier })), /dossierConfig/, String(dossier));
  }
  assert.throws(v(avec({ id: 'principal' })), /en double/);
  assert.throws(v(avec({ dossierConfig: null })), /déjà pris/);
  assert.throws(v(avec({ label: 'a;b' })), /nom invalide/);
  assert.throws(v(avec({ id: '../x' })), /id invalide/);
  assert.throws(v(comptesType({ defaut: 'inconnu' })), /par défaut/);
  assert.throws(v(comptesType({ comptes: [comptesType().comptes[1]], defaut: 'second' })), /compte par défaut \(~\/\.claude/);
  assert.throws(v(comptesType({ version: 2 })), /clés attendues/);
});

test('comptes : absent = par défaut, inconnu ou non textuel refusé', () => {
  const comptes = noyau.validerComptes(comptesType());
  assert.equal(noyau.trouverCompte(comptes, undefined).id, 'principal');
  assert.equal(noyau.trouverCompte(comptes, 'second').id, 'second');
  // Aucun alias : rien n'est deviné.
  assert.throws(() => noyau.trouverCompte(comptes, 'opus'), /compte inconnu : opus \(comptes valides : principal, second\)/);
  assert.throws(() => noyau.trouverCompte(comptes, 'Second'), /compte inconnu/);
  assert.throws(() => noyau.trouverCompte(comptes, 'constructor'), /compte inconnu/);
  assert.throws(() => noyau.trouverCompte(comptes, '..\\second'), /compte inconnu/);
  assert.throws(() => noyau.trouverCompte(comptes, null), /texte attendu/);
  assert.throws(() => noyau.trouverCompte(comptes, ['second']), /texte attendu/);
});

test('comptes : environnement de claude, CLAUDE_CONFIG_DIR pour le second compte seulement', () => {
  const comptes = noyau.validerComptes(comptesType());
  const [principal, second] = comptes.liste;
  const base = Object.freeze({ PATH: 'C:\\bin', USERPROFILE: MAISON_ESSAI, CLAUDE_CONFIG_DIR: 'C:\\autre', claude_config_dir: 'C:\\autre2' });
  const avantProcess = process.env.CLAUDE_CONFIG_DIR;

  const envA = noyau.construireEnv(principal, base, MAISON_ESSAI);
  assert.deepEqual(envA, { PATH: 'C:\\bin', USERPROFILE: MAISON_ESSAI });
  const envM = noyau.construireEnv(second, base, MAISON_ESSAI);
  assert.deepEqual(envM, { PATH: 'C:\\bin', USERPROFILE: MAISON_ESSAI, CLAUDE_CONFIG_DIR: path.join(MAISON_ESSAI, '.claude-second') });
  assert.notEqual(envM, base);
  assert.equal(base.CLAUDE_CONFIG_DIR, 'C:\\autre');
  assert.deepEqual(noyau.deltaEnv(principal, MAISON_ESSAI), {});
  assert.deepEqual(noyau.deltaEnv(second, MAISON_ESSAI), { CLAUDE_CONFIG_DIR: path.join(MAISON_ESSAI, '.claude-second') });

  // Le vrai process.env n'est jamais modifié, et la copie par défaut part bien de lui.
  const envProcess = noyau.construireEnv(second);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, avantProcess);
  assert.equal(envProcess.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude-second'));
  assert.equal(envProcess.PATH, process.env.PATH);
  // Aucun dossier créé par la seule construction de l'environnement.
  assert.equal(fs.existsSync(path.join(MAISON_ESSAI, '.claude-second')), false);
});

test('comptes : un processus lancé sans shell reçoit la bonne variable, et les mêmes arguments', () => {
  const comptes = noyau.validerComptes(comptesType());
  const dump = path.join(os.tmpdir(), `lanceur-env-${process.pid}.js`);
  fs.writeFileSync(dump, 'process.stdout.write(JSON.stringify({ dir: process.env.CLAUDE_CONFIG_DIR ?? null, args: process.argv.slice(2) }))');
  try {
    const args = noyau.construireArgs(profilType(), PROMPT_PIEGE);
    const base = { ...process.env, CLAUDE_CONFIG_DIR: 'C:\\herite' };
    const lancer = (compte) => JSON.parse(spawnSync(process.execPath, [dump, ...args], {
      shell: false, encoding: 'utf8', env: noyau.construireEnv(compte, base, MAISON_ESSAI),
    }).stdout);
    const a = lancer(comptes.liste[0]);
    const m = lancer(comptes.liste[1]);
    assert.equal(a.dir, null, 'principal : la config par défaut, rien d\'hérité');
    assert.equal(m.dir, path.join(MAISON_ESSAI, '.claude-second'));
    assert.deepEqual(a.args, args);
    assert.deepEqual(m.args, args);
  } finally {
    fs.unlinkSync(dump);
  }
});

test('comptes : le dossier de config est créé au lancement, une jonction vers ailleurs est refusée', () => {
  const comptes = noyau.validerComptes(comptesType());
  const [principal, second] = comptes.liste;
  fs.rmSync(MAISON_ESSAI, { recursive: true, force: true });
  fs.mkdirSync(MAISON_ESSAI);
  try {
    assert.equal(noyau.assurerDossierConfig(principal, MAISON_ESSAI), null);
    assert.deepEqual(fs.readdirSync(MAISON_ESSAI), []);
    const dossier = noyau.assurerDossierConfig(second, MAISON_ESSAI);
    assert.equal(dossier, path.join(MAISON_ESSAI, '.claude-second'));
    assert.ok(fs.statSync(dossier).isDirectory());
    assert.equal(noyau.assurerDossierConfig(second, MAISON_ESSAI), dossier, 'déjà là : rien ne change');

    const ailleurs = path.join(os.tmpdir(), `lanceur-ailleurs-${process.pid}`);
    fs.mkdirSync(ailleurs, { recursive: true });
    fs.rmSync(dossier, { recursive: true });
    fs.symlinkSync(ailleurs, dossier, 'junction');
    try {
      assert.throws(() => noyau.assurerDossierConfig(second, MAISON_ESSAI), /mène ailleurs/);
    } finally {
      fs.rmSync(dossier, { force: true, recursive: false });
      fs.rmSync(ailleurs, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(MAISON_ESSAI, { recursive: true, force: true });
  }
});

test('comptes : une maison derrière un lien (macOS : /var -> /private/var) est acceptée, un dossier de compte lié ailleurs reste refusé', () => {
  const [, second] = noyau.validerComptes(comptesType()).liste;
  // `liee` mène à `reelle` (jonction sous Windows, lien symbolique sur le Mac), comme /var/folders/… mène à
  // /private/var/folders/… : c'est la maison telle que le cockpit la voit.
  const base = path.join(os.tmpdir(), `lanceur-lien-${process.pid}`);
  const reelle = path.join(base, 'reelle');
  const liee = path.join(base, 'liee');
  const ailleurs = path.join(base, 'ailleurs');
  const dossierReel = path.join(reelle, '.claude-second');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(reelle, { recursive: true });
  fs.mkdirSync(ailleurs, { recursive: true });
  fs.symlinkSync(reelle, liee, 'junction');
  try {
    const dossier = noyau.assurerDossierConfig(second, liee);
    assert.equal(dossier, path.join(liee, '.claude-second'));
    assert.ok(fs.statSync(dossierReel).isDirectory(), 'créé dans le vrai dossier de la maison');
    assert.equal(noyau.assurerDossierConfig(second, liee), dossier, 'déjà là : accepté');
    // Le dossier du compte lui-même mène ailleurs : refusé, même derrière une maison liée.
    fs.rmSync(dossierReel, { recursive: true });
    fs.symlinkSync(ailleurs, dossierReel, 'junction');
    assert.throws(() => noyau.assurerDossierConfig(second, liee), /mène ailleurs/);
  } finally {
    // Les liens d'abord, sans jamais suivre leur cible.
    for (const lien of [dossierReel, liee]) {
      try { if (fs.lstatSync(lien).isSymbolicLink()) fs.unlinkSync(lien); } catch { /* déjà parti */ }
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('import : compte facultatif, compte inconnu refusé pour tout le lot', () => {
  const ext = (t) => () => noyau.extraireLot(t, PROFILS_ESSAI);
  assert.deepEqual(
    noyau.extraireLot('```json\n[{"profil":"api","compte":"second","prompt":"audit"},{"profil":"boutique","prompt":"x"}]\n```', PROFILS_ESSAI),
    [{ profil: 'api', compte: 'second', prompt: 'audit' }, { profil: 'boutique', compte: 'principal', prompt: 'x' }],
  );
  assert.throws(
    ext('[{"profil":"api","compte":"second","prompt":"a"},{"profil":"boutique","compte":"root","prompt":"b"}]'),
    (e) => /compte inconnu, lot refusé en entier : entrée 2 « root »/.test(e.message) && e.message.includes('Comptes valides : principal, second'),
  );
  assert.throws(ext('[{"profil":"api","compte":".claude-second","prompt":"a"}]'), /compte inconnu/);
  assert.throws(ext('[{"profil":"api","compte":5,"prompt":"a"}]'), /compte, texte attendu/);
  assert.throws(ext('[{"profil":"api","compte":"second","prompt":"a","env":{"CLAUDE_CONFIG_DIR":"C:\\\\x"}}]'), /clés attendues/);
});

test('serveur : sélecteur de compte, variable montrée, compte inconnu refusé, rien de créé en essai', async () => {
  const vraiDossier = path.join(os.homedir(), '.claude-second');
  const existaitAvant = fs.existsSync(vraiDossier);
  const { serveur, port, origine, jeton } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const bons = { Host: `127.0.0.1:${port}`, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
    const poster = (corps, chemin = cheminLancer()) =>
      requete(port, { methode: 'POST', chemin, entetes: bons, corps: JSON.stringify(corps) });

    let r = await poster({ profil: 'api', compte: 'second', prompt: 'audit' }, '/api/apercu');
    assert.equal(r.statut, 200);
    let d = JSON.parse(r.texte);
    assert.equal(d.compte.id, 'second');
    assert.equal(d.compte.label, 'Second — audits & secours');
    assert.deepEqual(d.env, { CLAUDE_CONFIG_DIR: vraiDossier });
    const argsSecond = d.args;

    r = await poster({ profil: 'api', compte: 'principal', prompt: 'audit' }, '/api/apercu');
    d = JSON.parse(r.texte);
    assert.equal(d.compte.id, 'principal');
    assert.equal(d.compte.dossierConfig, null);
    assert.deepEqual(d.env, {});
    assert.deepEqual(d.args, argsSecond, 'mêmes arguments pour les deux comptes');

    for (const compte of ['inconnu', 'Second', '.claude-second', vraiDossier, 5, null, ['second']]) {
      r = await poster({ profil: 'api', compte, prompt: 'x' });
      assert.equal(r.statut, 400, JSON.stringify(compte));
    }
    r = await poster({ profil: 'api', compte: 'inconnu', prompt: 'x' }, '/api/apercu');
    assert.match(JSON.parse(r.texte).erreur, /compte inconnu/);
    r = await poster({ profil: 'api', compte: 'second', prompt: 'x', env: { CLAUDE_CONFIG_DIR: 'C:\\x' } });
    assert.equal(r.statut, 400);

    r = await poster({ profil: 'api', compte: 'second', prompt: 'audit' });
    assert.equal(r.statut, 200);
    d = JSON.parse(r.texte);
    assert.equal(d.essai, true);
    assert.equal(d.compte.id, 'second');
    assert.deepEqual(d.env, { CLAUDE_CONFIG_DIR: vraiDossier });
    // Même profil et même prompt sur l'autre compte : ce n'est pas un double clic.
    r = await poster({ profil: 'api', compte: 'principal', prompt: 'audit' });
    assert.equal(r.statut, 200);
    // Même compte, même profil, même prompt : un double clic.
    r = await poster({ profil: 'api', compte: 'second', prompt: 'audit' });
    assert.equal(r.statut, 409);

    r = await poster({ texte: '[{"profil":"api","compte":"second","prompt":"a"}]' }, '/api/extraire');
    assert.deepEqual(JSON.parse(r.texte), { lot: [{ profil: 'api', compte: 'second', prompt: 'a' }] });
    r = await poster({ texte: '[{"profil":"api","compte":"serveur","prompt":"a"}]' }, '/api/extraire');
    assert.equal(r.statut, 400);
  } finally {
    serveur.close();
  }
  assert.equal(fs.existsSync(vraiDossier), existaitAvant, 'le mode essai ne crée pas le dossier de config');
});

// ---------------------------------------------------------------------------
// Réglages par carte (modèle, effort, worktree), onglet Chantiers, fenêtre d'application.

const { trouverInstance, demanderOuverture } = require('./serveur');
const chantiers = require('./chantiers');

test('réglages : listes fermées, valeur exacte, worktree booléen', () => {
  assert.deepEqual(noyau.MODELES_STANDARD, ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(noyau.modelesDisponibles(noyau.lireConfig()), ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(noyau.EFFORTS_REGLABLES, ['low', 'medium', 'high', 'max']);
  const p = profilType();
  assert.deepEqual({ ...noyau.appliquerReglages(p, {}) }, p, 'sans réglage : le profil tel quel');
  const r = noyau.appliquerReglages(p, { modele: 'sonnet', effort: 'low', worktree: true });
  assert.deepEqual([r.modele, r.effort, r.worktree, r.dossier, r.id], ['sonnet', 'low', true, p.dossier, p.id]);
  assert.ok(Object.isFrozen(r));
  assert.equal(p.modele, 'opus', 'le profil de départ n\'est pas modifié');
  // L'effort xhigh d'un profil reste tant que la carte ne le change pas ; on ne peut pas le choisir en réglage.
  assert.equal(noyau.appliquerReglages(profilType({ effort: 'xhigh' }), { modele: 'haiku' }).effort, 'xhigh');
  const refus = [
    [{ modele: 'Opus' }, /modèle refusé/], [{ modele: 'opus --print' }, /modèle refusé/], [{ modele: ' opus' }, /modèle refusé/],
    [{ modele: ['opus'] }, /modèle refusé/], [{ modele: 'gpt-5' }, /modèle refusé/], [{ modele: null }, /modèle refusé/],
    [{ effort: 'xhigh' }, /effort refusé/], [{ effort: 'ultra' }, /effort refusé/], [{ effort: 'max --dangerously-skip-permissions' }, /effort refusé/],
    [{ effort: 3 }, /effort refusé/], [{ worktree: 'true' }, /worktree refusé/], [{ worktree: 1 }, /worktree refusé/],
    [{ worktree: 'oui' }, /worktree refusé/], [{ worktree: null }, /worktree refusé/],
    [{ flags: ['--print'] }, /clés attendues/], [{ dossier: 'C:\\' }, /clés attendues/], [{ id: 'api' }, /clés attendues/],
  ];
  for (const [reglages, motif] of refus) assert.throws(() => noyau.appliquerReglages(p, reglages), motif, JSON.stringify(reglages));
  assert.throws(() => noyau.appliquerReglages(p, ['modele']), /objet attendu/);
  const args = noyau.construireArgs(noyau.appliquerReglages(p, { modele: 'haiku', effort: 'max' }), 'x');
  assert.deepEqual(args.slice(0, 4), ['--model', 'haiku', '--effort', 'max']);
  // Un alias personnalisé (ajouté dans Paramètres) passe tel quel à --model, seulement s'il est dans la liste donnée.
  const perso = [...noyau.MODELES_STANDARD, 'claude-perso-1'];
  const argsPerso = noyau.construireArgs(noyau.appliquerReglages(p, { modele: 'claude-perso-1' }, perso), 'x', undefined, undefined, perso);
  assert.deepEqual(argsPerso.slice(0, 2), ['--model', 'claude-perso-1']);
  assert.throws(() => noyau.appliquerReglages(p, { modele: 'claude-perso-1' }), /modèle refusé/);
  assert.throws(() => noyau.construireArgs({ ...p, modele: 'claude-perso-1' }, 'x'), /modèle hors liste/);
  assert.throws(() => noyau.construireArgs({ ...p, modele: 'constructor' }, 'x'), /modèle hors liste/);
  assert.deepEqual(noyau.choisirReglages({ profil: 'a', prompt: 'b', modele: 'opus', effort: undefined, worktree: false }), { modele: 'opus', worktree: false });
});

test('tâche v3 : les réglages de la carte vont jusqu\'au relais et y sont revérifiés', () => {
  const quand = new Date();
  const reglages = { modele: 'sonnet', effort: 'low', worktree: true };
  const profil = noyau.trouverProfil(noyau.chargerProfils(), 'api');
  const montres = noyau.construireArgs(noyau.appliquerReglages(profil, reglages), PROMPT_PIEGE, quand);
  const chemin = noyau.ecrireTache('api', 'principal', PROMPT_PIEGE, quand.getTime(), { ...reglages, compte: 'second' });
  const t = noyau.lireTache(chemin);
  assert.deepEqual(t.reglages, reglages, 'seules les clés de réglage sont écrites');
  // Ce que fait relais.js : profil de profils.json + réglages revérifiés, puis les mêmes arguments qu'à l'écran.
  const relu = noyau.appliquerReglages(noyau.trouverProfil(noyau.chargerProfils(), t.profil), t.reglages);
  assert.deepEqual(noyau.construireArgs(relu, t.prompt, new Date(t.cree)), montres);
  assert.ok(montres.includes('--model') && montres[montres.indexOf('--model') + 1] === 'sonnet');
  assert.ok(montres.some((a) => /^--worktree=lanceur-api-\d{8}-\d{6}$/.test(a)));

  // Une tâche modifiée à la main entre le clic et la console : le relais refuse.
  const trafiquee = path.join(noyau.DOSSIER_TACHES, `tache-${'e'.repeat(32)}.json`);
  fs.writeFileSync(trafiquee, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now(), reglages: { modele: 'opus --print' } }));
  const lue = noyau.lireTache(trafiquee);
  assert.throws(() => noyau.appliquerReglages(profil, lue.reglages), /modèle refusé/);
  const enTrop = path.join(noyau.DOSSIER_TACHES, `tache-${'f'.repeat(32)}.json`);
  fs.writeFileSync(enTrop, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now(), reglages: { env: { A: 1 } } }));
  assert.throws(() => noyau.lireTache(enTrop), /clés attendues/);
  const pasObjet = path.join(noyau.DOSSIER_TACHES, `tache-${'0'.repeat(32)}.json`);
  fs.writeFileSync(pasObjet, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now(), reglages: ['opus'] }));
  assert.throws(() => noyau.lireTache(pasObjet), /réglages invalides/);
});

test('relais.js : revérifie les réglages de la tâche avant de chercher claude.exe', () => {
  const chemin = path.join(noyau.DOSSIER_TACHES, `tache-${'1'.repeat(32)}.json`);
  fs.mkdirSync(noyau.DOSSIER_TACHES, { recursive: true });
  fs.writeFileSync(chemin, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now(), reglages: { effort: 'ultra' } }));
  const r = spawnSync(process.execPath, [noyau.RELAIS, chemin], { input: '\n', encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.match(r.stdout, /Lancement refusé : effort refusé/);
  assert.doesNotMatch(r.stdout, /Lanceur de chantiers : /, 'rien n\'est démarré');
  assert.equal(fs.existsSync(chemin), false);
});

test('serveur : réglages de carte validés à l\'aperçu et au lancement, valeurs libres refusées', async () => {
  const { serveur, port, origine, jeton } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const bons = { Host: `127.0.0.1:${port}`, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
    const poster = (corps, chemin = cheminLancer()) =>
      requete(port, { methode: 'POST', chemin, entetes: bons, corps: JSON.stringify(corps) });

    let r = await requete(port, { chemin: '/api/profils', entetes: { Host: `127.0.0.1:${port}`, 'X-Lanceur-Jeton': jeton } });
    let d = JSON.parse(r.texte);
    assert.deepEqual(d.modeles, ['opus', 'sonnet', 'haiku']);
    assert.equal(d.modelesCli, undefined);
    assert.equal(d.compteDuModele, undefined);
    assert.deepEqual(d.efforts, ['low', 'medium', 'high', 'max']);

    r = await poster({ profil: 'api', prompt: 'p', modele: 'sonnet', effort: 'low', worktree: true }, '/api/apercu');
    assert.equal(r.statut, 200, r.texte);
    d = JSON.parse(r.texte);
    assert.deepEqual([d.profil.modele, d.profil.effort, d.profil.worktree], ['sonnet', 'low', true]);
    assert.deepEqual(d.defauts, { modele: 'opus', effort: 'high', worktree: false });
    assert.deepEqual(d.args.slice(0, 4), ['--model', 'sonnet', '--effort', 'low']);
    assert.ok(d.args.some((a) => a.startsWith('--worktree=lanceur-api-')));

    // Sans réglage : les valeurs du profil, comme avant.
    r = await poster({ profil: 'api', prompt: 'p' }, '/api/apercu');
    d = JSON.parse(r.texte);
    assert.deepEqual(d.args.slice(0, 4), ['--model', 'opus', '--effort', 'high']);
    assert.ok(!d.args.some((a) => a.startsWith('--worktree')));

    const refus = [
      { modele: 'Opus' }, { modele: 'opus --print' }, { modele: ['opus'] }, { modele: 'claude-opus-5-5' },
      { effort: 'xhigh' }, { effort: 'ultra' }, { effort: '' }, { worktree: 'true' }, { worktree: 1 }, { worktree: 'oui' },
      { modele: null }, { flags: '--dangerously-skip-permissions' }, { args: ['--print'] }, { dossier: 'C:\\Windows' },
    ];
    for (const chemin of ['/api/apercu', cheminLancer()]) {
      for (const extra of refus) {
        r = await poster({ profil: 'api', prompt: 'p', ...extra }, chemin);
        assert.equal(r.statut, 400, `${chemin} ${JSON.stringify(extra)} : ${r.texte}`);
      }
    }

    r = await poster({ profil: 'api', prompt: 'q', modele: 'haiku', effort: 'max' });
    assert.equal(r.statut, 200, r.texte);
    d = JSON.parse(r.texte);
    assert.equal(d.essai, true);
    assert.deepEqual(d.args.slice(0, 4), ['--model', 'haiku', '--effort', 'max']);
    // Même carte, autre réglage : ce n'est pas un double clic ; le même réglage deux fois, si.
    r = await poster({ profil: 'api', prompt: 'q', modele: 'sonnet', effort: 'max' });
    assert.equal(r.statut, 200);
    r = await poster({ profil: 'api', prompt: 'q', modele: 'haiku', effort: 'max' });
    assert.equal(r.statut, 409);
  } finally {
    serveur.close();
  }
});

test('chantiers : jeton exigé, document de coordination lu seulement si le module est allumé, git des dossiers des dépôts', async () => {
  const etat = path.join(RACINE_ESSAI, 'coordination.md');
  fs.writeFileSync(etat, '# État\n\n| App | Version |\n| --- | --- |\n| Appli Cadre | 2.4.1 |\n');
  const { serveur, port, origine, jeton } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  const hote = `127.0.0.1:${port}`;
  const bons = { Host: hote, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
  const poster = (chemin, corps) => requete(port, { methode: 'POST', chemin, entetes: bons, corps: JSON.stringify(corps) });
  const lire = async () => JSON.parse((await requete(port, { chemin: '/api/chantiers', entetes: { Host: hote, 'X-Lanceur-Jeton': jeton } })).texte);
  try {
    let r = await requete(port, { chemin: '/api/chantiers', entetes: { Host: hote } });
    assert.equal(r.statut, 403);
    // Module éteint (par défaut) : rien n'est lu, même avec un fichier choisi.
    let d = await lire();
    assert.equal(d.docs, false);
    assert.equal(d.etat, null);
    r = await poster('/api/config/docs', { fichier: etat });
    assert.equal(r.statut, 200, r.texte);
    d = await lire();
    assert.equal(d.etat, null, 'fichier choisi, module éteint : pas lu');
    r = await poster('/api/preferences/modules', { docs: true });
    assert.equal(r.statut, 200, r.texte);
    d = await lire();
    assert.equal(d.docs, true);
    assert.equal(d.fichierDocs, etat);
    assert.match(d.etat.texte, /Appli Cadre \| 2\.4\.1/);
    assert.deepEqual(d.depots.map((x) => x.id), PROFILS_ATTENDUS);
    assert.deepEqual(d.profilsDepots.map((x) => x.profil), PROFILS_ATTENDUS);
    const depot = d.depots.find((x) => x.id === 'app-web');
    assert.equal(depot.git, true);
    assert.equal(typeof depot.branche, 'string');
    assert.equal(typeof depot.modifies, 'number');
    assert.equal(depot.modifsLocales, depot.modifies + depot.conflits + depot.nonSuivis);
    assert.equal(depot.dernier, null, 'dépôt d\'essai sans commit');
    assert.deepEqual(d.sessions, []);
    // Seuls les ordres perso du cockpit existent (aucun fichier de coordination lu pour des ordres).
    assert.equal(d.ordres, undefined);
    r = await requete(port, { methode: 'POST', chemin: '/api/chantiers', entetes: { Host: hote, 'X-Lanceur-Jeton': jeton } });
    assert.equal(r.statut, 405);
    r = await requete(port, { chemin: '/api/ensemble', entetes: { Host: hote, 'X-Lanceur-Jeton': jeton } });
    assert.equal(r.statut, 405);
  } finally {
    await poster('/api/preferences/modules', { docs: false });
    await poster('/api/config/docs', { fichier: '' });
    serveur.close();
    fs.rmSync(etat, { force: true });
  }
  assert.equal(noyau.lireConfig().modules.docs, false);
  assert.equal(noyau.lireConfig().fichierDocs, null);
  const s = chantiers.lireStatut('# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -3\n1 .M N... 1 1 1 a b f1\n2 R. N... 1 1 1 a b R100 f2\tf3\nu UU N... 1 1 1 1 a b c f4\n? f5\n? f6\n');
  assert.deepEqual(s, { branche: 'main', amont: 'origin/main', avance: 2, retard: 3, modifies: 2, nonSuivis: 2, conflits: 1 });
  assert.equal(chantiers.lireStatut('# branch.head (detached)\n').branche, null);
  // (Audit P2-3) git par chemin absolu : emplacements connus d'abord, dossiers absolus du PATH ensuite, jamais un nom nu.
  const gitWin = chantiers.candidatsGit({ plateforme: 'win32', env: { PATH: 'C:\\outils;relatif', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\l\\AppData\\Local' }, maison: 'C:\\Users\\l' });
  assert.deepEqual(gitWin, ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files (x86)\\Git\\cmd\\git.exe', 'C:\\Users\\l\\AppData\\Local\\Programs\\Git\\cmd\\git.exe', 'C:\\outils\\git.exe']);
  assert.deepEqual(chantiers.candidatsGit({ plateforme: 'darwin', env: { PATH: '/usr/bin:rel' }, maison: '/Users/user' }), ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']);
  assert.equal(chantiers.trouverGit({ plateforme: 'darwin', env: {}, maison: '/Users/user', existe: () => false }), null);
  assert.equal(chantiers.trouverGit({ plateforme: 'darwin', env: {}, maison: '/Users/user', existe: (c) => c === '/usr/bin/git' }), '/usr/bin/git');
  // Aucun fetch, aucune commande réseau dans le module.
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'chantiers.js'), 'utf8'), /'(fetch|pull|push|clone|remote)'|https?:\/\//);
});

test('fenêtre : arrêt quand la dernière fenêtre se ferme, pas à l\'actualisation ; Quitter protégé', async () => {
  const attendre = (ms) => new Promise((ok) => setTimeout(ok, ms));
  let arrets = 0;
  const { port, origine, jeton } = await demarrer({
    essai: true, ouvrirNavigateur: false, journal: () => {}, fenetre: true, quitter: () => { arrets++; }, graceFermetureMs: 120,
  });
  const bons = { Host: `127.0.0.1:${port}`, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
  const fen = (id, ouverte, entetes = bons) =>
    requete(port, { methode: 'POST', chemin: '/api/fenetre', entetes, corps: JSON.stringify({ id, ouverte }) });
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);

  let r = await fen(a, true);
  assert.equal(JSON.parse(r.texte).fenetres, 1);
  await fen(b, true);
  await fen(a, false);
  await attendre(250);
  assert.equal(arrets, 0, 'une fenêtre reste ouverte');
  // Actualisation : fermeture puis réouverture de la même fenêtre avant la fin du délai.
  await fen(b, false);
  await attendre(30);
  await fen(b, true);
  await attendre(250);
  assert.equal(arrets, 0, 'une actualisation n\'arrête pas le lanceur');

  for (const [corps, motif] of [[{ id: 'x', ouverte: true }, /id invalide/], [{ id: a, ouverte: 'oui' }, /true ou false/], [{ id: a }, /clés attendues/]]) {
    r = await requete(port, { methode: 'POST', chemin: '/api/fenetre', entetes: bons, corps: JSON.stringify(corps) });
    assert.equal(r.statut, 400);
    assert.match(JSON.parse(r.texte).erreur, motif);
  }
  r = await fen(b, false, { ...bons, Origin: 'https://kaona.Portfolio' });
  assert.equal(r.statut, 403);
  r = await fen(b, false, { ...bons, 'X-Lanceur-Jeton': undefined });
  assert.equal(r.statut, 403);

  // Quitter : jeton et origine exigés comme pour tout POST.
  const quitter = (entetes) => requete(port, { methode: 'POST', chemin: '/api/quitter', entetes, corps: '{}' });
  r = await quitter({ ...bons, Origin: undefined });
  assert.equal(r.statut, 403);
  r = await quitter({ ...bons, 'X-Lanceur-Jeton': 'f'.repeat(64) });
  assert.equal(r.statut, 403);
  r = await requete(port, { methode: 'POST', chemin: '/api/quitter', entetes: bons, corps: '{"forcer":true}' });
  assert.equal(r.statut, 400);
  assert.equal(arrets, 0);

  await fen(b, false);
  await attendre(300);
  assert.equal(arrets, 1, 'dernière fenêtre fermée : arrêt');

  // Un second lanceur, arrêté par le bouton.
  let arrets2 = 0;
  const s2 = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, fenetre: true, quitter: () => { arrets2++; } });
  try {
    r = await requete(s2.port, { methode: 'POST', chemin: '/api/quitter', corps: '{}', entetes: { ...bons, Host: `127.0.0.1:${s2.port}`, Origin: s2.origine, 'X-Lanceur-Jeton': s2.jeton } });
    assert.deepEqual(JSON.parse(r.texte), { arret: true });
    await attendre(100);
    assert.equal(arrets2, 1);
    assert.equal(s2.serveur.listening, false);
  } finally {
    s2.arreter('fin du test');
  }
});

test('fenêtre : sans arrêt automatique hors du mode fenêtre (lancer.cmd)', async () => {
  let arrets = 0;
  const { serveur, port, origine, jeton } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, quitter: () => { arrets++; }, graceFermetureMs: 20 });
  try {
    const bons = { Host: `127.0.0.1:${port}`, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
    const r = await requete(port, { methode: 'POST', chemin: '/api/fenetre', entetes: bons, corps: JSON.stringify({ id: 'c'.repeat(32), ouverte: false }) });
    assert.equal(JSON.parse(r.texte).arretAuto, false);
    await new Promise((ok) => setTimeout(ok, 80));
    assert.equal(arrets, 0);
  } finally {
    serveur.close();
  }
});

test('instance : reprise seulement si la sonde répond, jamais de jeton dans le fichier', async () => {
  const fichier = path.join(os.tmpdir(), `lanceur-instance-${process.pid}.json`);
  const { serveur, port, origine, jeton, arreter } = await demarrer({
    essai: true, ouvrirNavigateur: false, journal: () => {}, fenetre: true, fichierInstance: fichier, quitter: () => {},
  });
  try {
    const brut = fs.readFileSync(fichier, 'utf8');
    // (08/12, audit P1-1) Un secret de reprise, jamais le jeton.
    const info = JSON.parse(brut);
    assert.deepEqual(Object.keys(info).sort(), ['essai', 'pid', 'port', 'reprise']);
    assert.deepEqual({ pid: info.pid, port: info.port, essai: info.essai }, { pid: process.pid, port, essai: true });
    assert.match(info.reprise, /^[0-9a-f]{64}$/);
    assert.notEqual(info.reprise, jeton);
    assert.ok(!brut.includes(jeton));
    let r = await requete(port, { chemin: '/sante', entetes: { Host: `127.0.0.1:${port}` } });
    assert.deepEqual(JSON.parse(r.texte), { lanceur: 'kaona-orchestrator', pid: process.pid, essai: true });
    assert.ok(!r.texte.includes(jeton));
    r = await requete(port, { chemin: '/sante', entetes: { Host: `localhost:${port}` } });
    assert.equal(r.statut, 421);

    const instance = await trouverInstance({ fichier, essai: true });
    assert.deepEqual(instance, { port, pid: process.pid, origine, reprise: info.reprise });
    // Une fenêtre de plus : une adresse d'ouverture à usage unique, demandée avec le secret de reprise.
    const adresse = await demanderOuverture(instance);
    assert.match(adresse, new RegExp(`^${origine}/\\?ouverture=[0-9a-f]{64}$`));
    assert.equal(await demanderOuverture({ ...instance, reprise: '0'.repeat(64) }), null, 'mauvais secret de reprise');
    assert.equal(await demanderOuverture({ port, pid: process.pid, origine }), null, 'sans secret de reprise');
    r = await requete(port, { methode: 'POST', chemin: '/reprise', entetes: { Host: `127.0.0.1:${port}`, Origin: origine, 'X-Lanceur-Reprise': info.reprise } });
    assert.equal(r.statut, 403, 'jamais depuis un navigateur (Origin)');
    r = await requete(port, { methode: 'POST', chemin: '/reprise', entetes: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin', 'X-Lanceur-Reprise': info.reprise } });
    assert.equal(r.statut, 403, 'jamais depuis un navigateur (Sec-Fetch-Site)');
    r = await requete(port, { chemin: `/?ouverture=${new URL(adresse).searchParams.get('ouverture')}`, entetes: { Host: `127.0.0.1:${port}` } });
    assert.equal(r.statut, 303);
    assert.match(String(r.entetes['set-cookie']), new RegExp(`^kaona_orchestrator_${port}=[0-9a-f]{64}; Path=/; HttpOnly; SameSite=Strict$`));
    assert.equal(await trouverInstance({ fichier, essai: false }), null, 'autre mode : nouvelle instance');
    const faux = path.join(os.tmpdir(), `lanceur-instance-faux-${process.pid}.json`);
    fs.writeFileSync(faux, JSON.stringify({ pid: process.pid + 1, port, essai: true }));
    assert.equal(await trouverInstance({ fichier: faux, essai: true }), null, 'pid différent : fichier périmé');
    fs.writeFileSync(faux, 'pas du json');
    assert.equal(await trouverInstance({ fichier: faux, essai: true }), null);
    fs.writeFileSync(faux, JSON.stringify({ pid: process.pid, port: 80, essai: true }));
    assert.equal(await trouverInstance({ fichier: faux, essai: true }), null);
    fs.unlinkSync(faux);
    assert.equal(await trouverInstance({ fichier: path.join(os.tmpdir(), 'absent-lanceur.json') }), null);
  } finally {
    arreter('fin du test');
  }
  assert.equal(fs.existsSync(fichier), false, 'le fichier d\'instance est effacé à l\'arrêt');
  assert.equal(serveur.listening, false);
});

test('fenêtre d\'application : Edge puis Chrome, arguments fixes, adresse locale seulement', () => {
  const tous = noyau.trouverNavigateurs(() => true, 'win32');
  assert.deepEqual(tous.map((n) => n.type), ['edge', 'chrome']);
  assert.ok(tous[0].exe.endsWith('msedge.exe') && tous[1].exe.endsWith('chrome.exe'));
  assert.deepEqual(noyau.trouverNavigateurs((f) => f.endsWith('chrome.exe'), 'win32').map((n) => n.type), ['chrome']);
  assert.deepEqual(noyau.trouverNavigateurs(() => false, 'win32'), []);
  const args = noyau.argsFenetre(tous[0], 'http://127.0.0.1:51234/');
  assert.equal(args[0], '--app=http://127.0.0.1:51234/');
  // (08/12, audit P1-1) Le secret d'ouverture à usage unique, et rien d'autre, peut suivre l'adresse.
  const secret = 'ab'.repeat(32);
  assert.equal(noyau.argsFenetre(tous[0], `http://127.0.0.1:51234/?ouverture=${secret}`)[0], `--app=http://127.0.0.1:51234/?ouverture=${secret}`);
  for (const adresse of [`http://127.0.0.1:1234/?ouverture=${secret}&x=1`, 'http://127.0.0.1:1234/?ouverture=abc', `http://127.0.0.1:1234/?jeton=${secret}`, `http://127.0.0.1:1234/x?ouverture=${secret}`]) {
    assert.throws(() => noyau.argsFenetre(tous[0], adresse), /adresse de fenêtre refusée/, adresse);
  }
  assert.equal(args[1], `--user-data-dir=${path.join(noyau.DOSSIER_APPLI, 'navigateur-edge')}`);
  for (const a of args) assert.ok(!FLAGS_NAVIGATEUR_INTERDITS.some((f) => a.startsWith(f)), a);
  for (const adresse of ['http://localhost:1234/', 'https://kaona.Portfolio/', 'http://127.0.0.1:1234/x', 'http://127.0.0.1:1234/ --disable-web-security', 'file:///C:/']) {
    assert.throws(() => noyau.argsFenetre(tous[0], adresse), /adresse de fenêtre refusée/, adresse);
  }
});
const FLAGS_NAVIGATEUR_INTERDITS = ['--disable-web-security', '--remote-debugging', '--allow-running-insecure-content', '--load-extension', '--user-agent'];

test('interface : icône servie en octets, aucun style ni script en ligne (CSP)', async () => {
  const { serveur, port } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const octets = await new Promise((ok, ko) => {
      http.get({ host: '127.0.0.1', port, path: '/icone.png', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        const m = [];
        res.on('data', (x) => m.push(x));
        res.on('end', () => ok({ type: res.headers['content-type'], corps: Buffer.concat(m) }));
      }).on('error', ko);
    });
    assert.equal(octets.type, 'image/png');
    assert.ok(octets.corps.equals(fs.readFileSync(path.join(__dirname, 'public', 'icone.png'))));
  } finally {
    serveur.close();
  }
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\sstyle=|<style|<script>|\son[a-z]+=/i);
  for (const id of ['copier-contexte', 'importer-presse-papiers', 'apercu-contexte', 'texte-contexte', 'lot', 'charger-lot', 'onglet-orchestrateur', 'onglet-chantiers', 'actualiser', 'quitter', 'tout-lancer', 'chantiers-ordres', 'chantiers-depots',
    'onglet-terminaux', 'vue-terminaux', 'term-mode', 'term-liste', 'term-zone', 'term-moteur', 'term-diagnostic', 'destination', 'nb-terminaux', 'modele-terminal']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  // L'interface ne connaît que des adresses relatives : aucune ressource externe (xterm.js est servi depuis vendor/).
  const js = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8') + fs.readFileSync(path.join(__dirname, 'public', 'terminaux-vue.js'), 'utf8');
  assert.doesNotMatch(js + html, /https?:\/\/(?!127\.0\.0\.1)/);
  assert.doesNotMatch(js, /\.innerHTML|\.outerHTML|insertAdjacentHTML|\beval\(|new Function/);
  assert.doesNotMatch(html, /<(script|link)[^>]+(src|href)="(?!\/)/, 'scripts et styles seulement depuis le cockpit');
});

// ---------------------------------------------------------------------------
// Cockpit : lot étendu, Tout lancer, sessions en cours, cloisonnement, démarrage caché et arrêt propre.

function bonsEntetes(s) {
  return { Host: `127.0.0.1:${s.port}`, Origin: s.origine, 'X-Lanceur-Jeton': s.jeton, 'Content-Type': 'application/json' };
}

function poster(s, chemin, corps, entetes = bonsEntetes(s)) {
  return requete(s.port, { methode: 'POST', chemin, entetes, corps: typeof corps === 'string' ? corps : JSON.stringify(corps) });
}

test('lot étendu : modele, effort et worktree facultatifs, listes fermées, sortie inchangée sans eux', () => {
  const ext = (lot) => () => noyau.extraireLot(JSON.stringify(lot), PROFILS_ESSAI);
  // Valeurs valides : recopiées telles quelles ; absentes : rien n'est ajouté (compatibilité ascendante).
  assert.deepEqual(noyau.extraireLot(JSON.stringify([
    { profil: 'api', prompt: 'a', modele: 'sonnet', effort: 'low', worktree: true },
    { profil: 'boutique', prompt: 'b', compte: 'second', worktree: false },
    { profil: 'docs', prompt: 'c', effort: 'max' },
    { profil: 'lens', prompt: 'd' },
  ]), PROFILS_ESSAI), [
    { profil: 'api', compte: 'principal', prompt: 'a', modele: 'sonnet', effort: 'low', worktree: true },
    { profil: 'boutique', compte: 'second', prompt: 'b', worktree: false },
    { profil: 'docs', compte: 'principal', prompt: 'c', effort: 'max' },
    { profil: 'lens', compte: 'principal', prompt: 'd' },
  ]);
  // Le pont presse-papiers passe par la même fonction : texte autour et bloc ```json acceptés.
  assert.deepEqual(
    noyau.extraireLot('Voilà :\n```json\n[{"profil":"api","prompt":"x","modele":"haiku","worktree":true}]\n```\nBonne journée', PROFILS_ESSAI),
    [{ profil: 'api', compte: 'principal', prompt: 'x', modele: 'haiku', worktree: true }],
  );
  // Valeurs rejetées : comparaison exacte, worktree booléen, xhigh absent des cartes, tout le lot refusé.
  const refus = [
    [{ modele: 'Opus' }, /entrée 2 : modèle refusé/], [{ modele: 'opus --print' }, /modèle refusé/], [{ modele: ['opus'] }, /modèle refusé/],
    [{ modele: 'gpt-5' }, /modèle refusé/], [{ modele: null }, /modèle refusé/],
    [{ effort: 'xhigh' }, /effort refusé/], [{ effort: 'HIGH' }, /effort refusé/], [{ effort: 3 }, /effort refusé/],
    [{ worktree: 'true' }, /worktree refusé/], [{ worktree: 1 }, /worktree refusé/], [{ worktree: 'oui' }, /worktree refusé/],
    [{ flags: ['--dangerously-skip-permissions'] }, /clés attendues/], [{ dossier: 'C:\\' }, /clés attendues/], [{ args: '-p' }, /clés attendues/],
  ];
  for (const [ajout, motif] of refus) {
    assert.throws(ext([{ profil: 'api', prompt: 'ok' }, { profil: 'boutique', prompt: 'b', ...ajout }]), motif, JSON.stringify(ajout));
  }
  // Le contexte pour Gemini annonce les nouvelles clés et leurs listes.
  const ctx = noyau.construireContexte(noyau.chargerProfils(), null).texte;
  assert.match(ctx, /"modele" \(opus, sonnet, haiku\)/);
  assert.match(ctx, /"effort" \(low, medium, high, max\)/);
  assert.match(ctx, /"worktree" \(true ou false/);
});

test('lot étendu : relais et serveur revérifient les réglages venus d\'un lot', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    let r = await poster(s, '/api/extraire', { texte: '[{"profil":"api","prompt":"x","effort":"medium","worktree":true}]' });
    assert.equal(r.statut, 200);
    const [entree] = JSON.parse(r.texte).lot;
    assert.deepEqual(entree, { profil: 'api', compte: 'principal', prompt: 'x', effort: 'medium', worktree: true });
    // L'entrée repasse telle quelle par l'aperçu : mêmes listes fermées.
    r = await poster(s, '/api/apercu', entree);
    assert.equal(r.statut, 200);
    const a = JSON.parse(r.texte);
    assert.equal(a.profil.effort, 'medium');
    assert.equal(a.profil.worktree, true);
    assert.ok(a.args.some((x) => x.startsWith('--worktree=lanceur-api-')));
    r = await poster(s, '/api/extraire', { texte: '[{"profil":"api","prompt":"x","worktree":"yes"}]' });
    assert.equal(r.statut, 400);
    assert.match(JSON.parse(r.texte).erreur, /worktree refusé/);
  } finally {
    s.serveur.close();
  }
});

test('collisions : même dépôt plusieurs fois ou session en cours sans worktree, refusé', () => {
  const p = (id, worktree, dossier = `C:\\Projets\\${id}`) => ({ id, dossier, worktree });
  assert.doesNotThrow(() => noyau.verifierCollisions([p('api', false), p('boutique', false)]));
  assert.doesNotThrow(() => noyau.verifierCollisions([p('api', true), p('api', true)]));
  const refus = (lancements, actives, motif) => assert.throws(() => noyau.verifierCollisions(lancements, actives), (e) => e.statut === 409 && motif.test(e.message));
  refus([p('api', false), p('api', false)], [], /visé par 2 cartes.*Worktree = Oui exigé/);
  refus([p('api', true), p('api', false)], [], /visé par 2 cartes/);
  // Deux profils différents sur le même dossier (casse comprise) : même dépôt.
  refus([p('a', false, 'C:\\Projets\\api'), p('b', true, 'c:\\projets\\API')], [], /visé par 2 cartes \(a, b\)/);
  // Une session déjà en cours dans ce dossier : worktree exigé pour la nouvelle carte, quel que soit celui de la session.
  const enCours = [{ profil: 'api', dossier: 'C:\\Projets\\api', worktree: true }];
  refus([p('api', false)], enCours, /1 session Claude Code déjà en cours \(api\)/);
  assert.doesNotThrow(() => noyau.verifierCollisions([p('api', true)], enCours));
  assert.doesNotThrow(() => noyau.verifierCollisions([p('boutique', false)], enCours));
});

test('marqueurs de session : écrits par le relais, lus par le cockpit, effacés quand le relais est mort', () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-actifs-'));
  try {
    const vivant = noyau.ecrireMarqueur({ profil: 'api', dossier: 'C:\\Projets\\api', worktree: false, tache: 'tache-x.json' }, dossier);
    const mort = noyau.ecrireMarqueur({ profil: 'boutique', dossier: 'C:\\Projets\\boutique', worktree: false, tache: 'tache-y.json' }, dossier, 4242);
    fs.writeFileSync(path.join(dossier, `actif-${'e'.repeat(32)}.json`), '{"v":1,"pid":1,"profil":"x"}');
    fs.writeFileSync(path.join(dossier, 'autre.json'), '{}');
    const actives = noyau.lireMarqueurs(dossier, (pid) => pid === process.pid);
    assert.deepEqual(actives.map((a) => [a.profil, a.worktree, a.pid]), [['api', false, process.pid]]);
    assert.equal(fs.existsSync(vivant), true);
    assert.equal(fs.existsSync(mort), false, 'relais mort : marqueur effacé');
    assert.equal(noyau.pidVivant(process.pid), true);
  } finally {
    fs.rmSync(dossier, { recursive: true, force: true });
  }
  // Le relais pose son marqueur juste avant claude.exe et l'efface à sa sortie, même en erreur.
  const relais = fs.readFileSync(noyau.RELAIS, 'utf8');
  assert.ok(relais.indexOf('ecrireMarqueur') > relais.indexOf('trouverClaude()'), 'marqueur posé après toutes les vérifications');
  assert.ok(relais.indexOf('ecrireMarqueur') < relais.indexOf('spawn(claude'), 'marqueur posé avant claude.exe');
  assert.match(relais, /process\.on\('exit', effacerMarqueur\)/);
  assert.match(relais, /on\('exit', \(code\) => \{ effacerMarqueur\(\);/);
  assert.match(relais, /on\('error', \(e\) => \{ effacerMarqueur\(\);/);
});

test('Tout lancer : toutes les cartes vérifiées, même dépôt sans worktree refusé, worktrees distincts', async () => {
  const dossierActifs = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-actifs-'));
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, dossierActifs });
  try {
    const carte = (profil, prompt, reglages = {}) => ({ profil, prompt, ...reglages });
    // Jeton, origine et JSON exigés comme pour tout POST.
    let r = await poster(s, cheminLancer(true), { cartes: [carte('api', 'a')] }, { ...bonsEntetes(s), 'X-Lanceur-Jeton': undefined });
    assert.equal(r.statut, 403);
    r = await poster(s, cheminLancer(true), { cartes: [carte('api', 'a')] }, { ...bonsEntetes(s), Origin: 'https://kaona.Portfolio' });
    assert.equal(r.statut, 403);
    // Forme : clé exacte, liste non vide, 12 cartes au plus, chaque carte vérifiée (tout ou rien).
    for (const [corps, motif] of [
      [{ cartes: [] }, /liste non vide/], [{ cartes: 'x' }, /liste non vide/], [{ cartes: [carte('api', 'a')], forcer: true }, /clés attendues/],
      [{ cartes: Array.from({ length: 13 }, (_, i) => carte('api', `p${i}`, { worktree: true })) }, /trop de cartes \(13, 12 au plus/],
      [{ cartes: [carte('api', 'a'), carte('boutique', 'b', { flags: '-p' })] }, /carte 2 : requête : clés attendues/],
      [{ cartes: [carte('api', 'a'), carte('inconnu', 'b')] }, /carte 2 : profil inconnu/],
      [{ cartes: [carte('api', 'a', { effort: 'xhigh' })] }, /carte 1 : effort refusé/],
    ]) {
      r = await poster(s, cheminLancer(true), corps);
      assert.equal(r.statut, 400, JSON.stringify(corps).slice(0, 80));
      assert.match(JSON.parse(r.texte).erreur, motif);
    }
    // Même dépôt deux fois sans worktree : 409, rien ne part.
    r = await poster(s, cheminLancer(true), { cartes: [carte('api', 'a'), carte('boutique', 'b'), carte('api', 'c', { worktree: true })] });
    assert.equal(r.statut, 409);
    assert.match(JSON.parse(r.texte).erreur, /visé par 2 cartes \(api, api\) : Worktree = Oui exigé/);
    // Avec Worktree = Oui partout sur le dépôt répété : départ accepté, une console par carte, worktrees distincts.
    r = await poster(s, cheminLancer(true), { cartes: [
      carte('api', 'a', { worktree: true }), carte('api', 'b', { worktree: true }), carte('boutique', 'c'),
    ] });
    assert.equal(r.statut, 200);
    const { resultats } = JSON.parse(r.texte);
    assert.equal(resultats.length, 3);
    assert.ok(resultats.every((x) => x.ok && x.essai === true));
    const noms = resultats.slice(0, 2).map((x) => x.args.find((a) => a.startsWith('--worktree=')));
    assert.ok(noms.every(Boolean));
    assert.notEqual(noms[0], noms[1], 'deux cartes du même profil dans la même seconde : deux worktrees');
    assert.equal(resultats[2].args.some((a) => a.startsWith('--worktree')), false);
  } finally {
    s.serveur.close();
    fs.rmSync(dossierActifs, { recursive: true, force: true });
  }
});

test('sessions en cours : un dépôt occupé exige le worktree, au lancement seul comme avec Tout lancer', async () => {
  const dossierActifs = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-actifs-'));
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, dossierActifs });
  try {
    // Une session lancée par le cockpit tourne dans api (relais vivant : ce processus de test).
    noyau.ecrireMarqueur({ profil: 'api', dossier: dossierDepot('api'), worktree: false, tache: 'tache-z.json' }, dossierActifs);
    let r = await poster(s, cheminLancer(), { profil: 'api', prompt: 'deuxième session' });
    assert.equal(r.statut, 409);
    assert.match(JSON.parse(r.texte).erreur, /session Claude Code déjà en cours \(api\).*Worktree = Oui exigé/);
    r = await poster(s, cheminLancer(true), { cartes: [{ profil: 'boutique', prompt: 'x' }, { profil: 'api', prompt: 'y' }] });
    assert.equal(r.statut, 409);
    r = await poster(s, cheminLancer(), { profil: 'api', prompt: 'deuxième session', worktree: true });
    assert.equal(r.statut, 200);
    r = await poster(s, cheminLancer(), { profil: 'boutique', prompt: 'autre dépôt' });
    assert.equal(r.statut, 200);
    // L'onglet Chantiers montre la session.
    r = await requete(s.port, { chemin: '/api/chantiers', entetes: bonsEntetes(s) });
    assert.deepEqual(JSON.parse(r.texte).sessions.map((x) => [x.profil, x.worktree]), [['api', false]]);
  } finally {
    s.serveur.close();
    fs.rmSync(dossierActifs, { recursive: true, force: true });
  }
});

test('cloisonnement : le cockpit refuse de démarrer hors de Windows et de macOS, en production ou en conteneur', async () => {
  const sans = () => false;
  assert.equal(noyau.refusModeLocal({ platform: 'win32', env: {}, existe: sans }), null);
  // Windows et macOS sont acceptés ; Linux (un serveur, une image) reste refusé.
  assert.equal(noyau.refusModeLocal({ platform: 'darwin', env: {}, existe: sans }), null);
  assert.match(noyau.refusModeLocal({ platform: 'linux', env: {}, existe: sans }), /linux/);
  assert.match(noyau.refusModeLocal({ platform: 'freebsd', env: {}, existe: sans }), /freebsd/);
  assert.match(noyau.refusModeLocal({ platform: 'darwin', env: { NODE_ENV: 'production' }, existe: sans }), /production/);
  assert.match(noyau.refusModeLocal({ platform: 'darwin', env: {}, existe: (f) => f === '/.dockerenv' }), /conteneur/);
  assert.match(noyau.refusModeLocal({ platform: 'win32', env: { NODE_ENV: 'production' }, existe: sans }), /production/);
  assert.match(noyau.refusModeLocal({ platform: 'win32', env: { NODE_ENV: ' Production ' }, existe: sans }), /production/);
  assert.match(noyau.refusModeLocal({ platform: 'win32', env: {}, existe: (f) => f === '/.dockerenv' }), /conteneur/);
  // demarrer() applique le refus avant d'ouvrir le moindre port.
  const avant = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await assert.rejects(demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} }), /cockpit refusé : NODE_ENV=production/);
  } finally {
    if (avant === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = avant;
  }
  // Appelant : la boucle locale IPv4 seulement.
  for (const a of ['127.0.0.1', '::ffff:127.0.0.1']) assert.equal(noyau.adresseLocale(a), true, a);
  for (const a of ['172.16.0.22', '::1', '10.0.0.1', '', undefined, '127.0.0.2']) assert.equal(noyau.adresseLocale(a), false, String(a));
});

test('cloisonnement : 127.0.0.1, jeton et garde-fous sur chaque route d\'exécution du cockpit', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    assert.equal(s.serveur.address().address, '127.0.0.1');
    const routes = ['/api/apercu', '/api/lancer', '/api/lancer-tout', '/api/extraire', '/api/quitter', '/api/fenetre'];
    // Les routes des terminaux intégrés passent les mêmes contrôles.
    // Et celles de l'onglet Orchestrateur (réponse rapide, Arrêter & fermer, Fermer les terminés, orchestrateur Web) :
    // liste fermée, chacune passe les mêmes contrôles.
    assert.deepEqual(serveurCockpit.ROUTES_POST, [...routes.slice(0, 4), '/api/fenetre', '/api/quitter', '/api/terminal/lancer', '/api/terminal/lancer-tout', '/api/terminal/arreter', '/api/terminal/retirer',
      '/api/terminal/repondre', '/api/terminal/arreter-fermer', '/api/terminal/retirer-termines', '/api/gemini',
      // Les ordres perso (ordres.json) : mêmes contrôles que les autres routes.
      '/api/ordres-locaux/creer', '/api/ordres-locaux/modifier', '/api/ordres-locaux/clore', '/api/ordres-locaux/rouvrir',
      // Adresse de l'orchestrateur Web, images des consignes : mêmes contrôles.
      '/api/preferences/gemini', '/api/captures/ajouter', '/api/captures/supprimer',
      // Orchestrateur Claude (lecture seule) : aperçu, lancement et lecture de son lot, mêmes contrôles.
      '/api/orchestrateur-claude/apercu', '/api/orchestrateur-claude/lancer', '/api/orchestrateur-claude/lot', '/api/preferences/langue',
      // (09/12) Thème Sombre / Clair (Paramètres) : mêmes contrôles.
      '/api/preferences/theme', '/api/preferences/accent', '/api/preferences/raccourcis', '/api/preferences/largeurs',
      // Modules du cockpit (Paramètres) : mêmes contrôles.
      '/api/preferences/modules',
      // (Bêta) Miroir de contexte (Paramètres) : réglages et « Exporter maintenant », mêmes contrôles.
      '/api/preferences/miroir', '/api/miroir/exporter',
      // (09/12) Mises à jour (Paramètres) : vérifier, installer, redémarrer, mêmes contrôles.
      '/api/mises-a-jour/verifier', '/api/mises-a-jour/installer', '/api/mises-a-jour/redemarrer',
      // Paramètres : dépôts, comptes, modèles, dépôt de l'orchestrateur, document de coordination, mise de côté.
      '/api/config/depot', '/api/config/depot/supprimer', '/api/config/compte', '/api/config/compte/supprimer', '/api/config/compte/defaut',
      '/api/config/modeles', '/api/config/orchestrateur', '/api/config/docs', '/api/config/mettre-de-cote',
      // (09/12) Accès mobile (Paramètres) : interrupteur, droits du téléphone, code d'appairage, révocation ; ce serveur-ci
      // seulement.
      '/api/mobile/activer', '/api/mobile/droits', '/api/mobile/appairer', '/api/mobile/revoquer']);
    for (const chemin of serveurCockpit.ROUTES_POST) {
      // Sans jeton, mauvais jeton, mauvais Host, mauvaise origine : refusés avant toute lecture du corps.
      let r = await poster(s, chemin, '{}', { ...bonsEntetes(s), 'X-Lanceur-Jeton': undefined });
      assert.equal(r.statut, 403, `${chemin} sans jeton`);
      r = await poster(s, chemin, '{}', { ...bonsEntetes(s), 'X-Lanceur-Jeton': '0'.repeat(64) });
      assert.equal(r.statut, 403, `${chemin} mauvais jeton`);
      r = await poster(s, chemin, '{}', { ...bonsEntetes(s), Host: `kaona.Portfolio` });
      assert.equal(r.statut, 421, `${chemin} Host`);
      r = await poster(s, chemin, '{}', { ...bonsEntetes(s), Origin: 'http://localhost' });
      assert.equal(r.statut, 403, `${chemin} Origin`);
      r = await poster(s, chemin, '{}', { ...bonsEntetes(s), 'Content-Type': 'text/plain' });
      assert.equal(r.statut, 415, `${chemin} type`);
    }
    for (const chemin of ['/api/profils', '/api/chantiers', '/api/contexte', '/api/terminaux', '/api/ordres-locaux', '/api/preferences', '/api/config', '/api/amorcage', '/api/miroir']) {
      const r = await requete(s.port, { chemin, entetes: { Host: `127.0.0.1:${s.port}` } });
      assert.equal(r.statut, 403, `${chemin} sans jeton`);
    }
  } finally {
    s.serveur.close();
  }
});

test('démarrage caché : raccourci wscript, script sans console, aucun processus enfant visible par erreur', () => {
  const vbs = fs.readFileSync(path.join(__dirname, 'start-windows.vbs'), 'utf8');
  // Application de bureau : electron.exe du dossier, application graphique, lancée sans attendre ; repli sur le
  // mode navigateur sans Electron ou avec --navigateur. Arguments en liste fermée (--essai, --navigateur).
  assert.match(vbs, /electron = dossier & "\\node_modules\\electron\\dist\\electron\.exe"/);
  assert.match(vbs, /If Not navigateur And fso\.FileExists\(electron\) Then/);
  assert.match(vbs, /commande = """" & electron & """ """ & dossier & """"/);
  assert.match(vbs, /sh\.Run commande, 1, False/);
  const argsVbs = [...vbs.replace(/^'.*$/gm, '').matchAll(/If arg = "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(argsVbs, ['--essai', '--navigateur']);
  // Sans node_modules (npm install pas fait) : un message clair, rien n'est lancé.
  assert.match(vbs, /If Not fso\.FolderExists\(dossier & "\\node_modules"\) Then[\s\S]*?npm install[\s\S]*?WScript\.Quit 1/);
  // Repli : node tourne caché (style 0) et le script attend sa fin ; aucune console intermédiaire (cmd, lancer.cmd, cscript).
  assert.match(vbs, /sh\.Run\(commande, 0, True\)/);
  // (Audit P1-3) Le Node de Program Files d'abord, le PATH seulement à défaut.
  assert.match(vbs, /nodeExe = sh\.ExpandEnvironmentStrings\("%ProgramFiles%"\) & "\\nodejs\\node\.exe"\r?\nIf Not fso\.FileExists\(nodeExe\) Then nodeExe = "node"/);
  assert.match(vbs, /commande = """" & nodeExe & """ """ & dossier & "\\serveur\.js"" --fenetre"/);
  for (const f of [vbs, fs.readFileSync(path.join(__dirname, 'creer-raccourci.vbs'), 'utf8')]) {
    assert.doesNotMatch(f, /ExpandEnvironmentStrings\("%TEMP%"\)/, 'journaux hors de %TEMP% (audit P1-2)');
    assert.match(f, /\\KaonaOrchestrator\\taches/);
  }
  assert.doesNotMatch(vbs.replace(/^'.*$/gm, ''), /cmd(\.exe)?\b|lancer\.cmd|cscript|powershell/i);
  // Le raccourci : wscript.exe (hôte graphique), jamais cscript.exe, vers le script de ce dossier, copié sur le Bureau.
  const lnk = fs.readFileSync(path.join(__dirname, 'creer-raccourci.vbs'), 'utf8');
  assert.match(lnk, /source = dossier & "\\Kaolu Orchestrator\.lnk"/);
  assert.match(lnk, /Set lnk = sh\.CreateShortcut\(source\)/);
  assert.match(lnk, /fso\.CopyFile source, bureau & "\\Kaolu Orchestrator\.lnk", True/);
  // Electron installé : le raccourci est écrit par l'application (cible electron.exe, AppUserModelID), caché, attendu.
  assert.match(lnk, /code = sh\.Run\("""" & electron & """ """ & dossier & """ --creer-raccourci", 0, True\)/);
  const main = fs.readFileSync(path.join(__dirname, 'electron', 'main.js'), 'utf8');
  assert.match(main, /shell\.writeShortcutLink\(RACCOURCI,/);
  assert.match(main, /target: process\.execPath,/);
  assert.match(main, /appUserModelId: politique\.ID_APPLICATION,/);
  assert.match(main, /icon: ICONE_WINDOWS,/);
  // Sans Electron (repli) :
  assert.match(lnk, /TargetPath = .*"\\System32\\wscript\.exe"/);
  assert.match(lnk, /Arguments = """" & dossier & "\\start-windows\.vbs"""/);
  assert.doesNotMatch(lnk.replace(/^'.*$/gm, ''), /cscript/i);
  // npm run shortcut : cscript //nologo (messages en console), jamais un chemin de ce poste.
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.shortcut, 'cscript //nologo creer-raccourci.vbs');
  // lancer.cmd ouvert d'un double-clic : il passe la main au script caché et se termine ; la console qui garde le
  // serveur n'existe qu'avec --console.
  const cmd = fs.readFileSync(path.join(__dirname, 'lancer.cmd'), 'utf8');
  const code = cmd.split(/\r?\n/).filter((l) => !/^\s*(rem\b|@echo)/i.test(l)).join('\n');
  const avantConsole = code.split(':console')[0];
  assert.match(avantConsole, /if \/i "%~1"=="--console" goto console/);
  assert.match(avantConsole, /start "" "%SystemRoot%\\System32\\wscript\.exe" "%~dp0start-windows\.vbs" %\*\nexit \/b 0/);
  assert.doesNotMatch(avantConsole, /\bnode\b|pause/, 'sans --console, ni node ni pause dans cette console');
  assert.match(code.split(':console')[1], /node serveur\.js/);
  for (const f of ['lancer.cmd', 'start-windows.vbs', 'creer-raccourci.vbs']) {
    const t = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.equal(t.split('\n').length - 1, t.split('\r\n').length - 1, `${f} en CRLF (cmd.exe et WSH)`);
  }
  // macOS : start-macos.command en LF, exécutable dans Git, Node 20 exigé, aucun chemin de ce poste.
  const mac = fs.readFileSync(path.join(__dirname, 'start-macos.command'), 'utf8');
  assert.doesNotMatch(mac, /\r/);
  assert.match(mac, /^#!\/bin\/bash\n/);
  assert.match(mac, /npm install/);
  assert.doesNotMatch(mac, /\/Users\/|sudo /);
  const attributs = fs.readFileSync(path.join(__dirname, '.gitattributes'), 'utf8');
  assert.match(attributs, /\*\.command text eol=lf/);
  assert.match(attributs, /\*\.vbs text eol=crlf/);
  // Le texte des VBS reste en ASCII hors commentaires (WSH les lit en ANSI).
  for (const texte of [vbs, lnk]) assert.doesNotMatch(texte.replace(/^'.*$/gm, ''), /[^\x00-\x7f]/);
  // Tout processus démarré par le cockpit est caché (windowsHide: true), sauf les trois fenêtres voulues :
  // la fenêtre d'application (navigateur), la console de Claude Code et claude.exe dans cette console.
  // terminaux.js (pseudo-terminaux, taskkill) n'ouvre aucune fenêtre.
  const visiblesPermis = [/spawn\(n\.exe,/, /spawn\(terminal\.exe,/, /spawn\(claude,/];
  for (const nom of ['serveur.js', 'chantiers.js', 'relais.js', 'noyau.js', 'terminaux.js', 'captures-locales.js', 'config.js', 'mises-a-jour.js', 'miroir-contexte.js']) {
    const texte = fs.readFileSync(path.join(__dirname, nom), 'utf8');
    // (`/…/.exec(texte)`, la méthode des expressions régulières, n'est pas child_process.exec.)
    assert.doesNotMatch(texte, /shell:\s*true|(?<![\w.])exec(Sync)?\(|\{[^}]*\bexec\b[^}]*\}\s*=\s*require\('child_process'\)|spawnSync\(|\bfork\(/, nom);
    const appels = texte.match(/\b(spawn|execFile)\((?:[^;]|;(?!\s*\n))*?windowsHide:\s*(true|false)/g) || [];
    const nbAppels = (texte.match(/\b(spawn|execFile)\(/g) || []).length;
    assert.equal(appels.length, nbAppels, `${nom} : chaque spawn/execFile précise windowsHide`);
    for (const a of appels) {
      if (/windowsHide:\s*false$/.test(a)) assert.ok(visiblesPermis.some((m) => m.test(a)), `${nom} : fenêtre visible non prévue : ${a.slice(0, 80)}`);
    }
  }
});

test('arrêt propre : un vrai processus cockpit en mode fenêtre s\'arrête par « Quitter » ou à la fermeture de sa fenêtre', async () => {
  const lancerProcessus = (graceMs) => new Promise((ok, ko) => {
    const instance = path.join(os.tmpdir(), `cockpit-instance-${process.pid}-${graceMs}.json`);
    const script = [
      "const { demarrer } = require(process.argv[1]);",
      `demarrer({ essai: true, ouvrirNavigateur: false, fenetre: true, journal: () => {}, fichierInstance: process.argv[2], graceFermetureMs: ${graceMs} })`,
      "  .then((s) => process.stdout.write(JSON.stringify({ port: s.port, origine: s.origine, jeton: s.jeton }) + '\\n'));",
    ].join('\n');
    const enfant = require('child_process').spawn(process.execPath, ['-e', script, path.join(__dirname, 'serveur.js'), instance], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
    });
    let texte = '';
    enfant.stdout.on('data', (m) => {
      texte += m;
      if (texte.includes('\n')) ok({ enfant, instance, ...JSON.parse(texte) });
    });
    enfant.once('error', ko);
    setTimeout(() => ko(new Error('le cockpit n\'a pas démarré')), 15000).unref();
  });
  const fin = (enfant) => new Promise((ok) => {
    if (enfant.exitCode !== null) return ok(enfant.exitCode);
    const t = setTimeout(() => { enfant.kill(); ok('tué'); }, 10000);
    enfant.once('exit', (code) => { clearTimeout(t); ok(code); });
  });

  // 1. « Quitter » : réponse, puis sortie du processus (code 0), port fermé et fichier d'instance effacé.
  const a = await lancerProcessus(5000);
  assert.equal(JSON.parse(fs.readFileSync(a.instance, 'utf8')).port, a.port);
  let r = await poster(a, '/api/quitter', '{}');
  assert.deepEqual(JSON.parse(r.texte), { arret: true });
  assert.equal(await fin(a.enfant), 0);
  assert.equal(fs.existsSync(a.instance), false, 'instance.json effacé');
  await assert.rejects(requete(a.port, { chemin: '/sante', entetes: { Host: `127.0.0.1:${a.port}` } }));

  // 2. La fenêtre se ferme (signal de la page) : arrêt après le délai de grâce.
  const b = await lancerProcessus(150);
  const id = 'd'.repeat(32);
  await poster(b, '/api/fenetre', { id, ouverte: true });
  r = await poster(b, '/api/fenetre', { id, ouverte: false });
  assert.equal(JSON.parse(r.texte).arretAuto, true);
  assert.equal(await fin(b.enfant), 0);
  assert.equal(fs.existsSync(b.instance), false);
});

// ---------------------------------------------------------------------------
// Terminaux intégrés : pseudo-terminal ConPTY (node-pty), tampon circulaire, pont WebSocket, garde-fou de fermeture.
// Ce qui tourne dans le pseudo-terminal est un faux relais (jamais claude.exe) : il lit la tâche comme relais.js, montre
// le prompt en base64 (ConPTY peut réécrire les espaces en déplacements de curseur), lance un petit-enfant pour la chasse
// aux orphelins, renvoie en hexadécimal ce qu'il reçoit et sort au second Ctrl+C (sauf « TETU », qui l'ignore).

const terminauxModule = require('./terminaux');
const MOTEUR = terminauxModule.chargerMoteur();
const SANS_MOTEUR = MOTEUR.pty ? false : `node-pty ou ws absent (${MOTEUR.diagnostic.raison}) : ${MOTEUR.diagnostic.correction}`;
const WS = MOTEUR.ws;
const DOSSIER_FAUX = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-faux-relais-'));
process.on('exit', () => fs.rmSync(DOSSIER_FAUX, { recursive: true, force: true }));
const FAUX_RELAIS = path.join(DOSSIER_FAUX, 'faux-relais.js');
fs.writeFileSync(FAUX_RELAIS, [
  "const fs = require('fs'); const { spawn } = require('child_process');",
  'const [tache, drapeau] = process.argv.slice(2);',
  "const t = JSON.parse(fs.readFileSync(tache, 'utf8')); fs.unlinkSync(tache);",
  "const petit = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
  'const w = (s) => process.stdout.write(s);',
  "w('ARGS:' + Buffer.from(JSON.stringify(process.argv.slice(3))).toString('hex') + '\\r\\n');",
  "w('PROMPT:' + Buffer.from(t.prompt, 'utf8').toString('base64') + '\\r\\n');",
  "w('PETIT:' + petit.pid + ':\\r\\n');",
  "w('\\x1b[38;2;79;124;255mcouleur 24 bits\\x1b[0m\\r\\n');",
  // « MENU » dans le prompt : un menu à choix comme celui de Claude Code (AskUserQuestion), pour l'onglet Orchestrateur.
  "if (t.prompt.includes('MENU')) w('\\x1b[1mQuelle couleur pour le bouton ?\\x1b[22m\\r\\n\\u276f\\x1b[3G1.\\x1b[6GRouge\\r\\n\\x1b[3G2.\\x1b[6GBleu\\r\\n\\r\\nEnter to select \\u00b7 Esc to cancel\\r\\n');",
  // « REJOUER:<fixture> » dans le prompt : rejoue une vraie sortie de Claude Code capturée (fixtures/*.json), morceau par
  // morceau, sans le mode d'entrée win32 qu'elle active (sinon Ctrl+C n'arriverait plus en octet 3 au faux relais).
  'const rejeu = /REJOUER:([a-z0-9.-]{1,60})/.exec(t.prompt);',
  `if (rejeu) { const m = JSON.parse(fs.readFileSync(require('path').join(${JSON.stringify(path.join(__dirname, 'fixtures'))}, rejeu[1] + '.json'), 'utf8')).morceaux; let i = 0;`
    + " const suite = () => { if (i < m.length) { w(m[i++][1].replace(/\\x1b\\[\\?(?:9001|1004)[hl]/g, '')); setTimeout(suite, 5); } }; suite(); }",
  'process.stdin.setRawMode(true);',
  'let c = 0;',
  "process.stdin.on('data', (d) => {",
  "  if (d.length === 1 && d[0] === 3) { if (t.prompt.includes('TETU')) return; if (++c >= 2) process.exit(0); return; }",
  "  c = 0; w('RECU:' + d.toString('hex') + ':\\r\\n');",
  '});',
  "process.stdout.on('resize', () => w('TAILLE:' + process.stdout.columns + 'x' + process.stdout.rows + ':\\r\\n'));",
  'setInterval(() => {}, 1000);',
].join('\n'));

const sansEchappements = (t) => t.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[=>]/g, '');
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Processus enfants d'un pid (pour vérifier qu'aucun OpenConsole / conhost / node ne reste).
function enfantsDe(pid) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return String(r.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [p, ...nom] = l.split(' ');
    return { pid: Number(p), nom: nom.join(' ') };
  });
}

async function attendreQue(condition, ms = 10000, quoi = 'condition') {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    const v = await condition();
    if (v) return v;
    await pause(50);
  }
  throw new Error(`délai dépassé : ${quoi}`);
}

// Client WebSocket du test : comme la page dans l'application de bureau (Origin exact, protocole kaona-terminaux, jeton
// posé en en-tête par la session Electron, jamais par la page).
function client(s, { origine = s.origine, protocoles = [terminauxModule.PROTOCOLE], entetes = { 'X-Lanceur-Jeton': s.jeton } } = {}) {
  return new Promise((ok, ko) => {
    const ws = new WS(`ws://127.0.0.1:${s.port}${terminauxModule.CHEMIN_WS}`, protocoles, { origin: origine, perMessageDeflate: false, headers: entetes });
    const c = { ws, sortie: new Map(), etats: [], fins: [], tampons: new Map(), ferme: null };
    ws.on('message', (b) => {
      const m = JSON.parse(String(b));
      if (m.t === 'etat') c.etats.push(m);
      if (m.t === 'sortie') c.sortie.set(m.id, (c.sortie.get(m.id) || '') + m.d);
      if (m.t === 'tampon') c.tampons.set(m.id, m.d);
      if (m.t === 'fin') c.fins.push(m);
    });
    ws.on('close', (code) => { c.ferme = code; });
    ws.once('open', () => ok(c));
    ws.once('unexpected-response', (req, res) => ko(new Error(`refus ${res.statusCode}`)));
    ws.once('error', ko);
  });
}
const envoyerWs = (c, objet) => c.ws.send(JSON.stringify(objet));
const texteDe = (c, id) => sansEchappements((c.tampons.get(id) || '') + (c.sortie.get(id) || ''));

// Upgrade WebSocket « à la main » : seul le statut de la réponse compte.
function upgrade(port, entetes, chemin = terminauxModule.CHEMIN_WS) {
  return new Promise((ok, ko) => {
    const headers = Object.fromEntries(Object.entries({
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...entetes,
    }).filter(([, v]) => v !== undefined));
    const req = http.request({ host: '127.0.0.1', port, path: chemin, headers });
    req.on('upgrade', (res, socket) => { socket.destroy(); ok({ statut: res.statusCode, entetes: res.headers }); });
    req.on('response', (res) => { let t = ''; res.on('data', (m) => { t += m; }); res.on('end', () => ok({ statut: res.statusCode, texte: t })); });
    req.on('error', ko);
    req.end();
  });
}

test('terminaux : tampon circulaire borné, coupé après un saut de ligne', () => {
  const t = terminauxModule.creerTampon(100);
  for (let i = 0; i < 40; i++) t.ajouter(`ligne ${i}\r\n`);
  const texte = t.texte();
  assert.ok(texte.length <= 100, `${texte.length}`);
  assert.ok(texte.endsWith('ligne 39\r\n'));
  assert.match(texte, /^ligne \d+\r\n/, 'commence au début d\'une ligne');
  const gros = terminauxModule.creerTampon(50);
  gros.ajouter('x'.repeat(500));
  assert.equal(gros.texte(), 'x'.repeat(50));
  assert.equal(gros.taille(), 50);
  assert.equal(terminauxModule.TAMPON_MAX, 512 * 1024);
});

test('terminaux : sans node-pty, diagnostic précis, la console externe marche toujours', async () => {
  const absent = (nom) => { const e = new Error(`Cannot find module '${nom}'`); e.code = 'MODULE_NOT_FOUND'; throw e; };
  let d = terminauxModule.chargerMoteur({ requerir: absent }).diagnostic;
  assert.equal(d.etat, 'indisponible');
  assert.match(d.raison, /node-pty n'est pas installé/);
  // Le dossier réel de l'installation, quel que soit son nom (clone renommé compris).
  assert.equal(d.correction, `npm install dans ${__dirname}`);
  d = terminauxModule.chargerMoteur({ requerir: () => { throw new Error('The module was compiled against a different Node.js version\nNODE_MODULE_VERSION 115'); } }).diagnostic;
  assert.match(d.raison, /node-pty ne se charge pas : The module was compiled against a different Node\.js version$/);
  assert.match(d.correction, /ABI \d+/);
  d = terminauxModule.chargerMoteur({ requerir: (n) => (n === 'ws' ? absent(n) : { spawn() {} }) }).diagnostic;
  assert.match(d.raison, /ws .*n'est pas installé/);
  assert.match(terminauxModule.chargerMoteur({ plateforme: 'linux' }).diagnostic.raison, /linux/);
  assert.match(terminauxModule.chargerMoteur({ plateforme: 'win32', version: '10.0.17134' }).diagnostic.raison, /17763/);

  // Le cockpit démarre quand même : terminal intégré refusé (503) avec la raison, console externe intacte.
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, chargementTerminaux: terminauxModule.chargerMoteur({ requerir: absent }) });
  try {
    let r = await requete(s.port, { chemin: '/api/terminaux', entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    assert.equal(r.statut, 200);
    assert.equal(JSON.parse(r.texte).moteur.etat, 'indisponible');
    r = await poster(s, '/api/terminal/lancer', { profil: 'api', prompt: 'x' });
    assert.equal(r.statut, 503);
    assert.match(JSON.parse(r.texte).erreur, /node-pty n'est pas installé .*npm install.*console externe/);
    r = await poster(s, '/api/lancer', { profil: 'api', prompt: 'x' });
    if (ESTWIN) {
      assert.equal(r.statut, 200, 'la console externe marche sans node-pty');
      assert.equal(JSON.parse(r.texte).essai, true);
    } else {
      // Sur le Mac, pas de console externe : sans node-pty, rien ne se lance, et la réponse le dit.
      assert.equal(r.statut, 501, r.texte);
      assert.match(JSON.parse(r.texte).erreur, /console externe : Windows seulement/);
    }
    r = await upgrade(s.port, { Host: `127.0.0.1:${s.port}`, Origin: s.origine, 'Sec-WebSocket-Protocol': 'kaona-terminaux', 'X-Lanceur-Jeton': s.jeton });
    assert.equal(r.statut, 503);
  } finally {
    s.serveur.close();
  }
});

test('WebSocket : refusé hors 127.0.0.1, avec un mauvais Host, une mauvaise Origin ou un mauvais jeton', async (t) => {
  // Contrôle de l'appelant, sans réseau : une adresse du LAN, l'IPv6 locale ou rien du tout sont refusés.
  const controle = { hote: '127.0.0.1:5000', origine: 'http://127.0.0.1:5000', jeton: 'a'.repeat(64), cookie: { nom: 'kaona_orchestrator_5000', valeur: 'b'.repeat(64) } };
  const req = (adresse, entetes = {}, url = terminauxModule.CHEMIN_WS) => ({
    socket: { remoteAddress: adresse }, url,
    headers: Object.fromEntries(Object.entries({ host: controle.hote, origin: controle.origine, 'sec-websocket-protocol': 'kaona-terminaux', 'x-lanceur-jeton': controle.jeton, ...entetes }).filter(([, v]) => v !== undefined)),
  });
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1'), controle), null);
  // (08/12, audit P1-1) Plus de jeton dans Sec-WebSocket-Protocol : en-tête (application de bureau) ou cookie de session
  // (mode navigateur, même origine seulement).
  const sansJeton = { 'x-lanceur-jeton': undefined };
  const cookie = `${controle.cookie.nom}=${controle.cookie.valeur}`;
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { ...sansJeton, 'sec-websocket-protocol': `kaona-terminaux, jeton.${controle.jeton}` }), controle).statut, 403, 'jeton dans le protocole : plus accepté');
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { ...sansJeton, cookie }), controle), null, 'cookie de session, Origin exact');
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { ...sansJeton, cookie, 'sec-fetch-site': 'same-origin' }), controle), null);
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { ...sansJeton, cookie, 'sec-fetch-site': 'same-site' }), controle).statut, 403, 'autre port de 127.0.0.1');
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { ...sansJeton, cookie: `${controle.cookie.nom}=${'0'.repeat(64)}` }), controle).statut, 403, 'mauvais cookie');
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { ...sansJeton, cookie }), { ...controle, cookie: null }).statut, 403, 'aucun cookie possible (application de bureau)');
  for (const a of ['172.16.1.22', '10.0.0.5', '::1', '127.0.0.2', undefined]) {
    assert.deepEqual(terminauxModule.verifierUpgrade(req(a), controle), { statut: 403, erreur: 'appelant refusé' }, String(a));
  }
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', { host: 'localhost:5000' }), controle).statut, 421);
  assert.equal(terminauxModule.verifierUpgrade(req('127.0.0.1', {}, `${terminauxModule.CHEMIN_WS}?jeton=${controle.jeton}`), controle).statut, 404);

  if (SANS_MOTEUR) return t.skip(SANS_MOTEUR);
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const hote = `127.0.0.1:${s.port}`;
    const bons = { Host: hote, Origin: s.origine, 'Sec-WebSocket-Protocol': 'kaona-terminaux', 'X-Lanceur-Jeton': s.jeton };
    const cas = [
      [{ ...bons, Host: `localhost:${s.port}` }, 421, 'Host localhost'],
      [{ ...bons, Host: 'kaona.Portfolio' }, 421, 'Host public'],
      [{ ...bons, Origin: undefined }, 403, 'sans Origin'],
      [{ ...bons, Origin: 'https://kaona.Portfolio' }, 403, 'Origin du site'],
      [{ ...bons, Origin: `http://localhost:${s.port}` }, 403, 'Origin localhost'],
      [{ ...bons, Origin: 'null' }, 403, 'Origin null'],
      [{ ...bons, 'Sec-WebSocket-Protocol': undefined }, 403, 'sans protocole'],
      [{ ...bons, 'X-Lanceur-Jeton': undefined }, 403, 'sans jeton'],
      [{ ...bons, 'X-Lanceur-Jeton': '0'.repeat(64) }, 403, 'mauvais jeton'],
      [{ ...bons, 'Sec-WebSocket-Protocol': `jeton.${s.jeton}`, 'X-Lanceur-Jeton': undefined }, 403, 'jeton dans le protocole (plus accepté)'],
      [{ ...bons, 'Sec-WebSocket-Protocol': `kaona-terminaux, jeton.${s.jeton}`, 'X-Lanceur-Jeton': undefined }, 403, 'jeton dans le protocole, avec kaona-terminaux'],
      [{ ...bons, 'X-Lanceur-Jeton': undefined, Cookie: `kaona_orchestrator_${s.port}=${'0'.repeat(64)}` }, 403, 'cookie inventé'],
    ];
    for (const [entetes, statut, quoi] of cas) {
      const r = await upgrade(s.port, entetes);
      assert.equal(r.statut, statut, quoi);
    }
    assert.equal((await upgrade(s.port, bons, '/ws/autre')).statut, 404);
    assert.equal((await upgrade(s.port, bons, `${terminauxModule.CHEMIN_WS}?jeton=${s.jeton}`)).statut, 404, 'jeton dans l\'URL refusé');
    // Le bon appel : 101, et le serveur ne renvoie que le nom du protocole, jamais le jeton.
    const r = await upgrade(s.port, bons);
    assert.equal(r.statut, 101);
    assert.equal(r.entetes['sec-websocket-protocol'], 'kaona-terminaux');
    // Messages : liste fermée, une clé de plus ou un type inconnu coupe la connexion.
    assert.throws(() => terminauxModule.lireMessage(Buffer.from('{}'), true), /binaire/);
    assert.throws(() => terminauxModule.lireMessage('{"t":"exec","id":"0123456789abcdef"}', false), /type inconnu/);
    assert.throws(() => terminauxModule.lireMessage('{"t":"entree","id":"0123456789abcdef","d":"x","cmd":"calc"}', false), /clés attendues/);
    assert.throws(() => terminauxModule.lireMessage('{"t":"suivre","id":"../x"}', false), /id invalide/);
    const c = await client(s);
    envoyerWs(c, { t: 'entree', id: '0123456789abcdef', d: 'x', commande: 'calc' });
    await attendreQue(() => c.ferme !== null, 5000, 'connexion coupée');
    assert.equal(c.ferme, 1008);
  } finally {
    s.serveur.close();
  }
});

test('PTY : lancement, Maj+Tab et Échap, redimensionnement, tampon, anti-collision et arrêt propre sans orphelin', { skip: SANS_MOTEUR, timeout: 90000 }, async () => {
  const s = await demarrer({ essai: false, ouvrirNavigateur: false, journal: () => {}, relaisPty: FAUX_RELAIS, quitter: () => {}, dossierActifs: DOSSIER_ACTIFS_ESSAI });
  try {
    let r = await requete(s.port, { chemin: '/api/terminaux', entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    const moteur = JSON.parse(r.texte).moteur;
    assert.equal(moteur.etat, 'pret', JSON.stringify(moteur));
    // Windows : conpty.dll livré avec node-pty ; Mac : PTY Unix.
    assert.equal(moteur.mode, ESTWIN ? 'conpty.dll' : 'PTY Unix');

    // Lancement : mêmes vérifications qu'en console (liste fermée), puis le relais dans le pseudo-terminal.
    r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', prompt: PROMPT_PIEGE, args: ['--dangerously-skip-permissions'] });
    assert.equal(r.statut, 400, 'clé en trop refusée');
    r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', prompt: PROMPT_PIEGE });
    assert.equal(r.statut, 200, r.texte);
    const lance = JSON.parse(r.texte);
    assert.equal(lance.terminal, 'cockpit');
    assert.match(lance.session, /^[0-9a-f]{16}$/);
    assert.deepEqual(lance.args.slice(-2), ['--', PROMPT_PIEGE]);
    const id = lance.session;

    const c = await client(s);
    envoyerWs(c, { t: 'suivre', id });
    await attendreQue(() => /PETIT:\d+:/.test(texteDe(c, id)), 15000, 'sortie du faux relais');
    const texte = texteDe(c, id);
    // Le prompt arrive octet pour octet par le fichier de tâche ; la ligne de commande ne porte que --integre.
    assert.equal(Buffer.from(/PROMPT:([A-Za-z0-9+/=]+)/.exec(texte)[1], 'base64').toString('utf8'), PROMPT_PIEGE);
    assert.deepEqual(JSON.parse(Buffer.from(/ARGS:([0-9a-f]+)/.exec(texte)[1], 'hex').toString()), ['--integre']);
    assert.ok(!texte.includes('\x1b[c'), 'la question DA1 de conpty.dll ne part pas vers la page');
    assert.match(c.sortie.get(id) + (c.tampons.get(id) || ''), /\x1b\[38;2;79;124;255m/, 'couleurs 24 bits transmises');
    const petit = Number(/PETIT:(\d+):/.exec(texte)[1]);
    const session = c.etats.at(-1).sessions.find((x) => x.id === id);
    assert.equal(session.profil, 'app-web');
    const relais = session.pid;
    assert.ok(noyau.pidVivant(relais) && noyau.pidVivant(petit));

    // Touches interactives, telles quelles.
    for (const [touche, hex] of [['\x1b[Z', '1b5b5a'], ['\x1b', '1b'], ['é', 'c3a9']]) {
      envoyerWs(c, { t: 'entree', id, d: touche });
      await attendreQue(() => texteDe(c, id).includes(`RECU:${hex}:`), 8000, `touche ${hex}`);
    }
    // Redimensionnement : le processus le voit, l'état le dit.
    envoyerWs(c, { t: 'taille', id, cols: 97, rows: 31 });
    await attendreQue(() => texteDe(c, id).includes('TAILLE:97x31:'), 8000, 'resize');
    await attendreQue(() => c.etats.some((e) => e.sessions.some((x) => x.id === id && x.cols === 97 && x.rows === 31)), 5000, 'état 97x31');

    // Tampon : une nouvelle connexion (onglet changé, page rechargée) retrouve l'historique récent.
    c.ws.close();
    const c2 = await client(s);
    envoyerWs(c2, { t: 'suivre', id });
    await attendreQue(() => c2.tampons.has(id), 5000, 'tampon');
    assert.match(sansEchappements(c2.tampons.get(id)), /PROMPT:[\s\S]*RECU:1b5b5a:[\s\S]*TAILLE:97x31:/);

    // Statut : sans sortie depuis 4 s, la session est « en attente ».
    await attendreQue(() => c2.etats.some((e) => e.sessions.some((x) => x.id === id && x.statut === 'attente')), 9000, 'statut attente');

    // Anti-collision : une session intégrée occupe le dépôt, une seconde sans worktree est refusée (409).
    r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', prompt: 'autre chantier' });
    assert.equal(r.statut, 409);
    assert.match(JSON.parse(r.texte).erreur, /même dépôt sans worktree/);
    r = await requete(s.port, { chemin: '/api/chantiers', entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    assert.ok(JSON.parse(r.texte).sessions.some((x) => x.integre && x.profil === 'app-web'), 'la session apparaît dans Chantiers');

    // Taille hors bornes : connexion coupée, rien ne change.
    envoyerWs(c2, { t: 'taille', id, cols: 5000, rows: 31 });
    await attendreQue(() => c2.ferme !== null, 5000, 'connexion coupée');
    assert.equal(c2.ferme, 1008);

    // Une session vivante ne se retire pas ; l'arrêt propre (Ctrl+C deux fois) la termine avec tout son arbre.
    r = await poster(s, '/api/terminal/retirer', { id });
    assert.equal(r.statut, 409);
    r = await poster(s, '/api/terminal/arreter', { id: 'x' });
    assert.equal(r.statut, 400);
    // Hôte OpenConsole (conpty.dll) : Windows seulement ; un PTY Unix n'a pas de processus hôte.
    const ptyHotes = ESTWIN ? enfantsDe(process.pid).filter((p) => /OpenConsole/i.test(p.nom)) : [];
    if (ESTWIN) assert.equal(ptyHotes.length, 1, 'un hôte OpenConsole (conpty.dll) pour la session');
    r = await poster(s, '/api/terminal/arreter', { id });
    assert.equal(r.statut, 200);
    const fin = JSON.parse(r.texte).session;
    assert.equal(fin.statut, 'arretee');
    assert.equal(fin.code, 0);
    await attendreQue(() => !noyau.pidVivant(relais) && !noyau.pidVivant(petit), 8000, 'relais et petit-enfant terminés');
    await attendreQue(() => ptyHotes.every((p) => !noyau.pidVivant(p.pid)), 8000, 'hôte du pseudo-terminal fermé');
    r = await poster(s, '/api/terminal/retirer', { id });
    assert.equal(r.statut, 200);
    assert.equal(s.terminaux.liste().length, 0);
  } finally {
    await s.arreter('fin du test');
  }
});

test('garde-fou de fermeture : Quitter refusé tant que des terminaux tournent, arrêt confirmé sans aucun orphelin', { skip: SANS_MOTEUR, timeout: 120000 }, async (t) => {
  // Si une vérification échoue en route, le cockpit enfant et tout son arbre sont tués : rien ne reste après le test.
  const cockpits = [];
  t.after(() => {
    for (const e of cockpits) {
      if (e.exitCode !== null) continue;
      if (ESTWIN) spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(e.pid), '/T', '/F'], { windowsHide: true });
      else e.kill('SIGKILL');
    }
  });
  // Un vrai processus cockpit (mode fenêtre), comme au double-clic, avec le faux relais.
  const lancerCockpit = (graceMs, graceTerminauxMs) => new Promise((ok, ko) => {
    const script = [
      "const { demarrer } = require(process.argv[1]);",
      `demarrer({ essai: false, ouvrirNavigateur: false, fenetre: true, journal: () => {}, graceFermetureMs: ${graceMs}, graceTerminauxMs: ${graceTerminauxMs}, relaisPty: process.argv[2], dossierActifs: process.argv[3] })`,
      "  .then((s) => process.stdout.write(JSON.stringify({ port: s.port, origine: s.origine, jeton: s.jeton }) + '\\n'));",
    ].join('\n');
    const enfant = require('child_process').spawn(process.execPath, ['-e', script, path.join(__dirname, 'serveur.js'), FAUX_RELAIS, DOSSIER_ACTIFS_ESSAI], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
    });
    cockpits.push(enfant);
    let texte = '';
    enfant.stdout.on('data', (m) => {
      texte += m;
      if (texte.includes('\n')) ok({ enfant, ...JSON.parse(texte) });
    });
    enfant.once('error', ko);
    setTimeout(() => ko(new Error('le cockpit n\'a pas démarré')), 15000).unref();
  });
  const finDe = (enfant, ms = 30000) => new Promise((ok) => {
    if (enfant.exitCode !== null) return ok(enfant.exitCode);
    const t = setTimeout(() => { enfant.kill(); ok('tué'); }, ms);
    enfant.once('exit', (code) => { clearTimeout(t); ok(code); });
  });
  // Lance des sessions et relève tous les processus à surveiller : relais, petit-enfant, hôte du pseudo-terminal.
  const lancerSessions = async (a, prompts) => {
    const c = await client(a);
    const ids = [];
    for (const [profil, prompt] of prompts) {
      const r = await poster(a, '/api/terminal/lancer', { profil, prompt });
      assert.equal(r.statut, 200, r.texte);
      const id = JSON.parse(r.texte).session;
      ids.push(id);
      envoyerWs(c, { t: 'suivre', id });
    }
    const pids = [];
    for (const id of ids) {
      await attendreQue(() => /PETIT:\d+:/.test(texteDe(c, id)), 15000, 'sortie du faux relais');
      pids.push(Number(/PETIT:(\d+):/.exec(texteDe(c, id))[1]));
      pids.push(c.etats.at(-1).sessions.find((x) => x.id === id).pid);
    }
    // Hôtes OpenConsole : Windows seulement (un PTY Unix n'en a pas).
    const hotes = ESTWIN ? enfantsDe(a.enfant.pid).filter((p) => /OpenConsole/i.test(p.nom)).map((p) => p.pid) : [];
    if (ESTWIN) assert.equal(hotes.length, prompts.length, 'un hôte de pseudo-terminal par session');
    for (const p of pids) assert.ok(noyau.pidVivant(p), `pid ${p} vivant avant l'arrêt`);
    c.ws.close();
    return [...pids, ...hotes];
  };

  // 1. Quitter : 409 avec le nombre de terminaux, confirmation stricte, puis arrêt de tout (la session « TETU » ignore
  //    Ctrl+C : son arbre est tué), sortie du processus et aucun processus restant.
  const a = await lancerCockpit(5000, 15000);
  const surveilles = await lancerSessions(a, [['api', 'premier'], ['docs', 'TETU : ignore Ctrl+C']]);
  let r = await poster(a, '/api/quitter', {});
  assert.equal(r.statut, 409);
  assert.equal(JSON.parse(r.texte).terminauxActifs, 2);
  for (const corps of [{ forcer: true }, { arreterTerminaux: 'oui' }, { arreterTerminaux: true, forcer: true }]) {
    r = await poster(a, '/api/quitter', corps);
    assert.equal(r.statut, 400, JSON.stringify(corps));
  }
  r = await poster(a, '/api/quitter', { arreterTerminaux: true });
  assert.equal(r.statut, 200);
  assert.deepEqual(JSON.parse(r.texte), { arret: true, terminauxArretes: 2 });
  assert.equal(await finDe(a.enfant), 0);
  await attendreQue(() => surveilles.every((p) => !noyau.pidVivant(p)), 10000, `aucun orphelin (${surveilles.filter((p) => noyau.pidVivant(p)).join(', ')})`);

  // 2. La fenêtre se ferme (confirmation du navigateur donnée) : après le délai, terminaux arrêtés et cockpit fermé.
  const b = await lancerCockpit(100, 400);
  const surveillesB = await lancerSessions(b, [['mobile', 'fenêtre fermée']]);
  const fen = 'e'.repeat(32);
  await poster(b, '/api/fenetre', { id: fen, ouverte: true });
  r = await poster(b, '/api/fenetre', { id: fen, ouverte: false });
  assert.equal(JSON.parse(r.texte).arretAuto, true);
  assert.equal(await finDe(b.enfant), 0);
  await attendreQue(() => surveillesB.every((p) => !noyau.pidVivant(p)), 10000, 'aucun orphelin après la fermeture de la fenêtre');
});

test('CSP : nonce de style tiré à chaque page, WebSocket nommé, xterm.js servi depuis le cockpit', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const hote = `127.0.0.1:${s.port}`;
    const pages = [await requete(s.port, { entetes: { Host: hote } }), await requete(s.port, { entetes: { Host: hote } })];
    const nonces = pages.map((p) => {
      const csp = p.entetes['content-security-policy'];
      assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
      assert.match(csp, new RegExp(`connect-src 'self' ws://127\\.0\\.0\\.1:${s.port}(;|$)`));
      const n = /style-src 'self' 'nonce-([A-Za-z0-9+/=]{20,})'/.exec(csp)[1];
      assert.ok(p.texte.includes(`<meta name="style-nonce" content="${n}">`), 'le nonce de la page est celui de la CSP');
      return n;
    });
    assert.notEqual(nonces[0], nonces[1], 'un nonce par réponse');
    // Une réponse JSON garde la CSP de base, sans nonce ni WebSocket.
    const json = await requete(s.port, { chemin: '/sante', entetes: { Host: hote } });
    // (09/12) font-src 'self' : la police Inter, servie par le cockpit lui-même, et rien d'autre.
    assert.equal(json.entetes['content-security-policy'], "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    for (const [chemin, type] of [['/vendor/xterm/xterm.js', 'text/javascript'], ['/vendor/xterm/addon-fit.js', 'text/javascript'], ['/vendor/xterm/xterm.css', 'text/css'], ['/terminaux-vue.js', 'text/javascript'],
      ['/orchestrateur-vue.js', 'text/javascript'], ['/orchestrateur-claude-vue.js', 'text/javascript'], ['/parametres-vue.js', 'text/javascript'], ['/icone.png', 'image/png'],
      ['/i18n.js', 'text/javascript'], ['/i18n-en.js', 'text/javascript'], ['/fonts/inter-latin.woff2', 'font/woff2'], ['/fonts/inter-latin-ext.woff2', 'font/woff2']]) {
      const r = await requete(s.port, { chemin, entetes: { Host: hote } });
      assert.equal(r.statut, 200, chemin);
      assert.ok(r.entetes['content-type'].startsWith(type), chemin);
    }
    // La police arrive octet pour octet (lue en binaire, jamais en texte).
    for (const nom of ['inter-latin.woff2', 'inter-latin-ext.woff2']) {
      const octets = await new Promise((ok, ko) => {
        http.get({ host: '127.0.0.1', port: s.port, path: `/fonts/${nom}`, headers: { Host: hote } }, (res) => {
          const m = [];
          res.on('data', (x) => m.push(x));
          res.on('end', () => ok(Buffer.concat(m)));
        }).on('error', ko);
      });
      assert.ok(octets.equals(fs.readFileSync(path.join(__dirname, 'public', 'fonts', nom))), nom);
      assert.equal(octets.subarray(0, 4).toString('latin1'), 'wOF2', nom);
    }
    for (const chemin of ['/vendor/xterm/../../serveur.js', '/vendor/xterm/', '/vendor/xterm/LICENSE', '/node_modules/ws/package.json', '/config.json', '/ordres.json',
      '/fonts/', '/fonts/OFL.txt', '/fonts/../serveur.js', '/fonts/inter.woff2']) {
      assert.equal((await requete(s.port, { chemin, entetes: { Host: hote } })).statut, 404, chemin);
    }
  } finally {
    s.serveur.close();
  }
  // Copie locale, versionnée, sans carte de sources (rien ne se charge d'ailleurs).
  const xterm = fs.readFileSync(path.join(__dirname, 'public', 'vendor', 'xterm', 'xterm.js'), 'utf8');
  assert.doesNotMatch(xterm, /sourceMappingURL/);
  assert.match(fs.readFileSync(path.join(__dirname, 'public', 'vendor', 'xterm', 'LICENSE'), 'utf8'), /Permission is hereby granted, free of charge/);
  const paquet = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  assert.deepEqual(paquet.dependencies, { 'node-pty': '1.1.0', ws: '8.23.1' }, 'versions exactes');
  // Ordre des scripts : la langue (i18n.js puis son dictionnaire anglais, dans <head>, avant le premier rendu), xterm,
  // son FitAddon, la vue des terminaux, celles de l'Orchestrateur, les Paramètres, puis l'application.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['/i18n.js', '/i18n-en.js', '/vendor/xterm/xterm.js', '/vendor/xterm/addon-fit.js', '/terminaux-vue.js', '/orchestrateur-vue.js', '/orchestrateur-claude-vue.js', '/parametres-vue.js', '/aura-g.js', '/coque-g.js', '/raccourcis-regles.js', '/raccourcis.js', '/app.js']);
  assert.ok(html.indexOf('<script src="/i18n-en.js">') < html.indexOf('</head>'), 'langue chargée avant le corps');
});

// ---------------------------------------------------------------------------
// Kaolu Orchestrator : titre des chantiers, suivi de la sortie (étape, dernière action, attente), réponse rapide,
// Arrêter & fermer, Fermer les terminés, orchestrateur Web.

test('titre : clé facultative du lot, une ligne de 80 caractères au plus, repli sur « Objectif : … » du prompt', () => {
  const lot = noyau.extraireLot(JSON.stringify([
    { profil: 'api', titre: '  Bouton de partage  ', prompt: 'Objectif : autre chose.' },
    { profil: 'boutique', prompt: 'b' },
  ]), PROFILS_ESSAI);
  assert.deepEqual(lot, [
    { profil: 'api', compte: 'principal', prompt: 'Objectif : autre chose.', titre: 'Bouton de partage' },
    { profil: 'boutique', compte: 'principal', prompt: 'b' },
  ], 'titre rogné ; absent, rien d\'ajouté');
  const ext = (titre) => () => noyau.extraireLot(JSON.stringify([{ profil: 'api', prompt: 'a', titre }]), PROFILS_ESSAI);
  const L = String.fromCharCode(0x2028);
  for (const mauvais of [42, '', '   ', 'x'.repeat(81), 'deux\nlignes', `a${L}b`, 'tab\tulé', 'nul\u0000', ['t'], { t: 1 }, null]) {
    assert.throws(ext(mauvais), /titre/, JSON.stringify(mauvais));
  }
  assert.equal(noyau.validerTitre('x'.repeat(80)), 'x'.repeat(80));
  assert.equal(noyau.TITRE_MAX, 80);

  // Repli : la phrase « Objectif : … » du prompt (gras, puce ou citation tolérés), coupée à la première phrase.
  assert.equal(noyau.titreDuPrompt('Contexte.\nObjectif : corriger le bouton de partage. Puis tester.\nÉtapes : …'), 'Corriger le bouton de partage');
  assert.equal(noyau.titreDuPrompt('- **Objectif :** publier la v2.4.5 sur le Store'), 'Publier la v2.4.5 sur le Store');
  assert.equal(noyau.titreDuPrompt('> objectifs: migrer api vers Node 22'), 'Migrer api vers Node 22');
  const long = noyau.titreDuPrompt(`Objectif : ${'mot '.repeat(40)}`);
  assert.ok(long.length <= 60 && long.endsWith('…'), long);
  assert.equal(noyau.titreDuPrompt('Pas de ligne dédiée ici : rien à prendre'), null);
  const profil = PROFILS_ESSAI.find((p) => p.id === 'api');
  assert.equal(noyau.titreChantier(undefined, 'Objectif : réparer x', profil), 'Réparer x');
  assert.equal(noyau.titreChantier('Mon titre', 'Objectif : réparer x', profil), 'Mon titre');
  assert.equal(noyau.titreChantier(undefined, 'sans objectif', profil), profil.label);
  assert.throws(() => noyau.titreChantier('a\nb', 'x', profil), /titre/);
});

test('titre : vérifié à l\'aperçu, jamais dans les arguments de claude.exe ni dans la tâche', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    let r = await poster(s, '/api/apercu', { profil: 'api', titre: 'Bouton de partage', prompt: 'Objectif : autre.' });
    assert.equal(r.statut, 200, r.texte);
    let a = JSON.parse(r.texte);
    assert.equal(a.titre, 'Bouton de partage');
    assert.ok(!JSON.stringify(a.args).includes('Bouton de partage'), 'le titre ne part pas à claude.exe');
    r = await poster(s, '/api/apercu', { profil: 'api', prompt: 'Objectif : réparer le lecteur. Ensuite…' });
    assert.equal(JSON.parse(r.texte).titre, 'Réparer le lecteur');
    r = await poster(s, '/api/apercu', { profil: 'api', prompt: 'rien' });
    assert.equal(JSON.parse(r.texte).titre, PROFILS_ESSAI.find((p) => p.id === 'api').label);
    for (const titre of ['', 'x'.repeat(81), 'a\r\nb', 7]) {
      r = await poster(s, '/api/apercu', { profil: 'api', titre, prompt: 'p' });
      assert.equal(r.statut, 400, JSON.stringify(titre));
      assert.match(JSON.parse(r.texte).erreur, /titre/);
    }
    r = await poster(s, '/api/terminal/lancer-tout', { cartes: [{ profil: 'api', titre: 'a\nb', prompt: 'p' }] });
    assert.ok(r.statut === 400 || JSON.parse(r.texte).resultats.every((x) => !x.ok), 'lot avec un titre invalide refusé');
  } finally {
    s.serveur.close();
  }
  // La tâche écrite pour le relais garde ses clés fermées : le titre n'y entre pas.
  const tache = fs.readFileSync(path.join(__dirname, 'noyau.js'), 'utf8');
  // (09/12) `session` : l'id de session d'une carte lancée dans le cockpit (`--session-id`), jamais le titre.
  assert.match(tache, /clesAutorisees\(tache, \['v', 'profil', 'compte', 'prompt', 'cree', 'reglages'\], \['orchestrateur', 'session'\], 'tâche'\)/);
});

// SORTIE_MENU et SORTIE_CONFIANCE sont des sorties réelles de Claude Code 2.1 dans ConPTY (04/12), le chemin local et le
// lien du guide de sécurité retirés : mots placés par ESC [ n G, couleurs 24 bits, rendu partiel (« n\x1b[28Gvigate »,
// « Esc to \x1b[45Gancel »). SORTIE_TRAVAIL et SORTIE_FIN sont écrites d'après les mêmes captures.
const SORTIE_MENU = '\x1b[?25l\x1b[H\r\x1b[18B' + '─'.repeat(60) + '\r\x1b[1B\x1b[48;2;177;185;249m\x1b[38;2;0;0;0m ☐ Couleur \r\x1b[2B\x1b[39m\x1b[49m\x1b[1mQuelle couleur pour le bouton ?\r\x1b[2B\x1b[22m'
  + '\x1b[38;2;177;185;249m❯\x1b[3G\x1b[38;2;153;153;153m1.\x1b[6G\x1b[38;2;177;185;249mRouge\r\x1b[1B\x1b[39m \x1b[3G   \x1b[38;2;153;153;153mBouton rouge\x1b[39m\x1b[K\r\x1b[2C\x1b[1B\x1b[38;2;153;153;153m2.\x1b[6G\x1b[39mBleu\x1b[104G\x1b[K'
  + '\r\x1b[1B     \x1b[38;2;153;153;153mBouton bleu\x1b[39m\x1b[K\r\x1b[1B  \x1b[38;2;153;153;153m3. Type something.\r\x1b[1B' + '─'.repeat(60) + '\r\x1b[2C\x1b[1B\x1b[39m4. Chat about this\x1b[K'
  + '\r\x1b[2B\x1b[38;2;153;153;153mEnter to select ·\x1b[19G↑/↓ to n\x1b[28Gvigate · Esc to \x1b[45Gancel\x1b[39m\x1b[K\x1b[32;1H\x1b[24;1H\x1b]0;✳ Couleur du bouton\x1b\\';
const SORTIE_CONFIANCE = '\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h\x1b]0;claude\x1b\\\x1b7\x1b[r\x1b8\x1b[?25h\x1b[?25l\x1b[?2004h\r\n\x1b[38;2;255;193;7m' + '─'.repeat(60) + '\x1b[39m\r\n'
  + '\x1b[2G\x1b[38;2;255;193;7m\x1b[1mAccessing\x1b[12Gworkspace:\x1b[22m\x1b[39m\r\n\r\n\x1b[2G\x1b[1mE:\\exemple\\dossier\x1b[22m\r\n\r\n'
  + '\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:\x1b[22GIs\x1b[25Gthis\x1b[30Ga\x1b[32Gproject\x1b[40Gyou\x1b[44Gcreated\x1b[52Gor\x1b[55Gone\x1b[59Gyou\x1b[63Gtrust?\x1b[70G(Like\x1b[76Gyour\x1b[81Gown\x1b[85Gcode,\x1b[91Ga\x1b[93Gwell-known\x1b[104Gopen\x1b[109Gsource\r\n'
  + '\x1b[2Gproject,\x1b[11Gor\x1b[14Gwork\x1b[19Gfrom\x1b[24Gyour\x1b[29Gteam).\x1b[36GIf\x1b[39Gnot,\x1b[44Gtake\x1b[49Ga\x1b[51Gmoment\x1b[58Gto\x1b[61Greview\x1b[68Gwhat\'s\x1b[75Gin\x1b[78Gthis\x1b[83Gfolder\x1b[90Gfirst.\r\n\r\n'
  + '\x1b[2GClaude\x1b[9GCode\'ll\x1b[17Gbe\x1b[20Gable\x1b[25Gto\x1b[28Gread,\x1b[34Gedit,\x1b[40Gand\x1b[44Gexecute\x1b[52Gfiles\x1b[58Ghere.\r\n\r\n'
  + '\x1b[2G\x1b[38;2;153;153;153mSecurity guide\x1b[39m\r\n\r\n'
  + '\x1b[2G\x1b[38;2;177;185;249m❯\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\n\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\n\r\n'
  + '\x1b[2G\x1b[38;2;153;153;153mEnter\x1b[8Gto\x1b[11Gconfirm\x1b[19G·\x1b[21GEsc\x1b[25Gto\x1b[28Gcancel\x1b[39m\r\n\x1b[1C\x1b[4A\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c';
const SORTIE_TRAVAIL = '\x1b[38;2;255;255;255m●\x1b[3G\x1b[1mWrite\x1b[22m(note.txt)\r\n  ⎿ \x1b[6GWrote 1 lines to note.txt\r\n\x1b[38;2;215;119;87m✶\x1b[39m Churning… \x1b[38;2;153;153;153m(esc to interrupt)\x1b[39m\r\n';
const SORTIE_FIN = '\r\n\x1b[38;2;255;255;255m●\x1b[3GJ\'ai créé note.txt avec le texte demandé.\x1b[50GQue veux-tu que je fasse ensuite ?\r\n\r\n\x1b[38;2;215;119;87m✻\x1b[39m Churned for 1s · done 7:51 PM\r\n';

test('suivi : la bannière facultative « Teach auto mode » après une fin de tour n\'est pas un choix', () => {
  const suivi = require('./suivi');
  const BANNIERE = '\r\n\x1b[38;2;255;255;255m●\x1b[3GJ\'ai fini : tout est fusionné.\r\n\r\n\x1b[38;2;215;119;87m✻\x1b[39m Baked for 4s · done 9:14 PM\r\n'
    + '\x1b[3GTeach\x1b[9Gauto\x1b[14Gmode\x1b[19Gabout\x1b[25Gyour\x1b[30Genvironment?\r\n❯ 1. Yes, set it up\r\n  2. Not now\r\n'
    + '\x1b[2GEnter\x1b[8Gto\x1b[11Gselect\x1b[18G·\x1b[20G↑/↓\x1b[24Gto\x1b[27Gnavigate\x1b[36G·\x1b[38GEsc\x1b[42Gto\x1b[45Gcancel\r\n';
  // Tour fini + bannière : « fini » (« Fermer les terminés » peut la fermer), pas « choix ».
  const a = suivi.analyserAttente(suivi.nettoyer(BANNIERE));
  assert.equal(a.type, 'fini');
  assert.match(a.texte, /tout est fusionné/);
  // Même chose avec des lettres perdues par un redessin.
  assert.equal(suivi.analyserAttente(suivi.nettoyer(BANNIERE.replace('Esc\x1b[42Gto\x1b[45Gcancel', 'Esc to ancel'))).type, 'fini');
  // Un vrai menu venu après la bannière reste un choix.
  assert.equal(suivi.analyserAttente(suivi.nettoyer(BANNIERE + '\r\n● Quelle couleur ?\r\n❯ 1. Rouge\r\n  2. Bleu\r\nEnter to select · ↑/↓ to navigate · Esc to cancel\r\n')).type, 'choix');
  // La bannière sans fin de tour avant elle n'est pas écartée.
  assert.equal(suivi.analyserAttente(suivi.nettoyer(BANNIERE.slice(BANNIERE.indexOf('Teach')))).type, 'choix');
  // Côté session : fusionnée + inactive + bannière = terminée (étape 4), pas en attente de choix.
  const s = suivi.creerSuivi();
  s.ajouter('\x1b[38;2;255;255;255m●\x1b[3G\x1b[1mBash\x1b[22m(gh pr merge 116)\r\n  ⎿ $ gh pr merge 116\r\n');
  s.ajouter(BANNIERE);
  const e = s.etat({ inactive: true });
  assert.equal(e.attente.type, 'fini');
  assert.equal(e.etapeNom, 'Terminé');
});

test('suivi : étape, dernière action et attente lues dans une vraie sortie de Claude Code', () => {
  const suivi = require('./suivi');
  assert.deepEqual(suivi.ETAPES, ['Analyse', 'Code', 'Tests / Build', 'PR / Merge', 'Terminé']);
  assert.equal(suivi.nettoyer('Enter to select ·\x1b[19G↑/↓ to n\x1b[28Gvigate'), 'Enter to select · ↑/↓ to n vigate');

  // Menu à choix (AskUserQuestion) : la question et les options numérotées.
  let a = suivi.analyserAttente(suivi.nettoyer(SORTIE_MENU));
  assert.equal(a.type, 'choix');
  assert.equal(a.texte, 'Quelle couleur pour le bouton ?');
  assert.deepEqual(a.options.map((o) => o.n), ['1', '2', '3', '4']);
  assert.equal(a.options[0].texte, 'Rouge');
  assert.equal(a.options[3].texte, 'Chat about this');
  assert.equal(a.surlignee, 'Rouge');
  // Dialogue de confiance du dossier : un menu sans numéros, « No, exit » surligné en premier. Aucune option à choisir
  // par un chiffre (« 1 » y ferait quitter Claude Code) : l'Orchestrateur le dit au lieu de proposer des boutons.
  a = suivi.analyserAttente(suivi.nettoyer(SORTIE_CONFIANCE));
  assert.equal(a.type, 'choix');
  assert.equal(a.texte, 'Is this a project you created or one you trust?');
  assert.deepEqual(a.options, []);
  assert.equal(a.surlignee, 'No, exit');
  // « (running PreToolUse hook » arrive parfois sans sa parenthèse (rendu partiel) : c'est encore du travail.
  assert.equal(suivi.analyserAttente(suivi.nettoyer('✻ Churned for 1s\r\n● Bash(npm test)\r\n\x1b[16Crunning PreToolUse hook · 1s · ↓\x1b[50G19 tokens)')).type, 'silence');
  assert.equal(suivi.analyserAttente(suivi.nettoyer('✻ Churned for 1s\r\n(running Stop hooks…)')).type, 'silence');

  // Au travail : étape Code dès l'écriture d'un fichier, dernière action lisible, aucune attente.
  const s = suivi.creerSuivi();
  // Coupée au milieu d'une séquence d'échappement : la fin est gardée pour le morceau suivant.
  assert.equal(s.ajouter(SORTIE_TRAVAIL.slice(0, 20)), false);
  assert.equal(s.ajouter(SORTIE_TRAVAIL.slice(20)), true);
  let e = s.etat({ vivante: true, inactive: true });
  assert.equal(e.etape, 1);
  assert.equal(e.etapeNom, 'Code');
  assert.equal(e.action, 'Write · note.txt');
  assert.equal(e.attente.type, 'silence', 'Claude Code travaille encore (esc to interrupt)');
  assert.equal(s.etat({ vivante: true, inactive: false }).attente, null, 'pas d\'attente tant que la sortie continue');
  // Fin du tour avec une question : « question », extrait lisible.
  s.ajouter(SORTIE_FIN);
  e = s.etat({ vivante: true, inactive: true });
  assert.deepEqual(e.attente, { type: 'question', texte: 'Que veux-tu que je fasse ensuite ?', options: [] });
  // Fin du tour sans question : « fini » (travail rendu, la session va dans « Terminées »), avec son bilan.
  const sansQuestion = suivi.creerSuivi();
  sansQuestion.ajouter('●\x1b[3GC\'est fait : note.txt est créé.\r\n✻ Worked for 2m 3s\r\n');
  const fin = sansQuestion.etat({ inactive: true });
  assert.equal(fin.attente.type, 'fini');
  assert.equal(fin.bilan, 'C\'est fait : note.txt est créé.');

  // Étapes : commit (Code), tests (Tests / Build), PR (PR / Merge) ; jamais de recul.
  assert.equal(suivi.etapeCommande('git commit -m "x"'), 1);
  for (const c of ['npm test', 'node --test test.js', 'cargo build --release', 'npx vitest run', 'npm run build']) assert.equal(suivi.etapeCommande(c), 2, c);
  for (const c of ['gh pr create --fill', 'git push -u origin x', 'gh pr merge 12 --merge']) assert.equal(suivi.etapeCommande(c), 3, c);
  assert.equal(suivi.etapeCommande('git status'), 0);
  const t = suivi.creerSuivi();
  t.ajouter('●\x1b[3GBash(npm test)\r\n');
  assert.equal(t.etat().etape, 2);
  t.ajouter('●\x1b[3GRead(src/a.js)\r\n');
  assert.equal(t.etat().etape, 2, 'une lecture ne fait pas reculer');
  assert.equal(t.etat().action, 'Read · src/a.js');
  t.ajouter('●\x1b[3GBash(gh pr merge 97 --merge)\r\n  ⎿ ✓ Merged pull request #97\r\n✻ Cooked for 3s\r\n');
  assert.equal(t.etat({ inactive: false }).etape, 3);
  assert.equal(t.etat({ inactive: true }).etape, 4, 'fusionnée et tour fini : Terminé');
  assert.equal(t.etat({ vivante: false, code: 1 }).etape, 3);
  // Fin du processus : Terminé seulement s'il sort de lui-même avec le code 0.
  const u = suivi.creerSuivi();
  assert.equal(u.etat({ vivante: false, code: 0 }).etape, 4);
  assert.equal(u.etat({ vivante: false, code: 0, arretDemande: true }).etape, 0);
  // Une sortie hostile reste du texte : bornée, sans caractère de contrôle.
  const h = suivi.creerSuivi();
  h.ajouter(`●\x1b[3GWrite(${'a'.repeat(500)}\x07\x00)\r\n`);
  assert.ok(h.etat().action === null || h.etat().action.length <= 90);
  h.ajouter(`● ${'b'.repeat(2000)} ?\r\n✻ Churned for 1s\r\n`);
  const q = h.etat({ inactive: true }).attente;
  assert.ok(q.texte.length <= 280, String(q.texte.length));
  assert.doesNotMatch(q.texte, /[\x00-\x1f]/);
});

test('Orchestrateur : menu détecté, réponse rapide (texte puis Entrée à part), Arrêter & fermer et Fermer les terminés sans orphelin', { skip: SANS_MOTEUR, timeout: 120000 }, async () => {
  const s = await demarrer({ essai: false, ouvrirNavigateur: false, journal: () => {}, relaisPty: FAUX_RELAIS, quitter: () => {}, dossierActifs: DOSSIER_ACTIFS_ESSAI });
  try {
    // Le titre du lot suit la session ; « MENU » fait afficher au faux relais un menu de Claude Code.
    let r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', titre: 'Couleur du bouton', prompt: 'MENU : choisir la couleur' });
    assert.equal(r.statut, 200, r.texte);
    const lance = JSON.parse(r.texte);
    const id = lance.session;
    assert.ok(!lance.args.includes('Couleur du bouton'));
    const c = await client(s);
    envoyerWs(c, { t: 'suivre', id });
    const derniere = () => { const e = c.etats.at(-1); return e && e.sessions.find((x) => x.id === id); };
    await attendreQue(() => derniere() && derniere().titre === 'Couleur du bouton', 8000, 'titre dans l\'état');
    // Silencieuse depuis 4 s sur un menu : en attente, type « choix », question et options lues.
    const enAttente = await attendreQue(() => { const v = derniere(); return v && v.statut === 'attente' && v.attente && v.attente.type === 'choix' && v; }, 12000, 'menu détecté');
    assert.equal(enAttente.attente.texte, 'Quelle couleur pour le bouton ?');
    assert.deepEqual(enAttente.attente.options, [{ n: '1', texte: 'Rouge' }, { n: '2', texte: 'Bleu' }]);
    assert.equal(enAttente.etapeNom, 'Analyse');

    // Réponse rapide : refusée si elle porte un caractère de contrôle, une clé en trop, ou si elle est trop longue.
    for (const [corps, quoi] of [
      [{ id, texte: 'oui\r' }, 'retour chariot'], [{ id, texte: '\x1b[A' }, 'échappement'], [{ id, texte: `a${String.fromCharCode(0x2028)}b` }, 'séparateur de ligne'],
      [{ id, texte: 'x'.repeat(4001) }, 'trop long'], [{ id, texte: 'oui', cmd: 'calc' }, 'clé en trop'], [{ id, texte: 'oui', entree: 'non' }, 'entree non booléen'],
      [{ id, texte: '', entree: false }, 'rien à envoyer'], [{ id: '../x', texte: 'oui' }, 'id invalide'], [{ id, texte: 3 }, 'texte non textuel'],
    ]) {
      r = await poster(s, '/api/terminal/repondre', corps);
      assert.equal(r.statut, 400, quoi);
    }
    r = await poster(s, '/api/terminal/repondre', { id: 'f'.repeat(16), texte: 'oui' });
    assert.equal(r.statut, 404);
    // Une option de menu : son chiffre seul, sans Entrée.
    r = await poster(s, '/api/terminal/repondre', { id, texte: '1', entree: false });
    assert.equal(r.statut, 200, r.texte);
    await attendreQue(() => texteDe(c, id).includes('RECU:31:'), 8000, 'chiffre reçu');
    await pause(500);
    assert.ok(!texteDe(c, id).includes('RECU:0d:'), 'aucune Entrée après une option de menu');
    // Une phrase : le texte, puis Entrée dans une écriture à part (sinon Claude Code la prend pour un collage).
    r = await poster(s, '/api/terminal/repondre', { id, texte: 'oui, ça marche' });
    assert.equal(r.statut, 200, r.texte);
    assert.deepEqual(JSON.parse(r.texte), { envoye: true });
    const hex = Buffer.from('oui, ça marche', 'utf8').toString('hex');
    await attendreQue(() => /RECU:([0-9a-f]+):[\s\S]*RECU:0d:/.test(texteDe(c, id)), 8000, 'texte puis Entrée');
    const recus = [...texteDe(c, id).matchAll(/RECU:([0-9a-f]+):/g)].map((m) => m[1]);
    assert.equal(recus.slice(1).join(''), `${hex}0d`, 'le texte octet pour octet, puis 0d');
    assert.equal(recus.at(-1), '0d', 'Entrée arrive seule');
    // Entrée seule (texte vide) : valider le choix surligné.
    r = await poster(s, '/api/terminal/repondre', { id, texte: '' });
    assert.equal(r.statut, 200);
    await attendreQue(() => [...texteDe(c, id).matchAll(/RECU:0d:/g)].length === 2, 8000, 'Entrée seule');

    // Arrêter & fermer : arrêt propre (relais, petit-enfant et hôte ConPTY) puis retrait, en un appel.
    const petit = Number(/PETIT:(\d+):/.exec(texteDe(c, id))[1]);
    const relais = derniere().pid;
    // Hôte OpenConsole : Windows seulement (un PTY Unix n'en a pas).
    const hotes = ESTWIN ? enfantsDe(process.pid).filter((p) => /OpenConsole/i.test(p.nom)) : [];
    if (ESTWIN) assert.equal(hotes.length, 1);
    r = await poster(s, '/api/terminal/arreter-fermer', { id, force: true });
    assert.equal(r.statut, 400, 'clé en trop');
    r = await poster(s, '/api/terminal/arreter-fermer', { id });
    assert.equal(r.statut, 200, r.texte);
    const fermee = JSON.parse(r.texte);
    assert.equal(fermee.retire, true);
    assert.equal(fermee.session.statut, 'arretee');
    assert.equal(s.terminaux.liste().length, 0, 'retirée de la liste');
    await attendreQue(() => !noyau.pidVivant(relais) && !noyau.pidVivant(petit), 8000, 'aucun orphelin');
    await attendreQue(() => hotes.every((p) => !noyau.pidVivant(p.pid)), 8000, 'hôte du pseudo-terminal fermé');
    r = await poster(s, '/api/terminal/repondre', { id, texte: 'oui' });
    assert.equal(r.statut, 404, 'plus de réponse vers une session fermée');

    // Fermer les terminés : une session arrêtée part, une vivante reste.
    r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', prompt: 'Objectif : premier essai.' });
    const finie = JSON.parse(r.texte).session;
    r = await poster(s, '/api/terminal/arreter', { id: finie });
    assert.equal(JSON.parse(r.texte).session.statut, 'arretee');
    r = await poster(s, '/api/terminal/repondre', { id: finie, texte: 'oui' });
    assert.equal(r.statut, 409, 'une session terminée ne reçoit plus rien');
    r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', prompt: 'Objectif : second essai.' });
    const vivante = JSON.parse(r.texte).session;
    assert.equal(s.terminaux.liste().find((x) => x.id === vivante).titre, 'Second essai');
    r = await poster(s, '/api/terminal/retirer-termines', { tout: true });
    assert.equal(r.statut, 400);
    r = await poster(s, '/api/terminal/retirer-termines', {});
    assert.deepEqual(JSON.parse(r.texte), { retires: 1 });
    assert.deepEqual(s.terminaux.liste().map((x) => x.id), [vivante]);
    r = await poster(s, '/api/terminal/arreter-fermer', { id: vivante });
    assert.equal(r.statut, 200);
    assert.equal(s.terminaux.liste().length, 0);
    c.ws.close();
  } finally {
    await s.arreter('fin du test');
  }
});

// (09/12) Accès mobile branché sur un vrai terminal intégré (faux relais dans un vrai pseudo-terminal) : le téléphone
// lance, voit le menu, lit les dernières lignes, répond et ferme, sans orphelin. L'écoute d'essai est sur 127.0.0.1 (une
// adresse Tailscale simulée ne peut pas être écoutée), en HTTPS avec le certificat d'essai, droits « répondre » et
// « lancer » accordés depuis Paramètres ; test-mobile.js couvre l'adresse, le certificat et les refus.
test('Accès mobile : lancer, suivre, lire, répondre et fermer un vrai terminal intégré depuis le téléphone, sans orphelin', { skip: SANS_MOTEUR, timeout: 120000 }, async () => {
  const { certificatDuNom, requeteHttps, NOM_ESSAI } = require('./fixtures/certificat-essai');
  const s = await demarrer({
    essai: false, ouvrirNavigateur: false, journal: () => {}, relaisPty: FAUX_RELAIS, quitter: () => {}, dossierActifs: DOSSIER_ACTIFS_ESSAI,
    accesMobile: {
      plateforme: 'win32',
      interfaces: () => ({ Tailscale: [{ family: 'IPv4', address: '100.101.102.103', internal: false }] }),
      etatTailscale: async () => ({ ips: ['100.101.102.103'], nom: NOM_ESSAI }),
      certificat: async () => certificatDuNom(),
      nomNoeud: async () => null,
      hoteEcoute: '127.0.0.1',
      portEcoute: 0,
      pairAutorise: (ip) => ip === '127.0.0.1',
    },
  });
  try {
    let r = await poster(s, '/api/mobile/activer', { actif: true });
    assert.equal(r.statut, 200, r.texte);
    r = await poster(s, '/api/mobile/droits', { repondre: true, lancer: true });
    assert.equal(r.statut, 200, r.texte);
    r = await poster(s, '/api/mobile/appairer', {});
    const code = JSON.parse(r.texte).lien.split('#a=')[1];
    const e = s.mobile.ecoute();
    const H = { Host: e.hote, 'X-Kaona-Mobile': '1' };
    const P = { ...H, Origin: e.origine, 'Content-Type': 'application/json' };
    r = await requeteHttps(e.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: P, corps: JSON.stringify({ code }) });
    assert.equal(r.statut, 200, r.texte);
    const cookie = r.entetes['set-cookie'][0].split(';')[0];
    const get = async (chemin) => { const x = await requeteHttps(e.port, { chemin, entetes: { ...H, Cookie: cookie } }); assert.equal(x.statut, 200, x.texte); return JSON.parse(x.texte); };
    const post = async (chemin, corps) => { const x = await requeteHttps(e.port, { methode: 'POST', chemin, entetes: { ...P, Cookie: cookie }, corps: JSON.stringify(corps) }); assert.equal(x.statut, 200, x.texte); return JSON.parse(x.texte); };

    // Lancer depuis le téléphone : un vrai terminal intégré (« MENU » : le faux relais affiche un menu de Claude Code).
    const lance = await post('/m/api/lancer', { profil: 'app-web', titre: 'Couleur mobile', prompt: 'MENU : choisir la couleur' });
    const id = lance.session;
    assert.match(id, /^[0-9a-f]{16}$/);
    const vue = s.terminaux.liste().find((x) => x.id === id);
    assert.ok(vue && vue.pid, 'terminal lancé');
    const relais = vue.pid;
    // Suivi : la session passe en attente d'un choix, vue réduite (ni dossier ni pid).
    let session = null;
    await attendreQue(async () => {
      session = (await get('/m/api/sessions')).sessions.find((x) => x.id === id);
      return session && session.statut === 'attente' && session.attente && session.attente.type === 'choix';
    }, 15000, 'menu vu du téléphone');
    assert.equal(session.titre, 'Couleur mobile');
    assert.equal(session.attente.texte, 'Quelle couleur pour le bouton ?');
    assert.deepEqual(session.attente.options, [{ n: '1', texte: 'Rouge' }, { n: '2', texte: 'Bleu' }]);
    assert.equal(session.dossier, undefined);
    assert.equal(session.pid, undefined);
    // Dernières lignes : la vraie sortie du pseudo-terminal, nettoyée.
    let lignes = (await get(`/m/api/lignes?id=${id}&n=40`)).lignes;
    assert.match(lignes, /Quelle couleur pour le bouton \?/);
    assert.doesNotMatch(lignes, /\x1b/);
    // Répondre : une option du menu affiché, son chiffre seul ; le faux relais l'accuse (RECU:31), lu depuis le téléphone.
    assert.deepEqual(await post('/m/api/repondre', { id, option: '1' }), { envoye: true });
    await attendreQue(async () => /RECU:31:/.test((await get(`/m/api/lignes?id=${id}&n=40`)).lignes), 8000, 'chiffre reçu');
    lignes = (await get(`/m/api/lignes?id=${id}&n=40`)).lignes;
    assert.doesNotMatch(lignes, /RECU:0d:/, 'aucune Entrée après une option de menu');
    // Fermer : arrêt propre puis retrait, aucun processus restant.
    const petit = Number(/PETIT:(\d+):/.exec(lignes)[1]);
    await post('/m/api/fermer', { id });
    assert.equal(s.terminaux.liste().length, 0);
    await attendreQue(() => !noyau.pidVivant(relais) && !noyau.pidVivant(petit), 8000, 'aucun orphelin');
    assert.deepEqual((await get('/m/api/sessions')).sessions, []);
  } finally {
    await poster(s, '/api/mobile/activer', { actif: false }).catch(() => {});
    await s.arreter('fin du test');
  }
});

test('interface Kaolu Orchestrator : trois onglets dans l\'ordre, marque et icône, Paramètres, rien d\'extérieur', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  // Marque : « Kaolu » en gras puis « Orchestrateur » en léger (« Orchestrator » en anglais), l'icône de l'application.
  assert.match(html, /<title>Kaolu Orchestrator<\/title>/);
  assert.match(html, /<img src="\/icone\.png"[^>]*>\s*<span class="kad-brand__nom"><span class="kad-brand__fort">Kaolu<\/span> <span class="kad-brand__leger">Orchestrateur<\/span>/);
  assert.doesNotMatch(html, /KAONA|KAOLU/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const regle = (sel) => [...css.matchAll(new RegExp(`${sel.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[1]).join(';');
  assert.match(regle('.kad-brand__fort'), /font-weight:\s*800/);
  assert.match(regle('.kad-brand__leger'), /font-weight:\s*300/);
  assert.doesNotMatch(regle('.kad-brand__fort') + regle('.kad-brand__nom'), /uppercase/);
  // Trois onglets.
  const onglets = [...html.matchAll(/role="tab" id="onglet-([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(onglets, ['orchestrateur', 'chantiers', 'terminaux']);
  assert.deepEqual([...html.matchAll(/<section id="vue-([a-z]+)" role="tabpanel"/g)].map((m) => m[1]), onglets);
  assert.doesNotMatch(html, /onglet-lanceur|vue-lanceur/);
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(app, /const ONGLETS = \['orchestrateur', 'chantiers', 'terminaux'\];/);
  assert.match(html, /id="onglet-orchestrateur" aria-controls="vue-orchestrateur" aria-selected="true"/);
  const libelles = [...html.matchAll(/role="tab" id="onglet-[a-z]+"[^>]*>([^<]+)/g)].map((m) => m[1].trim());
  assert.deepEqual(libelles, ['Accueil', 'Chantiers', 'Terminaux']);
  const accueil = html.slice(html.indexOf('<section id="vue-orchestrateur"'), html.indexOf('<section id="vue-chantiers"'));
  assert.doesNotMatch(accueil, /<h1|kad-kicker|Abonnement Gemini Web/i);
  assert.doesNotMatch(accueil.replace(/<!--[\s\S]*?-->/g, ''), />[^<]*\bOrchestrateur\b(?! Claude)/, 'aucun texte visible « Orchestrateur » dans Accueil');
  assert.match(accueil, /class="kad-hero kad-hero--compact"/);
  // L'Orchestrateur dans l'ordre du flux : sessions (en attente, actives, terminées), import du lot, cartes à lancer
  // (« Tout lancer », « Vider les lancées »), puis la nouvelle carte.
  const ordre = ['orch-attente', 'orch-actives', 'orch-terminees', 'bloc-import', 'importer-presse-papiers', 'lot', 'charger-lot', 'bloc-cartes', 'tout-lancer', 'vider-lancees', 'cartes', 'bloc-nouvelle-carte', 'profil', 'prompt', 'preparer']
    .map((id) => accueil.indexOf(`id="${id}"`));
  assert.ok(ordre.every((i) => i > 0), JSON.stringify(ordre));
  assert.deepEqual([...ordre].sort((a, b) => a - b), ordre, 'blocs dans l\'ordre du flux');
  // Ordres perso dans Chantiers : formulaire léger et liste des clos.
  const chantiers = html.slice(html.indexOf('<section id="vue-chantiers"'), html.indexOf('<section id="vue-terminaux"'));
  for (const id of ['ordre-local', 'ordre-local-nom', 'ordre-local-profil', 'ordre-local-note', 'ordre-local-enregistrer', 'ordre-local-annuler', 'ordres-clos', 'ordres-locaux-erreur']) {
    assert.match(chantiers, new RegExp(`id="${id}"`), id);
  }
  // « Actualiser » recharge tout dans la même fenêtre : configuration, chantiers, modules, Orchestrateur.
  const actualiser = app.slice(app.indexOf('async function actualiser()'), app.indexOf('async function initialiser()'));
  for (const appel of ['lireProfils()', 'remplirSelectProfils()', 'remplirSelectOrdre()', 'chargerModules()', 'chargerChantiers()', 'window.KaonaOrchestrateur.rendre()']) {
    assert.ok(actualiser.includes(appel), appel);
  }
  // Paramètres : une seule fenêtre pour les dépôts, les comptes, les modèles, la langue, l'adresse Web et les modules.
  const dialogue = html.slice(html.indexOf('<dialog id="parametres-dialogue"'), html.indexOf('<dialog id="guide"'));
  for (const id of ['parametres-depots', 'depot-label', 'depot-id', 'depot-dossier', 'depot-modele', 'depot-effort', 'depot-worktree', 'parametres-orchestrateur',
    'parametres-comptes', 'compte-label', 'compte-nom', 'parametres-modeles', 'parametres-docs-fichier', 'module-docs']) {
    assert.match(dialogue, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(dialogue.match(/<input[^>]*id="module-docs"[^>]*>/)[0], /\bchecked\b/, 'module des docs éteint par défaut');
  // Aucun champ de clé API ni de mot de passe : seule la session officielle de Claude Code est utilisée.
  assert.doesNotMatch(html, /type="password"|id="[^"]*(api-?key|cle-api|token|jeton|mot-de-passe|password)[^"]*"/i);
  assert.match(html, /Aucune clé API ni aucun mot de passe n'est demandé ni gardé ici/);
  for (const id of ['orch-bilan', 'orch-gemini', 'orch-importer', 'orch-attente', 'orch-actives', 'orch-terminees', 'orch-fermer-termines', 'nb-attente', 'modele-session',
    'term-fermer-termines', 'vider-lancees', 'vider-auto', 'parametres']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /class="k-aura k-aura--sm k-aura--ghost term-arreter-fermer"/);
  assert.match(html, /class="kad-input orch-reponse__champ" maxlength="4000"/);
  // Aucune adresse extérieure dans les scripts de la page (l'orchestrateur Web est ouvert par le serveur).
  for (const f of ['orchestrateur-vue.js', 'parametres-vue.js']) {
    const js = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    assert.doesNotMatch(js, /https?:\/\/|\/\/[a-z0-9-]+\.[a-z]/i, f);
    assert.doesNotMatch(js, /\.innerHTML|\.outerHTML|insertAdjacentHTML|\beval\(|new Function|\.style\.|setAttribute\('style'|window\.open|location\.href\s*=/, f);
    assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|WebSocket/, `${f} passe par KaonaApi ou le pont des terminaux`);
  }
  // L'icône servie est celle du dossier public.
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const octets = await new Promise((ok, ko) => {
      http.get({ host: '127.0.0.1', port: s.port, path: '/icone.png', headers: { Host: `127.0.0.1:${s.port}` } }, (res) => {
        const m = [];
        res.on('data', (x) => m.push(x));
        res.on('end', () => ok(Buffer.concat(m)));
      }).on('error', ko);
    });
    assert.ok(octets.equals(fs.readFileSync(path.join(__dirname, 'public', 'icone.png'))));
  } finally {
    s.serveur.close();
  }
});

test('relais : --integre seul permis, il sort avec le code de Claude Code au lieu d\'attendre Entrée', () => {
  assert.deepEqual(noyau.argsRelaisIntegre('C:\\t\\tache-x.json'), [noyau.RELAIS, 'C:\\t\\tache-x.json', '--integre']);
  assert.throws(() => noyau.argsRelaisIntegre('C:\\t\\%PATH%.json'), /refusé/);
  assert.throws(() => noyau.argsRelaisIntegre('C:\\t\\a;b.json'), /refusé/);
  // Argument inconnu : refus, sans lire la tâche.
  const chemin = path.join(noyau.DOSSIER_TACHES, `tache-${'2'.repeat(32)}.json`);
  fs.mkdirSync(noyau.DOSSIER_TACHES, { recursive: true });
  fs.writeFileSync(chemin, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now(), reglages: { effort: 'ultra' } }));
  let r = spawnSync(process.execPath, [noyau.RELAIS, chemin, '--autre'], { input: '\n', encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.match(r.stdout, /Lancement refusé : arguments du relais hors liste/);
  // Intégré : sort tout de suite (code 1) sans attendre Entrée ; la tâche invalide est refusée et effacée.
  r = spawnSync(process.execPath, [noyau.RELAIS, chemin, '--integre'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Lancement refusé : effort refusé/);
  assert.doesNotMatch(r.stdout, /Appuie sur Entrée/);
  assert.equal(fs.existsSync(chemin), false);
});

// ---------------------------------------------------------------------------
// Ergonomie de Kaolu Orchestrateur : sessions terminées et vraies questions distinguées sur de vraies sorties de Claude
// Code (fixtures/*.json, capturées dans ConPTY le 04/12), jauge des cinq étapes, bilan final, textes copiés pour Gemini
// (option FERMER), ordres perso (ordres-locaux.json).

const vm = require('vm');

function fixture(nom) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `${nom}.json`), 'utf8')).morceaux.map((m) => m[1]);
}

// Les vues de la page (terminaux-vue.js puis orchestrateur-vue.js) chargées sans DOM : leurs règles de classement et
// leurs textes sont testés tels quels, sans copie.
function vuesPage() {
  function Document() {}
  function Element() {}
  const ctx = {
    window: {}, Document, Element,
    document: { querySelector: () => null, getElementById: () => null },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    navigator: {}, setInterval, clearInterval, setTimeout, clearTimeout,
  };
  vm.createContext(ctx);
  for (const f of ['terminaux-vue.js', 'orchestrateur-vue.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  return { T: ctx.window.KaonaTerminaux, O: ctx.window.KaonaOrchestrateur };
}

// Une vue de session comme celle que le serveur envoie (terminaux.js) : `lu` vient de suivi.etat().
const vueSession = (lu, modif = {}) => ({
  id: 'a'.repeat(16), profil: 'app-web', label: 'Application web', compte: 'principal', modele: 'opus', effort: 'high', worktree: false,
  titre: 'Essai réel', statut: 'attente', debut: Date.now() - 60000, fin: null, code: null, ...lu, ...modif,
});

test('suivi : vraie sortie de Claude Code 2.1, tour fini sans question = Terminée, question finale = En attente', () => {
  const suivi = require('./suivi');
  const morceaux = fixture('claude-2.1-fin-de-tour');
  // Le second tour commence quand le texte tapé revient à l'écran ; tout ce qui précède est le premier tour.
  const iSecond = morceaux.findIndex((m) => m.includes('Merci.'));
  assert.ok(iSecond > 0);
  const s = suivi.creerSuivi();
  for (const m of morceaux.slice(0, iSecond)) s.ajouter(m);
  let e = s.etat({ vivante: true, inactive: true });
  assert.equal(e.attente.type, 'fini', 'revenue à son invite après « Baked for 4s » : pas une question');
  assert.match(e.bilan, /^J'ai créé note\.txt dans le dossier de travail .* avec le mot ok\. La commande node -e "console\.log\(41\+1\)" a affiché 42\.$/);
  assert.doesNotMatch(e.bilan, /Moseying|tokens|hooks|❯/, 'le spinner et l\'invite ne font pas partie du bilan');
  assert.equal(e.etapeNom, 'Code', 'un fichier écrit, ni test ni PR : étape Code');
  assert.equal(e.action, 'Bash · node -e "console.log(41+1)"', 'la commande sous « ● Running … » (« ⎿ $ … ») est la dernière action');
  const { T, O } = vuesPage();
  let v = vueSession(e);
  assert.equal(T.attendReponse(v), false);
  assert.equal(T.tourFini(v), true);
  let g = O.grouper([v], T);
  assert.deepEqual([g.attente.length, g.actives.length, g.finies.length], [0, 0, 1], 'classée dans « Terminées »');

  // Second tour : Claude finit par une vraie question.
  for (const m of morceaux.slice(iSecond)) s.ajouter(m);
  e = s.etat({ vivante: true, inactive: true });
  assert.deepEqual(e.attente, { type: 'question', texte: 'Veux-tu que je supprime note.txt ?', options: [] });
  v = vueSession(e);
  g = O.grouper([v], T);
  assert.deepEqual([g.attente.length, g.actives.length, g.finies.length], [1, 0, 0], 'classée dans « En attente de réponse »');
  // Pendant le travail (sortie récente), rien n'est attendu.
  assert.equal(s.etat({ vivante: true, inactive: false }).attente, null);
  // Le dialogue de confiance du début reste une vraie question interactive.
  const confiance = suivi.creerSuivi();
  const iMenu = morceaux.findIndex((m) => suivi.nettoyer(m).includes('Enter to confirm'));
  assert.ok(iMenu > 0);
  for (const m of morceaux.slice(0, iMenu + 1)) confiance.ajouter(m);
  const c = confiance.etat({ vivante: true, inactive: true }).attente;
  assert.equal(c.type, 'choix');
  assert.equal(c.surlignee, 'No, exit');
});

// Un terminal intégré branché sur un faux pseudo-terminal et une horloge réglable : le silence (4 s) se rejoue sans attendre.
async function terminalRejoue() {
  let ecrire = null;
  const horloge = { t: 1000 };
  const faux = { spawn: () => ({ pid: 4242, onData(f) { ecrire = f; }, onExit() {}, write() {}, kill() {}, resize() {} }) };
  const t = terminauxModule.creerTerminaux({ chargement: { pty: faux, ws: null, diagnostic: {} }, plateforme: 'win32', essaiMoteur: async () => ({ ok: true }), horloge: () => horloge.t });
  const v = await t.lancer({ fichier: process.execPath, args: [], cwd: os.tmpdir(), env: {} }, { profil: 'app-web', label: 'Application web', titre: 'Essai réel' });
  return {
    horloge,
    // Une sortie reçue à l'instant `a` (ms).
    sortie(texte, a = horloge.t) { horloge.t = a; ecrire(texte); },
    vue(a = horloge.t) { horloge.t = a; return t.liste().find((x) => x.id === v.id); },
  };
}

test('PTY : « Waiting for N background agents to finish » garde la session « en cours », jamais « en attente »', async () => {
  const suivi = require('./suivi');
  const morceaux = fixture('claude-2.1-fin-de-tour');
  const iSecond = morceaux.findIndex((m) => m.includes('Merci.'));
  const r = await terminalRejoue();
  for (const m of morceaux.slice(0, iSecond)) r.sortie(m, 1000);
  // Nouveau tour : Claude lance deux agents de fond et finit son message par une question ; la ligne de fin de tour
  // (« ✻ Worked for… ») est remplacée par « Waiting for 2 background agents to finish » (le nombre en gras, à part).
  r.sortie('\r\n❯ Lance deux agents de fond\r\n●\x1b[3GJ\'ai lancé deux agents de fond. Je te donne leur bilan dès qu\'ils ont fini, d\'accord ?\r\n', 2000);
  r.sortie('\x1b[2m✻ Waiting for\x1b[22m\x1b[1m 2\x1b[22m\x1b[2m background agents to finish\x1b[22m\r\n❯ \r\n ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents\r\n', 2100);
  let v = r.vue(2100 + 30000);
  assert.equal(v.statut, 'en-cours', '30 s de silence, agents de fond au travail : en cours');
  assert.equal(v.attente, null, 'aucune attente de réponse');
  assert.equal(v.fond, 'Waiting for 2 background agents to finish');
  const { T, O } = vuesPage();
  let g = O.grouper([v], T);
  assert.deepEqual([g.attente.length, g.actives.length, g.finies.length], [0, 1, 0], 'classée dans « Sessions actives »');
  assert.equal(T.texteSuivi(v), 'Agents de fond au travail : Waiting for 2 background agents to finish');
  assert.equal(O.classeMur(v, T), 'accent', 'carte du mur en bleu (en cours), pas en jaune-orange');
  // Les autres formes de la ligne (workflows dynamiques).
  for (const ligne of ['Waiting for 1 background agent and 1 dynamic workflow to finish', 'Waiting for 1 dynamic workflow to finish']) {
    const s = suivi.creerSuivi();
    s.ajouter(`●\x1b[3GC'est lancé.\r\n✻ ${ligne}\r\n❯ \r\n`);
    assert.equal(s.fond(), ligne);
    assert.equal(suivi.analyserAttente(s.texte()).type, 'fond');
  }
  // Un menu affiché ensuite reste une vraie question.
  r.sortie(' Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n Enter to confirm · Esc to cancel\r\n', 40000);
  v = r.vue(45000);
  assert.equal(v.statut, 'attente');
  assert.equal(v.attente.type, 'choix');
  assert.equal(v.fond, null);
  // Les agents ont fini, Claude conclut : une vraie fin de tour, sans question, va dans « Terminées ».
  r.sortie('1\r\n●\x1b[3GLes deux agents ont fini : rien à corriger.\r\n✻ Worked for 3m 2s · done 9:30 PM\r\n❯ \r\n', 50000);
  v = r.vue(56000);
  assert.equal(v.statut, 'attente');
  assert.equal(v.attente.type, 'fini');
  assert.equal(v.fond, null);
  g = O.grouper([v], T);
  assert.deepEqual([g.attente.length, g.actives.length, g.finies.length], [0, 0, 1]);
});

test('PTY : tour fini (« Baked / Worked / Cooked for… ») et encadré « Resize your terminal… » avant l\'invite = « Terminées »', async () => {
  const suivi = require('./suivi');
  const morceaux = fixture('claude-2.1-fin-de-tour');
  const iSecond = morceaux.findIndex((m) => m.includes('Merci.'));
  const r = await terminalRejoue();
  for (const m of morceaux.slice(0, iSecond)) r.sortie(m, 1000);
  // Dans une tuile étroite (< 110 colonnes), Claude Code redessine l'avis du panneau des modifications, l'invite et le
  // pied de page, plusieurs fois (redimensionnements de la grille) : ce n'est pas du travail.
  const encadre = '\x1b[4A\x1b[2K\x1b[38;2;153;153;153m╭──────────────────────────────────────────────╮\x1b[m\r\n\x1b[2K│ Resize your terminal to at least 110 columns\x1b[1Cto show the diff panel │\r\n\x1b[2K╰──────────────────────────────────────────────╯\r\n\x1b[2K❯ \r\n\x1b[2K ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents\r\n';
  for (const a of [5000, 7000, 9000, 11000]) r.sortie(encadre, a);
  let v = r.vue(12000);
  assert.equal(v.statut, 'attente', 'les redessins de l\'encadré ne relancent pas le compteur de silence');
  assert.equal(v.attente.type, 'fini');
  assert.match(v.bilan, /^J'ai créé note\.txt dans le dossier de travail/);
  assert.doesNotMatch(v.bilan, /Resize|diff panel/);
  const { T, O } = vuesPage();
  let g = O.grouper([v], T);
  assert.deepEqual([g.attente.length, g.actives.length, g.finies.length], [0, 0, 1], 'classée dans « Terminées »');
  assert.equal(O.classeMur(v, T), 'ok');
  // Une vraie activité (le texte tapé, le spinner) relance bien le compteur.
  r.sortie('❯ oui\r\n', 13000);
  assert.equal(r.vue(14000).statut, 'en-cours');

  // L'avis arrivé avant la ligne de fin de tour (message d'un hook) ne devient pas le bilan, et « Cooked for » termine
  // un chantier fusionné.
  const s = suivi.creerSuivi();
  s.ajouter('●\x1b[3GBash(gh pr merge 7 --merge)\r\n  ⎿ ✓ Merged pull request #7\r\n●\x1b[3GC\'est fait : la PR #7 est fusionnée dans main.\r\n');
  s.ajouter('●\x1b[3GResize your terminal to at least 110 columns to show the diff panel\r\n✻ Cooked for 1m 12s\r\n❯ \r\n');
  const e = s.etat({ vivante: true, inactive: true });
  assert.equal(e.attente.type, 'fini');
  assert.equal(e.bilan, 'C\'est fait : la PR #7 est fusionnée dans main.');
  assert.equal(e.etapeNom, 'Terminé');
  // Décor et activité : règles de base.
  assert.equal(suivi.sansDecor('a Resize your terminal to at least 110 columns to show the diff panel b').replace(/\s+/g, ' '), 'a b');
  assert.equal(suivi.activiteVisible('❯ \n ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents\n'), false);
  assert.equal(suivi.activiteVisible(' ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · ← for agents'), true, 'le pied de page d\'un travail en cours');
  assert.equal(suivi.activiteVisible('✻ Gesticulating… (3s · ↓ 225 tokens)'), true);
  assert.equal(suivi.activiteVisible('\n \n'), false);
});

test('Terminaux : grille jusqu\'à 12 tuiles (2×2, 3×2, 4×2, 4×3), « Tout afficher », taille du texte ; Mur compact dans Accueil', () => {
  const { T, O } = vuesPage();
  // Objets nés dans le contexte vm : comparés par leur forme JSON.
  const brut = (x) => JSON.parse(JSON.stringify(x));
  const noyau = require('./noyau');
  assert.equal(T.grilleMax, 12);
  assert.equal(T.grilleMax, noyau.TOUT_LANCER_MAX, 'autant de tuiles que de sessions intégrées possibles');
  assert.deepEqual(brut(Object.keys(T.dispositions)), ['2x2', '3x2', '4x2', '4x3']);
  assert.deepEqual(Object.keys(T.dispositions).map((d) => T.capacite(d)), [4, 6, 8, 12]);
  assert.deepEqual([1, 4, 5, 6, 7, 8, 9, 12, 15].map((n) => T.dispositionPour(n)), ['2x2', '2x2', '3x2', '3x2', '4x2', '4x2', '4x3', '4x3', '4x3']);
  assert.deepEqual(brut(T.gabarit('4x3', 12)), { cols: 4, rows: 3 });
  assert.deepEqual(brut(T.gabarit('4x3', 5)), { cols: 4, rows: 2 });
  assert.deepEqual(brut(T.gabarit('3x2', 2)), { cols: 2, rows: 1 });
  assert.deepEqual(brut(T.gabarit('2x2', 0)), { cols: 1, rows: 1 });
  const ids = Array.from({ length: 12 }, (_, i) => `s${i}`);
  // « Tout afficher » : les 12 sessions en 4×3 ; 7 sessions en 4×2 ; au-delà de 12, les plus récentes.
  assert.deepEqual(brut(T.toutAfficher(ids)), { disposition: '4x3', grille: ids });
  assert.deepEqual(brut(T.toutAfficher(ids.slice(0, 7))), { disposition: '4x2', grille: ids.slice(0, 7) });
  assert.deepEqual(brut(T.toutAfficher([...ids, 's12', 's13']).grille), [...ids.slice(2), 's12', 's13']);
  // La grille garde les sessions encore là, à la capacité de la disposition, et complète jusqu'à 2.
  assert.deepEqual(brut(T.composerGrille(ids, ids, 12)), ids);
  assert.deepEqual(brut(T.composerGrille(ids, ids, 4)), ids.slice(-4));
  assert.deepEqual(brut(T.composerGrille(['s3', 'x'], ids, 6)), ['s3', 's0']);
  // Taille du texte : liste fermée, 13 px par défaut.
  assert.deepEqual(brut(T.polices), [9, 10, 11, 12, 13, 14, 15, 16]);
  assert.equal(T.bornerPolice('11'), 11);
  for (const mauvais of [null, '', 'abc', 8, 17, 12.5, '13px']) assert.equal(T.bornerPolice(mauvais), 13, String(mauvais));
  // La page : sélecteur de disposition, « Tout afficher », réglage de la taille, règles de grille jusqu'à 4×3.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const barre = html.slice(html.indexOf('<div class="term-barre">'), html.indexOf('id="term-zone"'));
  assert.deepEqual([...barre.matchAll(/data-disposition="([0-9x]+)"/g)].map((m) => m[1]), ['2x2', '3x2', '4x2', '4x3']);
  for (const id of ['term-disposition', 'term-tout-afficher', 'term-police-moins', 'term-police-valeur', 'term-police-plus']) assert.match(barre, new RegExp(`id="${id}"`), id);
  assert.doesNotMatch(html, /4 au plus côte à côte/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  for (let c = 1; c <= 4; c++) assert.match(css, new RegExp(`\\.term-zone\\[data-mode="grille"\\]\\[data-cols="${c}"\\] \\{ grid-template-columns:`), `colonnes ${c}`);
  for (let l = 1; l <= 3; l++) assert.match(css, new RegExp(`\\.term-zone\\[data-mode="grille"\\]\\[data-rows="${l}"\\] \\{ grid-template-rows:`), `lignes ${l}`);
  // Aucun style écrit par les scripts de la page : la grille et le mur passent par des attributs et des classes.
  const vueTerminaux = fs.readFileSync(path.join(__dirname, 'public', 'terminaux-vue.js'), 'utf8');
  assert.doesNotMatch(vueTerminaux.slice(vueTerminaux.indexOf('const PROTOCOLE')), /\.style\.|innerHTML|insertAdjacentHTML/);
  assert.match(vueTerminaux, /fontSize: police,/);
  assert.match(vueTerminaux, /s\.term\.options\.fontSize = police;/);

  // Mur compact : un bloc à part, avant les questions, qui garde l'ordre des trois groupes et une couleur par statut.
  const accueil = html.slice(html.indexOf('<section id="vue-orchestrateur"'), html.indexOf('<section id="vue-chantiers"'));
  const ordre = ['orch-vue', 'bloc-mur', 'orch-mur', 'orch-attente', 'bloc-actives', 'orch-actives', 'bloc-terminees', 'orch-terminees'].map((id) => accueil.indexOf(`id="${id}"`));
  assert.ok(ordre.every((i) => i > 0), JSON.stringify(ordre));
  assert.deepEqual([...ordre].sort((a, b) => a - b), ordre);
  assert.match(accueil, /data-affichage="detaille"[^>]*>Détaillé</);
  assert.match(accueil, /data-affichage="mur"[^>]*>Mur compact</);
  assert.match(accueil, /<section class="kad-block orch-bloc" id="bloc-mur" hidden>/);
  const base = { fin: null, code: null, attente: null, bilan: null, etape: 1, action: 'Edit · a.js' };
  const vues = [
    vueSession({ ...base, statut: 'attente', attente: { type: 'fini', texte: 'Fait.', options: [] } }, { id: 'f'.repeat(16), titre: 'Finie' }),
    vueSession({ ...base, statut: 'en-cours' }, { id: 'c'.repeat(16), titre: 'En cours' }),
    vueSession({ ...base, statut: 'attente', attente: { type: 'question', texte: 'On fusionne ?', options: [] } }, { id: 'q'.repeat(16), titre: 'Question' }),
    vueSession({ ...base, statut: 'erreur', fin: Date.now(), code: 1 }, { id: 'e'.repeat(16), titre: 'Erreur' }),
  ];
  assert.deepEqual(brut(O.ordreMur(vues, T).map((v) => v.titre)), ['Question', 'En cours', 'Finie', 'Erreur'], 'questions, puis actives, puis terminées');
  assert.deepEqual(vues.map((v) => O.classeMur(v, T)), ['ok', 'accent', 'warn', 'alert']);
  assert.match(css, /\.orch-mur \{ display: grid; grid-template-columns: repeat\(auto-fill, minmax\(230px, 1fr\)\)/);
  for (const c of ['accent', 'warn', 'ok', 'alert']) assert.match(css, new RegExp(`\\.orch-tuile--${c} \\{`), c);
  // Une carte du mur est un bouton (clavier) qui ouvre le terminal de sa session ; tout texte passe par textContent.
  const orch = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  const mur = orch.slice(orch.indexOf('function creerTuileMur'), orch.indexOf('function rendreMur'));
  assert.match(mur, /el\.type = 'button';/);
  assert.match(mur, /rappels\.choisirOnglet\('terminaux'\);\s*T\.montrer\(\[c\.vue\.id\]\);/);
  assert.doesNotMatch(mur, /innerHTML|\.style\./);
});

test('suivi : jauge des cinq étapes sur une vraie sortie (Write, node --test, commit et push, tour fini)', () => {
  const suivi = require('./suivi');
  const s = suivi.creerSuivi();
  const vues = [];
  for (const m of fixture('claude-2.1-commit-push')) {
    s.ajouter(m);
    const e = s.etat({ vivante: true, inactive: false });
    if (vues[vues.length - 1] !== e.etape) vues.push(e.etape);
  }
  // 1/5 Analyse -> 2/5 Code -> 3/5 Tests / Build -> 4/5 PR / Merge, sans jamais reculer.
  assert.deepEqual(vues, [0, 1, 2, 3]);
  const fin = s.etat({ vivante: true, inactive: true });
  assert.equal(fin.attente.type, 'fini');
  assert.equal(fin.etape, 4);
  assert.equal(fin.etapeNom, 'Terminé', 'tour fini sans question après le push : 5/5 Terminé');
  assert.match(fin.bilan, /^J'ai créé test\.js avec un test node:test .* poussé sur origin \(master\)\. Le commit porte aussi la ligne Co-Authored-By demandée par la consigne d'attribution\.$/);
  assert.match(fin.action, /^Bash · node --test test\.js/);
  // La session sort ensuite : elle reste à 5/5 avec son bilan, même arrêtée par le cockpit.
  assert.equal(s.etat({ vivante: false, code: 0 }).etape, 4);
  assert.equal(s.etat({ vivante: false, code: 1, arretDemande: true }).etape, 4);
  assert.equal(s.etat({ vivante: false, code: 1, arretDemande: true }).bilan, fin.bilan);

  // Les formes de Claude Code 2.1 une à une : commande sous sa description, résumé du groupe, sorties de git et gh.
  const etapeDe = (texte) => { const t = suivi.creerSuivi(); t.ajouter(texte); return t.etat().etape; };
  assert.equal(etapeDe('● Running the tests\r\n ⎿ $ npm test\r\n'), 2);
  assert.equal(etapeDe('● Running build\r\n ⎿ $ cd "E:/x" && cargo build --release\r\n'), 2);
  assert.equal(etapeDe(' Committed ea969c6, ran 1 shell command\r\n'), 1);
  assert.equal(etapeDe(' Committed ea969c6, pushed to claude/x, ran 1 shell command\r\n'), 3);
  assert.equal(etapeDe(' ⎿ https://github.com/exemple/app-web/pull/101\r\n'), 3);
  assert.equal(etapeDe('   9611b4e..ea969c6  master -> master\r\n'), 3);
  assert.equal(etapeDe('ℹ tests 12\r\nℹ pass 12\r\n'), 2);
  assert.equal(etapeDe('Write(test.js)\r\n'), 1, 'la puce peut arriver seule, avant le nom de l\'outil');
  // Le prompt affiché (« ❯ … git push … ») ne fait pas monter l'étape.
  assert.equal(etapeDe('❯ Crée test.js, lance node --test test.js, puis git commit et git push origin HEAD.\r\n'), 0);
  assert.equal(suivi.commandeLisible('cd "E:/a b/c" && node --test x.js'), 'node --test x.js');
  // Un bilan qui dit la PR fusionnée suffit (la sortie de gh peut être repliée) : 5/5 au tour fini.
  const pr = suivi.creerSuivi();
  pr.ajouter(' Committed 1a2b3c4, pushed to claude/x, ran 2 shell commands\r\n●\x1b[3GPR #101 ouverte et fusionnée dans main, tests au vert.\r\n✻ Worked for 3m 2s · done 9:30 PM\r\n');
  assert.equal(pr.etat({ inactive: true }).etapeNom, 'Terminé');
  // Une question au milieu du bilan ne compte pas : seule la dernière phrase dit si Claude attend.
  const milieu = suivi.creerSuivi();
  milieu.ajouter('●\x1b[3GLes tests passent-ils ? Oui, 12 sur 12. PR #7 ouverte.\r\n✻ Cooked for 9s\r\n');
  assert.equal(milieu.etat({ inactive: true }).attente.type, 'fini');
  // Une question suivie d'une liste d'options reste une question.
  const liste = suivi.creerSuivi();
  liste.ajouter('●\x1b[3GQuelle option préfères-tu ?\r\n 1. Garder\r\n 2. Retirer\r\n✻ Churned for 2s\r\n');
  assert.equal(liste.etat({ inactive: true }).attente.type, 'question');
  // « Do you want to … » sans menu numéroté n'est pas un menu.
  assert.notEqual(suivi.analyserAttente(suivi.nettoyer('●\x1b[3GDo you want to keep it simple. Done.\r\n✻ Baked for 1s\r\n')).type, 'choix');
  assert.equal(suivi.analyserAttente(suivi.nettoyer('Do you want to create note.txt?\r\n❯ 1. Yes\r\n 2. No\r\n')).type, 'choix');
});

test('Gemini : la question et les bilans copiés autorisent « FERMER », « Question copiée » bien accordé', () => {
  const suivi = require('./suivi');
  const { T, O } = vuesPage();
  assert.equal(O.FERMER, 'FERMER');
  const s = suivi.creerSuivi();
  for (const m of fixture('claude-2.1-commit-push')) s.ajouter(m);
  const finie = vueSession(s.etat({ vivante: true, inactive: true }));
  const q = O.texteQuestion(finie, T);
  assert.match(q, /a fini son tour et est revenue à son invite/);
  assert.match(q, /Bilan de Claude : J'ai créé test\.js/);
  assert.match(q, /étape 5\/5 Terminé/);
  assert.match(q, /réponds exactement « FERMER »/);
  const enAttente = vueSession({ etape: 1, attente: { type: 'question', texte: 'Veux-tu que je supprime note.txt ?', options: [] } });
  const q2 = O.texteQuestion(enAttente, T);
  assert.match(q2, /Question : Veux-tu que je supprime note\.txt \?/);
  assert.match(q2, /Réponds seulement par ce que je dois taper dans le terminal/);
  assert.match(q2, /Si le chantier est terminé et qu'aucune action bloquante ne reste .* réponds exactement « FERMER »/);
  const bilan = O.bilanComplet({ ...T, sessions: () => [finie, enAttente] }, '04/12/2026 22:00');
  assert.match(bilan, /^Bilan du cockpit Kaolu Orchestrator, 04\/12\/2026 22:00 : 2 sessions\./);
  assert.match(bilan, /- Statut : tour fini/);
  assert.match(bilan, /- Bilan de Claude : J'ai créé test\.js/);
  assert.match(bilan, /- EN ATTENTE \(question posée\) : Veux-tu que je supprime note\.txt \?/);
  assert.match(bilan, /« <titre> : FERMER » si son chantier est terminé et qu'aucune action bloquante ne reste/);
  // Messages de copie accordés ; « FERMER » tapé dans la réponse rapide ferme la session au lieu d'être envoyé.
  const js = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  for (const m of ['\'Question copiée\'', '\'Bilan copié\'', '\'Bilan complet copié\'']) assert.ok(js.includes(m), m);
  assert.doesNotMatch(js, /copié\$\{/);
  assert.match(js, /champ\.value\.trim\(\)\.toUpperCase\(\) === FERMER\) \{[\s\S]{0,200}return fermer\(c, arreterFermer\);/);
});

test('ordres perso : ordres-locaux.json créé, modifié, clos, rouvert ; validation stricte ; jamais écrasé s\'il est illisible', async () => {
  const fichier = path.join(DOSSIER_ACTIFS_ESSAI, 'ordres-locaux-api.json');
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, fichierOrdresLocaux: fichier });
  const lire = async () => JSON.parse((await requete(s.port, { chemin: '/api/ordres-locaux', entetes: bonsEntetes(s) })).texte);
  try {
    assert.deepEqual(await lire(), { ordres: [] }, 'pas de fichier : aucune erreur, liste vide');
    assert.equal(fs.existsSync(fichier), false, 'une lecture n\'écrit rien');
    // Refus : clé en trop, profil hors liste, titre sur deux lignes ou trop long, note trop longue ou avec un contrôle.
    for (const [corps, quoi] of [
      [{ titre: 'A', profil: 'api', dossier: 'C:\\' }, 'clé en trop'], [{ titre: 'A', profil: 'inconnu' }, 'profil hors liste'],
      [{ titre: 'A\nB', profil: 'api' }, 'deux lignes'], [{ titre: 'x'.repeat(81), profil: 'api' }, 'titre trop long'],
      [{ titre: '  ', profil: 'api' }, 'titre vide'], [{ titre: 'A', profil: 'api', note: 'x'.repeat(8001) }, 'note trop longue'],
      [{ titre: 'A', profil: 'api', note: 'a\x1b[31mb' }, 'échappement'], [{ titre: 'A', profil: 'api', note: 3 }, 'note non textuelle'],
      [{ titre: 'A' }, 'profil manquant'], [[], 'tableau'],
    ]) {
      const r = await poster(s, '/api/ordres-locaux/creer', corps);
      assert.equal(r.statut, 400, `${quoi} : ${r.texte}`);
    }
    assert.equal(fs.existsSync(fichier), false, 'rien écrit après des refus');
    let r = await poster(s, '/api/ordres-locaux/creer', { titre: '  Vérifier les sauvegardes ', profil: 'api', note: 'Objectif : vérifier.\r\nDeuxième ligne.' });
    assert.equal(r.statut, 200, r.texte);
    const cree = JSON.parse(r.texte).ordre;
    assert.match(cree.id, /^[0-9a-f]{16}$/);
    assert.equal(cree.titre, 'Vérifier les sauvegardes');
    assert.equal(cree.note, 'Objectif : vérifier.\nDeuxième ligne.');
    assert.equal(cree.statut, 'ouvert');
    r = await poster(s, '/api/ordres-locaux/creer', { titre: 'Second', profil: 'mobile' });
    const second = JSON.parse(r.texte).ordre;
    assert.equal(second.note, '');
    // Persistance : le fichier sur le disque, relu par un nouveau stockage (comme après un redémarrage du cockpit).
    const disque = JSON.parse(fs.readFileSync(fichier, 'utf8'));
    assert.equal(disque.v, 1);
    assert.deepEqual(disque.ordres.map((o) => o.titre), ['Vérifier les sauvegardes', 'Second']);
    const relu = require('./ordres-locaux').creerStockage({ fichier }).liste();
    assert.equal(relu.length, 2);
    r = await poster(s, '/api/ordres-locaux/modifier', { id: cree.id, titre: 'Vérifier les sauvegardes du serveur', profil: 'app-web', note: '' });
    assert.equal(r.statut, 200, r.texte);
    assert.equal(JSON.parse(r.texte).ordre.profil, 'app-web');
    r = await poster(s, '/api/ordres-locaux/modifier', { id: 'f'.repeat(16), titre: 'x', profil: 'api' });
    assert.equal(r.statut, 404);
    r = await poster(s, '/api/ordres-locaux/clore', { id: second.id });
    assert.equal(JSON.parse(r.texte).ordre.statut, 'clos');
    r = await poster(s, '/api/ordres-locaux/clore', { id: second.id, statut: 'ouvert' });
    assert.equal(r.statut, 400, 'clé en trop');
    r = await poster(s, '/api/ordres-locaux/clore', { id: '../x' });
    assert.equal(r.statut, 400, 'id invalide');
    const l = (await lire()).ordres;
    assert.deepEqual(l.map((o) => [o.titre, o.statut]), [['Vérifier les sauvegardes du serveur', 'ouvert'], ['Second', 'clos']]);
    r = await poster(s, '/api/ordres-locaux/rouvrir', { id: second.id });
    assert.equal(JSON.parse(r.texte).ordre.statut, 'ouvert');
    // Aucun fichier temporaire ne traîne (écriture atomique : temporaire puis renommage).
    assert.deepEqual(fs.readdirSync(DOSSIER_ACTIFS_ESSAI).filter((f) => f.startsWith('ordres-locaux-api.json.')), []);
    // Les ordres perso ne vont pas dans le contexte copié pour Gemini.
    const contexte = (await requete(s.port, { chemin: '/api/contexte', entetes: bonsEntetes(s) })).texte;
    assert.ok(!contexte.includes('sauvegardes du serveur'));
    // Un fichier illisible n'est jamais écrasé : lecture en erreur, écriture refusée, octets intacts.
    fs.writeFileSync(fichier, '{ cassé');
    r = await requete(s.port, { chemin: '/api/ordres-locaux', entetes: bonsEntetes(s) });
    assert.equal(r.statut, 500);
    assert.match(JSON.parse(r.texte).erreur, /n'est pas du JSON valide : corrige-le ou retire-le \(il n'est jamais écrasé\)/);
    r = await poster(s, '/api/ordres-locaux/creer', { titre: 'Encore', profil: 'api' });
    assert.equal(r.statut, 500);
    assert.equal(fs.readFileSync(fichier, 'utf8'), '{ cassé');
    // Un ordre hors règle écrit à la main rend le fichier illisible (rien n'est deviné).
    fs.writeFileSync(fichier, JSON.stringify({ v: 1, ordres: [{ ...cree, secret: 'x' }] }));
    r = await requete(s.port, { chemin: '/api/ordres-locaux', entetes: bonsEntetes(s) });
    assert.equal(r.statut, 500);
    assert.match(JSON.parse(r.texte).erreur, /hors règle/);
  } finally {
    s.serveur.close();
  }
  // Le fichier vit dans le dossier de données de l'application (hors du dépôt Git) ; le module ne connaît pas le réseau.
  const source = fs.readFileSync(path.join(__dirname, 'ordres-locaux.js'), 'utf8');
  assert.doesNotMatch(source.replace(/^\s*\/\/.*$/gm, ''), /https?:/);
  assert.equal(require('./ordres-locaux').FICHIER, path.join(noyau.DOSSIER_DONNEES, 'ordres.json'));
});

test('ordres perso : au-delà de 200, les plus anciens clos partent ; sans ordre clos, la création est refusée', () => {
  const { creerStockage, ORDRES_MAX } = require('./ordres-locaux');
  const fichier = path.join(DOSSIER_ACTIFS_ESSAI, 'ordres-locaux-plein.json');
  let t = Date.UTC(2026, 11, 4);
  const st = creerStockage({ fichier, maintenant: () => new Date(t += 1000) });
  const premier = st.creer({ titre: 'Premier', profil: 'api' });
  for (let i = 1; i < ORDRES_MAX; i++) st.creer({ titre: `Ordre ${i}`, profil: 'api' });
  assert.throws(() => st.creer({ titre: 'De trop', profil: 'api' }), (e) => e.statut === 409);
  assert.equal(st.liste().length, ORDRES_MAX, 'le refus n\'a rien écrit');
  st.changerStatut({ id: premier.id }, 'clos');
  st.creer({ titre: 'Nouveau', profil: 'api' });
  const l = st.liste();
  assert.equal(l.length, ORDRES_MAX);
  assert.ok(!l.some((o) => o.id === premier.id), 'le plus ancien ordre clos est parti');
  fs.rmSync(fichier, { force: true });
});

test('Orchestrateur : une vraie sortie rejouée dans un terminal intégré arrive « Terminée » (5/5, bilan) par le WebSocket', { skip: SANS_MOTEUR, timeout: 90000 }, async () => {
  const s = await demarrer({ essai: false, ouvrirNavigateur: false, journal: () => {}, relaisPty: FAUX_RELAIS, quitter: () => {} });
  try {
    const r = await poster(s, '/api/terminal/lancer', { profil: 'app-web', titre: 'Rejeu réel', prompt: 'Objectif : rejouer une vraie sortie. REJOUER:claude-2.1-commit-push' });
    assert.equal(r.statut, 200, r.texte);
    const id = JSON.parse(r.texte).session;
    const c = await client(s);
    envoyerWs(c, { t: 'suivre', id });
    const derniere = () => { const e = c.etats.at(-1); return e && e.sessions.find((x) => x.id === id); };
    const v = await attendreQue(() => { const x = derniere(); return x && x.statut === 'attente' && x.attente && x.attente.type === 'fini' && x; }, 30000, 'tour fini détecté');
    assert.equal(v.etapeNom, 'Terminé');
    assert.match(v.bilan, /^J'ai créé test\.js avec un test node:test/);
    const { T, O } = vuesPage();
    const g = O.grouper([v], T);
    assert.deepEqual([g.attente.length, g.actives.length, g.finies.length], [0, 0, 1], 'dans « Terminées », pas « En attente de réponse »');
    const fermee = await poster(s, '/api/terminal/arreter-fermer', { id });
    assert.equal(fermee.statut, 200, fermee.texte);
    assert.equal(s.terminaux.liste().length, 0);
    c.ws.close();
  } finally {
    await s.arreter('fin du test');
  }
});

// ---------------------------------------------------------------------------
// Accueil, langue, adresse de l'orchestrateur Web, images des consignes.

const capturesLocales = require('./captures-locales');

// Une vraie petite image PNG (1 × 1), et des octets qui n'en sont pas.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const JPEG_DEBUT = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_DEBUT = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(16)]);

test('langue : POST /api/preferences/langue (jeton, Origin, Host, liste fermée), page servie dans la langue gardée', async () => {
  // Le dossier de données d'essai (config.json temporaire), jamais celui de ce poste.
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, quitter: () => {} });
  const page = async () => (await requete(s.port, { entetes: { Host: `127.0.0.1:${s.port}` } })).texte;
  try {
    let html = await page();
    assert.match(html, /<html lang="fr" data-theme="sombre">/);
    assert.match(html, /<title>Kaolu Orchestrateur<\/title>/);
    let r = await poster(s, '/api/preferences/langue', { langue: 'en' }, { ...bonsEntetes(s), Origin: 'https://evil.example' });
    assert.equal(r.statut, 403, 'Origin exacte exigée');
    r = await poster(s, '/api/preferences/langue', { langue: 'en' }, { ...bonsEntetes(s), 'X-Lanceur-Jeton': 'x'.repeat(43) });
    assert.equal(r.statut, 403, 'jeton exigé');
    r = await poster(s, '/api/preferences/langue', { langue: 'en' }, { ...bonsEntetes(s), Host: 'evil.example' });
    assert.ok([403, 421].includes(r.statut), `Host exact exigé (${r.statut})`);
    for (const corps of [{ langue: 'es' }, { langue: 'en', titre: 'x' }, 'pas du json']) {
      assert.equal((await poster(s, '/api/preferences/langue', corps)).statut, 400, JSON.stringify(corps));
    }
    html = await page();
    assert.match(html, /<html lang="fr" data-theme="sombre">/, 'rien de changé par les refus');
    r = await poster(s, '/api/preferences/langue', { langue: 'en' });
    assert.equal(r.statut, 200);
    assert.equal(JSON.parse(r.texte).langue, 'en');
    html = await page();
    assert.match(html, /<html lang="en" data-theme="sombre">/);
    assert.match(html, /<title>Kaolu Orchestrator<\/title>/);
    assert.doesNotMatch(html, /__JETON__|__NONCE__/);
    // Le titre ne peut prendre que les deux noms de l'application (liste fermée de la coquille de bureau).
    assert.equal((html.match(/<title>/g) || []).length, 1);
    // Gardée dans config.json.
    assert.equal(noyau.lireConfig().langue, 'en');
  } finally {
    // Les autres tests attendent le français.
    await poster(s, '/api/preferences/langue', { langue: 'fr' });
    await s.arreter('fin du test');
  }
  assert.equal(noyau.lireConfig().langue, 'fr');
});

test('accent et raccourcis : gardés dans config.json, listes fermées, page servie avec l\'accent gardé', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, quitter: () => {} });
  const page = async () => (await requete(s.port, { entetes: { Host: `127.0.0.1:${s.port}` } })).texte;
  const brut = () => JSON.parse(fs.readFileSync(noyau.FICHIER_CONFIG, 'utf8'));
  try {
    assert.match(await page(), /<meta name="accent" content="#a99bff">/);
    for (const corps of [{ accent: '#ff0000' }, { accent: '" onload="x' }, { accent: '#5fd0c4', x: 1 }, {}]) {
      assert.equal((await poster(s, '/api/preferences/accent', corps)).statut, 400, JSON.stringify(corps));
    }
    let r = await poster(s, '/api/preferences/accent', { accent: '#5fd0c4' }, { ...bonsEntetes(s), 'X-Lanceur-Jeton': 'x'.repeat(43) });
    assert.equal(r.statut, 403, 'jeton exigé');
    r = await poster(s, '/api/preferences/accent', { accent: '#5fd0c4' });
    assert.equal(r.statut, 200, r.texte);
    assert.match(await page(), /<meta name="accent" content="#5fd0c4">/);
    assert.equal(brut().accent, '#5fd0c4');
    const bons = { actualiser: { combo: 'Ctrl+Maj+K', partout: false } };
    for (const corps of [{ raccourcis: { 'A B': bons.actualiser } }, { raccourcis: { actualiser: { combo: 'Ctrl+Maj+K' } } }, { raccourcis: { actualiser: { combo: 'x', partout: 'oui' } } }, { raccourcis: [] }, { raccourcis: bons, autre: 1 }]) {
      assert.equal((await poster(s, '/api/preferences/raccourcis', corps)).statut, 400, JSON.stringify(corps));
    }
    r = await poster(s, '/api/preferences/raccourcis', { raccourcis: bons });
    assert.equal(r.statut, 200, r.texte);
    assert.deepEqual(JSON.parse(r.texte).raccourcis, bons);
    assert.deepEqual(brut().raccourcis, bons);
    for (const corps of [{ largeurs: { 'largeur-barre': 5000 } }, { largeurs: { autre: 300 } }, { largeurs: { 'largeur-barre': '300' } }, { largeurs: [] }]) {
      assert.equal((await poster(s, '/api/preferences/largeurs', corps)).statut, 400, JSON.stringify(corps));
    }
    r = await poster(s, '/api/preferences/largeurs', { largeurs: { 'largeur-barre': 300, 'largeur-details': 360 } });
    assert.equal(r.statut, 200, r.texte);
    assert.match(await page(), /<meta name="largeurs" content="largeur-barre=300;largeur-details=360">/);
    await poster(s, '/api/preferences/largeurs', { largeurs: {} });
    assert.equal(Object.hasOwn(brut(), 'largeurs'), false);
    // Les valeurs par défaut ne sont pas écrites.
    await poster(s, '/api/preferences/accent', { accent: '#a99bff' });
    await poster(s, '/api/preferences/raccourcis', { raccourcis: {} });
    assert.equal(Object.hasOwn(brut(), 'accent'), false);
    assert.equal(Object.hasOwn(brut(), 'raccourcis'), false);
  } finally {
    await poster(s, '/api/preferences/accent', { accent: '#a99bff' });
    await poster(s, '/api/preferences/raccourcis', { raccourcis: {} });
    await s.arreter('fin du test');
  }
});

test('thème : POST /api/preferences/theme (jeton, Origin, Host, liste fermée), page servie dans le thème gardé, sans clé écrite pour Sombre', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, quitter: () => {} });
  const page = async () => (await requete(s.port, { entetes: { Host: `127.0.0.1:${s.port}` } })).texte;
  const brut = () => JSON.parse(fs.readFileSync(noyau.FICHIER_CONFIG, 'utf8'));
  try {
    assert.deepEqual(noyau.THEMES, ['sombre', 'clair']);
    assert.equal(noyau.THEME_DEFAUT, 'sombre');
    assert.equal(noyau.lireConfig().theme, 'sombre', 'sans clé : Sombre');
    let html = await page();
    assert.match(html, /<html lang="fr" data-theme="sombre">/);
    assert.match(html, /<meta name="theme-color" content="#0b0c10">/);
    let r = await poster(s, '/api/preferences/theme', { theme: 'clair' }, { ...bonsEntetes(s), Origin: 'https://evil.example' });
    assert.equal(r.statut, 403, 'Origin exacte exigée');
    r = await poster(s, '/api/preferences/theme', { theme: 'clair' }, { ...bonsEntetes(s), 'X-Lanceur-Jeton': 'x'.repeat(43) });
    assert.equal(r.statut, 403, 'jeton exigé');
    r = await poster(s, '/api/preferences/theme', { theme: 'clair' }, { ...bonsEntetes(s), Host: 'evil.example' });
    assert.ok([403, 421].includes(r.statut), `Host exact exigé (${r.statut})`);
    for (const corps of [{ theme: 'Clair' }, { theme: 'light' }, { theme: 'clair', langue: 'en' }, { theme: ['clair'] }, { theme: '" onload="x' }, {}, 'pas du json']) {
      assert.equal((await poster(s, '/api/preferences/theme', corps)).statut, 400, JSON.stringify(corps));
    }
    assert.match(await page(), /data-theme="sombre"/, 'rien de changé par les refus');
    r = await poster(s, '/api/preferences/theme', { theme: 'clair' });
    assert.equal(r.statut, 200, r.texte);
    assert.equal(JSON.parse(r.texte).theme, 'clair');
    html = await page();
    assert.match(html, /<html lang="fr" data-theme="clair">/);
    assert.match(html, /<meta name="theme-color" content="#f3f4f8">/);
    assert.equal(brut().theme, 'clair', 'Clair est écrit dans config.json');
    r = await poster(s, '/api/preferences/theme', { theme: 'sombre' });
    assert.equal(r.statut, 200);
    // Sombre (le défaut) n'est pas écrit : un config.json lu par une version d'avant reste valable.
    assert.equal(Object.hasOwn(brut(), 'theme'), false);
    assert.match(await page(), /data-theme="sombre"/);
  } finally {
    await poster(s, '/api/preferences/theme', { theme: 'sombre' });
    await s.arreter('fin du test');
  }
  // Un thème inconnu écrit à la main dans config.json est refusé à la lecture.
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-theme-'));
  try {
    const fichier = path.join(dossier, 'config.json');
    const config = { ...brut(), theme: 'rose' };
    fs.writeFileSync(fichier, JSON.stringify(config));
    assert.throws(() => noyau.lireConfig(fichier), /thème sombre ou clair attendu/);
  } finally {
    fs.rmSync(dossier, { recursive: true, force: true });
  }
  // La page applique le thème sans requête : les couleurs du terminal et de la barre suivent (listes fermées).
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(app, /'\/api\/preferences\/theme'/);
  const vue = fs.readFileSync(path.join(__dirname, 'public', 'terminaux-vue.js'), 'utf8');
  assert.match(vue, /appliquerTheme\(nom\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  assert.match(css, /html\[data-theme="clair"\]/);
  assert.doesNotMatch(css, /url\(["']?(https?:)?\/\//, 'aucune ressource extérieure');
});

test('orchestrateur Web : l\'adresse choisie est gardée, revérifiée et ouverte ; la requête d\'ouverture ne porte jamais d\'adresse', async () => {
  const ouvertes = [];
  const s = await demarrer({ essai: false, ouvrirNavigateur: false, journal: () => {}, ouvrirUrl: (u) => ouvertes.push(u), quitter: () => {} });
  const lire = async (entetes = { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton }) => requete(s.port, { chemin: '/api/preferences', entetes });
  try {
    let r = await lire({ Host: `127.0.0.1:${s.port}` });
    assert.equal(r.statut, 403, 'jeton exigé');
    let v = JSON.parse((await lire()).texte);
    assert.equal(v.urlOrchestrateur, 'https://gemini.google.com/app');
    assert.equal(v.urlDefaut, 'https://gemini.google.com/app');
    assert.equal(v.urlPersonnalisee, false);
    r = await poster(s, '/api/preferences/gemini', { url: 'https://gemini.google.com/gem/kaona' }, { ...bonsEntetes(s), Origin: 'https://gemini.google.com' });
    assert.equal(r.statut, 403, 'Origin exacte exigée');
    for (const url of ['http://gemini.google.com/app', 'https://127.0.0.1/', 'https://localhost/', 'javascript:alert(1)']) {
      r = await poster(s, '/api/preferences/gemini', { url });
      assert.equal(r.statut, 400, url);
      assert.match(JSON.parse(r.texte).erreur, /adresse de l'orchestrateur Web/);
    }
    r = await poster(s, '/api/preferences/gemini', { url: 'https://gemini.google.com/gem/kaona' });
    assert.equal(r.statut, 200);
    assert.equal(JSON.parse(r.texte).urlOrchestrateur, 'https://gemini.google.com/gem/kaona');
    v = JSON.parse((await lire()).texte);
    assert.equal(v.urlPersonnalisee, true);
    assert.equal(noyau.lireConfig().urlOrchestrateur, 'https://gemini.google.com/gem/kaona', 'gardée dans config.json');
    // /api/gemini : toujours un corps vide ; c'est le serveur qui choisit l'adresse (celle des préférences).
    r = await poster(s, '/api/gemini', { url: 'https://gemini.google.com/autre' });
    assert.equal(r.statut, 400);
    r = await poster(s, '/api/gemini', {});
    assert.equal(r.statut, 200);
    assert.deepEqual(ouvertes, ['https://gemini.google.com/gem/kaona']);
    // Retour au défaut.
    r = await poster(s, '/api/preferences/gemini', { url: '' });
    assert.equal(JSON.parse(r.texte).urlOrchestrateur, 'https://gemini.google.com/app');
    await poster(s, '/api/gemini', {});
    assert.deepEqual(ouvertes, ['https://gemini.google.com/gem/kaona', 'https://gemini.google.com/app']);
  } finally {
    await s.arreter('fin du test');
  }
  // La page n'a aucune adresse en dur : l'éditeur reçoit l'adresse (et celle par défaut) du serveur.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  for (const id of ['orch-gemini-modifier', 'gemini-edition', 'gemini-url', 'gemini-enregistrer', 'gemini-defaut', 'gemini-annuler']) assert.match(html, new RegExp(`id="${id}"`), id);
  const orch = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  assert.match(orch, /window\.KaonaApi\('\/api\/config'\)/);
  assert.match(orch, /window\.KaonaApi\('\/api\/preferences\/gemini', \{ url \}\)/);
  assert.match(orch, /window\.KaonaApi\('\/api\/gemini', \{\}\)/);
});

test('images des consignes : PNG, JPEG, WebP vérifiés sur leurs octets, 5 Mo au plus, nom tiré par le serveur, suppression et purge bornées', () => {
  const dossier = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-captures-')), '.captures-locales');
  let quand = new Date(2026, 11, 4, 21, 30, 5);
  const c = capturesLocales.creerCaptures({ dossier, maintenant: () => quand });
  try {
    assert.equal(c.nombre(), 0);
    const png = c.ajouter({ type: 'image/png', donnees: PNG_1X1.toString('base64') });
    assert.match(png.id, /^capture-20261204-213005-[0-9a-f]{12}\.png$/);
    assert.equal(png.chemin, path.join(dossier, png.id));
    assert.ok(path.isAbsolute(png.chemin));
    assert.ok(fs.readFileSync(png.chemin).equals(PNG_1X1), 'octet pour octet');
    assert.equal(png.taille, PNG_1X1.length);
    assert.match(c.ajouter({ type: 'image/jpeg', donnees: JPEG_DEBUT.toString('base64') }).id, /\.jpg$/);
    assert.match(c.ajouter({ type: 'image/webp', donnees: WEBP_DEBUT.toString('base64') }).id, /\.webp$/);
    assert.equal(c.nombre(), 3);
    // Refus : type hors liste, contenu qui ne correspond pas au type, base64 abîmé, clés en trop, trop gros.
    const refus = [
      [{ type: 'image/gif', donnees: Buffer.from('GIF89a......').toString('base64') }, /PNG, JPEG ou WebP/],
      [{ type: 'image/svg+xml', donnees: Buffer.from('<svg/>').toString('base64') }, /PNG, JPEG ou WebP/],
      [{ type: 'image/png', donnees: JPEG_DEBUT.toString('base64') }, /pas une image PNG/],
      [{ type: 'image/jpeg', donnees: Buffer.from('MZ\x90\x00 exécutable').toString('base64') }, /pas une image JPG/],
      [{ type: 'image/png', donnees: 'iVBORw0KGgo=@@@@' }, /base64/],
      [{ type: 'image/png', donnees: `data:image/png;base64,${PNG_1X1.toString('base64')}` }, /base64/],
      [{ type: 'image/png', donnees: '' }, /données/],
      [{ type: 'image/png', donnees: PNG_1X1.toString('base64'), nom: '..\\..\\x.png' }, /clés attendues/],
      [{ type: 'image/png', donnees: 'A'.repeat(capturesLocales.BASE64_MAX + 4) }, /5 Mo/],
      [{ type: 'constructor', donnees: PNG_1X1.toString('base64') }, /PNG, JPEG ou WebP/],
    ];
    for (const [d, raison] of refus) assert.throws(() => c.ajouter(d), raison, JSON.stringify(d).slice(0, 80));
    const tropGros = Buffer.concat([PNG_1X1, Buffer.alloc(capturesLocales.TAILLE_MAX)]);
    assert.throws(() => c.ajouter({ type: 'image/png', donnees: tropGros.toString('base64') }), (e) => e.statut === 413);
    assert.equal(c.nombre(), 3, 'aucun fichier écrit par un refus');
    // Suppression : seulement un nom de la forme tirée par le serveur, dans ce dossier.
    const voisin = path.join(path.dirname(dossier), 'garder.png');
    fs.writeFileSync(voisin, PNG_1X1);
    for (const id of ['../garder.png', '..\\garder.png', 'garder.png', `${png.id}/..`, 'capture-20261204-213005-zzzzzzzzzzzz.png', '']) {
      assert.throws(() => c.supprimer({ id }), /id invalide/, id);
    }
    assert.throws(() => c.supprimer({ id: png.id, x: 1 }), /clés attendues/);
    assert.deepEqual(c.supprimer({ id: png.id }), { supprime: true });
    assert.deepEqual(c.supprimer({ id: png.id }), { supprime: false });
    assert.ok(fs.existsSync(voisin));
    // Purge : les images de plus de 7 jours partent ; un autre fichier du dossier n'est jamais touché.
    fs.writeFileSync(path.join(dossier, 'note.txt'), 'à garder');
    const vieux = new Date(quand.getTime() - 8 * 24 * 3600 * 1000);
    for (const n of fs.readdirSync(dossier)) fs.utimesSync(path.join(dossier, n), vieux, vieux);
    quand = new Date(2026, 11, 4, 21, 31, 0);
    const recente = c.ajouter({ type: 'image/png', donnees: PNG_1X1.toString('base64') });
    assert.equal(c.purger(), 2, 'le JPEG et le WebP de plus de 7 jours');
    assert.deepEqual(fs.readdirSync(dossier).sort(), ['note.txt', recente.id].sort());
    // Un dossier qui serait une jonction (il mènerait ailleurs) est refusé.
    const ailleurs = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ailleurs-'));
    const jonction = path.join(path.dirname(dossier), 'jonction');
    fs.symlinkSync(ailleurs, jonction, 'junction');
    const cj = capturesLocales.creerCaptures({ dossier: jonction });
    assert.throws(() => cj.ajouter({ type: 'image/png', donnees: PNG_1X1.toString('base64') }), /vrai dossier/);
    assert.deepEqual(fs.readdirSync(ailleurs), []);
    fs.rmSync(jonction, { recursive: false, force: true });
    fs.rmSync(ailleurs, { recursive: true, force: true });
  } finally {
    fs.rmSync(path.dirname(dossier), { recursive: true, force: true });
  }
});

test('images des consignes : routes du serveur (jeton, Origin, corps borné), purge au démarrage, chemins ajoutés aux consignes', async () => {
  const dossier = path.join(DOSSIER_ACTIFS_ESSAI, 'captures-serveur');
  fs.mkdirSync(dossier, { recursive: true });
  // Une image de plus de 7 jours et un fichier étranger : la première part au démarrage, le second reste.
  const vieille = path.join(dossier, 'capture-20261101-120000-0123456789ab.png');
  fs.writeFileSync(vieille, PNG_1X1);
  const ancien = new Date(Date.now() - 9 * 24 * 3600 * 1000);
  fs.utimesSync(vieille, ancien, ancien);
  fs.writeFileSync(path.join(dossier, 'autre.png'), PNG_1X1);
  const lignes = [];
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: (l) => lignes.push(l), dossierCaptures: dossier });
  try {
    assert.ok(!fs.existsSync(vieille), 'purgée au démarrage');
    assert.ok(fs.existsSync(path.join(dossier, 'autre.png')), 'un autre nom n\'est jamais touché');
    assert.ok(lignes.some((l) => /1 image de consignes de plus de 7 jours retirée/.test(l)));
    // Une image de 400 Ko (au-delà de la limite des autres routes) passe ; sans jeton ou avec une autre origine, non.
    const grosse = Buffer.concat([PNG_1X1, Buffer.alloc(400 * 1024)]);
    const corps = { type: 'image/png', donnees: grosse.toString('base64') };
    let r = await poster(s, '/api/captures/ajouter', corps, { ...bonsEntetes(s), 'X-Lanceur-Jeton': '0'.repeat(64) });
    assert.equal(r.statut, 403);
    r = await poster(s, '/api/captures/ajouter', corps, { ...bonsEntetes(s), Origin: 'http://localhost' });
    assert.equal(r.statut, 403);
    r = await poster(s, cheminLancer(), corps);
    assert.equal(r.statut, 413, 'les autres routes gardent leur limite');
    r = await poster(s, '/api/captures/ajouter', corps);
    assert.equal(r.statut, 200, r.texte);
    const image = JSON.parse(r.texte);
    assert.equal(path.dirname(image.chemin), dossier);
    assert.equal(fs.statSync(image.chemin).size, grosse.length);
    r = await poster(s, '/api/captures/ajouter', { type: 'image/png', donnees: 'A'.repeat(capturesLocales.BASE64_MAX + 8192) });
    assert.equal(r.statut, 413);
    r = await poster(s, '/api/captures/supprimer', { id: '../autre.png' });
    assert.equal(r.statut, 400);
    r = await poster(s, '/api/captures/supprimer', { id: image.id });
    assert.deepEqual(JSON.parse(r.texte), { supprime: true });
    assert.ok(!fs.existsSync(image.chemin));
  } finally {
    s.serveur.close();
  }
  // La page : Ctrl+V, glisser-déposer et « Joindre une image » dans les consignes de « Nouvelle carte », vignettes
  // supprimables, chemins absolus ajoutés à la fin des consignes (la carte les montre dans « Prompt entier »).
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const carte = html.slice(html.indexOf('id="bloc-nouvelle-carte"'), html.indexOf('id="preparer"'));
  assert.match(carte, /<label class="kad-label" for="prompt">Consignes/);
  for (const id of ['consignes-zone', 'prompt', 'captures', 'fichier-capture', 'message-captures']) assert.match(carte, new RegExp(`id="${id}"`), id);
  assert.match(carte, /accept="image\/png,image\/jpeg,image\/webp"/);
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(app, /addEventListener\('paste'/);
  assert.match(app, /addEventListener\('drop'/);
  assert.match(app, /api\('\/api\/captures\/ajouter', \{ type: f\.type, donnees: /);
  assert.match(app, /api\('\/api\/captures\/supprimer', \{ id: j\.id \}\)/);
  assert.match(app, /ajouterCarte\(select\.value, consignesAvecImages\(prompt\), \{ \.\.\.formulaire \}\)/);
  // La fonction qui compose les consignes, exécutée pour de vrai.
  const source = app.slice(app.indexOf('function consignesAvecImages'), app.indexOf('function brancherCaptures'));
  const compose = new Function('jointes', `${source}; return consignesAvecImages;`);
  assert.equal(compose([])('Objectif : x.'), 'Objectif : x.');
  const chemin = 'C:\\Users\\user\\AppData\\Local\\KaonaOrchestrator\\captures\\capture-20261204-213005-0123456789ab.png';
  assert.equal(compose([{ chemin }])('Objectif : x.\n\n'), `Objectif : x.\n\nImages jointes (captures gardées sur ce poste ; lis-les avec l'outil Read avant de commencer) :\n- ${chemin}`);
});

// ---------------------------------------------------------------------------
// (06/12) Dépôts autorisés par compte (.claude.json, lecture seule) et compte pour toutes les cartes prêtes

// Un faux .claude.json avec, autour de `projects`, les champs qu'on ne doit jamais renvoyer ni décoder.
const SECRETS_CLAUDE_JSON = ['sk-ant-SECRET-jeton-123', 'personne@exemple.invalid', 'oauth-SECRET-456', 'mcp-SECRET-789'];
function fauxClaudeJson(projets) {
  return JSON.stringify({
    numStartups: 3,
    primaryApiKey: SECRETS_CLAUDE_JSON[0],
    oauthAccount: { emailAddress: SECRETS_CLAUDE_JSON[1], accessToken: SECRETS_CLAUDE_JSON[2], piege: 'texte avec } ] { [ et \\" guillemet' },
    autre: { projects: { 'C:/Projets/piege-imbrique': { hasTrustDialogAccepted: true } } },
    projects: projets,
    apres: ['"projects"', { hasTrustDialogAccepted: true }],
  }, null, 2);
}

test('autorisations : seules les clés de projects avec hasTrustDialogAccepted: true sont gardées', () => {
  const texte = fauxClaudeJson({
    'C:/Projets/outils': { hasTrustDialogAccepted: true, mcpServers: { x: { env: { TOKEN: SECRETS_CLAUDE_JSON[3] } } } },
    'C:\\Projets\\site\\': { allowedTools: [], hasTrustDialogAccepted: true },
    'C:/Projets/bureau': { hasTrustDialogAccepted: false },
    'C:/Projets/docs': { hasTrustDialogAccepted: 'true' },
    'C:/Projets/lens': { history: [{ display: '{"hasTrustDialogAccepted": true}' }] },
    'C:/Projets/api': 'pas un objet',
  });
  const w = noyau.projetsAutorises(texte, 'win32');
  assert.deepEqual([...w].sort(), ['c:/projets/outils', 'c:/projets/site']);
  const m = noyau.projetsAutorises(texte, 'darwin');
  assert.deepEqual([...m].sort(), ['C:/Projets/outils', 'C:/Projets/site']);
  assert.deepEqual([...noyau.projetsAutorises('{"oauthAccount":{"x":1}}', 'win32')], []);
  assert.deepEqual([...noyau.projetsAutorises('{"projects":{}}', 'win32')], []);
  // JSON cassé : refus, sans jamais un extrait du fichier dans le message.
  for (const casse of [`{"primaryApiKey":"${SECRETS_CLAUDE_JSON[0]}"`, `{"a":"${SECRETS_CLAUDE_JSON[0]}" "b"}`, `["${SECRETS_CLAUDE_JSON[0]}"]`, '']) {
    assert.throws(() => noyau.projetsAutorises(casse, 'win32'), (e) => {
      assert.ok(!SECRETS_CLAUDE_JSON.some((s) => e.message.includes(s)), e.message);
      return /JSON inattendu/.test(e.message);
    });
  }
});

test('autorisations : un dossier hérite de son parent, jamais d\'un préfixe de nom', () => {
  const w = noyau.projetsAutorises(fauxClaudeJson({ 'C:/Projets/appli': { hasTrustDialogAccepted: true }, 'F:/': { hasTrustDialogAccepted: true } }), 'win32');
  assert.equal(noyau.dossierAutorise('C:\\Projets\\appli', w, 'win32'), true);
  assert.equal(noyau.dossierAutorise('c:\\projets\\APPLI\\.claude\\worktrees\\lanceur-x', w, 'win32'), true);
  assert.equal(noyau.dossierAutorise('C:\\Projets\\appli-api', w, 'win32'), false, 'un préfixe de nom n\'est pas un parent');
  assert.equal(noyau.dossierAutorise('C:\\Projets\\outils', w, 'win32'), false);
  assert.equal(noyau.dossierAutorise('C:\\Projets', w, 'win32'), false);
  assert.equal(noyau.dossierAutorise('F:\\Users\\x', w, 'win32'), true, 'la racine F:/ couvre tout F:');
  const racine = noyau.projetsAutorises(fauxClaudeJson({ 'D:/': { hasTrustDialogAccepted: true } }), 'win32');
  assert.equal(noyau.dossierAutorise('D:\\Projets\\outils', racine, 'win32'), true);
  assert.equal(noyau.dossierAutorise('C:\\Projets\\outils', racine, 'win32'), false);
  const m = noyau.projetsAutorises(fauxClaudeJson({ '/Users/user/Projets/api': { hasTrustDialogAccepted: true } }), 'darwin');
  assert.equal(noyau.dossierAutorise('/Users/user/Projets/api/.claude/worktrees/w', m, 'darwin'), true);
  assert.equal(noyau.dossierAutorise('/Users/user/projets/api', m, 'darwin'), false, 'macOS : casse comparée telle quelle');
});

test('autorisations : commande copiée, par compte et par système, chemin bien cité', () => {
  const [principal, second] = noyau.chargerComptes().liste;
  assert.equal(noyau.commandeAutorisation('C:\\Projets\\outils', second, 'win32'),
    'Push-Location -LiteralPath \'C:\\Projets\\outils\'; $kaoluAvant = $env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\\.claude-second"; claude; $env:CLAUDE_CONFIG_DIR = $kaoluAvant; Pop-Location');
  assert.match(noyau.commandeAutorisation('C:\\Projets\\outils', principal, 'win32'), /\$env:CLAUDE_CONFIG_DIR = \$null; claude;/);
  assert.match(noyau.commandeAutorisation("C:\\Projets\\l'appli", principal, 'win32'), /-LiteralPath 'C:\\Projets\\l''appli';/);
  assert.equal(noyau.commandeAutorisation('/Users/user/Projets/api', second, 'darwin'), '(cd \'/Users/user/Projets/api\' && CLAUDE_CONFIG_DIR="$HOME/.claude-second" claude)');
  assert.equal(noyau.commandeAutorisation("/Users/user/l'appli", principal, 'darwin'), '(cd \'/Users/user/l\'\\\'\'appli\' && env -u CLAUDE_CONFIG_DIR claude)');
  for (const c of [principal, second]) for (const p of ['win32', 'darwin']) {
    const cmd = noyau.commandeAutorisation('C:\\Projets\\outils', c, p);
    for (const f of noyau.FLAGS_INTERDITS) assert.ok(!cmd.includes(f), `${cmd} : ${f}`);
  }
});

test('autorisations : le .claude.json de chaque compte, lu dans la maison donnée ; absent, illisible ou dossier', () => {
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-claude-'));
  try {
    const [principal, second] = noyau.chargerComptes().liste;
    assert.equal(noyau.fichierClaudeJson(principal, maison), path.join(maison, '.claude.json'));
    assert.equal(noyau.fichierClaudeJson(second, maison), path.join(maison, '.claude-second', '.claude.json'));
    const opts = { maison, plateforme: 'win32' };
    // Absent : rien d'autorisé encore (le badge s'affiche).
    let a = noyau.autorisationCarte('C:\\Projets\\outils', second, opts);
    assert.equal(a.autorise, false);
    assert.match(a.commande, /claude-second/);
    assert.equal(a.fichier, `~${path.sep}.claude-second${path.sep}.claude.json`);
    fs.mkdirSync(path.join(maison, '.claude-second'));
    const fichierSecond = path.join(maison, '.claude-second', '.claude.json');
    fs.writeFileSync(fichierSecond, fauxClaudeJson({ 'C:/Projets/outils': { hasTrustDialogAccepted: true } }));
    a = noyau.autorisationCarte('C:\\Projets\\outils', second, opts);
    assert.deepEqual(a, { autorise: true, fichier: `~${path.sep}.claude-second${path.sep}.claude.json` });
    // Le cache suit le fichier : une autorisation retirée se voit à l'aperçu suivant.
    const ecrit = fauxClaudeJson({ 'C:/Projets/outils': { hasTrustDialogAccepted: false }, x: {} });
    fs.writeFileSync(fichierSecond, ecrit);
    assert.equal(noyau.autorisationCarte('C:\\Projets\\outils', second, opts).autorise, false);
    // Le .claude.json n'est jamais écrit.
    assert.equal(fs.readFileSync(fichierSecond, 'utf8'), ecrit);
    // Illisible ou pas un fichier : inconnu, sans commande (pas de badge).
    fs.writeFileSync(path.join(maison, '.claude.json'), `{"primaryApiKey":"${SECRETS_CLAUDE_JSON[0]}"`);
    a = noyau.autorisationCarte('C:\\Projets\\outils', principal, opts);
    assert.deepEqual(a, { autorise: null, fichier: `~${path.sep}.claude.json` });
    fs.rmSync(path.join(maison, '.claude.json'));
    fs.mkdirSync(path.join(maison, '.claude.json'));
    assert.equal(noyau.autorisationCarte('C:\\Projets\\outils', principal, opts).autorise, null);
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('serveur : l\'aperçu d\'une carte avec worktree dit si le dépôt est autorisé pour son compte, sans rien d\'autre du fichier', async () => {
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-claude-'));
  const dossierApi = noyau.trouverProfil(noyau.chargerProfils(), 'api').dossier;
  fs.writeFileSync(path.join(maison, '.claude.json'), fauxClaudeJson({ [dossierApi.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } }));
  fs.mkdirSync(path.join(maison, '.claude-second'));
  fs.writeFileSync(path.join(maison, '.claude-second', '.claude.json'), fauxClaudeJson({ 'C:/Projets/ailleurs': { hasTrustDialogAccepted: true } }));
  const { serveur, port, origine, jeton } = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, maisonClaude: maison });
  try {
    const bons = { Host: `127.0.0.1:${port}`, Origin: origine, 'X-Lanceur-Jeton': jeton, 'Content-Type': 'application/json' };
    const apercu = (corps) => requete(port, { methode: 'POST', chemin: '/api/apercu', entetes: bons, corps: JSON.stringify(corps) });

    let r = await apercu({ profil: 'api', prompt: 'p', compte: 'second', worktree: true });
    assert.equal(r.statut, 200, r.texte);
    let d = JSON.parse(r.texte);
    assert.equal(d.autorisation.autorise, false);
    assert.deepEqual(Object.keys(d.autorisation).sort(), ['autorise', 'commande', 'fichier']);
    assert.ok(d.autorisation.commande.includes(dossierApi), d.autorisation.commande);
    assert.ok(!SECRETS_CLAUDE_JSON.some((s) => r.texte.includes(s)), 'aucun champ du .claude.json dans la réponse');
    assert.ok(!r.texte.includes('ailleurs'), 'les autres projets ne sont pas renvoyés');

    r = await apercu({ profil: 'api', prompt: 'p', compte: 'principal', worktree: true });
    d = JSON.parse(r.texte);
    assert.deepEqual(d.autorisation, { autorise: true, fichier: `~${path.sep}.claude.json` });

    // Sans worktree : rien n'est lu ni dit.
    r = await apercu({ profil: 'api', prompt: 'p', compte: 'second' });
    d = JSON.parse(r.texte);
    assert.equal(d.autorisation, undefined);
    // Le badge n'empêche rien : la carte reste lançable (mode essai).
    r = await requete(port, { methode: 'POST', chemin: cheminLancer(), entetes: bons, corps: JSON.stringify({ profil: 'api', prompt: 'p2', compte: 'second', worktree: true }) });
    assert.equal(r.statut, 200, r.texte);
    // Aucune route ne renvoie le .claude.json lui-même.
    for (const chemin of ['/api/autorisations', '/api/claude-json']) {
      r = await requete(port, { chemin, entetes: { Host: `127.0.0.1:${port}`, 'X-Lanceur-Jeton': jeton } });
      assert.notEqual(r.statut, 200, chemin);
    }
  } finally {
    await new Promise((ok) => serveur.close(ok));
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('interface : compte pour toutes les cartes prêtes et badge d\'autorisation, sans innerHTML ni lancement', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(html, /id="compte-lot" role="radiogroup" aria-label="Compte pour toutes les cartes prêtes"/);
  assert.match(html, /class="autorisation" hidden/);
  assert.match(html, /Copier la commande d'autorisation/);
  // Le choix de compte du lot passe par changerCompte, qui repasse chaque carte par /api/apercu (verifier) ; il ne lance rien.
  const debut = app.indexOf('function brancherCompteLot');
  // Fin de la fonction : « } » en retrait de deux espaces, fins de ligne LF ou CRLF (copie Windows du dépôt).
  const bloc = app.slice(debut, debut + app.slice(debut).search(/\r?\n {2}\}\r?\n/));
  assert.match(bloc, /changerCompte\(id\)/);
  assert.ok(!/toutLancer\(|\/api\/(terminal\/)?lancer/.test(bloc), 'le choix du compte ne lance rien');
  const changer = app.slice(app.indexOf('changerCompte: (id) =>'), app.indexOf('majCockpit:'));
  assert.match(changer, /verifier\(\)/);
  // La commande n'est copiée qu'au clic, jamais exécutée par la page.
  const badge = app.slice(app.indexOf('function afficherAutorisation'), app.indexOf('function verrouiller(oui)'));
  assert.match(badge, /addEventListener\('click'/);
  assert.ok(!/innerHTML|api\(/.test(badge));
});

// ---------------------------------------------------------------------------
// (07/12) Orchestrateur Claude (lecture seule) : arguments, contexte, tâche, journal de session, routes et panneau.

const UUID_ESSAI = '0f8fad5b-d9cb-469f-a165-70867728950e';

test('orchestrateur : lecture seule (mode plan, Read, Grep, Glob), session nommée, aucun autre flag interdit', () => {
  const p = noyau.appliquerReglages(noyau.trouverProfil(noyau.chargerProfils(), noyau.depotOrchestrateur()), { modele: 'opus', effort: 'max', worktree: false });
  const args = noyau.construireArgsOrchestrateur(p, PROMPT_PIEGE, UUID_ESSAI);
  assert.deepEqual(args, ['--model', 'opus', '--effort', 'max', '--name', 'Orchestrateur Claude (lecture seule)', '--session-id', UUID_ESSAI,
    '--permission-mode', 'plan', '--tools=Read,Grep,Glob', '--', PROMPT_PIEGE]);
  // Le dépôt de l'orchestrateur : celui choisi dans Paramètres, le premier dépôt à défaut, aucun sans dépôt.
  assert.equal(noyau.depotOrchestrateur(), 'app-web');
  const cfg = noyau.lireConfig();
  assert.equal(noyau.depotOrchestrateur({ ...cfg, depotOrchestrateur: 'lens' }), 'lens');
  assert.equal(noyau.depotOrchestrateur({ ...cfg, depotOrchestrateur: 'disparu' }), 'app-web');
  assert.equal(noyau.depotOrchestrateur({ ...cfg, depots: [] }), null);
  // Jamais de contournement des permissions, ni de mode non interactif, ni d'accès en plus.
  const texte = args.slice(0, -1).join(' ');
  assert.doesNotMatch(texte, /bypass|dangerously|acceptEdits|dontAsk|--print|(^| )-p( |$)|--add-dir|--settings|--mcp-config|--plugin|--worktree|Bash|Write|Edit|WebFetch|WebSearch/);
  // Une carte ordinaire ne peut toujours pas produire --permission-mode.
  assert.ok(noyau.FLAGS_INTERDITS.includes('--permission-mode'));
  assert.ok(!noyau.construireArgs(p, 'x').includes('--permission-mode'));
  for (const id of ['', 'x', '0F8FAD5B-D9CB-469F-A165-70867728950E', `${UUID_ESSAI} --print`, null]) {
    assert.throws(() => noyau.construireArgsOrchestrateur(p, 'x', id), /id de session invalide/, String(id));
  }
  assert.throws(() => noyau.construireArgsOrchestrateur({ ...p, modele: 'gpt-5' }, 'x', UUID_ESSAI), /modèle hors liste/);
  assert.throws(() => noyau.construireArgsOrchestrateur(p, '', UUID_ESSAI), /prompt vide/);
});

test('orchestrateur : contexte sans copier-coller (document de coordination, bilans des terminaux, captures, demande), secrets masqués', () => {
  const comptes = noyau.chargerComptes();
  const etat = '# État\n\n- Appli Lecteur : lecteur prêt\n- jeton ghp_abcdefghijklmnop à ne pas montrer\n';
  const sessions = [
    { id: 'a', profil: 'api', label: 'api', titre: 'Partage', compte: 'principal', modele: 'opus', effort: 'high', worktree: true, statut: 'attente', etape: 3, etapeNom: 'PR', fin: null, code: null,
      action: 'Bash · gh pr create', attente: null, bilan: `PR #12 ouverte.\nclé ${'ab12'.repeat(10)}` },
    { id: 'b', profil: 'boutique', label: 'Boutique', titre: 'Bug', compte: 'second', modele: 'sonnet', effort: 'low', worktree: false, statut: 'attente', etape: 1, fin: null, code: null,
      attente: { type: 'question', texte: 'Je supprime note.txt ?' }, bilan: null },
    { id: 'c', profil: 'app-web', titre: 'Orchestrateur Claude (lecture seule)', orchestrateur: true, bilan: 'ne doit pas revenir' },
  ];
  const c = noyau.construireContexteClaude({ profils: PROFILS_ESSAI, comptes, etatBrut: etat, fichierEtat: 'C:\\docs\\etat.md', sessions, images: ['C:\\x\\capture-1.png'], demande: 'Prépare la soirée.' });
  assert.match(c.texte, /^Tu es l'Orchestrateur Claude \(lecture seule\)/);
  assert.match(c.texte, /mode plan, outils Read, Grep, Glob seulement/);
  assert.match(c.texte, /Appli Lecteur : lecteur prêt/);
  assert.doesNotMatch(c.texte, /ghp_/);
  assert.match(c.texte, /le fichier complet : C:\\docs\\etat\.md/);
  assert.match(c.texte, /TERMINAUX DU COCKPIT \(2 sessions/);
  assert.match(c.texte, /- Partage : profil api, compte principal, opus\/high, worktree ; attente ; étape 4 PR/);
  assert.match(c.texte, /Bilan : PR #12 ouverte\. \(ligne masquée\)/);
  assert.match(c.texte, /EN ATTENTE : Je supprime note\.txt \?/);
  assert.doesNotMatch(c.texte, /ne doit pas revenir|ab12ab12/);
  assert.match(c.texte, /CAPTURES COLLÉES[^\n]*\n- C:\\x\\capture-1\.png/);
  assert.match(c.texte, /"modele" \(opus, sonnet, haiku\)/);
  assert.match(c.texte, /\n- second : Second — audits & secours\n/);
  assert.match(c.texte, /MA DEMANDE :\nPrépare la soirée\.$/);
  assert.deepEqual([c.sessions, c.images, c.etatTrouve], [2, 1, true]);
  // Sans demande, sans document de coordination, sans terminal : une demande par défaut, rien d'inventé.
  const vide = noyau.construireContexteClaude({ profils: PROFILS_ESSAI, comptes, etatBrut: null });
  assert.match(vide.texte, /DOCUMENT DE COORDINATION : aucun\./);
  assert.match(vide.texte, /TERMINAUX DU COCKPIT : aucune session en cours\./);
  assert.doesNotMatch(vide.texte, /CAPTURES/);
  assert.match(vide.texte, /MA DEMANDE :\nFais le point/);
  assert.throws(() => noyau.construireContexteClaude({ profils: PROFILS_ESSAI, comptes, etatBrut: null, demande: 'x'.repeat(noyau.ORCH_DEMANDE_MAX + 1) }), /demande trop longue/);
  assert.throws(() => noyau.construireContexteClaude({ profils: PROFILS_ESSAI, comptes, etatBrut: null, demande: 5 }), /texte attendu/);
  // Au pire (12 terminaux bavards, longue demande, gros document) : son résumé cède sa place à son chemin, et
  // le contexte tient dans un prompt.
  const bavardes = Array.from({ length: 14 }, (_, i) => ({ ...sessions[0], id: `s${i}`, titre: `Chantier ${i} ${'t'.repeat(90)}`, action: 'a '.repeat(200),
    attente: { type: 'question', texte: 'q '.repeat(300) }, bilan: 'b '.repeat(900) }));
  const grosEtat = Array.from({ length: 400 }, (_, i) => `- ligne ${i} de l'état de la suite, assez longue pour remplir le résumé`).join('\n');
  const pire = noyau.construireContexteClaude({ profils: PROFILS_ESSAI, comptes, etatBrut: grosEtat, fichierEtat: 'C:\\docs\\etat.md', sessions: bavardes, images: Array(8).fill('C:\\x\\capture.png'), demande: 'd'.repeat(noyau.ORCH_DEMANDE_MAX) });
  assert.equal(pire.resumeEtat, false);
  assert.equal(pire.sessions, 12);
  assert.ok(pire.texte.length <= noyau.PROMPT_MAX, `${pire.texte.length} caractères`);
  assert.match(pire.texte, /DOCUMENT DE COORDINATION : résumé trop long pour ce contexte ; lis C:\\docs\\etat\.md avec l'outil Read\./);
  assert.doesNotThrow(() => noyau.construireArgsOrchestrateur(noyau.trouverProfil(noyau.chargerProfils(), noyau.depotOrchestrateur()), pire.texte, UUID_ESSAI));
  assert.equal(c.resumeEtat, true);
});

test('orchestrateur : tâche avec son id de session, relue une fois, jamais hors de son profil ni avec un worktree', () => {
  const chemin = noyau.ecrireTache(noyau.depotOrchestrateur(), 'second', 'contexte', Date.now(), { modele: 'opus', effort: 'high', worktree: false }, { sessionId: UUID_ESSAI });
  const t = noyau.lireTache(chemin);
  assert.deepEqual(t.orchestrateur, { sessionId: UUID_ESSAI });
  assert.equal(fs.existsSync(chemin), false, 'effacée après lecture');
  assert.throws(() => noyau.ecrireTache(noyau.depotOrchestrateur(), 'second', 'x', Date.now(), {}, { sessionId: 'nope' }), /id de session invalide/);
  const ecrireBrut = (contenu) => {
    const c = noyau.ecrireTache('api', 'principal', 'x');
    fs.writeFileSync(c, JSON.stringify(contenu));
    return c;
  };
  const base = { v: 3, profil: noyau.depotOrchestrateur(), compte: 'second', prompt: 'x', cree: Date.now(), reglages: {} };
  assert.throws(() => noyau.lireTache(ecrireBrut({ ...base, profil: 'api', orchestrateur: { sessionId: UUID_ESSAI } })), /hors de son dépôt/);
  assert.throws(() => noyau.lireTache(ecrireBrut({ ...base, reglages: { worktree: true }, orchestrateur: { sessionId: UUID_ESSAI } })), /hors de son dépôt/);
  assert.throws(() => noyau.lireTache(ecrireBrut({ ...base, orchestrateur: { sessionId: UUID_ESSAI, args: ['--print'] } })), /clés attendues/);
  assert.throws(() => noyau.lireTache(ecrireBrut({ ...base, orchestrateur: { sessionId: '../x' } })), /id de session invalide/);
  assert.throws(() => noyau.lireTache(ecrireBrut({ ...base, permission: 'bypassPermissions' })), /clés attendues/);
  // Le relais : arguments en lecture seule pour l'orchestrateur, et aucun marqueur de session (il n'écrit rien).
  const relais = fs.readFileSync(path.join(__dirname, 'relais.js'), 'utf8');
  assert.match(relais, /orchestrateur\s+\? noyau\.construireArgsOrchestrateur\(profil, tache\.prompt, tache\.orchestrateur\.sessionId, modeles\)/);
  assert.match(relais, /const marqueur = orchestrateur \? null : noyau\.ecrireMarqueur/);
  const terminaux = fs.readFileSync(path.join(__dirname, 'terminaux.js'), 'utf8');
  assert.match(terminaux, /actives: \(\) => vivantes\(\)\.filter\(\(s\) => !s\.meta\.orchestrateur\)/);
});

test('orchestrateur : son dernier lot relu dans le journal de la session (réponses de Claude seulement), tout ou rien', () => {
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-maison-'));
  try {
    const compte = noyau.trouverCompte(noyau.chargerComptes(), 'second');
    const dossier = 'C:\\Projets\\app-web';
    assert.equal(noyau.journalSession(compte, UUID_ESSAI, dossier, { maison }), null, 'pas encore de journal');
    const projets = path.join(maison, '.claude-second', 'projects', 'C--Projets-app-web');
    fs.mkdirSync(projets, { recursive: true });
    const ligne = (type, contenu) => JSON.stringify({ type, message: { role: type, content: contenu } });
    const lot = (profil, prompt) => `Voici :\n\`\`\`json\n[{"profil":"${profil}","prompt":"${prompt}","modele":"sonnet","compte":"second"}]\n\`\`\``;
    const lignes = [
      ligne('user', `Contexte : ${lot('api', 'dans le prompt, jamais repris')}`),
      ligne('assistant', [{ type: 'text', text: lot('boutique', 'ancien') }]),
      ligne('assistant', [{ type: 'tool_use', name: 'Read', input: { file_path: 'x' } }]),
      'pas du JSON',
      ligne('assistant', [{ type: 'thinking', thinking: lot('docs', 'pensée') }, { type: 'text', text: lot('api', 'récent') }]),
      ligne('user', [{ type: 'tool_result', content: lot('lens', 'outil') }]),
    ];
    const fichier = path.join(projets, `${UUID_ESSAI}.jsonl`);
    fs.writeFileSync(fichier, lignes.join('\r\n'));
    assert.equal(noyau.journalSession(compte, UUID_ESSAI, dossier, { maison }), fichier);
    // Rangé sous un autre nom de dossier : retrouvé quand même, par son id.
    assert.equal(noyau.journalSession(compte, UUID_ESSAI, 'D:\\ailleurs', { maison }), fichier);
    const texte = fs.readFileSync(fichier, 'utf8');
    assert.deepEqual(noyau.lotDuJournal(texte, PROFILS_ESSAI), [{ profil: 'api', compte: 'second', prompt: 'récent', modele: 'sonnet' }]);
    // Un lot récent invalide est refusé avec sa raison, sans repli sur un plus ancien.
    const casse = `${texte}\n${ligne('assistant', [{ type: 'text', text: lot('inconnu', 'x') }])}`;
    assert.throws(() => noyau.lotDuJournal(casse, PROFILS_ESSAI), /dernier lot de l'orchestrateur refusé : profil inconnu/);
    // Une réponse sans tableau après le lot : le lot reste le dernier proposé.
    const apres = `${texte}\n${ligne('assistant', [{ type: 'text', text: 'Autre chose ?' }])}`;
    assert.equal(noyau.lotDuJournal(apres, PROFILS_ESSAI)[0].prompt, 'récent');
    assert.throws(() => noyau.lotDuJournal(lignes[0], PROFILS_ESSAI), /pas encore proposé de lot/);
    // Compte par défaut : ~/.claude/projects ; un id hors forme est refusé avant tout accès au disque.
    assert.equal(noyau.dossierClaudeCompte(noyau.trouverCompte(noyau.chargerComptes(), 'principal'), maison), path.join(maison, '.claude'));
    assert.throws(() => noyau.journalSession(compte, '..\\..\\x', dossier, { maison }), /id de session invalide/);
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('serveur : Orchestrateur Claude, aperçu et lancement en essai, listes fermées, captures par id, rien de lancé', async () => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    let r = await requete(s.port, { chemin: '/api/profils', entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    assert.deepEqual(JSON.parse(r.texte).orchestrateur, { nom: 'Orchestrateur Claude (lecture seule)', profil: 'app-web', outils: 'Read,Grep,Glob', demandeMax: 4000, imagesMax: 8 });

    r = await poster(s, '/api/orchestrateur-claude/apercu', { compte: 'second', modele: 'sonnet', effort: 'high', demande: 'Point du soir.' });
    assert.equal(r.statut, 200, r.texte);
    let d = JSON.parse(r.texte);
    assert.equal(d.profil.id, 'app-web');
    assert.equal(d.profil.worktree, false);
    assert.equal(d.compte.id, 'second');
    assert.equal(d.modeleCli, 'sonnet');
    assert.equal(d.compteConseille, undefined, 'aucun compte imposé par un modèle');
    assert.deepEqual(d.env, { CLAUDE_CONFIG_DIR: path.join(os.homedir(), '.claude-second') });
    assert.deepEqual(d.args.slice(0, 6), ['--model', 'sonnet', '--effort', 'high', '--name', 'Orchestrateur Claude (lecture seule)']);
    assert.deepEqual(d.args.slice(8, 11), ['--permission-mode', 'plan', '--tools=Read,Grep,Glob']);
    assert.equal(d.args[d.args.length - 1], d.prompt);
    assert.match(d.prompt, /MA DEMANDE :\nPoint du soir\.$/);
    // Défauts : compte par défaut, modèle et effort du profil app-web.
    r = await poster(s, '/api/orchestrateur-claude/apercu', {});
    d = JSON.parse(r.texte);
    assert.equal(d.compte.id, 'principal');
    assert.deepEqual(d.env, {});
    assert.deepEqual(d.args.slice(0, 4), ['--model', 'opus', '--effort', 'high']);

    // Une image collée : par son id seulement ; un chemin, un id inconnu ou trop d'images sont refusés.
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]).toString('base64');
    r = await poster(s, '/api/captures/ajouter', { type: 'image/png', donnees: png });
    const image = JSON.parse(r.texte);
    r = await poster(s, '/api/orchestrateur-claude/apercu', { captures: [image.id] });
    assert.equal(r.statut, 200, r.texte);
    assert.ok(JSON.parse(r.texte).prompt.includes(`\n- ${image.chemin}\n`));
    for (const captures of [[image.chemin], ['capture-20261207-120000-000000000000.png'], ['..\\serveur.js'], Array(9).fill(image.id), image.id]) {
      r = await poster(s, '/api/orchestrateur-claude/apercu', { captures });
      assert.ok([400, 404].includes(r.statut), JSON.stringify(captures).slice(0, 80));
    }

    // Listes fermées et clés exactes : rien d'autre ne passe (ni flag, ni mode de permission, ni dossier, ni worktree).
    const refus = [{ modele: 'Opus' }, { modele: 'claude-opus-5-5' }, { effort: 'xhigh' }, { compte: 'root' }, { worktree: true },
      { permissionMode: 'bypassPermissions' }, { args: ['--dangerously-skip-permissions'] }, { profil: 'boutique' }, { dossier: 'C:\\' },
      { demande: 'x'.repeat(4001) }, { demande: 5 }];
    for (const corps of refus) {
      r = await poster(s, '/api/orchestrateur-claude/apercu', corps);
      assert.equal(r.statut, 400, JSON.stringify(corps).slice(0, 80));
    }
    r = await poster(s, '/api/orchestrateur-claude/apercu', { compte: 'second' });
    assert.equal(JSON.parse(r.texte).compte.id, 'second');

    // Lancement : cible obligatoire ; en essai, rien ne part et aucune session n'est retenue.
    r = await poster(s, '/api/orchestrateur-claude/lancer', { modele: 'opus' });
    assert.equal(r.statut, 400);
    r = await poster(s, '/api/orchestrateur-claude/lancer', { cible: 'console', compte: 'second', modele: 'haiku', effort: 'max' });
    if (ESTWIN) {
      assert.equal(r.statut, 200, r.texte);
      d = JSON.parse(r.texte);
      assert.equal(d.essai, true);
      assert.ok(!('sessionId' in d) && !('session' in d));
      assert.deepEqual(d.args.slice(8, 11), ['--permission-mode', 'plan', '--tools=Read,Grep,Glob']);
    } else {
      // Sur le Mac, pas de console externe : 501, et la réponse dit de passer par le terminal intégré.
      assert.equal(r.statut, 501, r.texte);
      assert.match(JSON.parse(r.texte).erreur, /console externe : Windows seulement/);
    }
    r = await poster(s, '/api/orchestrateur-claude/lot', {});
    assert.equal(r.statut, 404);
    assert.match(JSON.parse(r.texte).erreur, /aucun Orchestrateur Claude lancé/);
    for (const corps of [{ sessionId: 'x' }, { sessionId: UUID_ESSAI, chemin: 'C:\\x.jsonl' }]) {
      r = await poster(s, '/api/orchestrateur-claude/lot', corps);
      assert.equal(r.statut, 400, JSON.stringify(corps));
    }
  } finally {
    s.serveur.close();
  }
});

test('interface : panneau Orchestrateur Claude à côté de Gemini, un clic par lancement, son lot dans « Cartes à lancer », sans innerHTML', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-claude-vue.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  // Gemini Web reste en place ; le panneau est replié par défaut, juste après celui de l'adresse de Gemini.
  assert.ok(html.indexOf('id="orch-gemini"') < html.indexOf('id="orch-claude-ouvrir"'));
  assert.ok(html.indexOf('id="gemini-edition"') < html.indexOf('id="orch-claude"'));
  assert.match(html, /<div id="orch-claude" class="kad-card orch-claude" hidden>/);
  for (const id of ['oc-compte', 'oc-modele', 'oc-effort', 'oc-demande', 'oc-captures', 'oc-lancer', 'oc-console', 'oc-apercu', 'oc-charger', 'oc-fichier', 'oc-note']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  const code = js.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/);
  // Les seules routes appelées : celles de l'orchestrateur et des images ; jamais celles des cartes ni des terminaux.
  const routes = [...js.matchAll(/'(\/api\/[^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...new Set(routes)], ['/api/captures/ajouter', '/api/captures/supprimer', '/api/orchestrateur-claude/apercu', '/api/orchestrateur-claude/lancer', '/api/orchestrateur-claude/lot']);
  // Le lancement n'a lieu que sur un clic (« Lancer l'orchestrateur » ou « En console externe »).
  assert.equal((js.match(/\/api\/orchestrateur-claude\/lancer/g) || []).length, 1);
  assert.match(js, /\$\('oc-lancer'\)\.addEventListener\('click', \(\) => lancer\('cockpit'\)\)/);
  assert.match(js, /\$\('oc-console'\)\.addEventListener\('click', \(\) => lancer\('console'\)\)/);
  // Le lot passe par ajouterLot d'app.js (cartes à valider, chacune repasse par /api/apercu), jamais lancé d'ici.
  assert.match(app, /function ajouterLot\(lot, origine\) \{\r?\n\s+lot\.forEach\(\(e\) => ajouterCarte\(/);
  assert.match(app, /window\.KaonaOrchestrateurClaude\.initialiser\(/);
  // Tout compte autre que celui par défaut : la classe violette « secondaire ».
  assert.match(app, /classe: c\.id !== compteDefaut \? 'secondaire' : null/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.k-seg > button\[aria-checked="true"\]\.secondaire \{ color: var\(--kad-secondaire\)/);
});

test('interface : plus de panneau Gemini intégré (07/12), « Ouvrir Gemini Web ↗ » ouvre le navigateur par défaut, barre d\'actions pleine largeur', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const orch = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  // Google refuse la connexion dans une vue embarquée : ni panneau, ni bouton « Gemini » de la barre du haut, ni pont.
  for (const id of ['panneau-gemini', 'bureau-gemini', 'gemini-zone', 'gemini-etat', 'gemini-bilan', 'gemini-importer', 'gemini-recharger', 'gemini-largeur', 'gemini-navigateur', 'gemini-replier']) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`), id);
  }
  for (const f of fs.readdirSync(path.join(__dirname, 'public')).filter((n) => /\.(js|html|css)$/.test(n))) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), /kaonaBureau|Gemini \(panneau\)|panneau-gemini|gemini-ouvert/, f);
  }
  // La barre d'Accueil : « Copier le bilan complet », « Ouvrir Gemini Web ↗ » (et son ✎), « Orchestrateur Claude »,
  // « Importer le lot (presse-papiers) », dans cet ordre.
  const barre = /<div class="ligne orch-actions">([\s\S]*?)<\/div>/.exec(html)[1];
  const libelles = [...barre.matchAll(/<button [^>]*id="([^"]+)"[^>]*>(?:<span class="k-lab">)?([^<]*)(?:<\/span>)?(?:<span class="k-ico[^>]*><\/span>)?<\/button>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(libelles, [
    ['orch-bilan', 'Copier le bilan complet'],
    ['orch-gemini', 'Ouvrir Gemini Web'],
    ['orch-gemini-modifier', ''],
    // (09/12) Guide Gemini Web : bouton discret du groupe Gemini.
    ['orch-guide', ''],
    ['orch-claude-ouvrir', 'Orchestrateur Claude'],
    ['orch-importer', 'Importer le lot (presse-papiers)'],
  ]);
  // Un clic : POST /api/gemini, corps vide (le serveur lit l'adresse dans ses préférences), dans l'application comme
  // dans le navigateur.
  assert.match(orch, /\$\('orch-gemini'\)\.addEventListener\('click', ouvrirGeminiNavigateur\);/);
  assert.equal((orch.match(/window\.KaonaApi\('\/api\/gemini', \{\}\)/g) || []).length, 1);
  // Plus de place réservée à droite : la barre prend toute la largeur restante.
  assert.match(css, /\.orch-actions \{ flex: 1 1 auto; justify-content: flex-end; \}/);
  assert.doesNotMatch(css, /--largeur-gemini|padding-right: var\(--largeur/);
});

// ---------------------------------------------------------------------------
// Bascule Français / English (08/12) : moteur i18n.js, dictionnaire i18n-en.js, barre intégrée de la fenêtre.

// Charge i18n.js et son dictionnaire dans un bac à sable (document minimal : la langue de <html>, rien d'autre).
function chargerLangue(langue = 'fr') {
  const classes = new Set();
  const document = {
    documentElement: { lang: langue, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const contexte = { document, console };
  contexte.window = contexte;
  vm.createContext(contexte);
  for (const f of ['i18n.js', 'i18n-en.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), contexte, { filename: f });
  return { L: contexte.KaonaLangue, classes };
}

// Le parcours du HTML statique d'i18n.js (traduireArbre), refait hors navigateur : textes, title / placeholder /
// aria-label, phrases coupées par des éléments (« {0} »), sans les zones de données ni les saisies.
function clesStatiques(html) {
  const VIDES = new Set(['input', 'img', 'br', 'meta', 'link', 'hr', 'source', 'col', 'wbr']);
  const decoder = (s) => s.replace(/&nbsp;/g, '\u00a0').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const normaliser = (s) => String(s).replace(/\s+/g, ' ').trim();
  const racine = { tag: '#', attrs: {}, enfants: [] };
  const pile = [racine];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  const corps = html.slice(html.indexOf('<body'));
  for (const m of corps.matchAll(re)) {
    const haut = pile[pile.length - 1];
    if (m[0].startsWith('<!--')) continue;
    if (m[5] !== undefined) { haut.enfants.push({ texte: decoder(m[5]) }); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      for (let i = pile.length - 1; i > 0; i--) if (pile[i].tag === tag) { pile.length = i; break; }
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = decoder(a[2] ?? a[3] ?? a[4] ?? '');
    const el = { tag, attrs, enfants: [] };
    haut.enfants.push(el);
    if (!VIDES.has(tag) && !m[4]) pile.push(el);
  }
  const CLASSES = ['kad-brand', 'titre', 'titre-chantier', 'orch-titre', 'orch-details', 'orch-question__texte', 'orch-bilan',
    'orch-tuile__titre', 'term-titre', 'term-details', 'term-onglet__nom', 'depot-nom', 'depot-dossier', 'resume', 'etat-md',
    'texte-prompt', 'texte-args', 'xterm', 'term-ecran'];
  const ignore = (el) => ['script', 'style', 'pre', 'code', 'svg', 'tbody', 'figcaption'].includes(el.tag) || 'data-i18n-non' in el.attrs
    || CLASSES.some((c) => (el.attrs.class || '').split(/\s+/).includes(c)) || /^kad/.test(el.attrs.id || '') || el.attrs.id === 'sessions-cockpit';
  const cles = new Set();
  const aParcourir = [racine];
  while (aParcourir.length) {
    const el = aParcourir.pop();
    if (el !== racine) {
      const saisie = ['input', 'textarea', 'select'].includes(el.tag);
      if (!saisie && ignore(el)) continue;
      for (const a of ['title', 'placeholder', 'aria-label']) if (normaliser(el.attrs[a] || '')) cles.add(normaliser(el.attrs[a]));
      if (saisie) continue;
    }
    const elements = el.enfants.filter((n) => n.tag);
    if (elements.length && el.enfants.some((n) => n.texte !== undefined && n.texte.trim())) {
      let i = 0;
      cles.add(normaliser(el.enfants.map((n) => (n.tag ? `{${i++}}` : n.texte)).join('')));
    } else {
      for (const n of el.enfants) if (n.texte !== undefined && n.texte.trim()) cles.add(normaliser(n.texte));
    }
    aParcourir.push(...elements);
  }
  return [...cles].filter((s) => /[A-Za-zÀ-ÿ]{2}/.test(s));
}

test('langue : moteur i18n.js (variables, pluriels FR n > 1 / EN n !== 1, textes du serveur), sans innerHTML', () => {
  const fr = chargerLangue('fr').L;
  assert.equal(fr.langue(), 'fr');
  assert.equal(fr.locale(), 'fr-FR');
  assert.equal(fr.t('{n} {n|carte|cartes}', { n: 0 }), '0 carte');
  assert.equal(fr.t('{n} {n|carte|cartes}', { n: 1 }), '1 carte');
  assert.equal(fr.t('{n} {n|carte|cartes}', { n: 2 }), '2 cartes');
  assert.equal(fr.t('Tout lancer'), 'Tout lancer');
  // Les tableaux du bac à sable viennent d'un autre domaine (vm) : recopiés avant comparaison.
  assert.deepEqual([...fr.manquants()], [], 'rien de signalé en français');
  const { L: en, classes } = chargerLangue('en');
  assert.ok(classes.has('i18n-attente'), 'page anglaise cachée jusqu\'à sa traduction');
  assert.equal(en.locale(), 'en-GB');
  assert.equal(en.t('{n} {n|carte|cartes}', { n: 0 }), '0 cards');
  assert.equal(en.t('{n} {n|carte|cartes}', { n: 1 }), '1 card');
  assert.equal(en.t('Tout lancer ({n})', { n: 3 }), 'Launch all (3)');
  assert.equal(en.t('Accueil {0}'), 'Home {0}');
  // Une variable n'est jamais relue comme un motif : son texte passe tel quel.
  assert.equal(en.t('Lecture impossible : {raison}', { raison: '{n|a|b} <b>x</b>' }), 'Cannot read: {n|a|b} <b>x</b>');
  assert.equal(en.siConnu('Claude Code a fini son tour et est revenu à son invite.'), 'Claude Code finished its turn and is back at its prompt.');
  assert.equal(en.siConnu('texte venu des données'), 'texte venu des données');
  assert.deepEqual([...en.manquants()], []);
  en.t('Un texte oublié du dictionnaire');
  assert.deepEqual([...en.manquants()], ['Un texte oublié du dictionnaire'], 'les oublis sont relevés');
  assert.deepEqual({ ...en.TITRES }, { fr: 'Kaolu Orchestrateur', en: 'Kaolu Orchestrator' });
  for (const f of ['i18n.js', 'i18n-en.js']) {
    const code = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function|\bfetch\(|\.style\./, f);
  }
});

test('langue : dictionnaire anglais complet (HTML statique et chaque tx() des vues), mêmes variables, sans « take »', () => {
  const { L } = chargerLangue('en');
  const EN = L.dictionnaire();
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const statiques = clesStatiques(html);
  assert.ok(statiques.length > 200, `${statiques.length} textes statiques relevés`);
  assert.deepEqual(statiques.filter((k) => !(k in EN)), [], 'textes du HTML sans traduction');
  const vues = ['app.js', 'orchestrateur-vue.js', 'terminaux-vue.js', 'parametres-vue.js', 'orchestrateur-claude-vue.js'];
  const dynamiques = new Set();
  for (const f of vues) {
    const code = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const m of code.matchAll(/\btx\(\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) dynamiques.add((m[1] ?? m[2]).replace(/\\(['"\\])/g, '$1'));
  }
  assert.ok(dynamiques.size > 200, `${dynamiques.size} appels tx() relevés`);
  assert.deepEqual([...dynamiques].filter((k) => !(k in EN)), [], 'textes des vues sans traduction');
  // Libellés passés par variable (statuts, étapes, attentes, priorités, canaux…) : présents aussi.
  for (const k of ['en cours', 'en attente', 'terminé', 'arrêté', 'erreur', 'tour fini', 'Analyse', 'Tests / Build', 'PR / Merge', 'Terminé',
    'menu à choix', 'question posée', 'agents de fond', 'silencieuse', 'Ordre en cours', 'Attend une décision', 'Réponse à lire',
    'important', 'moyen', 'basse priorité', 'plus tard', 'à venir', 'terminée', 'nouveauté',
    'Lot', 'Import du presse-papiers', 'Orchestrateur Claude', 'Question copiée', 'Bilan copié', 'Bilan complet copié',
    'vérification…', 'à valider', 'refusée',
    "Rien à l'écran depuis quelques secondes.", 'Un menu attend ton choix (Entrée pour confirmer, Échap pour annuler).', 'ConPTY de Windows', 'PTY Unix']) {
    assert.ok(k in EN, k);
  }
  const jetons = (s) => [...new Set([...s.matchAll(/\{(\w+)(?:\|[^{}]*)?\}/g)].map((m) => m[1]))].sort().join(',');
  for (const [fr, en] of Object.entries(EN)) {
    assert.equal(jetons(en), jetons(fr), `variables de « ${fr} »`);
    assert.equal(typeof en, 'string');
    assert.ok(en.trim() || !fr.trim(), `traduction vide : ${fr}`);
    assert.doesNotMatch(en, /\btak(e|es|en|ing)\b/i, `vocabulaire : ${en}`);
  }
  // Paramètres : chaque texte de la vue (tx()) et du dialogue est traduit, y compris les messages de retour.
  for (const k of ['Paramètres', 'Dépôts', 'Comptes Claude Code']) assert.ok(k in EN, k);
  // Le contenu envoyé à Gemini et à Claude Code reste en français : ces textes-là ne passent jamais par tx().
  const orch = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  assert.match(orch, /'Une session Claude Code de mon cockpit attend une réponse\.'/);
  assert.match(orch, /const statutLisible = \(t, v\) => \(t\.tourFini\(v\) \? 'tour fini'/);
});

test('langue : sélecteur Français / English dans Paramètres (plus dans la barre du haut), choix persisté par le serveur, vues redessinées', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.match(html, /<html lang="fr" data-theme="sombre">/);
  // (09/12) Barre du haut épurée : ni FR / EN, ni pastille 127.0.0.1 ; le repère #mode n'apparaît qu'en mode essai.
  const barre = html.slice(html.indexOf('<header class="kad-top">'), html.indexOf('</header>'));
  assert.doesNotMatch(barre, /data-langue|id="langue"|127\.0\.0\.1/);
  assert.match(barre, /<span id="mode" class="kad-chip kad-chip--alert" hidden><\/span>/);
  assert.match(html, /<div class="k-seg" id="parametres-langue" role="radiogroup" aria-label="Langue de l'interface">/);
  assert.match(html, /data-langue="fr" lang="fr" aria-checked="true"[^>]*>Français</);
  assert.match(html, /data-langue="en" lang="en" aria-checked="false"[^>]*>English</);
  // Adresse locale dans Paramètres : l'hôte de la page (127.0.0.1:<port>), jamais une donnée du serveur.
  assert.match(html, /<code id="parametres-adresse" data-i18n-non>127\.0\.0\.1<\/code>/);
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(app, /\$\('parametres-adresse'\)\.textContent = location\.host;/);
  assert.match(app, /\$\('mode'\)\.hidden = false;/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8'), /\.kad-langue|#mode\.kad-chip--accent/);
  const i18n = fs.readFileSync(path.join(__dirname, 'public', 'i18n.js'), 'utf8');
  assert.match(i18n, /document\.getElementById\('parametres-langue'\)/);
  assert.doesNotMatch(i18n, /'#langue|getElementById\('langue'\)/);
  assert.match(i18n, /window\.KaonaApi\('\/api\/preferences\/langue', \{ langue \}\)/);
  assert.doesNotMatch(i18n, /localStorage|sessionStorage/, 'le port change à chaque lancement : le serveur garde la langue');
  for (const f of ['app.js', 'orchestrateur-vue.js', 'terminaux-vue.js', 'parametres-vue.js', 'orchestrateur-claude-vue.js']) {
    assert.match(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), /KaonaLangue\.surChangement\(/, `${f} se redessine`);
  }
});

test('barre de titre intégrée : la barre du haut sert de barre de titre (glisser, contrôles natifs réservés, un seul défilement)', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const regle = (sel) => [...css.matchAll(new RegExp(`(?:^|\\n)${sel.replace(/[.()[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[1]).join(';');
  const top = regle('.kad-top');
  assert.match(top, /-webkit-app-region: drag/);
  assert.match(top, /height: var\(--barre-h\)/);
  assert.match(css, /--barre-h: 48px;/);
  assert.match(top, /env\(titlebar-area-x, 0px\)/, 'feux du Mac réservés à gauche');
  assert.match(top, /env\(titlebar-area-width, 100vw\)/, 'contrôles de Windows réservés à droite');
  assert.doesNotMatch(top, /position: sticky|backdrop-filter/, 'barre pleine, hors du défilement');
  assert.match(css, /\.kad-top button, \.kad-top input, \.kad-top a, \.kad-top \.k-seg, \.kad-top \.kad-tabs, \.kad-top \.kad-chip \{ -webkit-app-region: no-drag;/);
  assert.match(regle('body'), /overflow: hidden/);
  assert.match(regle('.kad-defilement'), /overflow-y: auto/);
  assert.match(regle('.kad-main'), /width: 100%/);
  assert.match(css, /html\.i18n-attente body \{ visibility: hidden; \}/);
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('<div class="kad-defilement" id="defilement">') > html.indexOf('</header>'), 'le cadre défilant suit la barre');
  assert.ok(html.indexOf('</main>') < html.indexOf('</div>', html.indexOf('</main>')));
  // Une seule barre du haut ; l'icône de la page ne sert qu'à l'onglet d'un navigateur (la fenêtre de bureau n'a plus de
  // barre système où l'afficher).
  assert.equal((html.match(/<header class="kad-top"/g) || []).length, 1);
});

// ---------------------------------------------------------------------------
// Audit de sécurité : P1-1 (jeton hors de la page), P1-2 (dossier des tâches), P1-3 (chemins absolus).

test('audit P1-1 : cookie de session lu une seule fois, jeton ou cookie de la même origine seulement', () => {
  assert.equal(noyau.lireCookie('a=1; kaona_orchestrator_5000=abc; b=2', 'kaona_orchestrator_5000'), 'abc');
  assert.equal(noyau.lireCookie('kaona_orchestrator_5000=abc; kaona_orchestrator_5000=def', 'kaona_orchestrator_5000'), null, 'deux fois : refusé');
  assert.equal(noyau.lireCookie('kaona_orchestrator_5001=abc', 'kaona_orchestrator_5000'), null, 'autre port');
  assert.equal(noyau.lireCookie(undefined, 'x'), null);
  const jeton = 'a'.repeat(64);
  const cookie = { nom: 'kaona_orchestrator_5000', valeur: 'b'.repeat(64) };
  const origine = 'http://127.0.0.1:5000';
  const auth = (headers, c = cookie) => noyau.authentifierRequete({ headers }, { jeton, cookie: c, origine });
  const avecCookie = { cookie: `${cookie.nom}=${cookie.valeur}` };
  assert.equal(auth({ 'x-lanceur-jeton': jeton }), 'entete');
  assert.equal(auth({ 'x-lanceur-jeton': 'c'.repeat(64) }), null);
  assert.equal(auth({}), null);
  assert.equal(auth({ ...avecCookie, 'sec-fetch-site': 'same-origin' }), 'cookie');
  for (const site of ['same-site', 'cross-site', 'none']) assert.equal(auth({ ...avecCookie, 'sec-fetch-site': site }), null, site);
  assert.equal(auth({ ...avecCookie, origin: origine }), 'cookie', 'sans Sec-Fetch-Site : Origin exact');
  assert.equal(auth({ ...avecCookie, origin: 'http://127.0.0.1:5001' }), null);
  assert.equal(auth({ ...avecCookie }), null, 'ni Sec-Fetch-Site ni Origin');
  assert.equal(auth({ ...avecCookie, 'sec-fetch-site': 'same-origin' }, null), null, 'aucun cookie possible');
  assert.equal(auth({ cookie: `${cookie.nom}=${'0'.repeat(64)}`, 'sec-fetch-site': 'same-origin' }), null);
  // La page et ses scripts ne lisent ni n'envoient plus aucun jeton.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /lanceur-jeton|__JETON__/);
  for (const f of ['app.js', 'terminaux-vue.js', 'parametres-vue.js', 'orchestrateur-vue.js', 'orchestrateur-claude-vue.js']) {
    const code = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    assert.doesNotMatch(code, /X-Lanceur-Jeton|lanceur-jeton|`jeton\./, f);
  }
});

test('audit P1-1 : mode navigateur, secret d\'ouverture à usage unique échangé contre un cookie HttpOnly; SameSite=Strict', async (t) => {
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const hote = `127.0.0.1:${s.port}`;
    const nom = `kaona_orchestrator_${s.port}`;
    const adresse = s.adresseOuverture();
    assert.match(adresse, new RegExp(`^${s.origine}/\\?ouverture=[0-9a-f]{64}$`));
    const secret = new URL(adresse).searchParams.get('ouverture');
    // Échange : 303 vers / avec le cookie ; le secret ne sert qu'une fois.
    let r = await requete(s.port, { chemin: `/?ouverture=${secret}`, entetes: { Host: hote } });
    assert.equal(r.statut, 303);
    assert.equal(r.entetes.location, '/');
    const brut = String(r.entetes['set-cookie']);
    assert.match(brut, new RegExp(`^${nom}=[0-9a-f]{64}; Path=/; HttpOnly; SameSite=Strict$`));
    const valeur = brut.split(';')[0].split('=')[1];
    assert.notEqual(valeur, s.jeton, 'le cookie n\'est pas le jeton');
    assert.notEqual(valeur, secret);
    r = await requete(s.port, { chemin: `/?ouverture=${secret}`, entetes: { Host: hote } });
    assert.equal(r.statut, 303);
    assert.equal(r.entetes['set-cookie'], undefined, 'déjà servi');
    for (const mauvais of ['0'.repeat(64), 'abc', `${s.adresseOuverture().split('=')[1]}&ouverture=${'1'.repeat(64)}`]) {
      r = await requete(s.port, { chemin: `/?ouverture=${mauvais}`, entetes: { Host: hote } });
      assert.equal(r.entetes['set-cookie'], undefined, mauvais);
    }
    // Un secret d'ouverture ne vaut jamais authentification de l'API.
    r = await requete(s.port, { chemin: `/api/profils?ouverture=${s.adresseOuverture().split('=')[1]}`, entetes: { Host: hote } });
    assert.equal(r.statut, 403);
    // Le cookie : de la même origine seulement.
    const avec = (entetes) => requete(s.port, { chemin: '/api/profils', entetes: { Host: hote, Cookie: `${nom}=${valeur}`, ...entetes } });
    assert.equal((await avec({ 'Sec-Fetch-Site': 'same-origin' })).statut, 200);
    assert.equal((await avec({ Origin: s.origine })).statut, 200);
    assert.equal((await avec({ 'Sec-Fetch-Site': 'same-site' })).statut, 403, 'une autre page de 127.0.0.1');
    assert.equal((await avec({ 'Sec-Fetch-Site': 'cross-site' })).statut, 403);
    assert.equal((await avec({})).statut, 403, 'ni Sec-Fetch-Site ni Origin');
    r = await requete(s.port, { chemin: '/api/profils', entetes: { Host: hote, Cookie: `kaona_orchestrator_${s.port + 1}=${valeur}`, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(r.statut, 403, 'nom de cookie d\'un autre port');
    // POST : Origin exact toujours exigé, cookie compris.
    const corps = JSON.stringify({ profil: 'api', prompt: 'Objectif : essai du cookie.' });
    r = await requete(s.port, { methode: 'POST', chemin: '/api/apercu', corps, entetes: { Host: hote, Origin: s.origine, 'Sec-Fetch-Site': 'same-origin', Cookie: `${nom}=${valeur}`, 'Content-Type': 'application/json' } });
    assert.equal(r.statut, 200);
    r = await requete(s.port, { methode: 'POST', chemin: '/api/apercu', corps, entetes: { Host: hote, Origin: 'http://127.0.0.1:1', 'Sec-Fetch-Site': 'same-site', Cookie: `${nom}=${valeur}`, 'Content-Type': 'application/json' } });
    assert.equal(r.statut, 403);
    // Ni la page, ni /sante ne portent le jeton ou le cookie.
    for (const chemin of ['/', '/sante']) {
      r = await requete(s.port, { chemin, entetes: { Host: hote, Cookie: `${nom}=${valeur}` } });
      assert.ok(!r.texte.includes(s.jeton) && !r.texte.includes(valeur), chemin);
    }
    // /reprise : seulement pour un serveur qui a écrit instance.json (mode fenêtre).
    r = await requete(s.port, { methode: 'POST', chemin: '/reprise', entetes: { Host: hote, 'X-Lanceur-Reprise': 'a'.repeat(64) } });
    assert.equal(r.statut, 403);
    // WebSocket : le cookie de la même origine suffit (mode navigateur).
    if (SANS_MOTEUR) return t.skip(SANS_MOTEUR);
    const ws = await upgrade(s.port, { Host: hote, Origin: s.origine, 'Sec-WebSocket-Protocol': 'kaona-terminaux', Cookie: `${nom}=${valeur}` });
    assert.equal(ws.statut, 101);
    const wsSansCookie = await upgrade(s.port, { Host: hote, Origin: s.origine, 'Sec-WebSocket-Protocol': 'kaona-terminaux' });
    assert.equal(wsSansCookie.statut, 403);
  } finally {
    s.serveur.close();
  }
});

test('audit P1-1 : la page traduit la session absente (403 « jeton refusé ») ; le serveur ouvre ses fenêtres avec un secret', () => {
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(app, /res\.status === 403 && donnees\.erreur === 'jeton refusé'/);
  const serveurJs = fs.readFileSync(path.join(__dirname, 'serveur.js'), 'utf8');
  assert.match(serveurJs, /ouvrirFenetre\(adresseOuverture\(\), \{/);
  assert.match(serveurJs, /if \(adresse\) ouvrirFenetre\(adresse, \{ journal \}\)/);
  assert.doesNotMatch(serveurJs, /ouvrirFenetre\(`\$\{(deja\.)?origine\}\/`/, 'plus de fenêtre ouverte sans secret');
  assert.doesNotMatch(serveurJs, /journal\([^)]*(adresseOuverture|ouverture=)/, 'le secret ne part pas au journal');
});

test('audit P1-2 : tâches, marqueurs, instance et journaux hors de %TEMP%, dans un dossier à ACL explicite', () => {
  // Ici, le dossier de données d'essai (KAONA_ORCHESTRATOR_DATA_DIR) ; sur un poste, celui de l'application.
  assert.equal(noyau.DOSSIER_TACHES, path.join(process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'taches'));
  assert.equal(noyau.FICHIER_CONFIG, path.join(process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'config.json'));
  assert.equal(path.dirname(serveurCockpit.FICHIER_JOURNAL), noyau.DOSSIER_TACHES);
  assert.equal(noyau.dossierDonneesAppli({ plateforme: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local' }, maison: 'C:\\Users\\user' }), 'C:\\Users\\user\\AppData\\Local\\KaonaOrchestrator');
  assert.equal(noyau.dossierDonneesAppli({ plateforme: 'win32', env: {}, maison: 'C:\\Users\\user' }), 'C:\\Users\\user\\AppData\\Local\\KaonaOrchestrator');
  assert.equal(noyau.dossierDonneesAppli({ plateforme: 'darwin', env: {}, maison: '/Users/user' }), '/Users/user/Library/Application Support/KaonaOrchestrator');
  // La variable d'essai : un chemin absolu seulement, sinon le dossier normal.
  assert.equal(noyau.dossierDonneesAppli({ plateforme: 'darwin', env: { KAONA_ORCHESTRATOR_DATA_DIR: '/tmp/essai' }, maison: '/Users/user' }), '/tmp/essai');
  for (const force of ['relatif', '', 'C:\\x\n']) {
    assert.equal(noyau.dossierDonneesAppli({ plateforme: 'win32', env: { KAONA_ORCHESTRATOR_DATA_DIR: force, LOCALAPPDATA: 'C:\\L' }, maison: 'C:\\Users\\user' }), 'C:\\L\\KaonaOrchestrator', JSON.stringify(force));
  }
  // icacls et whoami par leur chemin absolu ; héritage retiré ; l'utilisateur et SYSTEM, par SID.
  assert.ok(/\\System32\\icacls\.exe$/i.test(noyau.ICACLS) && path.win32.isAbsolute(noyau.ICACLS));
  const sid = 'S-1-5-21-1-2-3-1001';
  assert.deepEqual(noyau.argsAclTaches('C:\\x\\taches', sid), ['C:\\x\\taches', '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/q']);
  for (const mauvais of ['Everyone', 'S-1-1-0 /T', '*S-1-5-18', '']) assert.throws(() => noyau.argsAclTaches('C:\\x', mauvais), /SID refusé/, mauvais);
  assert.equal(noyau.sidUtilisateur(() => '"poste\\moi","S-1-5-21-11-22-33-1001"\r\n'), 'S-1-5-21-11-22-33-1001');
  assert.throws(() => noyau.sidUtilisateur(() => 'rien'), /SID/);
  // Jamais d'ACL sur un dossier existant autre que le dossier dédié (icacls propagerait à tout son contenu).
  const existant = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-acl-existant-'));
  try {
    const appels = [];
    assert.throws(() => noyau.securiserDossierTaches(existant, { executer: (...a) => appels.push(a) }), /ACL refusée sur un dossier existant/);
    assert.throws(() => noyau.securiserDossierTaches(os.tmpdir(), { executer: (...a) => appels.push(a) }), /ACL refusée/);
    assert.deepEqual(appels, [], 'icacls jamais appelé');
    // preparerDossier : un autre dossier est seulement créé, jamais modifié.
    const autre = path.join(existant, 'sous-dossier');
    assert.equal(noyau.preparerDossier(autre), autre);
    assert.ok(fs.statSync(autre).isDirectory());
    // Le code qui écrit (tâches, marqueurs, instance, journaux) passe par securiserDossierTaches ou preparerDossier.
    const code = ['noyau.js', 'serveur.js', 'relais.js', 'electron/main.js'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    assert.doesNotMatch(code, /mkdirSync\((DOSSIER_TACHES|dossierActifs|path\.dirname\((fichierInstance|fichier|JOURNAL)\))/);
    assert.doesNotMatch(code, /kaona-lanceur'\)|os\.tmpdir\(\), 'kaona-orchestrator'/);
  } finally {
    fs.rmSync(existant, { recursive: true, force: true });
  }
});

test('audit P1-2 : ACL réelle du dossier des tâches (Windows : protégée, l\'utilisateur et SYSTEM seulement)', { skip: process.platform !== 'win32' ? 'Windows seulement' : false }, () => {
  noyau.securiserDossierTaches();
  // Une tâche écrite y atterrit, et hérite des deux seuls droits.
  const tache = noyau.ecrireTache('api', 'principal', 'Objectif : essai de l\'ACL.');
  try {
    assert.equal(path.dirname(tache), noyau.DOSSIER_TACHES);
    const sddl = (p) => spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:CIBLE).Sddl'],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, CIBLE: p } }).stdout.trim();
    const sid = noyau.sidUtilisateur();
    const dossier = sddl(noyau.DOSSIER_TACHES);
    const dacl = dossier.slice(dossier.indexOf('D:'));
    assert.match(dacl, /^D:PAI/, `héritage coupé : ${dacl}`);
    const aces = dacl.match(/\([^)]*\)/g);
    assert.deepEqual(aces.map((a) => a.split(';').pop().replace(')', '')).sort(), ['SY', sid].sort(), dacl);
    assert.ok(aces.every((a) => /^\(A;OICI;FA;;;/.test(a)), dacl);
    const fichier = sddl(tache);
    const daclFichier = fichier.slice(fichier.indexOf('D:'));
    assert.deepEqual(daclFichier.match(/\([^)]*\)/g).map((a) => a.split(';').pop().replace(')', '')).sort(), ['SY', sid].sort(), daclFichier);
  } finally {
    try { fs.unlinkSync(tache); } catch { /* déjà effacée */ }
  }
});

test('audit P1-3 : aucun programme du système appelé par son seul nom (rundll32, icacls, whoami, taskkill)', () => {
  for (const f of ['noyau.js', 'serveur.js', 'terminaux.js', 'chantiers.js', 'mises-a-jour.js', 'relance.js', 'electron/serveur-local.js', 'electron/main.js']) {
    const code = fs.readFileSync(path.join(__dirname, f), 'utf8').split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
    assert.doesNotMatch(code, /(exe:\s*|execFile(Sync)?\(\s*|spawn\(\s*)['"](rundll32|icacls|whoami|taskkill)(\.exe)?['"]/i, f);
  }
});

// ---------------------------------------------------------------------------
// (09/12) Bilan enrichi pour Gemini Web, Paramètres (modules, adresse) et Guide Gemini Web (prompt d'amorçage).

const bilanSession = require('./bilan-session');
const crypto = require('crypto');

// Un journal de Claude Code : une ligne JSON par entrée (seule la forme compte, d'après un vrai journal de 2.1).
const ligneJournal = (o) => JSON.stringify({ sessionId: 'x', timestamp: '2026-12-09T10:00:00Z', ...o });
const assistant = (contenu, modif = {}) => ligneJournal({ type: 'assistant', isSidechain: false, cwd: modif.cwd || 'C:\\depot', gitBranch: modif.gitBranch || 'main', message: { model: modif.model || 'claude-opus-5-5', content: contenu }, ...modif.entree });

// Un dépôt d'essai : .git/HEAD sur `branche`, et un worktree de Claude Code (.git en fichier « gitdir: … »).
function depotEssai(racine, { branche = 'main', worktree = null, workflows = [] } = {}) {
  fs.mkdirSync(path.join(racine, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(racine, '.git', 'HEAD'), `ref: refs/heads/${branche}\n`);
  if (workflows.length) {
    fs.mkdirSync(path.join(racine, '.github', 'workflows'), { recursive: true });
    for (const w of workflows) fs.writeFileSync(path.join(racine, '.github', 'workflows', w), 'on: push\n');
  }
  if (worktree) {
    const dossier = path.join(racine, '.claude', 'worktrees', worktree);
    const gitdir = path.join(racine, '.git', 'worktrees', worktree);
    fs.mkdirSync(dossier, { recursive: true });
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(dossier, '.git'), `gitdir: ${gitdir}\n`);
    fs.writeFileSync(path.join(gitdir, 'HEAD'), `ref: refs/heads/worktree-${worktree}\n`);
    return dossier;
  }
  return racine;
}

test('bilan enrichi : arguments --session-id pour le cockpit seulement, tâche à clé fermée « session »', () => {
  const id = crypto.randomUUID();
  const p = profilType({ worktree: true });
  const quand = new Date();
  const sans = noyau.construireArgs(p, 'x', quand);
  const avec = noyau.construireArgs(p, 'x', quand, id);
  assert.ok(!sans.includes('--session-id'), 'console et aperçu : arguments inchangés');
  assert.deepEqual(avec.slice(avec.indexOf('--session-id'), avec.indexOf('--session-id') + 2), ['--session-id', id]);
  assert.deepEqual(avec.filter((a) => a !== '--session-id' && a !== id), sans);
  assert.deepEqual(avec.slice(-2), ['--', 'x'], 'le prompt reste le dernier, après --');
  for (const mauvais of ['', 'abc', `${id} --dangerously-skip-permissions`, 7, null]) {
    assert.throws(() => noyau.construireArgs(p, 'x', quand, mauvais), /session : id invalide/, String(mauvais));
  }
  // La tâche porte l'id ; le relais refait exactement les arguments affichés.
  const avantTaches = fs.readdirSync(noyau.DOSSIER_TACHES).sort();
  const chemin = noyau.ecrireTache('api', 'principal', 'x', quand.getTime(), { worktree: true }, undefined, id);
  const t = noyau.lireTache(chemin);
  assert.equal(t.session, id);
  assert.deepEqual(noyau.construireArgs(p, t.prompt, new Date(t.cree), t.session), avec);
  assert.match(fs.readFileSync(path.join(__dirname, 'relais.js'), 'utf8'), /noyau\.construireArgs\(profil, tache\.prompt, new Date\(tache\.cree\), tache\.session, modeles\)/);
  // Jamais avec l'orchestrateur, jamais un id hors forme.
  assert.throws(() => noyau.ecrireTache('app-web', 'principal', 'x', Date.now(), {}, { sessionId: id }, id), /session : id invalide/);
  assert.throws(() => noyau.ecrireTache('api', 'principal', 'x', Date.now(), {}, undefined, 'pas-un-uuid'), /session : id invalide/);
  const faux = path.join(noyau.DOSSIER_TACHES, `tache-${crypto.randomBytes(16).toString('hex')}.json`);
  fs.writeFileSync(faux, JSON.stringify({ v: 3, profil: 'api', compte: 'principal', prompt: 'x', cree: Date.now(), reglages: {}, session: '../../x' }));
  assert.throws(() => noyau.lireTache(faux), /id de session invalide/);
  assert.deepEqual(fs.readdirSync(noyau.DOSSIER_TACHES).sort(), avantTaches, 'aucune tâche laissée derrière');
});

test('bilan enrichi : dernier vrai message lu dans le journal (.jsonl) par son id, lecture seule, secrets masqués, 2 500 caractères', () => {
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-journal-'));
  try {
    const id = crypto.randomUUID();
    const projets = path.join(maison, '.claude', 'projects', 'C--Projets-depot--claude-worktrees-essai');
    fs.mkdirSync(projets, { recursive: true });
    const depot = path.join(maison, 'depot');
    fs.mkdirSync(depot);
    depotEssai(depot, { branche: 'main' });
    const worktree = depotEssai(depot, { worktree: 'lanceur-api-20261209-104517' });
    const final = [
      'PR ouverte : https://github.com/exemple/api/pull/42',
      'Tests : 126/126.',
      `Jeton trouvé : ghp_${'a1'.repeat(18)}`,
      'API_KEY=une-valeur-secrete',
      'Authorization: Bearer abcdefgh.ijklmnop.qrstuvwx',
      'password = hunter22',
      ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' '),
      'b3BlbnNzaC1rZXk' + 'x'.repeat(28),
      ['-----END', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' '),
      `Dépôt : https://${'second'}:${'motdepasse'}@exemple.invalid/x/y.git`,
      'Rien d\'autre à faire.',
    ].join('\n');
    const journal = path.join(projets, `${id}.jsonl`);
    fs.writeFileSync(journal, [
      ligneJournal({ type: 'user', message: { content: 'Objectif : secret=dans-le-prompt' } }),
      assistant([{ type: 'text', text: 'Un ancien message.' }]),
      assistant([{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }]),
      assistant([{ type: 'thinking', thinking: 'je réfléchis' }]),
      assistant([{ type: 'text', text: final }], { cwd: worktree, gitBranch: 'worktree-lanceur-api-20261209-104517' }),
      // Ni un agent, ni un message synthétique, ni une erreur d'API ne remplacent le dernier vrai message.
      assistant([{ type: 'text', text: 'Message d\'un agent de fond.' }], { entree: { isSidechain: true } }),
      assistant([{ type: 'text', text: 'No response requested.' }], { model: '<synthetic>' }),
      assistant([{ type: 'text', text: 'API Error: 529' }], { entree: { isApiErrorMessage: true } }),
      'pas du JSON',
      '',
    ].join('\n'));
    const avant = fs.readFileSync(journal);
    let horloge = 1000;
    const L = bilanSession.creerLecteurBilans({ maison, horloge: () => horloge, chargerComptes: () => noyau.validerComptes(comptesType()) });
    const vue = { id: 'a'.repeat(16), sessionId: id, compte: 'principal', dossier: depot, worktreeNom: 'lanceur-api-20261209-104517', fin: null, statut: 'attente', bilan: null, pr: null };
    const e = L.enrichir(vue);
    assert.equal(e.resume.source, 'journal');
    const r = e.resume.texte;
    assert.match(r, /^PR ouverte : https:\/\/github\.com\/exemple\/api\/pull\/42\nTests : 126\/126\./);
    assert.match(r, /Rien d'autre à faire\.$/);
    for (const secret of ['ghp_', 'une-valeur-secrete', 'Bearer', 'hunter22', 'b3BlbnNzaC1rZXk', 'PRIVATE KEY', 'motdepasse', 'dans-le-prompt', 'agent de fond', 'No response', '529']) {
      assert.ok(!r.includes(secret), `${secret} absent du résumé`);
    }
    assert.match(r, /\(ligne masquée\)/);
    // Dépôt : le worktree noté par Claude Code, sa branche lue dans HEAD (sans git), la PR du message, pas de CI.
    assert.deepEqual(e.depot, { branche: 'worktree-lanceur-api-20261209-104517', worktree: 'lanceur-api-20261209-104517', pr: 42, ci: 'aucune' });
    assert.deepEqual(fs.readFileSync(journal), avant, 'journal jamais modifié');
    // Au travail : le dernier résumé lu reste, le fichier n'est pas relu.
    fs.appendFileSync(journal, `${assistant([{ type: 'text', text: 'Nouveau message.' }])}\n`);
    assert.match(L.enrichir({ ...vue, statut: 'en-cours' }).resume.texte, /^PR ouverte/);
    // De nouveau en attente : relu (taille changée).
    assert.equal(L.enrichir(vue).resume.texte, 'Nouveau message.');
    // Coupé à 2 500 caractères.
    fs.appendFileSync(journal, `${assistant([{ type: 'text', text: `${'Une phrase sans secret. '.repeat(400)}` }])}\n`);
    const long = L.enrichir(vue).resume.texte;
    assert.equal(long.length, bilanSession.RESUME_MAX);
    assert.ok(long.endsWith('…'));
    // Sans id, avec un id hors forme, ou un journal introuvable : pas de résumé, aucune erreur.
    assert.equal(L.enrichir({ ...vue, sessionId: undefined }).resume, null);
    assert.equal(L.enrichir({ ...vue, sessionId: '../x' }).resume, null);
    assert.equal(L.enrichir({ ...vue, sessionId: crypto.randomUUID() }).resume, null);
    // Un « journal » qui n'est pas un vrai fichier est refusé sans casser la vue.
    const autre = crypto.randomUUID();
    fs.mkdirSync(path.join(projets, `${autre}.jsonl`));
    assert.equal(L.enrichir({ ...vue, sessionId: autre }).resume, null);
    // Rien de tout cela n'invente un fichier « le plus récent » : un journal d'une autre session n'est jamais lu.
    assert.equal(L.enrichir({ ...vue, sessionId: crypto.randomUUID(), fin: Date.now() }).resume, null);
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('bilan enrichi : CI GitHub (aucune / active selon .github/workflows/*.yml|*.yaml), branche lue dans HEAD, cache court', () => {
  const racine = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ci-'));
  try {
    const depot = path.join(racine, 'depot');
    fs.mkdirSync(depot);
    depotEssai(depot, { branche: 'claude/essai' });
    assert.equal(bilanSession.ciGithub(depot), 'aucune', 'pas de dossier .github');
    fs.mkdirSync(path.join(depot, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(depot, '.github', 'workflows', 'LISEZMOI.md'), 'x');
    assert.equal(bilanSession.ciGithub(depot), 'aucune', 'un fichier qui n\'est pas un workflow');
    for (const nom of ['ci.yml', 'build.YAML']) {
      const d = path.join(racine, nom);
      depotEssai(d, { workflows: [nom] });
      assert.equal(bilanSession.ciGithub(d), 'active', nom);
    }
    assert.equal(bilanSession.brancheGit(depot), 'claude/essai');
    fs.writeFileSync(path.join(depot, '.git', 'HEAD'), `${'ab12'.repeat(10)}\n`);
    assert.equal(bilanSession.brancheGit(depot), 'détachée (ab12ab1)');
    assert.equal(bilanSession.brancheGit(path.join(racine, 'absent')), null);
    // Cache de 30 s : un workflow ajouté n'apparaît qu'après.
    let horloge = 0;
    const L = bilanSession.creerLecteurBilans({ maison: racine, horloge: () => horloge, chargerComptes: () => noyau.validerComptes(comptesType()) });
    const vue = { dossier: depot, compte: 'principal', fin: null, statut: 'en-cours', pr: 7 };
    assert.deepEqual(L.enrichir(vue).depot, { branche: 'détachée (ab12ab1)', worktree: null, pr: 7, ci: 'aucune' });
    fs.writeFileSync(path.join(depot, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    horloge += 10000;
    assert.equal(L.enrichir(vue).depot.ci, 'aucune', 'encore en cache');
    horloge += 30000;
    assert.equal(L.enrichir(vue).depot.ci, 'active', 'relu après le cache');
    // Le numéro de PR : celui vu à l'écran, sinon celui du bilan.
    assert.equal(bilanSession.chercherPr('voir https://github.com/a/b/pull/12 puis https://github.com/a/b/pull/13'), 13);
    assert.equal(bilanSession.chercherPr('PR #118 fusionnée'), 118);
    assert.equal(bilanSession.chercherPr('aucune'), null);
    // Un dossier noté par Claude Code hors du dépôt du profil n'est jamais lu.
    assert.equal(bilanSession.sousDossier(path.join(depot, '.claude', 'worktrees', 'x'), depot), true);
    assert.equal(bilanSession.sousDossier(racine, depot), false);
    assert.equal(bilanSession.sousDossier('relatif', depot), false);
  } finally {
    fs.rmSync(racine, { recursive: true, force: true });
  }
});

test('bilan enrichi : la vue d\'une session porte resume et depot, un échec d\'enrichissement ne la casse pas', async () => {
  const faux = { spawn: () => ({ pid: 4242, onData() {}, onExit() {}, write() {}, kill() {}, resize() {} }) };
  const t = terminauxModule.creerTerminaux({ chargement: { pty: faux, ws: null, diagnostic: {} }, plateforme: 'win32', essaiMoteur: async () => ({ ok: true }), enrichir: (v) => ({ resume: { texte: `résumé de ${v.profil}`, source: 'journal' }, depot: { branche: 'main', worktree: null, pr: null, ci: 'aucune' }, autre: 'ignoré' }) });
  await t.lancer({ fichier: 'x', args: [], cwd: '.', env: {} }, { profil: 'api', dossier: '.', sessionId: crypto.randomUUID() });
  const [v] = t.liste();
  assert.deepEqual(v.resume, { texte: 'résumé de api', source: 'journal' });
  assert.equal(v.depot.ci, 'aucune');
  assert.ok(!('autre' in v), 'seulement resume et depot');
  assert.ok('pr' in v);
  const t2 = terminauxModule.creerTerminaux({ chargement: { pty: faux, ws: null, diagnostic: {} }, plateforme: 'win32', essaiMoteur: async () => ({ ok: true }), enrichir: () => { throw new Error('boum'); } });
  await t2.lancer({ fichier: 'x', args: [], cwd: '.', env: {} }, { profil: 'api', dossier: '.' });
  assert.equal(t2.liste().length, 1);
  assert.ok(!('resume' in t2.liste()[0]));
});

test('bilan enrichi : suggestion fantôme retirée après l\'invite (serveur et page), menus et texte tapé intacts, PR gardée', () => {
  const suivi = require('./suivi');
  // Serveur (flux brut) : dim, gris 24 bits, case du curseur en inverse.
  assert.equal(suivi.nettoyer('\r\x1b[3B❯ \x1b[7mc\x1b[27m\x1b[2mommit this\x1b[22m\r\n'), '\n❯ \n');
  assert.equal(suivi.nettoyer('\r\x1b[3B❯ \x1b[38;2;153;153;153mTry "fix lint"\x1b[39m\x1b[K\r\n'), '\n❯ \n');
  assert.equal(suivi.nettoyer('\r> \x1b[90mrun the tests\x1b[39m\r\n'), '\n> \n');
  // Intacts : texte tapé (blanc), menu de confiance (couleur), option numérotée (chiffre gris, puis saut de colonne), option
  // « Type something. » toute grise, texte normal après du gris, « > » au milieu d'une ligne.
  assert.equal(suivi.nettoyer('\x1b[48;2;55;55;55m❯ \x1b[38;2;255;255;255mCrée un fichier\r\n'), '❯ Crée un fichier\n');
  assert.equal(suivi.nettoyer('\r\x1b[2G\x1b[38;2;177;185;249m❯\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\n'), '\n ❯ No, exit\n');
  assert.equal(suivi.nettoyer('\r\x1b[1B❯ \x1b[38;2;153;153;153m1.\x1b[6G\x1b[38;2;177;185;249mRouge\r\n'), '\n❯ 1. Rouge\n');
  assert.equal(suivi.nettoyer('\r\x1b[1B❯ \x1b[38;2;153;153;153m3. Type something.\r\n'), '\n❯ 3. Type something.\n');
  assert.equal(suivi.nettoyer('\r❯ \x1b[2mgris\x1b[22m puis normal\r\n'), '\n❯ gris puis normal\n');
  assert.equal(suivi.nettoyer('a -> \x1b[2mb\x1b[22m\r\n'), 'a -> b\n');
  // Le vrai menu des fixtures reste un menu à choix, avec ses options.
  const menu = suivi.creerSuivi();
  menu.ajouter(SORTIE_MENU);
  const a = menu.etat({ inactive: true }).attente;
  assert.equal(a.type, 'choix');
  assert.deepEqual(a.options.map((o) => o.n), ['1', '2', '3', '4']);
  // Numéro de la dernière PR vue dans la sortie.
  const s = suivi.creerSuivi();
  s.ajouter('● Ran 1 shell command\r\n  ⎿ https://github.com/exemple/app-web/pull/118\r\n');
  s.ajouter('  ⎿ https://github.com/exemple/app-web/pull/119\r\n');
  assert.equal(s.etat().pr, 119);
  // Page (cases de xterm) : la ligne d'invite sans la suggestion grisée.
  const { T } = vuesPage();
  const cases = (texte, gris = [], inverse = []) => [...texte].map((c, i) => ({ c, gris: gris.includes(i), inverse: inverse.includes(i) }));
  const plage = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
  assert.equal(T.sansSuggestion(cases('❯ commit this   ', plage(3, 13), [2])), '❯');
  assert.equal(T.sansSuggestion(cases('> Try "fix lint"', plage(2, 16))), '>');
  assert.equal(T.sansSuggestion(cases('❯ Crée un fichier   ')), '❯ Crée un fichier');
  assert.equal(T.sansSuggestion(cases('❯ 3. Type something.', plage(2, 20))), '❯ 3. Type something.', 'option de menu toute grise');
  assert.equal(T.sansSuggestion(cases('❯ 1. Rouge', [2, 3])), '❯ 1. Rouge');
  assert.equal(T.sansSuggestion(cases('  ⎿ texte gris', plage(4, 14))), '  ⎿ texte gris', 'pas une invite');
  const vueJs = fs.readFileSync(path.join(__dirname, 'public', 'terminaux-vue.js'), 'utf8');
  assert.match(vueJs, /const menu = Boolean\(s\.vue && s\.vue\.attente && s\.vue\.attente\.type === 'choix'\);/, 'un menu en attente garde ses lignes');
});

test('bilan enrichi : bilan complet et question pour Gemini (résumé du journal, dépôt, PR, CI, trois formes, interdits, secrets masqués)', () => {
  const { T, O } = vuesPage();
  const resume = { texte: 'PR #120 ouverte, tests 130/130.\nIl reste à relire la PR.', source: 'journal' };
  const finie = vueSession({ statut: 'attente', etape: 3, attente: { type: 'fini', texte: 'fini', options: [] }, bilan: 'vieux bilan lu à l\'écran', resume, depot: { branche: 'worktree-lanceur-api-1', worktree: 'lanceur-api-1', pr: 120, ci: 'aucune' } }, { modele: 'opus', effort: 'max' });
  const enAttente = vueSession({ etape: 1, attente: { type: 'question', texte: 'Je supprime note.txt ?', options: [] }, depot: { branche: 'main', worktree: null, pr: null, ci: 'active' } }, { id: 'b'.repeat(16), titre: 'Autre' });
  const t = { ...T, sessions: () => [finie, enAttente], tourFini: (v) => v.attente && v.attente.type === 'fini', attendReponse: (v) => Boolean(v.attente && v.attente.type === 'question'), dernieresLignes: () => 'npm test ok\nAPI_TOKEN=abc123\n❯' };
  const bilan = O.bilanComplet(t, '09/12/2026 11:00');
  assert.match(bilan, /- Résumé \(dernier message de Claude, lu dans le journal de la session\) :\n  > PR #120 ouverte, tests 130\/130\.\n  > Il reste à relire la PR\./);
  assert.ok(!bilan.includes('vieux bilan lu à l\'écran'), 'le journal remplace le bilan lu à l\'écran');
  assert.match(bilan, /- Dépôt : branche worktree-lanceur-api-1 · worktree lanceur-api-1 · PR #120\n- CI GitHub : aucune/);
  assert.match(bilan, /- Dépôt : branche main · aucune PR détectée\n- CI GitHub : active/);
  assert.match(bilan, /« <titre> : FERMER » si son chantier est terminé et qu'aucune action bloquante ne reste/, 'consigne d\'avant gardée');
  assert.match(bilan, /1\. « <titre> : <texte exact à taper dans son terminal> »/);
  assert.match(bilan, /2\. « <titre> : FERMER »/);
  assert.match(bilan, /3\. « <titre> : FERMER », puis, à la fin de ta réponse, un bloc « Actions locales hors Claude » avec les commandes exactes \(PowerShell, bash ou gh\)/);
  assert.match(bilan, /Interdit \(gaspillage de quota\) : relancer une session terminée, ou écrire à une session opus\/max \(audit\), pour copier un fichier déjà écrit/);
  assert.match(bilan, /demander `gh pr checks` ou d'attendre une CI pour une session marquée « CI GitHub : aucune »/);
  assert.ok(!bilan.includes('abc123'), 'secret des dernières lignes masqué');
  assert.match(bilan, /\(ligne masquée\)/);
  assert.match(bilan, /Dis-moi ensuite lesquelles demandent mon attention en priorité\.$/);
  const q = O.texteQuestion(finie, t);
  assert.match(q, /Modèle : opus\/max \(session d'audit : quota rare\)/);
  assert.match(q, /- CI GitHub : aucune/);
  assert.match(q, /Actions locales hors Claude/);
  const q2 = O.texteQuestion(enAttente, t);
  assert.match(q2, /Question : Je supprime note\.txt \?/);
  assert.match(q2, /- CI GitHub : active/);
  assert.match(q2, /Interdit \(gaspillage de quota\)/);
  // Mêmes motifs de secrets côté page et côté serveur.
  const echantillon = [`ghp_${'b2'.repeat(16)}`, 'export DB_PASSWORD=x', 'Authorization: Bearer abcdefgh123', 'mot de passe : hunter2',
    `https://${'u'}:${'p'}@exemple.invalid/x`, 'aB3dE5gH7jK9'.repeat(3), ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '), 'adresse 10.0.0.20', 'Tests 12/12, PR #3 ouverte.', 'Rien à signaler.'];
  for (const l of echantillon) {
    assert.equal(O.masquerSecrets(l) === '(ligne masquée)', bilanSession.expurger(l) === bilanSession.MASQUE, l);
  }
  assert.equal(O.masquerSecrets('Rien à signaler.'), 'Rien à signaler.');
  // Le contenu pour Gemini reste en français (jamais tx()).
  const orch = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  assert.doesNotMatch(orch, /tx\('Formes de réponse permises/);
});

test('guide Gemini Web : prompt d\'amorçage FR / EN (listes fermées, lot d\'exemple valide, trois formes, FERMER, interdits), GET /api/amorcage', async () => {
  const profils = noyau.chargerProfils();
  const comptes = noyau.chargerComptes();
  for (const langue of ['fr', 'en']) {
    const { texte } = noyau.construireAmorcageGemini(profils, comptes, langue);
    // Le lot d'exemple passe l'import tel quel (un seul tableau JSON dans le texte).
    const lot = noyau.extraireLot(texte, profils, comptes);
    assert.equal(lot.length, 1);
    assert.deepEqual(Object.keys(lot[0]).sort(), ['compte', 'effort', 'modele', 'profil', 'prompt', 'titre', 'worktree']);
    for (const p of profils) assert.ok(texte.includes(`- ${p.id} : `), `${langue} : profil ${p.id}`);
    for (const c of comptes.liste) assert.ok(texte.includes(`- ${c.id} : `), `${langue} : compte ${c.id}`);
    for (const m of noyau.MODELES_STANDARD) assert.ok(texte.includes(m), m);
    assert.match(texte, /<titre> : FERMER/);
    assert.match(texte, /CI GitHub : aucune/);
    assert.match(texte, /gh pr checks/);
    assert.match(texte, /opus \+ max/);
    assert.match(texte, /(Actions locales hors Claude|Local actions outside Claude)/);
    assert.doesNotMatch(texte, /[A-Z]:\\|\/Users\/|E:\/|ssh |token|jeton|\.env/i, 'ni chemin, ni secret');
    assert.doesNotMatch(texte, /\btak(e|es|en|ing)\b/i);
  }
  const fr = noyau.construireAmorcageGemini(profils, comptes, 'fr').texte;
  const en = noyau.construireAmorcageGemini(profils, comptes, 'en').texte;
  assert.match(fr, /^Tu es l'orchestrateur externe/);
  assert.match(en, /^You are the external orchestrator[\s\S]*Summaries arrive in French/);
  // (09/12) Règles de prudence génériques, dans les deux langues : aucun angle mort (mini-carte éclaireur en lecture
  // seule), Étape 0 de vérification, ni fusion ni push automatiques sur un dépôt public, ni HTTP clair sur le réseau local.
  assert.match(fr, /RÈGLES DE PRUDENCE[\s\S]*Aucun angle mort : ne présume jamais un chemin, un serveur, un canal/);
  assert.match(fr, /mini-carte « éclaireur » en lecture seule/);
  assert.match(fr, /Étape 0 : chaque prompt commence par une vérification/);
  assert.match(fr, /Jamais de fusion ni de push automatiques sur un dépôt public/);
  assert.match(fr, /réseau local en HTTP clair/);
  assert.match(en, /SAFETY RULES[\s\S]*No blind spots: never assume a path, a server, a deployment channel/);
  assert.match(en, /read-only "scout" card/);
  assert.match(en, /Step 0: every prompt starts with a check/);
  assert.match(en, /Never an automatic merge or push on a public repository/);
  assert.match(en, /local network over plain HTTP/);
  // Gemini Web : les « Gems » s'appellent désormais « Skills ».
  assert.match(fr, /Skill de Gemini Web \(les anciens « Gems »\)/);
  assert.match(en, /Gemini Web Skill \(formerly "Gems"\)/);
  // Les règles viennent avant le format du lot (lues avant d'écrire le premier lot).
  assert.ok(fr.indexOf('RÈGLES DE PRUDENCE') < fr.indexOf('FORMAT DU LOT'));
  assert.ok(en.indexOf('SAFETY RULES') < en.indexOf('BATCH FORMAT'));
  assert.throws(() => noyau.construireAmorcageGemini(profils, comptes, 'de'), /langue/);
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    const entetes = { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton };
    let r = await requete(s.port, { chemin: '/api/amorcage?langue=en', entetes: { Host: entetes.Host } });
    assert.equal(r.statut, 403, 'sans jeton');
    r = await requete(s.port, { chemin: '/api/amorcage?langue=en', entetes });
    assert.equal(r.statut, 200);
    assert.equal(JSON.parse(r.texte).langue, 'en');
    r = await requete(s.port, { chemin: '/api/amorcage', entetes });
    assert.equal(JSON.parse(r.texte).langue, 'fr', 'la langue gardée par défaut');
    r = await requete(s.port, { chemin: '/api/amorcage?langue=xx', entetes });
    assert.equal(r.statut, 400);
  } finally {
    s.serveur.close();
  }
  // La page : bouton « ? » de l'Accueil et bouton de Paramètres ; copie en un clic, aperçu dépliable, trois étapes.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const guide = html.slice(html.indexOf('<dialog id="guide"'), html.indexOf('</dialog>', html.indexOf('<dialog id="guide"')));
  assert.equal((guide.match(/class="guide-etape"/g) || []).length, 3);
  for (const id of ['guide-copier-amorcage', 'guide-ouvrir-gemini', 'guide-importer', 'guide-bilan', 'guide-apercu-bloc', 'guide-apercu', 'guide-fermer']) assert.match(guide, new RegExp(`id="${id}"`), id);
  assert.match(html, /id="orch-guide" aria-haspopup="dialog" aria-controls="guide"/);
  assert.match(html, /id="parametres-guide"/);
  // (09/12) Le guide parle de Skill (anciennement Gem) et montre les règles de prudence ; la barre latérale l'ouvre aussi.
  assert.match(guide, /Créer un Skill/);
  assert.match(guide, /anciennement « Gems »|anciens « Gems »|« Gems » s'appellent désormais « Skills »/);
  const regles = guide.slice(guide.indexOf('id="guide-regles"'), guide.indexOf('</ul>', guide.indexOf('id="guide-regles"')));
  assert.equal((regles.match(/<li>/g) || []).length, 4);
  for (const motif of [/angle mort/i, /Étape 0/, /dépôt public/, /HTTP clair/]) assert.match(regles, motif);
  assert.doesNotMatch(guide, /[A-Z]:\\|\/Users\/|E:\/|ssh |token|jeton|\.env/i, 'ni chemin, ni secret');
  assert.match(html, /id="barre-guide"/);
  const orch = fs.readFileSync(path.join(__dirname, 'public', 'orchestrateur-vue.js'), 'utf8');
  assert.match(orch, /window\.KaonaApi\(`\/api\/amorcage\?langue=\$\{langue === 'en' \? 'en' : 'fr'\}`\)/);
  assert.match(orch, /\$\('guide-apercu'\)\.textContent = await lireAmorcage\(\);/, 'aperçu par textContent');
  assert.doesNotMatch(html + orch, /\.innerHTML\s*=|insertAdjacentHTML/);
  assert.doesNotMatch(guide, /style=|onclick=/, 'CSP : ni style ni gestionnaire en ligne');
});

test('paramètres : adresse de l\'orchestrateur Web en https vérifiée (Accueil et Paramètres passent par la même route)', async () => {
  // https sur un site public seulement : ni http, ni identifiants, ni port, ni adresse IP, ni nom local.
  for (const mauvaise of ['http://gemini.google.com/app', 'javascript:alert(1)', 'https://u:p@gemini.google.com/app', 'https://gemini.google.com:444/app',
    'file:///C:/x', 'https://127.0.0.1/', 'https://10.0.0.1/', 'https://[::1]/', 'https://localhost/', 'https://serveur.local/', 'https://box.lan/', 'https://intranet/',
    `https://exemple.com/${'a'.repeat(600)}`]) {
    assert.throws(() => noyau.validerUrlOrchestrateur(mauvaise), noyau.ErreurLanceur, mauvaise);
  }
  assert.equal(noyau.validerUrlOrchestrateur('https://gemini.google.com/gem/abc'), 'https://gemini.google.com/gem/abc');
  assert.equal(noyau.validerUrlOrchestrateur('https://chat.exemple.com/x'), 'https://chat.exemple.com/x');
  assert.equal(noyau.URL_ORCHESTRATEUR_DEFAUT, 'https://gemini.google.com/app');
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {} });
  try {
    let r = await poster(s, '/api/preferences/gemini', { url: 'http://gemini.google.com/app' });
    assert.equal(r.statut, 400);
    r = await poster(s, '/api/preferences/gemini', { url: 'https://gemini.google.com/app/abc' });
    assert.equal(r.statut, 200);
  } finally {
    s.serveur.close();
  }
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.match(app, /o\.enregistrerGemini\(url, messageParametres\)/, 'Paramètres réutilise la route vérifiée');
  assert.doesNotMatch(app, /localStorage\.setItem\([^)]*gemini/i, 'adresse jamais dans le localStorage');
});


// ---------------------------------------------------------------------------
// Paramètres (config.js) : config.json écrit par l'interface seulement, dépôts, comptes, modèles, premier lancement.

const configModule = require('./config');
// Le vrai dossier de données de ce poste : relevé avant les tests, il ne doit pas apparaître pendant.
const VRAI_DOSSIER_DONNEES = noyau.dossierDonneesAppli({ env: { ...process.env, KAONA_ORCHESTRATOR_DATA_DIR: '' } });
const VRAI_DOSSIER_EXISTAIT = fs.existsSync(VRAI_DOSSIER_DONNEES);

// Un dossier Git vide de plus, pour les ajouts de dépôts.
function depotNeuf(nom) {
  const d = path.join(RACINE_ESSAI, 'neufs', nom);
  fs.mkdirSync(path.join(d, '.git'), { recursive: true });
  return fs.realpathSync.native(d);
}

test('paramètres : config.json absent = premier lancement (aucun dépôt, le compte par défaut), rien d\'écrit à la lecture', () => {
  const fichier = path.join(RACINE_ESSAI, 'config-vide', 'config.json');
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-cfg-'));
  try {
    const p = configModule.creerConfig({ fichier, maison, trouverClaude: () => 'C:\\claude.exe' });
    const v = p.vue();
    assert.equal(v.erreur, null);
    assert.equal(v.premierLancement, true);
    assert.deepEqual(v.depots, []);
    assert.equal(v.comptes.length, 1);
    assert.equal(v.comptes[0].principal, true);
    assert.equal(v.comptes[0].dossierConfig, null);
    assert.deepEqual(v.modeles, ['opus', 'sonnet', 'haiku']);
    assert.equal(v.modules.docs, false, 'module des docs éteint par défaut');
    assert.equal(v.urlOrchestrateur, 'https://gemini.google.com/app');
    assert.equal(v.depotOrchestrateur, null);
    assert.deepEqual(v.claude, { trouve: true, chemin: 'C:\\claude.exe' });
    assert.equal(fs.existsSync(fichier), false, 'la lecture n\'écrit rien');
    // Rien de secret dans la vue : ni clé, ni jeton, ni contenu des dossiers des comptes.
    assert.doesNotMatch(JSON.stringify(v), /apiKey|password|token|oauth/i);
    // claude introuvable : dit, sans casser la vue.
    const sans = configModule.creerConfig({ fichier, maison, trouverClaude: () => { throw new Error('claude.exe introuvable'); } }).vue();
    assert.deepEqual(sans.claude, { trouve: false, erreur: 'claude.exe introuvable' });
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('paramètres : dépôts ajoutés, modifiés et retirés ; dossier vérifié sur le disque (absolu ou ~/, .git, pas une jonction)', () => {
  const fichier = path.join(RACINE_ESSAI, 'config-depots', 'config.json');
  // Chemin réel : sur le Mac, le dossier temporaire passe par un lien (/var -> /private/var), qu'un dépôt ne peut pas
  // traverser (« mène ailleurs »).
  const maison = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-cfg-')));
  try {
    const p = configModule.creerConfig({ fichier, maison, trouverClaude: () => 'claude' });
    const appli = depotNeuf('appli');
    const depot = (modif = {}) => ({ nouveau: true, id: 'appli', label: 'Mon appli', dossier: appli, modele: 'sonnet', effort: 'medium', worktree: false, ...modif });
    let v = p.enregistrerDepot(depot());
    assert.deepEqual(v.depots.map((d) => [d.id, d.label, d.dossier, d.modele, d.effort, d.worktree, d.etat.ok]), [['appli', 'Mon appli', appli, 'sonnet', 'medium', false, true]]);
    assert.equal(v.premierLancement, false);
    assert.equal(v.depotOrchestrateur, 'appli', 'le premier dépôt à défaut');
    const ecrit = JSON.parse(fs.readFileSync(fichier, 'utf8'));
    assert.equal(ecrit.version, 1);
    assert.equal(ecrit.depots[0].dossier, appli);
    if (process.platform !== 'win32') assert.equal(fs.statSync(fichier).mode & 0o777, 0o600);
    assert.throws(() => p.enregistrerDepot(depot()), /déjà l'id appli/);
    // Modification : même id, jamais renommé.
    v = p.enregistrerDepot(depot({ nouveau: false, label: 'Appli', modele: 'opus', effort: 'high', worktree: true }));
    assert.deepEqual([v.depots[0].label, v.depots[0].modele, v.depots[0].worktree], ['Appli', 'opus', true]);
    assert.throws(() => p.enregistrerDepot(depot({ nouveau: false, id: 'inconnu' })), /dépôt inconnu/);
    // Dossiers refusés : introuvable, sans .git, relatif, réseau, variable d'environnement.
    const sansGit = path.join(RACINE_ESSAI, 'neufs', 'sans-git');
    fs.mkdirSync(sansGit, { recursive: true });
    const refus = [
      [{ id: 'bb', dossier: path.join(RACINE_ESSAI, 'absent') }, /introuvable/],
      [{ id: 'bb', dossier: sansGit }, /pas un dépôt Git/],
      // Sur le Mac, la barre oblique inverse est un caractère interdit dans un chemin : refus avant le reste.
      [{ id: 'bb', dossier: 'relatif\\x' }, /absolu|local|interdit/],
      [{ id: 'bb', dossier: '\\\\serveur\\partage' }, /réseau|absolu|normalisé|interdit/],
      [{ id: 'bb', dossier: '%USERPROFILE%\\x' }, /./],
      [{ id: 'B!', dossier: appli }, /id/],
      [{ id: 'bb', modele: 'gpt-5' }, /modèle/],
      [{ id: 'bb', effort: 'ultra' }, /effort/],
      [{ id: 'bb', worktree: 'oui' }, /worktree/],
    ];
    for (const [modif, motif] of refus) assert.throws(() => p.enregistrerDepot(depot(modif)), motif, JSON.stringify(modif));
    assert.throws(() => p.enregistrerDepot({ ...depot({ id: 'c' }), flags: '--print' }), /clés attendues/);
    // ~/… : sous le dossier de l'utilisateur.
    fs.mkdirSync(path.join(maison, 'code', 'site', '.git'), { recursive: true });
    v = p.enregistrerDepot(depot({ id: 'site', dossier: '~/code/site' }));
    assert.equal(v.depots[1].dossier, fs.realpathSync.native(path.join(maison, 'code', 'site')));
    // Une jonction (ou un lien) vers ailleurs : refusée.
    const lien = path.join(RACINE_ESSAI, 'neufs', 'lien');
    fs.symlinkSync(appli, lien, 'junction');
    assert.throws(() => p.enregistrerDepot(depot({ id: 'lien', dossier: lien })), /./);
    // Dépôt de l'orchestrateur : choisi, puis retombe sur le premier quand il est retiré.
    v = p.choisirDepotOrchestrateur({ id: 'site' });
    assert.equal(v.depotOrchestrateur, 'site');
    assert.throws(() => p.choisirDepotOrchestrateur({ id: 'inconnu' }), /dépôt inconnu/);
    v = p.supprimerDepot({ id: 'site' });
    assert.equal(v.depotOrchestrateurChoisi, null);
    assert.equal(v.depotOrchestrateur, 'appli');
    assert.ok(fs.existsSync(path.join(maison, 'code', 'site')), 'rien n\'est effacé sur le disque');
    assert.throws(() => p.supprimerDepot({ id: 'site' }), /dépôt inconnu/);
    // Un dossier disparu après coup : signalé dans la vue, et refusé au lancement (noyau.verifierDossier).
    fs.rmSync(path.join(appli, '.git'), { recursive: true });
    v = p.vue();
    assert.equal(v.depots[0].etat.ok, false);
    assert.match(v.depots[0].etat.erreur, /pas un dépôt Git/);
    fs.mkdirSync(path.join(appli, '.git'));
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('paramètres : comptes Claude Code (dossier .claude-<nom>, jamais de clé), commande de connexion, défaut, modèles personnalisés', () => {
  const fichier = path.join(RACINE_ESSAI, 'config-comptes', 'config.json');
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-cfg-'));
  try {
    // La plateforme du poste : les dépôts d'essai (plus bas) ont des chemins de ce système.
    const p = configModule.creerConfig({ fichier, maison, plateforme: ESTWIN ? 'win32' : process.platform, trouverClaude: () => 'claude' });
    let v = p.enregistrerCompte({ nouveau: true, id: 'travail', label: 'Travail', nom: 'travail' });
    const compte = v.comptes.find((c) => c.id === 'travail');
    assert.equal(compte.dossierConfig, '.claude-travail');
    assert.equal(compte.present, false, 'rien de créé : la connexion se fait dans la CLI');
    assert.equal(fs.existsSync(path.join(maison, '.claude-travail')), false);
    assert.equal(compte.connexion, ESTWIN
      ? '$kaoluAvant = $env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\\.claude-travail"; claude; $env:CLAUDE_CONFIG_DIR = $kaoluAvant'
      : 'CLAUDE_CONFIG_DIR="$HOME/.claude-travail" claude');
    assert.equal(noyau.commandeConnexion({ dossierConfig: '.claude-travail' }, 'win32'), '$kaoluAvant = $env:CLAUDE_CONFIG_DIR; $env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\\.claude-travail"; claude; $env:CLAUDE_CONFIG_DIR = $kaoluAvant');
    assert.equal(noyau.commandeConnexion({ dossierConfig: '.claude-travail' }, 'darwin'), 'CLAUDE_CONFIG_DIR="$HOME/.claude-travail" claude');
    assert.equal(noyau.commandeConnexion({ dossierConfig: null }, 'darwin'), 'env -u CLAUDE_CONFIG_DIR claude');
    for (const nom of ['Travail', '../x', 'a b', '', 'x'.repeat(31), null]) {
      assert.throws(() => p.enregistrerCompte({ nouveau: true, id: 'autre', label: 'Autre', nom }), /nom du dossier/, String(nom));
    }
    assert.throws(() => p.enregistrerCompte({ nouveau: true, id: 'autre', label: 'Autre', nom: 'travail' }), /déjà pris/);
    assert.throws(() => p.enregistrerCompte({ nouveau: true, id: 'autre', label: 'Autre', nom: 'x', apiKey: 'sk-ant-x' }), /clés attendues/);
    assert.throws(() => p.enregistrerCompte({ nouveau: true, id: 'autre', label: 'Autre', nom: 'x', motDePasse: 'x' }), /clés attendues/);
    // Renommer un compte : le nom affiché seulement, jamais son dossier.
    v = p.enregistrerCompte({ nouveau: false, id: 'travail', label: 'Bureau', nom: null });
    assert.equal(v.comptes.find((c) => c.id === 'travail').label, 'Bureau');
    assert.throws(() => p.enregistrerCompte({ nouveau: false, id: 'travail', label: 'Bureau', nom: 'autre' }), /ne change pas/);
    v = p.choisirCompteDefaut({ id: 'travail' });
    assert.equal(v.compteDefaut, 'travail');
    // Le compte par défaut (~/.claude) ne part jamais ; retirer le compte choisi par défaut rend la main au principal.
    const principal = v.comptes.find((c) => c.principal).id;
    assert.throws(() => p.supprimerCompte({ id: principal }), /reste toujours/);
    v = p.supprimerCompte({ id: 'travail' });
    assert.equal(v.compteDefaut, principal);
    assert.deepEqual(v.comptes.map((c) => c.id), [principal]);
    // Modèles personnalisés : alias stricts, proposés partout ; un alias utilisé par un dépôt ne part pas.
    v = p.changerModeles({ perso: ['claude-perso-1'] });
    assert.deepEqual(v.modeles, ['opus', 'sonnet', 'haiku', 'claude-perso-1']);
    for (const perso of [['--print'], ['opus'], ['a b'], ['x', 'x'], 'x', [5]]) {
      assert.throws(() => p.changerModeles({ perso }), /modèle|modèles/, JSON.stringify(perso));
    }
    p.enregistrerDepot({ nouveau: true, id: 'appli', label: 'Appli', dossier: depotNeuf('appli-perso'), modele: 'claude-perso-1', effort: 'high', worktree: false });
    assert.throws(() => p.changerModeles({ perso: [] }), /encore utilisé par appli/);
    // Langue, adresse Web et modules : listes fermées.
    assert.equal(p.changerLangue({ langue: 'en' }).langue, 'en');
    assert.throws(() => p.changerLangue({ langue: 'de' }), /langue/);
    assert.throws(() => p.changerModules({ admin: true }), /clés/);
    assert.equal(p.changerModules({ docs: true }).modules.docs, true);
    assert.throws(() => p.changerFichierDocs({ fichier: path.join(RACINE_ESSAI, 'absent.md') }), /introuvable/);
    assert.throws(() => p.changerUrl({ url: 'http://exemple.com' }), /https/);
    // Le fichier écrit ne contient aucune clé hors liste.
    const ecrit = JSON.parse(fs.readFileSync(fichier, 'utf8'));
    assert.deepEqual(Object.keys(ecrit).sort(), ['compteDefaut', 'comptes', 'depotOrchestrateur', 'depots', 'fichierDocs', 'langue', 'mobile', 'modelesPerso', 'modules', 'urlOrchestrateur', 'version']);
    // (09/12) Accès mobile : éteint et en lecture seule par défaut, jamais allumé sans le demander.
    assert.deepEqual(ecrit.mobile, { actif: false, port: 47821, repondre: false, lancer: false });
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('paramètres : config.json hors règle jamais écrasé ; « Mettre de côté » le renomme et repart de zéro', () => {
  const dossier = path.join(RACINE_ESSAI, 'config-casse');
  const fichier = path.join(dossier, 'config.json');
  fs.mkdirSync(dossier, { recursive: true });
  for (const brut of ['{ pas du json', JSON.stringify({ version: 1, admin: true }), JSON.stringify({ version: 2 })]) {
    fs.writeFileSync(fichier, brut);
    const p = configModule.creerConfig({ fichier, trouverClaude: () => 'claude' });
    const v = p.vue();
    assert.ok(v.erreur, brut);
    assert.equal(v.premierLancement, false, 'pas d\'accueil de premier lancement sur un fichier cassé');
    assert.throws(() => p.changerLangue({ langue: 'fr' }), (e) => e.statut === 409 && /rien n'est enregistré/.test(e.message));
    assert.equal(fs.readFileSync(fichier, 'utf8'), brut, 'jamais écrasé');
    assert.throws(() => p.mettreDeCote({ confirmer: false }), /confirmer/);
    const apres = p.mettreDeCote({ confirmer: true });
    assert.equal(apres.erreur, null);
    assert.equal(fs.existsSync(fichier), false);
    const sauves = fs.readdirSync(dossier).filter((f) => /^config\.json\.\d{8}-\d{6}\.bak$/.test(f));
    assert.ok(sauves.length >= 1);
    assert.equal(fs.readFileSync(path.join(dossier, sauves[sauves.length - 1]), 'utf8'), brut, 'gardé à côté');
    for (const f of sauves) fs.rmSync(path.join(dossier, f));
  }
  // Un fichier valide : rien à mettre de côté.
  const p = configModule.creerConfig({ fichier, trouverClaude: () => 'claude' });
  p.changerLangue({ langue: 'fr' });
  assert.throws(() => p.mettreDeCote({ confirmer: true }), (e) => e.statut === 409);
});

test('paramètres : routes /api/config (jeton, Origin, clés exactes), premier lancement sans dépôt, rien hors du dossier choisi', async () => {
  const fichierConfig = path.join(RACINE_ESSAI, 'config-serveur', 'config.json');
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-cfg-'));
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, fichierConfig, maisonClaude: maison, trouverClaudeConfig: () => 'claude' });
  try {
    const lire = async (chemin) => requete(s.port, { chemin, entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    let r = await requete(s.port, { chemin: '/api/config', entetes: { Host: `127.0.0.1:${s.port}` } });
    assert.equal(r.statut, 403, 'jeton exigé');
    let v = JSON.parse((await lire('/api/config')).texte);
    assert.equal(v.premierLancement, true);
    // Sans dépôt : aucun profil, l'orchestrateur Claude et le prompt d'amorçage le disent (409), rien ne se lance.
    const profils = JSON.parse((await lire('/api/profils')).texte);
    assert.deepEqual(profils.profils, []);
    assert.equal(profils.orchestrateur.profil, null);
    assert.equal((await lire('/api/amorcage')).statut, 409);
    r = await poster(s, '/api/orchestrateur-claude/apercu', {});
    assert.equal(r.statut, 409);
    r = await poster(s, '/api/apercu', { profil: 'app-web', prompt: 'x' });
    assert.equal(r.statut, 400);
    // Origin exacte et jeton exigés sur chaque route de Paramètres.
    const dossier = depotNeuf('via-serveur');
    const corps = { nouveau: true, id: 'via-serveur', label: 'Via serveur', dossier, modele: 'opus', effort: 'high', worktree: false };
    r = await poster(s, '/api/config/depot', corps, { ...bonsEntetes(s), Origin: 'https://evil.example' });
    assert.equal(r.statut, 403);
    r = await poster(s, '/api/config/depot', corps, { ...bonsEntetes(s), 'X-Lanceur-Jeton': undefined });
    assert.equal(r.statut, 403);
    r = await poster(s, '/api/config/depot', { ...corps, extra: 1 });
    assert.equal(r.statut, 400);
    r = await poster(s, '/api/config/depot', corps);
    assert.equal(r.statut, 200, r.texte);
    v = JSON.parse(r.texte);
    assert.equal(v.premierLancement, false);
    assert.deepEqual(JSON.parse((await lire('/api/profils')).texte).profils.map((p) => p.id), ['via-serveur']);
    r = await poster(s, '/api/apercu', { profil: 'via-serveur', prompt: 'x' });
    assert.equal(r.statut, 200, r.texte);
    assert.equal(JSON.parse(r.texte).profil.dossier, dossier);
    assert.equal((await lire('/api/amorcage')).statut, 200);
    r = await poster(s, '/api/config/compte', { nouveau: true, id: 'second', label: 'Second', nom: 'second' });
    assert.equal(r.statut, 200, r.texte);
    r = await poster(s, '/api/apercu', { profil: 'via-serveur', prompt: 'x', compte: 'second' });
    assert.deepEqual(JSON.parse(r.texte).env, { CLAUDE_CONFIG_DIR: path.join(os.homedir(), '.claude-second') });
    r = await poster(s, '/api/config/modeles', { perso: ['claude-perso-1'] });
    assert.equal(r.statut, 200);
    r = await poster(s, '/api/apercu', { profil: 'via-serveur', prompt: 'x', modele: 'claude-perso-1' });
    assert.deepEqual(JSON.parse(r.texte).args.slice(0, 2), ['--model', 'claude-perso-1']);
    r = await poster(s, '/api/config/mettre-de-cote', { confirmer: true });
    assert.equal(r.statut, 409, 'fichier valide');
    r = await poster(s, '/api/config/depot/supprimer', { id: 'via-serveur' });
    assert.equal(r.statut, 200);
    assert.equal(JSON.parse(r.texte).premierLancement, true);
    // Le dossier de config du second compte n'est jamais créé par le cockpit en essai.
    assert.equal(fs.existsSync(path.join(maison, '.claude-second')), false);
  } finally {
    s.serveur.close();
    fs.rmSync(maison, { recursive: true, force: true });
  }
  // Les tests n'ont jamais touché le vrai dossier de données de ce poste.
  assert.ok(noyau.DOSSIER_DONNEES.startsWith(RACINE_ESSAI));
  assert.equal(fs.existsSync(VRAI_DOSSIER_DONNEES), VRAI_DOSSIER_EXISTAIT);
});

// ---------------------------------------------------------------------------
// (09/12) Paramètres > Mises à jour : git fetch / git pull --ff-only vers origin, dans le serveur local seulement.
// Dépôts d'essai : un « origin » nu, un clone qui publie, et le clone de l'application. Aucun réseau, jamais le vrai dépôt.

const misesAJourModule = require('./mises-a-jour');
const relanceModule = require('./relance');
const GIT_ESSAI_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Essai', GIT_AUTHOR_EMAIL: 'essai@example.invalid', GIT_COMMITTER_NAME: 'Essai', GIT_COMMITTER_EMAIL: 'essai@example.invalid', GIT_TERMINAL_PROMPT: '0' };
const SANS_GIT = spawnSync('git', ['--version'], { windowsHide: true }).status !== 0;

function gitEssai(dossier, ...args) {
  const r = spawnSync('git', ['-C', dossier, '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { windowsHide: true, encoding: 'utf8', env: GIT_ESSAI_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} : ${r.stderr}`);
  return r.stdout.trim();
}

function depotsMiseAJour() {
  const racine = fs.mkdtempSync(path.join(RACINE_ESSAI, 'maj-'));
  const origine = path.join(racine, 'origine.git');
  const auteur = path.join(racine, 'auteur');
  const app = path.join(racine, 'app');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origine], { windowsHide: true });
  spawnSync('git', ['clone', '-q', origine, auteur], { windowsHide: true, env: GIT_ESSAI_ENV });
  gitEssai(auteur, 'switch', '-q', '-c', 'main');
  const publier = (fichiers, sujet) => {
    for (const [f, contenu] of Object.entries(fichiers)) fs.writeFileSync(path.join(auteur, f), contenu);
    gitEssai(auteur, 'add', '-A');
    gitEssai(auteur, 'commit', '-q', '-m', sujet);
    gitEssai(auteur, 'push', '-q', 'origin', 'main');
  };
  publier({ 'package.json': '{ "version": "1.0.0" }\n', 'package-lock.json': '{ "v": 1 }\n', 'icone.ico': 'a' }, 'premier dépôt');
  spawnSync('git', ['clone', '-q', origine, app], { windowsHide: true, env: GIT_ESSAI_ENV });
  return { racine, origine, auteur, app, publier };
}

test('mises à jour : vérifier (fetch origin), refus propres (fichiers modifiés, avance locale, tête détachée), installer en avance rapide, npm ci seulement si package-lock.json change', { skip: SANS_GIT }, async () => {
  const d = depotsMiseAJour();
  const journalMaj = [];
  const maj = misesAJourModule.creerMisesAJour({ dossier: d.app, journal: (l) => journalMaj.push(l) });
  let v = await maj.etat();
  assert.equal(v.version, '1.0.0');
  assert.equal(v.branche, 'main');
  assert.equal(v.amont, 'origin/main');
  assert.equal(v.propre, true);
  assert.match(v.commit, /^[0-9a-f]{7}$/);
  v = await maj.verifier();
  assert.equal(v.verifie, true);
  assert.equal(v.disponible, false);
  assert.equal(v.retard, 0);

  // Une nouvelle version sur origin : la vérification la voit, sans rien changer au dossier.
  d.publier({ 'package.json': '{ "version": "1.1.0" }\n', 'package-lock.json': '{ "v": 2 }\n' }, 'feat : une nouveauté');
  const tete = gitEssai(d.app, 'rev-parse', 'HEAD');
  v = await maj.verifier();
  assert.equal(v.disponible, true);
  assert.equal(v.retard, 1);
  assert.equal(v.distant.version, '1.1.0');
  assert.deepEqual(v.nouveautes, ['feat : une nouveauté']);
  assert.equal(v.installable, true);
  assert.equal(gitEssai(d.app, 'rev-parse', 'HEAD'), tete, 'vérifier ne change rien');

  // Fichier suivi modifié : la vérification se fait, l'installation est refusée, rien ne bouge.
  fs.writeFileSync(path.join(d.app, 'icone.ico'), 'modifié à la main');
  v = await maj.verifier();
  assert.equal(v.installable, false);
  assert.match(v.obstacle, /1 fichier suivi modifié/);
  await assert.rejects(maj.installer(), (e) => e.statut === 409 && /fichier suivi modifié/.test(e.message));
  assert.equal(gitEssai(d.app, 'rev-parse', 'HEAD'), tete);
  gitEssai(d.app, 'checkout', '--', 'icone.ico');
  // Un fichier non suivi ne bloque pas.
  fs.writeFileSync(path.join(d.app, 'note-perso.txt'), 'x');

  // Mode essai : ni réseau ni changement.
  const essaiMaj = misesAJourModule.creerMisesAJour({ dossier: d.app, essai: true });
  assert.equal((await essaiMaj.verifier()).verifie, false);
  assert.equal((await essaiMaj.installer()).installe, false);
  assert.equal(gitEssai(d.app, 'rev-parse', 'HEAD'), tete);

  // Installation : avance rapide, package-lock.json changé -> npm ci à la relance ; icône inchangée -> pas de raccourci.
  v = await maj.installer();
  assert.equal(v.installe, true);
  assert.equal(v.version, '1.1.0');
  assert.deepEqual({ npmCi: v.installee.npmCi, raccourci: v.installee.raccourci }, { npmCi: true, raccourci: false });
  assert.equal(gitEssai(d.app, 'rev-parse', 'HEAD'), gitEssai(d.auteur, 'rev-parse', 'HEAD'));
  assert.equal((await maj.installer()).installe, false, 'déjà à jour');

  // Icône changée seule : raccourci à refaire, pas de npm ci.
  d.publier({ 'icone.ico': 'b' }, 'icône arrondie');
  v = await maj.installer();
  assert.deepEqual({ npmCi: v.installee.npmCi, raccourci: v.installee.raccourci }, { npmCi: false, raccourci: true });

  // Commit local en avance et nouveauté sur origin : avance rapide impossible, refus sans rien changer.
  fs.writeFileSync(path.join(d.app, 'local.txt'), 'x');
  gitEssai(d.app, 'add', 'local.txt');
  gitEssai(d.app, 'commit', '-q', '-m', 'local');
  d.publier({ 'package.json': '{ "version": "1.2.0" }\n' }, 'version 1.2.0');
  const avantRefus = gitEssai(d.app, 'rev-parse', 'HEAD');
  v = await maj.verifier();
  assert.equal(v.installable, false);
  await assert.rejects(maj.installer(), (e) => e.statut === 409 && /avance rapide impossible/.test(e.message));
  assert.equal(gitEssai(d.app, 'rev-parse', 'HEAD'), avantRefus);

  // Tête détachée, puis branche sans amont : refus propres.
  gitEssai(d.app, 'switch', '-q', '--detach', 'HEAD');
  await assert.rejects(maj.verifier(), (e) => e.statut === 409 && /tête du dépôt est détachée/.test(e.message));
  gitEssai(d.app, 'switch', '-q', '-c', 'perso');
  await assert.rejects(maj.installer(), (e) => e.statut === 409 && /ne suit pas origin\/perso/.test(e.message));
  // Pas un clone Git.
  const nu = fs.mkdtempSync(path.join(d.racine, 'nu-'));
  fs.writeFileSync(path.join(nu, 'package.json'), '{ "version": "2.0.0" }');
  const sansGit = misesAJourModule.creerMisesAJour({ dossier: nu });
  const etatNu = await sansGit.etat();
  assert.deepEqual([etatNu.depot, etatNu.version], [false, '2.0.0']);
  await assert.rejects(sansGit.installer(), /pas un clone Git/);
  assert.ok(journalMaj.some((l) => /installé : [0-9a-f]{7} -> [0-9a-f]{7}, npm ci à la relance/.test(l)));
});

test('mises à jour : seulement git (chemin absolu, sans shell, sans invite) vers « origin » ; jamais push, clone, reset, ni adresse', () => {
  const code = fs.readFileSync(path.join(__dirname, 'mises-a-jour.js'), 'utf8');
  const sans = code.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.match(sans, /const DISTANT = 'origin';/);
  assert.match(sans, /'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', DISTANT, v\.branche/);
  assert.match(sans, /'pull', '--ff-only', '--no-edit', '--no-tags', '--no-recurse-submodules', DISTANT, v\.branche/);
  assert.doesNotMatch(sans, /'(push|clone|reset|checkout|switch|remote|config|merge|rebase|stash|clean)'|https?:\/\/|shell:\s*true/);
  assert.match(sans, /GIT_TERMINAL_PROMPT: '0'/);
  assert.match(sans, /trouverGit/);
  // La page ne joint jamais le réseau : elle demande au serveur, par KaonaApi, sur un clic.
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  for (const route of ['/api/mises-a-jour/verifier', '/api/mises-a-jour/installer', '/api/mises-a-jour/redemarrer']) assert.ok(app.includes(`'${route}'`), route);
  assert.doesNotMatch(app, /\bfetch\(\s*['"`]https?:/);
  // Ouvrir Paramètres ne lit que l'état local (GET), jamais « vérifier ».
  const ouvrir = app.slice(app.indexOf('async function ouvrirParametres'), app.indexOf('function fermerParametres'));
  assert.match(ouvrir, /lireMisesAJour\(\);/);
  assert.doesNotMatch(ouvrir, /verifier/);
});

test('mises à jour : routes du serveur (état local, vérifier, installer, redémarrer avec le garde-fou des terminaux), mode essai inerte', { skip: SANS_GIT }, async () => {
  const d = depotsMiseAJour();
  const relances = [];
  let arrets = 0;
  const s = await demarrer({ essai: false, ouvrirNavigateur: false, journal: () => {}, dossierApplication: d.app, relancer: (o) => relances.push(o), quitter: () => { arrets++; } });
  try {
    const lire = (chemin) => requete(s.port, { chemin, entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    let r = await lire('/api/mises-a-jour');
    assert.equal(r.statut, 200, r.texte);
    const v = JSON.parse(r.texte);
    assert.deepEqual([v.version, v.branche, v.relance, v.essai], ['1.0.0', 'main', true, false]);
    assert.equal((await requete(s.port, { chemin: '/api/mises-a-jour', entetes: { Host: `127.0.0.1:${s.port}` } })).statut, 403, 'jeton exigé');
    assert.equal((await poster(s, '/api/mises-a-jour/verifier', { url: 'https://example.com/x.git' })).statut, 400, 'clés exactes : jamais d\'adresse');
    assert.equal((await poster(s, '/api/mises-a-jour/verifier', {}, { ...bonsEntetes(s), Origin: 'http://127.0.0.1:1' })).statut, 403);
    d.publier({ 'package.json': '{ "version": "1.0.1" }\n', 'package-lock.json': '{ "v": 3 }\n' }, 'correctif');
    r = await poster(s, '/api/mises-a-jour/verifier', {});
    assert.equal(r.statut, 200, r.texte);
    assert.equal(JSON.parse(r.texte).disponible, true);
    // La page remplace son état par chaque réponse : `relance` y est toujours (sinon « Redémarrer » se croirait indisponible).
    assert.equal(JSON.parse(r.texte).relance, true);
    r = await poster(s, '/api/mises-a-jour/installer', {});
    assert.equal(r.statut, 200, r.texte);
    assert.equal(JSON.parse(r.texte).version, '1.0.1');
    assert.equal(JSON.parse(r.texte).relance, true);
    assert.equal(JSON.parse(r.texte).installee.npmCi, true);
    assert.equal((await poster(s, '/api/mises-a-jour/redemarrer', { arreterTerminaux: false })).statut, 400);
    r = await poster(s, '/api/mises-a-jour/redemarrer', {});
    assert.equal(r.statut, 200, r.texte);
    await attendreQue(() => arrets === 1, 5000, 'arrêt après redémarrage');
    assert.deepEqual(relances, [{ npmCi: true, raccourci: false }]);
  } finally {
    s.serveur.close();
  }
  // Mode essai : état lisible, rien ne part, aucun redémarrage.
  const e = await demarrer({ essai: true, ouvrirNavigateur: false, journal: () => {}, dossierApplication: d.app, relancer: () => { throw new Error('jamais en essai'); }, quitter: () => { throw new Error('jamais en essai'); } });
  try {
    const avant = gitEssai(d.app, 'rev-parse', 'HEAD');
    d.publier({ 'package.json': '{ "version": "1.0.2" }\n' }, 'encore');
    assert.equal(JSON.parse((await poster(e, '/api/mises-a-jour/verifier', {})).texte).verifie, false);
    assert.equal(JSON.parse((await poster(e, '/api/mises-a-jour/installer', {})).texte).installe, false);
    assert.equal(JSON.parse((await poster(e, '/api/mises-a-jour/redemarrer', {})).texte).redemarrage, false);
    assert.equal(gitEssai(d.app, 'rev-parse', 'HEAD'), avant);
  } finally {
    e.serveur.close();
  }
  // Sans relance possible (mode console) : refus clair.
  const c = await demarrer({ essai: false, ouvrirNavigateur: false, journal: () => {}, dossierApplication: d.app, quitter: () => { throw new Error('jamais'); } });
  try {
    const r = await poster(c, '/api/mises-a-jour/redemarrer', {});
    assert.equal(r.statut, 409);
    assert.match(JSON.parse(r.texte).erreur, /redémarrage automatique indisponible/);
  } finally {
    c.serveur.close();
  }
});

test('relance après mise à jour : arguments en liste fermée, npm par chemin absolu, aucun shell', () => {
  assert.deepEqual(relanceModule.lireArguments(['--attendre', '123', '--attendre', '456', '--npm-ci', '--mode', 'bureau']), { attendre: [123, 456], npmCi: true, raccourci: false, mode: 'bureau' });
  const args = relanceModule.argumentsRelance({ pids: [7, 8], npmCi: false, raccourci: true, mode: 'fenetre' });
  assert.equal(args[0], path.join(__dirname, 'relance.js'));
  assert.deepEqual(relanceModule.lireArguments(args.slice(1)), { attendre: [7, 8], npmCi: false, raccourci: true, mode: 'fenetre' });
  for (const mauvais of [[], ['--mode', 'bureau'], ['--attendre', '1'], ['--attendre', '0', '--mode', 'bureau'], ['--attendre', '-1', '--mode', 'bureau'],
    ['--attendre', '1', '--mode', 'shell'], ['--attendre', '1', '--mode', 'bureau', '--exec', 'calc'], ['--attendre', '1', '--attendre', '2', '--attendre', '3', '--mode', 'bureau']]) {
    assert.throws(() => relanceModule.lireArguments(mauvais), Error, mauvais.join(' '));
  }
  const win = 'C:\\Program Files\\nodejs\\node.exe';
  const npmWin = path.join(path.dirname(win), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  assert.equal(relanceModule.trouverNpmCli(win, (c) => c === npmWin), npmWin);
  assert.equal(relanceModule.trouverNpmCli(win, () => false), null);
  const code = fs.readFileSync(path.join(__dirname, 'relance.js'), 'utf8');
  assert.doesNotMatch(code, /shell:\s*true|(?<![\w.])exec(Sync)?\(|spawnSync\(|\bfork\(|https?:\/\//);
  assert.match(code, /lancer\(process\.execPath, \[npm, 'ci'/);
});

// ---------------------------------------------------------------------------
// Comptes par clé API (`cleApi: "fichier"`) : la clé vit dans <dossier de données>/cles/<id>.txt, jamais dans
// config.json ; seul le relais la lit, au lancement ; les abonnements ne reçoivent jamais de clé héritée.

// Le préfixe des clés Anthropic, en morceaux : la chaîne entière n'est jamais écrite dans le dépôt.
const PREFIXE_CLE = ['sk', 'ant', ''].join('-');
const CLE_COLLEE = `${PREFIXE_CLE}api03-${'Zq7w'.repeat(12)}`;
// Une fausse clé, tirée à chaque passage (forme d'un jeton, sans le préfixe) : elle ne doit apparaître nulle part.
const CLE_ESSAI = `kaonaessai_${require('crypto').randomBytes(24).toString('hex')}`;
const COMPTE_API = Object.freeze({ id: 'mon-compte-api', label: 'Mon compte API', dossierConfig: '.claude-mon-compte-api', cleApi: 'fichier' });
const sansFuite = (texte, ou) => {
  assert.ok(!String(texte).includes(CLE_ESSAI), `${ou} : la clé du fichier apparaît`);
  assert.ok(!String(texte).toLowerCase().includes(PREFIXE_CLE), `${ou} : une clé collée apparaît`);
};

function comptesApi(modif = {}, compte = {}) {
  return comptesType({ comptes: [...comptesType().comptes, { ...COMPTE_API, ...compte }], ...modif });
}

test('comptes par clé API : cleApi « fichier » seulement, dossier propre, id en -api, jamais le compte par défaut', () => {
  const comptes = noyau.validerComptes(comptesApi());
  assert.equal(comptes.liste[2].cleApi, 'fichier');
  assert.equal(comptes.liste[0].cleApi, undefined, 'les comptes abonnement restent sans cleApi');
  // Une autre valeur que « fichier » : refusée, et jamais recopiée dans le message.
  for (const valeur of ['env', 'secret-perso-1234567890', true, '', null, { fichier: 'x' }]) {
    assert.throws(() => noyau.validerComptes(comptesApi({}, { cleApi: valeur })), (e) => {
      assert.match(e.message, /cleApi n'admet qu'une valeur, "fichier"/);
      if (typeof valeur === 'string' && valeur) assert.ok(!e.message.includes(valeur), e.message);
      return true;
    }, JSON.stringify(valeur));
  }
  // Un compte API garde son propre dossier (jamais ~/.claude, celui de l'abonnement).
  assert.throws(() => noyau.validerComptes({
    defaut: 'second',
    comptes: [{ ...COMPTE_API, dossierConfig: null }, { id: 'second', label: 'Second', dossierConfig: '.claude-second' }],
  }), /exige son propre dossierConfig/);
  // Son id se termine par -api.
  assert.throws(() => noyau.validerComptes(comptesApi({}, { id: 'mon-compte', dossierConfig: '.claude-mon-compte' })), /se termine par -api/);
  // Jamais le compte par défaut : une carte sans compte n'est jamais facturée à l'usage.
  assert.throws(() => noyau.validerComptes(comptesApi({ defaut: 'mon-compte-api' })), /compte par défaut ne peut pas être un compte par clé API/);
  // Toujours une liste fermée de clés.
  assert.throws(() => noyau.validerComptes(comptesApi({}, { cle: 'x' })), /clés attendues/);
  // Le même compte passe par config.json entier.
  assert.doesNotThrow(() => noyau.validerConfig({ ...CONFIG_ESSAI, comptes: comptesApi().comptes }));
});

test('comptes par clé API : une clé en clair (config.json, Paramètres) est refusée sans jamais être recopiée', () => {
  const cas = [
    comptesApi({}, { cleApi: CLE_COLLEE }),
    comptesApi({}, { label: CLE_COLLEE.slice(0, 50) }),
    comptesApi({}, { id: CLE_COLLEE.slice(0, 40) }),
    comptesApi({}, { [CLE_COLLEE]: 'fichier' }),
    comptesApi({}, { cle: { profonde: [CLE_COLLEE.toUpperCase()] } }),
    comptesApi({ defaut: CLE_COLLEE }),
    { ...comptesApi(), [CLE_COLLEE]: 1 },
  ];
  for (const donnees of cas) {
    assert.throws(() => noyau.validerComptes(donnees), (e) => {
      assert.match(e.message, /clé API en clair refusée/);
      sansFuite(e.message, 'validerComptes');
      return true;
    });
  }
  // Par config.json : même refus, message de config.json, sans la clé.
  assert.throws(() => noyau.validerConfig({ ...CONFIG_ESSAI, comptes: comptesApi({}, { cleApi: CLE_COLLEE }).comptes }), (e) => {
    assert.match(e.message, /^config\.json : comptes, compte n° 3 : clé API en clair refusée/);
    assert.ok(e.message.includes(path.join(noyau.dossierDonneesAppli(), 'cles')), 'le message dit où poser la clé');
    sansFuite(e.message, 'validerConfig');
    return true;
  });
  assert.equal(noyau.contientCleEnClair({ a: [CLE_COLLEE] }), true);
  assert.equal(noyau.contientCleEnClair({ a: CLE_ESSAI }), false);
});

test('comptes par clé API : abonnements isolés, aucune clé ni jeton hérités (toutes casses), clé jamais posée par construireEnv', () => {
  const comptes = noyau.validerComptes(comptesApi());
  const [principal, second, api] = comptes.liste;
  const base = Object.freeze({
    PATH: 'C:\\bin',
    ANTHROPIC_API_KEY: 'herite-1', anthropic_api_key: 'herite-2', Anthropic_Api_Key: 'herite-3',
    ANTHROPIC_AUTH_TOKEN: 'herite-4', Anthropic_Auth_Token: 'herite-5',
    CLAUDE_CODE_OAUTH_TOKEN: 'jeton-1', claude_code_oauth_token: 'jeton-2',
    CLAUDE_CONFIG_DIR: 'C:\\autre',
  });
  const jetons = { CLAUDE_CODE_OAUTH_TOKEN: 'jeton-1', claude_code_oauth_token: 'jeton-2' };
  // Abonnements : aucune clé ni jeton d'API, leur jeton d'abonnement éventuel reste.
  assert.deepEqual(noyau.construireEnv(principal, base, MAISON_ESSAI), { PATH: 'C:\\bin', ...jetons });
  assert.deepEqual(noyau.construireEnv(second, base, MAISON_ESSAI), { PATH: 'C:\\bin', ...jetons, CLAUDE_CONFIG_DIR: path.join(MAISON_ESSAI, '.claude-second') });
  // Compte API : ni clé héritée, ni jeton d'abonnement, et pas encore sa clé (seul le relais la pose).
  assert.deepEqual(noyau.construireEnv(api, base, MAISON_ESSAI), { PATH: 'C:\\bin', CLAUDE_CONFIG_DIR: path.join(MAISON_ESSAI, '.claude-mon-compte-api') });
  assert.equal(base.ANTHROPIC_API_KEY, 'herite-1', 'la base n\'est jamais modifiée');
  // Hôtes de console : l'environnement du cockpit sans clé ni jeton d'API, le reste intact.
  assert.deepEqual(noyau.envSansCleApi(base), { PATH: 'C:\\bin', ...jetons, CLAUDE_CONFIG_DIR: 'C:\\autre' });
  // Aperçu : un marqueur à la place de la clé, jamais la clé.
  assert.deepEqual(noyau.deltaEnv(principal, MAISON_ESSAI), {});
  assert.deepEqual(noyau.deltaEnv(api, MAISON_ESSAI), { CLAUDE_CONFIG_DIR: path.join(MAISON_ESSAI, '.claude-mon-compte-api'), ANTHROPIC_API_KEY: noyau.MARQUEUR_CLE_API });
  assert.doesNotMatch(noyau.MARQUEUR_CLE_API, /[A-Za-z0-9_-]{20,}/);
  // Un vrai processus (sans shell) : aucune variable d'authentification ne lui arrive, quelle que soit sa casse.
  const dump = path.join(os.tmpdir(), `kaona-env-api-${process.pid}.js`);
  fs.writeFileSync(dump, 'process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_OAUTH)/i.test(k))))');
  try {
    const vues = (compte) => JSON.parse(spawnSync(process.execPath, [dump], { shell: false, encoding: 'utf8', env: noyau.construireEnv(compte, base, MAISON_ESSAI) }).stdout);
    assert.deepEqual(vues(principal).map((k) => k.toUpperCase()).filter((k) => k.startsWith('ANTHROPIC_')), []);
    assert.deepEqual(vues(api), []);
  } finally {
    fs.unlinkSync(dump);
  }
  // Pas de commande d'autorisation à coller pour un compte API (elle lancerait claude sans sa clé).
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-api-'));
  try {
    const a = noyau.autorisationCarte(dossierDepot('api'), api, { maison });
    assert.equal(a.autorise, false);
    assert.equal(a.commande, undefined);
    assert.ok(noyau.autorisationCarte(dossierDepot('api'), second, { maison }).commande);
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('comptes par clé API : fichier <dossier de données>/cles/<id>.txt, lu en UTF-8 (BOM), UTF-16, CRLF ; erreurs avec le chemin, jamais le contenu', () => {
  const api = noyau.validerComptes(comptesApi()).liste[2];
  const principal = noyau.validerComptes(comptesApi()).liste[0];
  // Le dossier des clés est celui des données de l'application, rien d'autre (aucun repli ailleurs).
  const dossier = path.join(process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'cles');
  assert.equal(noyau.dossierClesApi(), dossier);
  assert.equal(noyau.dossierClesApi(), path.join(noyau.dossierDonneesAppli(), 'cles'));
  assert.equal(noyau.fichierCleApi(api), path.join(dossier, 'mon-compte-api.txt'));
  assert.equal(noyau.dossierClesApi({ plateforme: 'win32', env: { LOCALAPPDATA: 'C:\\L' }, maison: 'C:\\Users\\user' }), 'C:\\L\\KaonaOrchestrator\\cles');
  assert.equal(noyau.fichierCleApi(api, { plateforme: 'win32', env: { LOCALAPPDATA: 'C:\\L' }, maison: 'C:\\Users\\user' }), 'C:\\L\\KaonaOrchestrator\\cles\\mon-compte-api.txt');
  assert.equal(noyau.dossierClesApi({ plateforme: 'win32', env: {}, maison: 'C:\\Users\\user' }), noyau.dossierDonneesAppli({ plateforme: 'win32', env: {}, maison: 'C:\\Users\\user' }) + '\\cles');
  assert.equal(noyau.fichierCleApi(api, { plateforme: 'darwin', env: {}, maison: '/Users/user' }), '/Users/user/Library/Application Support/KaonaOrchestrator/cles/mon-compte-api.txt');
  assert.equal(noyau.dossierClesApi({ plateforme: 'darwin', env: { KAONA_ORCHESTRATOR_DATA_DIR: '/tmp/essai' }, maison: '/Users/user' }), '/tmp/essai/cles');
  assert.throws(() => noyau.fichierCleApi(principal), /pas un compte par clé API/);
  assert.equal(noyau.verifierFichierCleApi(principal), null, 'un compte abonnement n\'a pas de fichier de clé');
  assert.throws(() => noyau.lireCleApi(principal), /pas un compte par clé API/);

  const fichier = noyau.fichierCleApi(api);
  fs.rmSync(dossier, { recursive: true, force: true });
  try {
    // Absent : refus clair avec le chemin attendu.
    for (const f of [() => noyau.verifierFichierCleApi(api), () => noyau.lireCleApi(api)]) {
      assert.throws(f, (e) => {
        assert.match(e.message, /fichier de clé API absent, attendu ici : /);
        assert.ok(e.message.includes(fichier), e.message);
        return true;
      });
    }
    fs.mkdirSync(dossier, { recursive: true });
    const ecrire = (contenu) => fs.writeFileSync(fichier, contenu);
    // Formes admises : la clé seule, blancs et fin de ligne retirés, BOM UTF-8 ou UTF-16 LE.
    for (const contenu of [CLE_ESSAI, `${CLE_ESSAI}\n`, `${CLE_ESSAI}\r\n`, `  ${CLE_ESSAI} \r\n\r\n`, `\uFEFF${CLE_ESSAI}\r\n`,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${CLE_ESSAI}\r\n`, 'utf16le')])]) {
      ecrire(contenu);
      assert.equal(noyau.verifierFichierCleApi(api), fichier);
      assert.equal(noyau.lireCleApi(api), CLE_ESSAI, JSON.stringify(String(contenu).slice(0, 12)));
    }
    // Vide, blancs seuls, « NOM=valeur », deux lignes, espace au milieu : refus avec le chemin, jamais le contenu.
    const refus = (contenu, motif) => {
      ecrire(contenu);
      assert.throws(() => noyau.lireCleApi(api), (e) => {
        assert.match(e.message, motif);
        assert.ok(e.message.includes(fichier), e.message);
        sansFuite(e.message, 'lireCleApi');
        return true;
      }, motif.source);
    };
    refus('', /fichier de clé API vide/);
    refus(' \r\n\t\n', /fichier de clé API vide/);
    refus(`ANTHROPIC_API_KEY=${CLE_ESSAI}`, /contenu inattendu/);
    refus(`${CLE_ESSAI}\n${CLE_ESSAI}`, /contenu inattendu/);
    refus(`${CLE_ESSAI.slice(0, 20)} ${CLE_ESSAI.slice(20)}`, /contenu inattendu/);
    refus('x'.repeat(5000), /trop gros/);
    // Un dossier à la place du fichier : refusé.
    fs.rmSync(fichier);
    fs.mkdirSync(fichier);
    assert.throws(() => noyau.verifierFichierCleApi(api), /doit être un simple fichier/);
  } finally {
    fs.rmSync(dossier, { recursive: true, force: true });
  }
});

test('comptes par clé API : seul relais.js lit la clé ; le serveur vérifie le fichier sans le lire ; aucun hôte n\'hérite d\'une clé', () => {
  // Tous les fichiers de code de l'application (tests exceptés) : lireCleApi n'est appelée que par relais.js.
  const fichiers = [];
  const parcourir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'vendor'].includes(e.name)) continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) parcourir(f);
      else if (/\.(c|m)?js$/.test(e.name) && !/^test.*\.js$/.test(e.name)) fichiers.push(f);
    }
  };
  parcourir(__dirname);
  const appels = {};
  for (const f of fichiers) {
    const n = (fs.readFileSync(f, 'utf8').match(/\blireCleApi\(/g) || []).length;
    if (n) appels[path.relative(__dirname, f)] = n;
  }
  assert.deepEqual(appels, { 'noyau.js': 1, 'relais.js': 1 }, 'noyau.js la définit, relais.js seul l\'appelle');
  assert.match(fs.readFileSync(path.join(__dirname, 'noyau.js'), 'utf8'), /\nfunction lireCleApi\(/);
  // Le relais pose la clé dans l'environnement de claude, après construireEnv, et n'écrit jamais l'environnement.
  const relais = fs.readFileSync(noyau.RELAIS, 'utf8');
  assert.match(relais, /if \(api\) env\[noyau\.VARIABLE_CLE_API\] = noyau\.lireCleApi\(compte\);/);
  assert.ok(relais.indexOf('noyau.lireCleApi(') > relais.indexOf('noyau.construireEnv(compte)'));
  assert.ok(relais.indexOf('noyau.lireCleApi(') < relais.indexOf('spawn(claude'));
  assert.doesNotMatch(relais, /console\.|\$\{env\b|\$\{env\[|JSON\.stringify\(env/);
  // Le serveur vérifie l'existence du fichier (carte, Tout lancer, orchestrateur), ne le lit jamais.
  const serveur = fs.readFileSync(path.join(__dirname, 'serveur.js'), 'utf8');
  assert.equal((serveur.match(/noyau\.verifierFichierCleApi\(/g) || []).length, 3);
  // Hôtes de console : plus aucune copie brute de l'environnement du cockpit.
  for (const nom of ['serveur.js', 'terminaux.js']) {
    const texte = fs.readFileSync(path.join(__dirname, nom), 'utf8');
    assert.doesNotMatch(texte, /env: \{ \.\.\.process\.env \}/, nom);
  }
  assert.equal((serveur.match(/env: noyau\.envSansCleApi\(\)/g) || []).length, 3, 'deux pseudo-terminaux et la console externe');
  assert.match(fs.readFileSync(path.join(__dirname, 'terminaux.js'), 'utf8'), /env: noyau\.envSansCleApi\(commande\.env \|\| process\.env\)/);
  // Paramètres : une case à cocher, jamais un champ où taper la clé.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.match(html, /<input type="checkbox" id="compte-fichier-cle">/);
  assert.doesNotMatch(html, /type="password"/);
});

test('comptes par clé API : zéro fuite (API, aperçu, essai, Tout lancer, orchestrateur, Paramètres, journal), refus clair sans fichier', async () => {
  const fichierConfig = path.join(RACINE_ESSAI, 'config-api', 'config.json');
  fs.mkdirSync(path.dirname(fichierConfig), { recursive: true });
  fs.writeFileSync(fichierConfig, `${JSON.stringify({ ...CONFIG_ESSAI, comptes: [...CONFIG_ESSAI.comptes, COMPTE_API] }, null, 2)}\n`);
  const api = noyau.validerComptes(comptesApi()).liste[2];
  const fichierCle = noyau.fichierCleApi(api);
  fs.rmSync(path.dirname(fichierCle), { recursive: true, force: true });
  const journal = [];
  const s = await demarrer({ essai: true, ouvrirNavigateur: false, journal: (...l) => journal.push(l.join(' ')), fichierConfig });
  const reponses = [];
  const envoyer = async (chemin, corps) => {
    const r = await poster(s, chemin, corps);
    reponses.push(r.texte);
    return r;
  };
  const lire = async (chemin) => {
    const r = await requete(s.port, { chemin, entetes: { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton } });
    reponses.push(r.texte);
    return r;
  };
  const carte = { profil: 'api', prompt: 'Point du jour.', compte: 'mon-compte-api' };
  const cibleOrch = ESTWIN ? 'console' : 'cockpit';
  try {
    // Sans fichier de clé : chaque lancement est refusé avec le chemin attendu, avant tout départ.
    let r = await envoyer(cheminLancer(), carte);
    assert.equal(r.statut, 400, r.texte);
    assert.match(JSON.parse(r.texte).erreur, /compte mon-compte-api : fichier de clé API absent, attendu ici : /);
    assert.ok(JSON.parse(r.texte).erreur.includes(fichierCle));
    r = await envoyer(cheminLancer(true), { cartes: [{ profil: 'docs', prompt: 'a' }, carte] });
    assert.equal(r.statut, 400, r.texte);
    assert.match(JSON.parse(r.texte).erreur, /^carte 2 : compte mon-compte-api : fichier de clé API absent/);
    if (ESTWIN) {
      r = await envoyer('/api/orchestrateur-claude/lancer', { cible: cibleOrch, compte: 'mon-compte-api' });
      assert.equal(r.statut, 400, r.texte);
      assert.match(JSON.parse(r.texte).erreur, /fichier de clé API absent/);
    }
    // L'aperçu, lui, ne lance rien : il montre le marqueur, jamais la clé.
    r = await envoyer('/api/apercu', carte);
    assert.equal(r.statut, 200, r.texte);
    assert.equal(JSON.parse(r.texte).env.ANTHROPIC_API_KEY, noyau.MARQUEUR_CLE_API);

    // Avec le fichier : lancements acceptés (essai : rien ne part), la clé n'apparaît nulle part.
    fs.mkdirSync(path.dirname(fichierCle), { recursive: true });
    fs.writeFileSync(fichierCle, `\uFEFF${CLE_ESSAI}\r\n`);
    r = await envoyer(cheminLancer(), { ...carte, prompt: 'Point du jour, deux.' });
    if (ESTWIN || r.statut === 200) {
      assert.equal(r.statut, 200, r.texte);
      const d = JSON.parse(r.texte);
      assert.equal(d.essai, true);
      assert.equal(d.env.ANTHROPIC_API_KEY, noyau.MARQUEUR_CLE_API);
      assert.equal(d.compte.cleApi.fichier, fichierCle);
    }
    r = await envoyer(cheminLancer(true), { cartes: [{ profil: 'docs', prompt: 'b' }, { ...carte, prompt: 'Point du jour, trois.' }] });
    assert.notEqual(r.statut, 400, r.texte);
    r = await envoyer('/api/orchestrateur-claude/apercu', { compte: 'mon-compte-api' });
    assert.equal(r.statut, 200, r.texte);
    assert.deepEqual(JSON.parse(r.texte).compte.cleApi, { source: 'fichier', fichier: fichierCle });
    assert.equal(JSON.parse(r.texte).env.ANTHROPIC_API_KEY, noyau.MARQUEUR_CLE_API);
    if (ESTWIN) {
      r = await envoyer('/api/orchestrateur-claude/lancer', { cible: cibleOrch, compte: 'mon-compte-api' });
      assert.equal(r.statut, 200, r.texte);
    }
    r = await lire('/api/profils');
    assert.equal(r.statut, 200, r.texte);
    const vue = JSON.parse(r.texte).comptes.find((c) => c.id === 'mon-compte-api');
    assert.deepEqual(vue.cleApi, { source: 'fichier', fichier: fichierCle });
    assert.equal(JSON.parse(r.texte).comptes.find((c) => c.id === 'second').cleApi, undefined);
    for (const chemin of ['/api/contexte', '/api/amorcage', '/api/config']) await lire(chemin);
    for (const texte of reponses) sansFuite(texte, 'réponse du serveur');
    for (const ligne of journal) sansFuite(ligne, 'journal');
    // Le fichier de clé n'a été ni modifié ni effacé par le serveur.
    assert.equal(fs.readFileSync(fichierCle, 'utf8'), `\uFEFF${CLE_ESSAI}\r\n`);
  } finally {
    s.serveur.close();
    fs.rmSync(path.dirname(fichierCle), { recursive: true, force: true });
  }
});

test('comptes par clé API : Paramètres crée un compte « fichier » (nom en -api), montre le chemin, refuse toute clé collée', () => {
  const fichier = path.join(RACINE_ESSAI, 'config-comptes-api', 'config.json');
  const maison = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-maison-cfg-api-'));
  try {
    const p = configModule.creerConfig({ fichier, maison, plateforme: ESTWIN ? 'win32' : process.platform, trouverClaude: () => 'claude' });
    let v = p.enregistrerCompte({ nouveau: true, id: 'mon-compte-api', label: 'Mon compte API', nom: 'mon-compte-api', cleApi: 'fichier' });
    const compte = v.comptes.find((c) => c.id === 'mon-compte-api');
    assert.equal(compte.dossierConfig, '.claude-mon-compte-api');
    assert.equal(compte.connexion, null, 'pas de /login pour un compte API');
    assert.deepEqual(compte.cleApi, { source: 'fichier', fichier: path.join(noyau.dossierDonneesAppli(), 'cles', 'mon-compte-api.txt'), present: false });
    assert.deepEqual(JSON.parse(fs.readFileSync(fichier, 'utf8')).comptes.find((c) => c.id === 'mon-compte-api'),
      { id: 'mon-compte-api', label: 'Mon compte API', dossierConfig: '.claude-mon-compte-api', cleApi: 'fichier' });
    // Renommer garde le mode ; le changer après coup est refusé.
    v = p.enregistrerCompte({ nouveau: false, id: 'mon-compte-api', label: 'API', nom: null });
    assert.equal(JSON.parse(fs.readFileSync(fichier, 'utf8')).comptes.find((c) => c.id === 'mon-compte-api').cleApi, 'fichier');
    assert.throws(() => p.enregistrerCompte({ nouveau: false, id: 'mon-compte-api', label: 'API', nom: null, cleApi: 'fichier' }), /à la création du compte seulement/);
    assert.throws(() => p.enregistrerCompte({ nouveau: true, id: 'autre', label: 'Autre', nom: 'autre', cleApi: 'fichier' }), /se termine par -api/);
    assert.throws(() => p.enregistrerCompte({ nouveau: true, id: 'autre-api', label: 'Autre', nom: 'autre-api', cleApi: 'env' }), /seule la valeur "fichier"/);
    assert.throws(() => p.choisirCompteDefaut({ id: 'mon-compte-api' }), /ne peut pas être le compte par défaut/);
    // Une clé collée dans un champ (ou en nom de champ) : refusée, jamais recopiée, rien d'écrit.
    const avant = fs.readFileSync(fichier, 'utf8');
    for (const donnees of [
      { nouveau: true, id: 'autre-api', label: CLE_COLLEE.slice(0, 50), nom: 'autre-api', cleApi: 'fichier' },
      { nouveau: true, id: CLE_COLLEE, label: 'Autre', nom: CLE_COLLEE },
      { nouveau: false, id: CLE_COLLEE, label: 'Autre', nom: null },
      { nouveau: true, id: 'autre-api', label: 'Autre', nom: 'autre-api', cleApi: CLE_COLLEE },
      { nouveau: true, id: 'autre-api', label: 'Autre', nom: 'autre-api', [CLE_COLLEE]: 'x' },
    ]) {
      assert.throws(() => p.enregistrerCompte(donnees), (e) => {
        assert.match(e.message, /clé API en clair refusée/);
        sansFuite(e.message, 'Paramètres');
        return true;
      });
    }
    assert.equal(fs.readFileSync(fichier, 'utf8'), avant);
    // La page bloque aussi la clé avant tout envoi, et n'envoie que cleApi: 'fichier'.
    const vueJs = fs.readFileSync(path.join(__dirname, 'public', 'parametres-vue.js'), 'utf8');
    assert.match(vueJs, /const CLE_EN_CLAIR = new RegExp\(\['sk', 'ant', ''\]\.join\('-'\), 'i'\);/);
    assert.match(vueJs, /\.\.\.\(api \? \{ cleApi: 'fichier' \} : \{\}\)/);
    assert.ok(vueJs.indexOf('CLE_EN_CLAIR.test(') < vueJs.indexOf("envoyer('/api/config/compte', corps"), 'refus avant l\'envoi');
  } finally {
    fs.rmSync(maison, { recursive: true, force: true });
  }
});

test('raccourcis : règles de validation, conflits et conversion Electron', () => {
  const R = require('./public/raccourcis-regles.js');
  assert.equal(R.normaliser('Ctrl+Maj+K'), 'Ctrl+Maj+K');
  assert.equal(R.normaliser('Maj+Ctrl+K'), null, 'ordre des modificateurs imposé');
  assert.equal(R.valider('Ctrl+Maj+K').ok, true);
  assert.equal(R.valider('K').ok, false, 'une lettre seule est refusée');
  assert.equal(R.valider('F8').ok, true);
  assert.equal(R.valider('Ctrl+Alt+K').ok, false, 'Ctrl+Alt+lettre = AltGr sur AZERTY');
  assert.equal(R.valider('Alt+K', { plateforme: 'darwin' }).ok, false, 'Option+lettre tape un caractère sur Mac');
  assert.equal(R.valider('Alt+K', { plateforme: 'win32' }).ok, true);
  assert.equal(R.valider('Ctrl+C').ok, false);
  assert.equal(R.valider('Alt+F4').ok, false);
  assert.match(R.conflitSuite('Ctrl+Meta+Espace'), /Kaolu Voice/);
  assert.match(R.conflitSuite('ImprÉcran'), /Kaolu Capture/);
  assert.equal(R.conflitSuite('Ctrl+Maj+K'), null);
  assert.equal(R.versElectron('Ctrl+Maj+Espace'), 'Ctrl+Shift+Space');
  assert.equal(R.versElectron('Alt+Meta+K'), 'Alt+Super+K');
  const ev = (o) => ({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, code: '', key: '', ...o });
  assert.equal(R.depuisEvenement(ev({ ctrlKey: true, shiftKey: true, code: 'KeyQ', key: 'a' })).combo, 'Ctrl+Maj+A', 'la lettre suit la disposition');
  assert.equal(R.depuisEvenement(ev({ altKey: true, code: 'Digit1', key: '&' })).combo, 'Alt+1');
  assert.equal(R.depuisEvenement(ev({ ctrlKey: true, code: 'ControlLeft', key: 'Control' })).combo, null, 'modificateur seul : pas de combinaison');
});

test('raccourcis : aucun défaut global, clic droit, section Réglages, pont natif validé', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'raccourcis.js'), 'utf8');
  const coquille = fs.readFileSync(path.join(__dirname, 'electron', 'coquille.js'), 'utf8');
  assert.match(html, /id="parametres-raccourcis"/);
  assert.match(html, /id="raccourci-partout"/);
  assert.match(js, /addEventListener\('contextmenu'/);
  assert.doesNotMatch(js, /partout: true/, 'aucun raccourci global par défaut');
  assert.match(coquille, /regles\.valider\(r\.combo/, 'le processus principal revalide chaque combinaison');
  assert.match(coquille, /e\.sender !== wc/, 'seule la page de la fenêtre peut enregistrer');
  assert.doesNotMatch(js, /innerHTML/);
});

// ---------------------------------------------------------------------------
// (Bêta) Miroir de contexte sanitisé : opt-in (inactif par défaut, sans dossier), dossier vérifié (racine, système,
// dépôt Git, dépôt configuré, lien), liste noire, masquage renforcé, export atomique sans jamais lire le dossier miroir.
const miroirContexte = require('./miroir-contexte');

// Un dossier d'essai hors de tout dépôt (dossier temporaire du système, par son chemin réel : pas de nom court 8.3), et
// des règles « système » vides : sur un autre PC, le dossier temporaire peut être sous %LOCALAPPDATA%.
const dossierEssaiMiroir = (prefixe) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefixe)));
const SYSTEME_ESSAI = Object.freeze({ dedans: [], exacts: [] });
const DEFAUTS_MIROIR = { miroirBetaActif: false, miroirBetaDossier: '', miroirBetaIntervalleSec: 60, miroirBetaPause: false };

test('miroir (Bêta) : inactif par défaut (aucun dossier, aucune minuterie), rien écrit tant que la case ET un dossier valide manquent', async () => {
  assert.deepEqual({ ...miroirContexte.PREFS_DEFAUT }, DEFAUTS_MIROIR);
  const dossier = dossierEssaiMiroir('cockpit-miroir-prefs-');
  const cible = dossierEssaiMiroir('cockpit-miroir-cible-');
  const fichier = path.join(dossier, 'miroir.json');
  const registre = path.join(dossier, 'registre', 'miroir-registre.json');
  let m = null;
  try {
    const p = miroirContexte.creerPreferencesMiroir({ fichier });
    assert.deepEqual(p.lire(), DEFAUTS_MIROIR);
    assert.equal(fs.existsSync(fichier), false, 'rien écrit avant un réglage');
    m = miroirContexte.creerMiroir({
      lirePrefs: () => p.lire(),
      chargerProfils: () => [],
      fichierRegistre: registre,
      optionsValidation: { dossiersSysteme: SYSTEME_ESSAI },
      executerGit: async () => { throw new Error('git ne doit pas tourner'); },
    });
    m.demarrer();
    assert.equal(m.planifie(), false, 'aucune minuterie');
    assert.deepEqual(m.etat(), { actif: false, dossier: '', intervalleSec: 60, pause: false, pret: false, raison: 'miroir désactivé', planifie: false, enCours: false, dernier: null });
    await assert.rejects(m.exporter(), /inactif : miroir désactivé/);
    // Case cochée sans dossier : inactif.
    p.changer({ miroirBetaActif: true });
    m.replanifier();
    assert.equal(m.planifie(), false);
    await assert.rejects(m.exporter(), /inactif : aucun dossier choisi/);
    // Dossier valide sans la case : inactif aussi.
    p.changer({ miroirBetaActif: false, miroirBetaDossier: cible });
    m.replanifier();
    assert.equal(m.planifie(), false);
    await assert.rejects(m.exporter(), /miroir désactivé/);
    assert.deepEqual(fs.readdirSync(cible), [], 'rien écrit dans le dossier miroir');
    assert.equal(fs.existsSync(registre), false, 'aucun registre');
    // Les deux : prêt, une minuterie ; « Pause export » la retire ; arreter() aussi.
    p.changer({ miroirBetaActif: true });
    m.replanifier();
    assert.equal(m.etat().pret, true);
    assert.equal(m.planifie(), true);
    p.changer({ miroirBetaPause: true });
    m.replanifier();
    assert.equal(m.planifie(), false, 'en pause : aucune minuterie');
    p.changer({ miroirBetaPause: false });
    m.replanifier();
    assert.equal(m.planifie(), true);
    m.arreter();
    assert.equal(m.planifie(), false);
    assert.deepEqual(p.lire(), { ...DEFAUTS_MIROIR, miroirBetaActif: true, miroirBetaDossier: cible });
    // Réglages hors règle : refusés, le fichier ne bouge pas.
    const avant = fs.readFileSync(fichier, 'utf8');
    for (const d of [{ miroirBetaIntervalleSec: 10 }, { miroirBetaIntervalleSec: 4000 }, { miroirBetaIntervalleSec: 60.5 }, { miroirBetaActif: 'oui' },
      { miroirBetaPause: 1 }, { miroirBetaDossier: 'a\nb' }, { miroirBetaDossier: 5 }, { autre: 1 }, {}, [], null]) {
      assert.throws(() => p.changer(d), noyau.ErreurLanceur, JSON.stringify(d));
    }
    assert.equal(fs.readFileSync(fichier, 'utf8'), avant);
    // Fichier modifié à la main hors règle : les défauts, donc inactif ; un clic ne le remplace pas.
    for (const mauvais of [JSON.stringify({ miroirBetaActif: true, miroirBetaDossier: cible, miroirBetaIntervalleSec: 5 }), JSON.stringify({ autre: 1 }), '{']) {
      fs.writeFileSync(fichier, mauvais);
      assert.deepEqual(p.lire(), DEFAUTS_MIROIR, mauvais);
      assert.equal(m.etat().pret, false);
      assert.throws(() => p.changer({ miroirBetaActif: false }), /rien n'est enregistré/);
      assert.equal(fs.readFileSync(fichier, 'utf8'), mauvais);
    }
  } finally {
    if (m) m.arreter();
    fs.rmSync(dossier, { recursive: true, force: true });
    fs.rmSync(cible, { recursive: true, force: true });
  }
  // Aucun dossier par défaut écrit en dur (aucune lettre de lecteur) dans le miroir, ses préférences et sa page.
  for (const f of ['miroir-contexte.js', 'serveur.js', 'public/parametres-vue.js', 'public/index.html']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, f), 'utf8'), /\b[D-Z]:[\\/]/i, f);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'miroir-contexte.js'), 'utf8').replace(/^\s*\/\/.*$/gm, ''), /miroirBetaDossier: '[^']/);
});

test('miroir (Bêta) : dossier refusé (racine, système, dépôt Git, dépôt des profils, lien ou jonction, chemin mal formé)', () => {
  const base = dossierEssaiMiroir('cockpit-miroir-refus-');
  const v = (d, o = {}) => miroirContexte.validerDossierMiroir(d, { dossiersSysteme: SYSTEME_ESSAI, ...o });
  try {
    const ok = path.join(base, 'ok');
    fs.mkdirSync(ok);
    assert.equal(v(ok), ok, 'un dossier ordinaire : son chemin réel');
    assert.equal(v(`  ${ok}${path.sep}`), ok, 'espaces du bord et séparateur final retirés');
    // Racine d'un disque.
    assert.throws(() => v(path.parse(base).root), /racine d'un disque/);
    if (process.platform === 'win32') assert.throws(() => v('C:\\'), /racine d'un disque/);
    // Dossiers système : règles par défaut (Windows), règle injectée, le dossier de l'utilisateur lui-même.
    if (process.platform === 'win32') {
      for (const d of [process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles || 'C:\\Program Files', os.homedir()]) {
        assert.throws(() => miroirContexte.validerDossierMiroir(d), /système|mène ailleurs/, d);
      }
    }
    assert.throws(() => v(ok, { dossiersSysteme: { dedans: [base], exacts: [] } }), /dossier système/);
    assert.throws(() => v(ok, { dossiersSysteme: { dedans: [], exacts: [ok] } }), /dossier système/);
    const defauts = miroirContexte.dossiersSystemeParDefaut({ plateforme: 'win32', env: { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local' }, maison: 'C:\\Users\\user' });
    assert.ok(defauts.dedans.includes('C:\\Windows') && defauts.dedans.includes('C:\\Users\\user\\AppData\\Local') && defauts.exacts.includes('C:\\Users\\user'));
    // Un dépôt Git (.git dossier, ou fichier .git d'un worktree) et un sous-dossier de dépôt.
    const depot = path.join(base, 'depot');
    fs.mkdirSync(path.join(depot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(depot, 'sous', 'plus-bas'), { recursive: true });
    assert.throws(() => v(depot), /ce dossier est un dépôt Git/);
    assert.throws(() => v(path.join(depot, 'sous', 'plus-bas')), /est dans un dépôt Git/);
    const wt = path.join(base, 'worktree');
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ailleurs\n');
    assert.throws(() => v(wt), /dépôt Git/);
    // Dans un dépôt configuré (même sans .git), ou au-dessus de l'un d'eux.
    const profil = path.join(base, 'profil');
    fs.mkdirSync(path.join(profil, 'docs'), { recursive: true });
    const profils = [{ id: 'essai', dossier: profil }];
    assert.throws(() => v(path.join(profil, 'docs'), { profils }), /dans le dépôt configuré essai/);
    assert.throws(() => v(profil, { profils }), /dépôt configuré essai/);
    assert.throws(() => v(base, { profils }), /contient le dépôt configuré essai/);
    const voisin = path.join(base, 'profil-voisin');
    fs.mkdirSync(voisin);
    assert.equal(v(voisin, { profils }), voisin, 'un nom qui prolonge celui du dépôt n\'est pas dedans');
    // Un lien ou une jonction qui mène ailleurs, et un dossier sous ce lien.
    const lien = path.join(base, 'lien');
    fs.symlinkSync(ok, lien, 'junction');
    fs.mkdirSync(path.join(ok, 'dedans'));
    assert.throws(() => v(lien), /mène ailleurs/);
    assert.throws(() => v(path.join(lien, 'dedans')), /mène ailleurs/);
    // Chemins mal formés, absents, ou qui ne sont pas un dossier.
    for (const d of ['', '   ', 'relatif', `..${path.sep}x`, `${ok}${path.sep}..${path.sep}ok`, `${ok}\u0000`, '\\\\hote\\partage', '//hote/partage', '%USERPROFILE%\\x',
      `${ok}|x`, `${ok}?`, 'x'.repeat(600), 5, null, undefined, {}]) {
      assert.throws(() => v(d), noyau.ErreurLanceur, JSON.stringify(d));
    }
    assert.throws(() => v(path.join(base, 'absent')), /introuvable/);
    const f = path.join(base, 'fichier.txt');
    fs.writeFileSync(f, 'x');
    assert.throws(() => v(f), /pas un dossier/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('miroir (Bêta) : liste noire absolue (.env*, clés, identifiants, dossiers privés, binaires, hors dépôt), diff filtré', () => {
  for (const f of ['.env', '.env.local', 'config/.env.production', '.ENV', 'cles/prive.key', 'certs/serveur.pem', 'x.p12', 'id_ed25519', '.ssh/config',
    'home/.ssh/known_hosts', 'outils/comptes.json', 'accounts.json', 'secrets.yaml', 'service-account.json', 'docs/audits/rapport.md', 'audit-interne/x.md',
    'private/notes.md', '.aws/config', '.docker/config.json', '.git/config',
    // Un dossier non suivi tel que git status le cite (« ?? secrets/ ») : le dernier segment compte aussi.
    'secrets/', 'docs/audits/', '.ssh/', '.ssh',
    '../voisin/a.js', 'a/../../b.js', 'C:/x.js', 'C:\\x.js', '/etc/passwd', '', 'a\u0000b']) {
    assert.equal(miroirContexte.cheminInterdit(f), true, f);
    assert.equal(miroirContexte.fichierTexteAutorise(f), false, f);
  }
  for (const f of ['image.png', 'app.exe', 'polices/inter.woff2', 'archive.zip', 'sans-extension', 'base.sqlite']) assert.equal(miroirContexte.fichierTexteAutorise(f), false, f);
  for (const f of ['src/app.js', 'README.md', 'docs/STATE.md', 'src/comptes.js', 'Cargo.toml', 'Dockerfile', '.gitignore', 'src-tauri/src/main.rs']) {
    assert.equal(miroirContexte.fichierTexteAutorise(f), true, f);
  }
  // Un diff : les sections hors liste ou binaires disparaissent même si git les rendait ; une ligne secrète est masquée sans
  // perdre son préfixe (le motif .env « NOM=valeur » est testé sans le « + »).
  const diff = [
    'diff --git a/src/app.js b/src/app.js', 'index 1111111..2222222 100644', '--- a/src/app.js', '+++ b/src/app.js', '@@ -1 +1,4 @@', ' const a = 1;',
    `+const jeton = 'ghp_${'b2'.repeat(16)}';`, `+DB_PASSWORD=${'essai'}`, '+const chemin = "/c/Users/user/projet";', '-Cookie: sid=essai',
    'diff --git a/.env b/.env', `+SECRET_ESSAI=${'ne-doit-pas-sortir'}`,
    'diff --git a/logo.png b/logo.png', 'Binary files a/logo.png and b/logo.png differ',
    // Un bloc de clé privée : masqué de BEGIN à END, même sa dernière ligne courte.
    'diff --git a/cles.md b/cles.md', `+${['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ')}`, '+b3BlbnNzaC1rZXk', '+Zm9v', `+${['-----END', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ')}`, '+après la clé',
  ].join('\n');
  const propre = miroirContexte.expurgerDiff(diff, new Set(['src/app.js', 'logo.png', '.env', 'cles.md']));
  assert.match(propre, /^diff --git a\/cles\.md b\/cles\.md\n(\+\(ligne masquée\)\n){4}\+après la clé$/m);
  assert.doesNotMatch(propre, /PRIVATE|b3BlbnNzaC1rZXk|Zm9v/);
  assert.match(propre, /^diff --git a\/src\/app\.js b\/src\/app\.js$/m);
  assert.match(propre, /^ const a = 1;$/m);
  assert.equal((propre.match(/^\+\(ligne masquée\)$/gm) || []).length, 6);
  assert.match(propre, /^-\(ligne masquée\)$/m);
  assert.match(propre, /^\+const chemin = "~\/projet";$/m);
  assert.doesNotMatch(propre, /ghp_|DB_PASSWORD|ne-doit-pas-sortir|SECRET_ESSAI|\.env|logo\.png|Users\/user/);
  // Les dossiers des profils, sous toutes leurs formes, deviennent <id>.
  const depots = miroirContexte.masqueDepots([{ id: 'essai-api', dossier: 'D:\\Depots\\essai-api' }, { id: 'essai-api-x', dossier: 'D:\\Depots\\essai-api-x' }]);
  assert.equal(depots('D:\\Depots\\essai-api\\src et d:/depots/essai-api-x/a et /d/Depots/essai-api et /mnt/d/Depots/essai-api et D:\\\\Depots\\\\essai-api'),
    '<essai-api>\\src et <essai-api-x>/a et <essai-api> et <essai-api> et <essai-api>');
  assert.equal(miroirContexte.objectifDuPrompt('Contexte.\nObjectif : tester le miroir. Puis le reste.\n'), 'tester le miroir. Puis le reste.');
  assert.equal(miroirContexte.objectifDuPrompt('rien'), null);
});

test('miroir (Bêta) : masquage renforcé (chemins Git Bash, WSL, antislashs doublés ; Cookie, passphrase, curl -u, -p), mêmes motifs côté page, sans ReDoS', () => {
  const { O } = vuesPage();
  const chemins = [
    ['/c/Users/user/projet/a.js', '~/projet/a.js'],
    ['cd /mnt/c/Users/user/projet', 'cd ~/projet'],
    ['"C:\\\\Users\\\\user\\\\projet"', '"~\\\\projet"'],
    ['C:\\Users\\user\\projet', '~\\projet'],
    ['C:/Users/user/projet', '~/projet'],
    ['cd /Users/user/Websites', 'cd ~/Websites'],
    ['/home/user/x', '~/x'],
  ];
  for (const [brut, attendu] of chemins) {
    assert.equal(bilanSession.expurger(brut), attendu, brut);
    assert.equal(O.masquerSecrets(brut), attendu, `page : ${brut}`);
  }
  const secrets = ['Cookie: session=essai', 'set-cookie: sid=x; HttpOnly', `passphrase: ${'phrase'}-essai`, `"passphrase": "${'x'}"`,
    `curl -u ${'essai'}:${'motdepasse'} https://example.com/api`, `curl https://example.com --user=${'essai'}:x`, `mysql -u root -p ${'essai'}123`,
    `sshpass -p ${'Essai'}2026x ssh hote`, `7z x a.7z -p${'Essai'}2026x`];
  for (const l of secrets) {
    assert.equal(bilanSession.expurger(l), bilanSession.MASQUE, l);
    assert.equal(O.masquerSecrets(l), '(ligne masquée)', `page : ${l}`);
  }
  const lisibles = ['mkdir -p a/b/c', 'mkdir -p dossier', 'ssh -p 22 hote', 'git add -p', 'git log -p HEAD~3', 'docker run -p 8080:80 image', 'curl https://example.com/doc', 'Tests 12/12, PR #3 ouverte.',
    // Un « users » ou « home » au milieu d'un chemin n'est pas le dossier personnel : rien n'est remplacé.
    'modifié : src/users/model.js', 'GET /api/users/42', 'D:\\depots\\app\\users\\liste.js', 'src/home/page.tsx', 'voir ./users/a.md'];
  for (const l of lisibles) {
    assert.equal(bilanSession.expurger(l), l, l);
    assert.equal(O.masquerSecrets(l), l, `page : ${l}`);
  }
  // ReDoS : des lignes de 300 000 caractères faites pour faire reculer les motifs passent vite, côté serveur et page.
  const pieges = ['curl ' + ' '.repeat(3e5), 'curl -u'.repeat(4e4), ' -p'.repeat(1e5), '-p ' + 'a1'.repeat(15e4), '/Users/'.repeat(4e4),
    'mysql ' + 'x '.repeat(15e4), 'C:' + '\\\\'.repeat(15e4), 'cookie'.repeat(5e4), '-p a1'.repeat(6e4), '/c'.repeat(15e4), 'passphrase'.repeat(3e4)];
  for (const l of pieges) {
    const t0 = process.hrtime.bigint();
    bilanSession.expurger(l, 1e7);
    O.masquerSecrets(l);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${JSON.stringify(l.slice(0, 12))} : ${ms.toFixed(0)} ms`);
  }
});

test('miroir (Bêta) : clés composées, réseau privé, options et en-têtes de secret, chemins personnels encodés, même résultat côté page', () => {
  const { O } = vuesPage();
  const faux = 'valeur-essai';
  // Adresses et noms inventés, assemblés à l'exécution.
  const ip = (b) => ['100', b, '1', '2'].join('.');
  const hote = ['machine', 'exemple', 'ts', 'net'].join('.');
  const secrets = [
    // Noms de clés composés.
    `db_password: ${faux}`, `"dbPassword": "${faux}"`, `access_token: ${faux}`, `AWS_SECRET_ACCESS_KEY: ${faux}`, `smtp_pass: ${faux}`,
    // Réseau privé.
    `ping ${ip('64')}`, `ping ${ip('100')}`, `ping ${ip('127')}`, `ssh ${hote}`, `https://${hote.toUpperCase()}/x`,
    // Options et en-têtes.
    `outil --password ${faux}`, `outil --token ${faux}`, `outil --api-key=${faux}`, `outil -p "${'Valeur'}123"`, `outil -p '${'Valeur'}123'`,
    `Authorization: Basic ${Buffer.from('essai:x').toString('base64')}`, `"Authorization": "Basic ${faux}"`,
  ];
  for (const l of secrets) {
    assert.equal(bilanSession.expurger(l), bilanSession.MASQUE, l);
    assert.equal(O.masquerSecrets(l), '(ligne masquée)', `page : ${l}`);
  }
  const lisibles = [`ping ${ip('63')}`, `ping ${ip('128')}`, 'voir exemple.ts et net.js', 'npm test --pass-with-no-tests', 'un mot de passe oublié', 'mkdir -p "dossier"'];
  for (const l of lisibles) {
    assert.equal(bilanSession.expurger(l), l, l);
    assert.equal(O.masquerSecrets(l), l, `page : ${l}`);
  }
  const chemins = [
    [['C:', 'Users', 'exemple', 'proj'].join('\\'.repeat(4)), ['~', 'proj'].join('\\'.repeat(4))],
    ['projects/C--Users-exemple-proj/a.jsonl', 'projects/~-proj/a.jsonl'],
    ['c--users-exemple', '~'],
  ];
  for (const [brut, attendu] of chemins) {
    assert.equal(bilanSession.expurger(brut), attendu, brut);
    assert.equal(O.masquerSecrets(brut), attendu, `page : ${brut}`);
  }
  const pieges = ['a-'.repeat(15e4), '100.'.repeat(8e4), '--token '.repeat(4e4), 'password'.repeat(4e4), '_pass '.repeat(5e4),
    'token' + ' '.repeat(3e5), 'authorization '.repeat(2e4), 'C--Users-'.repeat(3e4), 'C:' + '\\\\Users'.repeat(3e4), '-p "'.repeat(8e4)];
  for (const l of pieges) {
    const t0 = process.hrtime.bigint();
    bilanSession.expurger(l, 1e7);
    O.masquerSecrets(l);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${JSON.stringify(l.slice(0, 12))} : ${ms.toFixed(0)} ms`);
  }
});

test('miroir (Bêta) : dossier refusé sous les configurations de Claude Code du dossier personnel', () => {
  const base = dossierEssaiMiroir('cockpit-miroir-claude-');
  const v = (d) => miroirContexte.validerDossierMiroir(d, { dossiersSysteme: SYSTEME_ESSAI, maison: base });
  try {
    for (const rel of [['.claude'], ['.claude-second'], ['.claude-second', 'memory'], ['.Claude-Essai', 'sous']]) {
      const d = path.join(base, ...rel);
      fs.mkdirSync(d, { recursive: true });
      assert.throws(() => v(d), /système ou de l'application/, rel.join('/'));
    }
    for (const rel of [['claude-notes'], ['notes', '.claude-x']]) {
      const d = path.join(base, ...rel);
      fs.mkdirSync(d, { recursive: true });
      assert.equal(v(d), d, rel.join('/'));
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('miroir (Bêta) : export atomique de ses seuls fichiers, sans jamais lire le dossier miroir ; reçus, état global et diffs expurgés et plafonnés', async () => {
  const base = dossierEssaiMiroir('cockpit-miroir-export-');
  const cible = path.join(base, 'miroir');
  const depot = path.join(base, 'depot-essai');
  fs.mkdirSync(cible);
  fs.mkdirSync(depot);
  const g = (...a) => {
    const r = spawnSync('git', ['-C', depot, '-c', 'user.name=Essai', '-c', 'user.email=essai@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { windowsHide: true, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  // Lectures, listes et surveillances interdites dans le dossier miroir : espionnées le temps de l'export.
  const lectures = [];
  const sousDossierCible = (p) => {
    const a = path.resolve(p).toLowerCase();
    const c = path.resolve(cible).toLowerCase();
    return a === c || a.startsWith(c + path.sep);
  };
  const dansCible = (p) => (typeof p === 'string' || Buffer.isBuffer(p)) && sousDossierCible(String(p));
  const espions = ['readFileSync', 'readFile', 'readdirSync', 'readdir', 'opendirSync', 'opendir', 'watch', 'watchFile', 'createReadStream', 'existsSync'];
  const originaux = {};
  const poser = () => {
    for (const nom of espions) {
      originaux[nom] = fs[nom];
      fs[nom] = function espion(...args) {
        if (dansCible(args[0])) lectures.push(`${nom} ${args[0]}`);
        return originaux[nom].apply(this, args);
      };
    }
    originaux.openSync = fs.openSync;
    fs.openSync = function espion(p, drapeaux, ...reste) {
      if (dansCible(p) && (drapeaux === undefined || /r/.test(String(drapeaux)))) lectures.push(`openSync ${p}`);
      return originaux.openSync.call(this, p, drapeaux, ...reste);
    };
    originaux.promesseLire = fs.promises.readFile;
    fs.promises.readFile = function espion(p, ...reste) {
      if (dansCible(p)) lectures.push(`promises.readFile ${p}`);
      return originaux.promesseLire.call(this, p, ...reste);
    };
  };
  const retirer = () => {
    for (const nom of Object.keys(originaux)) if (nom !== 'promesseLire') fs[nom] = originaux[nom];
    fs.promises.readFile = originaux.promesseLire;
  };
  let m = null;
  try {
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(depot, 'app.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(depot, 'gros.txt'), 'debut\n');
    fs.writeFileSync(path.join(depot, '.env'), 'A=1\n');
    fs.writeFileSync(path.join(depot, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    g('add', '-A');
    g('commit', '-q', '-m', 'Premier commit');
    fs.writeFileSync(path.join(depot, 'app.js'), `const a = 2;\nconst jeton = 'ghp_${'c3'.repeat(16)}';\nconst chemin = '/c/Users/user/projet';\n`);
    fs.writeFileSync(path.join(depot, 'gros.txt'), Array.from({ length: 20000 }, (_, i) => `ligne ${i} du gros fichier`).join('\n'));
    fs.writeFileSync(path.join(depot, '.env'), `SECRET_ESSAI=${'ne-doit-pas-sortir'}\n`);
    fs.writeFileSync(path.join(depot, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9, 0]));
    fs.writeFileSync(path.join(depot, 'nouveau.md'), 'note\n');
    // Fichiers tiers déjà là, dont un au nom d'un reçu du miroir : jamais écrasés, jamais supprimés.
    fs.mkdirSync(path.join(cible, 'sessions'));
    const tiers = path.join(cible, 'sessions', 'aaaaaaaaaaaaaaaa.md');
    fs.writeFileSync(tiers, 'à moi\n');
    fs.writeFileSync(path.join(cible, 'notes-perso.txt'), 'à moi aussi\n');
    const profils = [{ id: 'essai', label: 'Essai', dossier: depot }];
    const session = (id, champs) => ({ id, profil: 'essai', label: 'Essai', modele: 'opus', effort: 'high', compte: 'principal', worktree: false, debut: Date.UTC(2026, 11, 16, 9), fin: null, code: null, attente: null, depot: null, ...champs });
    const vues = [
      session('aaaaaaaaaaaaaaaa', { titre: 'Chantier actif', statut: 'en-cours', etapeNom: 'Analyse' }),
      session('bbbbbbbbbbbbbbbb', { titre: 'Chantier en attente', statut: 'attente', attente: { type: 'question', texte: 'Je supprime note.txt ?' }, depot: { branche: 'main', pr: 3 } }),
      session('cccccccccccccccc', { titre: 'Chantier en erreur', statut: 'erreur', fin: Date.UTC(2026, 11, 16, 10), code: 1 }),
    ];
    const tampons = {
      bbbbbbbbbbbbbbbb: `\x1b[32mÉtape 1\x1b[0m\r\nAuthorization: Bearer ${'abcdefgh'}123\r\ncd /c/Users/user/x\r\n${'ligne de bruit\r\n'.repeat(500)}Fin propre.\r\n`,
    };
    const prefs = { miroirBetaActif: true, miroirBetaDossier: cible, miroirBetaIntervalleSec: 60, miroirBetaPause: true };
    const registre = path.join(base, 'donnees', 'miroir-registre.json');
    m = miroirContexte.creerMiroir({
      lirePrefs: () => prefs,
      chargerProfils: () => profils,
      sessions: () => vues,
      tampon: (id) => { if (!tampons[id]) throw new Error('terminal inconnu'); return tampons[id]; },
      sessionsActives: () => [],
      objectifDe: (id) => (id === 'bbbbbbbbbbbbbbbb' ? 'Tester le miroir de contexte' : null),
      lireEtat: () => ETAT_PIEGE,
      fichierRegistre: registre,
      optionsValidation: { dossiersSysteme: SYSTEME_ESSAI },
    });
    m.demarrer();
    assert.equal(m.planifie(), false, 'en pause : aucune minuterie, « Exporter maintenant » seulement');
    poser();
    let r1;
    try {
      r1 = await m.exporter();
    } finally {
      retirer();
    }
    assert.deepEqual(lectures, [], 'aucune lecture, liste ni surveillance du dossier miroir');
    assert.deepEqual([...r1.fichiers].sort(), ['.kaona-miroir.json', 'diffs/essai.diff', 'etat-global.md', 'sessions/bbbbbbbbbbbbbbbb.md', 'sessions/cccccccccccccccc.md']);
    assert.deepEqual(r1.ignores, [{ fichier: 'sessions/aaaaaaaaaaaaaaaa.md', raison: 'fichier tiers déjà présent : jamais écrasé' }]);
    assert.equal(r1.erreur, null);
    assert.equal(fs.readFileSync(tiers, 'utf8'), 'à moi\n');
    assert.equal(fs.readFileSync(path.join(cible, 'notes-perso.txt'), 'utf8'), 'à moi aussi\n');
    const tout = fs.readdirSync(cible, { recursive: true }).map((f) => f.split(path.sep).join('/')).sort();
    assert.deepEqual(tout, ['.kaona-miroir.json', 'diffs', 'diffs/essai.diff', 'etat-global.md', 'notes-perso.txt', 'sessions', 'sessions/aaaaaaaaaaaaaaaa.md', 'sessions/bbbbbbbbbbbbbbbb.md', 'sessions/cccccccccccccccc.md'], 'aucun temporaire laissé');
    // Le registre (ce que le miroir a écrit) vit hors du dossier miroir, sans le fichier tiers.
    const reg = JSON.parse(fs.readFileSync(registre, 'utf8'));
    const entree = Object.values(reg.dossiers)[0];
    assert.ok(entree.fichiers.includes('etat-global.md') && !entree.fichiers.includes('sessions/aaaaaaaaaaaaaaaa.md'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(cible, '.kaona-miroir.json'), 'utf8')).sensUnique, true);
    const lire = (rel) => fs.readFileSync(path.join(cible, ...rel.split('/')), 'utf8');
    // État global : sessions par groupe, dépôts (branche, statut court, commits, modification hors cockpit), document filtré.
    const etat = lire('etat-global.md');
    assert.match(etat, /## Sessions en attente de réponse \(1\)\n\n- Chantier en attente \(bbbbbbbbbbbbbbbb\) : statut attente · profil essai · opus\/high · branche main · PR #3/);
    assert.match(etat, /## Sessions actives \(1\)\n\n- Chantier actif \(aaaaaaaaaaaaaaaa\)/);
    assert.match(etat, /## Sessions terminées \(1\)\n\n- Chantier en erreur \(cccccccccccccccc\)/);
    assert.match(etat, /Modifications hors session du cockpit \(autre agent ou édition à la main\) : essai\./);
    assert.match(etat, /- Branche : main/);
    assert.match(etat, /^ M app\.js$/m);
    assert.match(etat, /^\?\? nouveau\.md$/m);
    assert.match(etat, /\(1 fichier sur la liste noire, non cité\)/);
    assert.match(etat, /^- [0-9a-f]{7,12} \d{4}-\d\d-\d\d Premier commit$/m);
    assert.match(etat, /## Extrait filtré du document de coordination\n\n# Tableau d'état/);
    assert.doesNotMatch(etat, /\.env|audit|jeton|transcri|anodine|9f86d081|192\.168/i);
    assert.ok(Buffer.byteLength(etat) <= miroirContexte.ETAT_GLOBAL_MAX);
    // Reçu structuré : objectif, statut, fichiers modifiés, blocage, fin de sortie filtrée (sans couleurs, ni secret, ni chemin).
    const recu = lire('sessions/bbbbbbbbbbbbbbbb.md');
    assert.match(recu, /^# Session Chantier en attente\n/);
    assert.match(recu, /## Objectif\n\nTester le miroir de contexte\n/);
    assert.match(recu, /- Statut : en attente de réponse \(attente\)/);
    assert.match(recu, /## Fichiers modifiés\n\n```\n M app\.js\n/);
    assert.match(recu, /## Dernier blocage ou erreur\n\nattend une réponse : Je supprime note\.txt \?/);
    assert.match(recu, /Fin propre\.\n```/);
    assert.doesNotMatch(recu, /\x1b|Bearer|abcdefgh123|Users\/user|\.env|Étape 1/);
    assert.ok((recu.match(/ligne de bruit/g) || []).length <= 40, 'fin de sortie : 40 lignes au plus');
    assert.ok(Buffer.byteLength(recu) <= miroirContexte.SESSION_MAX);
    assert.match(lire('sessions/cccccccccccccccc.md'), /## Dernier blocage ou erreur\n\nfin en erreur \(code 1\)/);
    // Diff : fichiers texte autorisés seulement, lignes secrètes masquées, plafonné.
    const diff = lire('diffs/essai.diff');
    assert.match(diff, /^# 2 fichiers texte cités, 2 écartés \(liste noire, binaire ou plafond\)$/m);
    assert.match(diff, /^diff --git a\/app\.js b\/app\.js$/m);
    assert.match(diff, /^\+const a = 2;$/m);
    assert.match(diff, /^\+\(ligne masquée\)$/m);
    assert.match(diff, /^\+const chemin = '~\/projet';$/m);
    assert.doesNotMatch(diff, /ghp_|ne-doit-pas-sortir|SECRET_ESSAI|logo\.png|\.env|Users\/user/);
    assert.ok(Buffer.byteLength(diff) <= miroirContexte.DIFF_MAX, `${Buffer.byteLength(diff)} octets`);
    assert.match(diff, /\(… coupé : plafond du miroir\)\n$/);
    // Deuxième export : ses fichiers sont réécrits (connus du registre), le fichier tiers reste intact.
    vues[1].attente = { type: 'fini', texte: 'fini' };
    poser();
    let r2;
    try {
      r2 = await m.exporter();
    } finally {
      retirer();
    }
    assert.deepEqual(lectures, []);
    assert.ok(r2.fichiers.includes('etat-global.md') && r2.fichiers.includes('.kaona-miroir.json'));
    assert.match(lire('etat-global.md'), /## Sessions en attente de réponse \(0\)/);
    assert.equal(fs.readFileSync(tiers, 'utf8'), 'à moi\n');
    assert.equal(m.etat().dernier.fichiers.length, r2.fichiers.length);
    // Un dossier déjà marqué par un autre outil : tout est refusé, rien n'est écrit.
    const autre = path.join(base, 'autre');
    fs.mkdirSync(autre);
    fs.writeFileSync(path.join(autre, '.kaona-miroir.json'), 'tiers');
    prefs.miroirBetaDossier = autre;
    await assert.rejects(m.exporter(), /\.kaona-miroir\.json : fichier tiers déjà présent/);
    assert.deepEqual(fs.readdirSync(autre), ['.kaona-miroir.json']);
    assert.equal(fs.readFileSync(path.join(autre, '.kaona-miroir.json'), 'utf8'), 'tiers');
    assert.match(m.etat().dernier.erreur, /fichier tiers/);
    // Un sous-dossier remplacé par une jonction : rien n'est écrit au travers.
    const ailleurs = path.join(base, 'ailleurs');
    fs.mkdirSync(ailleurs);
    fs.rmSync(path.join(cible, 'diffs'), { recursive: true });
    fs.symlinkSync(ailleurs, path.join(cible, 'diffs'), 'junction');
    prefs.miroirBetaDossier = cible;
    await assert.rejects(m.exporter(), /diffs : pas un vrai dossier/);
    assert.deepEqual(fs.readdirSync(ailleurs), []);
  } finally {
    if (m) m.arreter();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('miroir (Bêta) : routes du serveur (inactif par défaut, dossier vérifié avant d\'être gardé, Exporter maintenant), Paramètres en FR et EN', async () => {
  const base = dossierEssaiMiroir('cockpit-miroir-routes-');
  const depotGit = path.join(base, 'depot-git');
  fs.mkdirSync(path.join(depotGit, '.git'), { recursive: true });
  // Réglages et registre : à côté du config.json d'essai, qui ne doit pas changer.
  const dossierDonnees = process.env.KAONA_ORCHESTRATOR_DATA_DIR;
  const configAvant = fs.readFileSync(path.join(dossierDonnees, 'config.json'), 'utf8');
  const s = await demarrer({
    essai: true, ouvrirNavigateur: false, journal: () => {},
    optionsMiroir: { fichierRegistre: path.join(base, 'registre.json'), optionsValidation: { dossiersSysteme: SYSTEME_ESSAI }, executerGit: async () => null },
  });
  try {
    const entetes = { Host: `127.0.0.1:${s.port}`, 'X-Lanceur-Jeton': s.jeton };
    const etat = async () => JSON.parse((await requete(s.port, { chemin: '/api/miroir', entetes })).texte);
    let e = await etat();
    assert.deepEqual({ actif: e.actif, dossier: e.dossier, intervalleSec: e.intervalleSec, pause: e.pause, pret: e.pret, planifie: e.planifie, dernier: e.dernier },
      { actif: false, dossier: '', intervalleSec: 60, pause: false, pret: false, planifie: false, dernier: null });
    let r = await poster(s, '/api/miroir/exporter', {});
    assert.equal(r.statut, 409);
    assert.match(JSON.parse(r.texte).erreur, /inactif/);
    r = await poster(s, '/api/miroir/exporter', { force: true });
    assert.equal(r.statut, 400);
    // Dossiers refusés : rien n'est gardé.
    for (const [dossier, motif] of [[path.parse(base).root, /racine/], [depotGit, /dépôt/], [path.join(base, 'absent'), /introuvable/]]) {
      r = await poster(s, '/api/preferences/miroir', { miroirBetaDossier: dossier });
      assert.equal(r.statut, 400, dossier);
      assert.match(JSON.parse(r.texte).erreur, motif);
    }
    r = await poster(s, '/api/preferences/miroir', { miroirBetaDossier: base, inconnu: 1 });
    assert.equal(r.statut, 400);
    assert.equal((await etat()).dossier, '');
    // Un dossier valide : gardé, mais rien ne tourne avant la case.
    const cible = path.join(base, 'miroir');
    fs.mkdirSync(cible);
    r = await poster(s, '/api/preferences/miroir', { miroirBetaDossier: cible, miroirBetaIntervalleSec: 120 });
    assert.equal(r.statut, 200, r.texte);
    e = JSON.parse(r.texte);
    assert.equal(e.dossier, cible);
    assert.equal(e.pret, false);
    assert.equal(e.planifie, false);
    assert.deepEqual(fs.readdirSync(cible), []);
    r = await poster(s, '/api/preferences/miroir', { miroirBetaActif: true });
    e = JSON.parse(r.texte);
    assert.equal(e.pret, true);
    assert.equal(e.planifie, true);
    r = await poster(s, '/api/preferences/miroir', { miroirBetaPause: true });
    assert.equal(JSON.parse(r.texte).planifie, false);
    r = await poster(s, '/api/miroir/exporter', {});
    assert.equal(r.statut, 200, r.texte);
    e = JSON.parse(r.texte);
    assert.ok(e.dernier.fichiers.includes('etat-global.md') && e.dernier.fichiers.includes('.kaona-miroir.json'));
    assert.equal(typeof e.dernier.quand, 'number');
    // Le dossier retiré ("") : inactif de nouveau.
    r = await poster(s, '/api/preferences/miroir', { miroirBetaDossier: '' });
    assert.equal(JSON.parse(r.texte).pret, false);
  } finally {
    s.miroir.arreter();
    s.serveur.close();
    fs.rmSync(base, { recursive: true, force: true });
    assert.equal(fs.readFileSync(path.join(dossierDonnees, 'config.json'), 'utf8'), configAvant, 'config.json inchangé');
    fs.rmSync(path.join(dossierDonnees, 'miroir.json'), { force: true });
  }
  // Paramètres : une section Bêta, case décochée et aucun dossier par défaut ; Exporter maintenant, Pause export, indicateur.
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const section = (html.match(/<section class="parametres-section" id="parametres-miroir">[\s\S]*?<\/section>/) || [''])[0];
  assert.ok(section, 'section du miroir dans Paramètres');
  assert.match(section, /<input type="checkbox" id="miroir-actif">/);
  assert.match(section, /<input type="checkbox" id="miroir-pause">/);
  assert.doesNotMatch(section, /\bchecked\b|id="miroir-dossier"[^>]*\bvalue=/, 'ni case cochée, ni dossier par défaut');
  for (const id of ['miroir-dossier', 'miroir-intervalle', 'miroir-enregistrer', 'miroir-exporter', 'miroir-etat', 'miroir-fichiers']) assert.match(section, new RegExp(`id="${id}"`), id);
  const app = fs.readFileSync(path.join(__dirname, 'public', 'parametres-vue.js'), 'utf8');
  assert.match(app, /KaonaApi\('\/api\/miroir\/exporter', \{\}\)/);
  assert.match(app, /KaonaApi\('\/api\/preferences\/miroir', corps\)/);
  assert.match(app, /\$\('miroir-etat'\)\.textContent = etat;/, 'texte de l\'indicateur par textContent');
  const { L } = chargerLangue('en');
  const EN = L.dictionnaire();
  for (const [fr, en] of [['Exporter maintenant', 'Export now'], ['Pause export', 'Pause export'], ['Bêta', 'Beta'], ['Miroir de contexte sanitisé', 'Sanitised context mirror'],
    ['Dernier instantané : {heure}, {n} {n|fichier écrit|fichiers écrits}.', 'Last snapshot: {heure}, {n} {n|file written|files written}.']]) {
    assert.equal(EN[fr], en, fr);
  }
});

test('miroir (Bêta) : registre plafonné sans jamais oublier le marqueur, diff périmé remplacé quand le dépôt redevient propre', async () => {
  const base = dossierEssaiMiroir('cockpit-miroir-registre-');
  const cible = path.join(base, 'miroir');
  const depot = path.join(base, 'depot');
  fs.mkdirSync(cible);
  fs.mkdirSync(path.join(depot, '.git'), { recursive: true });
  // Un faux git : le dépôt d'essai a une modification, puis plus aucune.
  const etatGit = { statut: ' M a.js\0', num: '1\t0\ta.js\0' };
  const executerGit = async (dossier, args) => {
    if (args[0] === 'status') return etatGit.statut;
    if (args[0] === 'log') return '';
    if (args.includes('--numstat')) return etatGit.num;
    return 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n+const b = 2;\n';
  };
  const session = (c) => ({ id: c.repeat(16), profil: 'essai', label: 'Essai', titre: `Chantier ${c}`, modele: 'opus', effort: 'high', compte: 'principal', worktree: false, statut: 'en-cours', debut: 1, fin: null, code: null, attente: null, depot: null });
  let vues = ['1', '2', '3'].map(session);
  const registre = path.join(base, 'registre.json');
  const lireDiff = () => fs.readFileSync(path.join(cible, 'diffs', 'essai.diff'), 'utf8');
  const connus = () => Object.values(JSON.parse(fs.readFileSync(registre, 'utf8')).dossiers)[0].fichiers;
  const m = miroirContexte.creerMiroir({
    lirePrefs: () => ({ ...DEFAUTS_MIROIR, miroirBetaActif: true, miroirBetaDossier: cible, miroirBetaPause: true }),
    chargerProfils: () => [{ id: 'essai', label: 'Essai', dossier: depot }],
    sessions: () => vues,
    executerGit,
    fichierRegistre: registre,
    optionsValidation: { dossiersSysteme: SYSTEME_ESSAI },
    recusMax: 2,
  });
  try {
    const r1 = await m.exporter();
    assert.ok(r1.fichiers.includes('diffs/essai.diff'));
    assert.match(lireDiff(), /^\+const b = 2;$/m);
    assert.deepEqual(connus().filter((f) => f.startsWith('sessions/')), ['sessions/2222222222222222.md', 'sessions/3333333333333333.md'], 'les reçus les plus récents');
    assert.ok(['.kaona-miroir.json', 'etat-global.md', 'diffs/essai.diff'].every((f) => connus().includes(f)), 'les fichiers fixes restent connus');
    // D'autres sessions et un dépôt redevenu propre : le marqueur reste connu (l'export passe), le diff devient une note.
    vues = ['4', '5', '6'].map(session);
    etatGit.statut = '';
    etatGit.num = '';
    const r2 = await m.exporter();
    assert.equal(r2.erreur, null);
    assert.ok(r2.fichiers.includes('.kaona-miroir.json') && r2.fichiers.includes('diffs/essai.diff'));
    assert.match(lireDiff(), /^# Diff de <essai> : aucune modification de texte citée au \d{4}-/);
    assert.doesNotMatch(lireDiff(), /const b = 2/);
    assert.deepEqual(connus().filter((f) => f.startsWith('sessions/')), ['sessions/5555555555555555.md', 'sessions/6666666666666666.md']);
    // Registre perdu : le marqueur du dossier devient inconnu, l'export est refusé et dit comment s'en sortir.
    fs.rmSync(registre);
    await assert.rejects(m.exporter(), /registre du cockpit perdu : choisis un autre dossier, ou retire ce fichier/);
  } finally {
    m.arreter();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('miroir (Bêta) : clés sensibles aux guillemets échappés (JSON imbriqué), serveur et page, sans ReDoS', () => {
  const { O } = vuesPage();
  const cles = ['password', 'api_key', 'access_token', 'client_secret', 'db_password', 'accessToken', 'passphrase', 'authorization', 'cookie'];
  for (const cle of cles) {
    // Une, deux et trois couches de JSON : \"password\": \"x\", puis davantage d'antislashs.
    let ligne = JSON.stringify({ [cle]: 'x' });
    for (let couche = 0; couche < 3; couche++) {
      ligne = JSON.stringify(ligne);
      assert.equal(bilanSession.expurger(ligne), bilanSession.MASQUE, ligne);
      assert.equal(O.masquerSecrets(ligne), '(ligne masquée)', `page : ${ligne}`);
    }
  }
  assert.equal(bilanSession.expurger('{\\"password\\": \\"x\\"}'), bilanSession.MASQUE);
  assert.equal(bilanSession.expurger('{\\"api_key\\":\\"x\\"}'), bilanSession.MASQUE);
  for (const l of [JSON.stringify(JSON.stringify({ user: 'x', count: 3 })), 'le mot \\"password\\" seul', '{\\"cookies_acceptes\\" \\"non\\"}']) {
    assert.equal(bilanSession.expurger(l), l, l);
    assert.equal(O.masquerSecrets(l), l, `page : ${l}`);
  }
  // Dans un diff du miroir, préfixe gardé ; une ligne coupée avant la fin d'un secret est masquée en entier.
  const coupee = `+${'a '.repeat(480)}https://${'u'}:${'motdepasse'.repeat(12)}@example.com/x`;
  const diff = ['diff --git a/a.js b/a.js', '+const corps = "{\\"password\\": \\"x\\"}";', coupee].join('\n');
  assert.equal(miroirContexte.expurgerDiff(diff, new Set(['a.js'])), ['diff --git a/a.js b/a.js', '+(ligne masquée)', '+(ligne masquée)'].join('\n'));
  const pieges = ['password' + '\\'.repeat(1e5), 'password\\\\'.repeat(12e3), ('token' + '\\'.repeat(8) + ' '.repeat(80)).repeat(1100),
    'cookie\\"'.repeat(12e3), 'authorization' + '\\'.repeat(1e5), 'api_key\\\\\\"'.repeat(8e3), 'secret' + ' '.repeat(1e5), 'Bearer' + ' '.repeat(1e5)];
  for (const l of pieges) {
    const t0 = process.hrtime.bigint();
    bilanSession.expurger(l, 1e7);
    O.masquerSecrets(l);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `${JSON.stringify(l.slice(0, 16))} : ${ms.toFixed(0)} ms`);
  }
});
