'use strict';
// Tests de l'accès mobile (acces-mobile.js, qr.js, et son branchement dans serveur.js) : `node --test test-mobile.js`.
// Hermétiques comme test.js : le dossier de données est un dossier temporaire posé AVANT de charger noyau.js, les dépôts
// d'essai sont de vrais dossiers Git vides, le cockpit tourne en mode essai (rien n'est lancé pour de vrai).
// - Le serveur mobile écoute, dans ces tests, sur 127.0.0.1 (adresse d'essai injectée, jamais possible depuis une requête
//   ni depuis config.json), en HTTPS avec un certificat d'essai fabriqué en mémoire (fixtures/certificat-essai.js) pour
//   un nom *.ts.net d'exemple, avec une interface et un état Tailscale simulés (plateforme « win32 » pour les noms
//   d'interface, sur tous les systèmes). Un test à part se branche sur la vraie adresse Tailscale du poste (confirmée
//   par `tailscale status`, jamais `tailscale cert`), et se saute en le disant si Tailscale n'est pas là.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const RACINE_ESSAI = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaona-orch-mobile-')));
process.on('exit', () => fs.rmSync(RACINE_ESSAI, { recursive: true, force: true }));
process.env.KAONA_ORCHESTRATOR_DATA_DIR = path.join(RACINE_ESSAI, 'donnees');
const DOSSIER_DEPOTS = path.join(RACINE_ESSAI, 'depots');
for (const id of ['api', 'site']) {
  const d = path.join(DOSSIER_DEPOTS, id);
  fs.mkdirSync(d, { recursive: true });
  const r = spawnSync('git', ['init', '-q', d], { windowsHide: true });
  if (r.status !== 0) fs.mkdirSync(path.join(d, '.git'), { recursive: true });
}
const FICHIER_CONFIG = path.join(process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'config.json');
fs.mkdirSync(process.env.KAONA_ORCHESTRATOR_DATA_DIR, { recursive: true });
fs.writeFileSync(FICHIER_CONFIG, `${JSON.stringify({
  version: 1,
  langue: 'fr',
  depots: ['api', 'site'].map((id) => ({ id, label: id, dossier: path.join(DOSSIER_DEPOTS, id), worktree: false, modele: 'sonnet', effort: 'medium' })),
  comptes: [{ id: 'principal', label: 'Principal', dossierConfig: null }],
  compteDefaut: 'principal',
}, null, 2)}\n`);

const noyau = require('./noyau');
const serveurCockpit = require('./serveur');
const mobile = require('./acces-mobile');
const qr = require('./qr');
const { MASQUE } = require('./bilan-session');
const { certificatEssai, certificatDuNom, requeteHttps, NOM_ESSAI } = require('./fixtures/certificat-essai');
assert.equal(noyau.DOSSIER_DONNEES, process.env.KAONA_ORCHESTRATOR_DATA_DIR, 'dossier de données d\'essai');

// Interfaces simulées : la boucle locale, un réseau local, et (selon le cas) une interface Tailscale.
const LOOPBACK = { family: 'IPv4', address: '127.0.0.1', internal: true };
const LAN = { family: 'IPv4', address: '192.168.1.20', internal: false };
const TS = { family: 'IPv4', address: '100.101.102.103', internal: false };
const ipv4 = (address) => ({ family: 'IPv4', address, internal: false });
const SANS_TAILSCALE = () => ({ lo: [LOOPBACK], Ethernet: [LAN] });
const AVEC_TAILSCALE = () => ({ lo: [LOOPBACK], Ethernet: [LAN], Tailscale: [TS, { family: 'IPv6', address: 'fd7a:115c:a1e0::1', internal: false }] });
const boucleAutorisee = (ip) => ip === '127.0.0.1';
const CERT = certificatDuNom();
// Ce que Tailscale dirait de ce poste, et le certificat de « tailscale cert », simulés.
const ETAT_TS = async () => ({ ips: [TS.address], nom: NOM_ESSAI });
const INJECTIONS = { plateforme: 'win32', etatTailscale: ETAT_TS, certificat: async () => CERT, nomNoeud: async () => 'telephone-essai' };

const entetes = (type) => ({ 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Security-Policy': serveurCockpit.csp(), 'X-Content-Type-Options': 'nosniff' });

const requete = requeteHttps;

// Une poignée de main WebSocket (en TLS) : la réponse HTTP renvoyée à la place d'un 101.
function upgrade(port, h) {
  return new Promise((ok, ko) => {
    const req = https.request({
      host: '127.0.0.1', port, path: '/ws/terminaux', agent: false, servername: NOM_ESSAI, ca: CERT.cert,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Protocol': 'kaona-terminaux', ...h },
    });
    req.on('response', (res) => { res.resume(); ok(res.statusCode); });
    req.on('upgrade', (res, socket) => { socket.destroy(); ok(101); });
    req.on('error', ko);
    req.end();
  });
}

// Faux cockpit : des sessions avec des secrets dans leurs textes, et le relevé de ce que le téléphone a demandé.
function fausseActions() {
  const appels = [];
  const ESC = '\x1b';
  const sessions = [{
    id: 'a'.repeat(16), profil: 'api', label: 'api', titre: 'Audit du jeton', statut: 'attente', etape: 1, etapeNom: 'Code',
    action: 'Bash(export API_KEY=sk-abcdefghijklmnop)', attente: { type: 'choix', texte: 'Do you want to proceed?', options: [{ n: '1', texte: 'Yes' }, { n: '2', texte: 'No' }], surlignee: 'Yes' },
    fond: null, bilan: null, resume: 'Mot de passe : hunter2\nTests 12/12.', pr: 3, depot: { branche: 'feat/x', pr: 3, ci: 'aucune', dossier: 'C:\\secret' },
    modele: 'opus', effort: 'high', debut: 1000, fin: null, code: null,
    dossier: 'C:\\Users\\quelquun\\depot', pid: 4242, compte: 'principal', tache: 'tache-x.json', sessionId: '0f0f0f0f-0000-4000-8000-000000000000', worktreeNom: 'lanceur-api', cols: 120, rows: 32,
  }, {
    id: 'c'.repeat(16), profil: 'site', label: 'site', titre: 'Sans menu', statut: 'en-cours', etape: 1, etapeNom: 'Code', action: null, attente: null,
    fond: null, bilan: null, resume: null, pr: null, depot: null, modele: 'sonnet', effort: 'medium', debut: 2000, fin: null, code: null,
  }];
  const tampon = `${ESC}[2J${ESC}[1;1HBonjour${ESC}[0m\r\nghp_${ESC}[1m${'b2'.repeat(16)}${ESC}[0m\r\nligne propre\r\nligne propre\r\nAuthorization: Bearer abcdefgh123\r\n-----BEGIN RSA PRIVATE KEY-----\r\nMIIEow\r\n-----END RSA PRIVATE KEY-----\r\nfin\r\n`;
  return {
    appels,
    actions: {
      langue: () => 'fr',
      theme: () => 'sombre',
      sessions: () => sessions,
      tampon: (id) => {
        if (id !== sessions[0].id) throw new noyau.ErreurLanceur('session inconnue', 404);
        return tampon;
      },
      repondre: async (id, texte, options) => { appels.push(['repondre', id, texte, options]); return true; },
      fermer: async (id) => { appels.push(['fermer', id]); return {}; },
      extraire: (texte) => noyau.extraireLot(texte, noyau.lireConfig().depots, noyau.chargerComptes(), noyau.modelesDisponibles(noyau.lireConfig())),
      lancer: async (d) => { appels.push(['lancer', d]); return { titre: 't', profil: d.profil, session: null, essai: true }; },
    },
  };
}

// Un accès mobile d'essai démarré (HTTPS, 127.0.0.1). `droits` : ceux de config.json au démarrage (lecture seule par
// défaut). L'appelant peut être simulé par l'en-tête X-Essai-Appelant (option d'essai `appelant`, jamais en production).
async function demarrerMobile(options = {}, { droits = { repondre: true, lancer: true } } = {}) {
  let maintenant = Date.parse('2026-12-09T12:00:00Z');
  const journal = [];
  const { actions, appels } = fausseActions();
  const m = mobile.creerAccesMobile({
    config: () => ({ actif: true, port: 47821, ...droits }),
    actions,
    entetes,
    journal: (l) => journal.push(l),
    ...INJECTIONS,
    interfaces: AVEC_TAILSCALE,
    hoteEcoute: '127.0.0.1',
    portEcoute: 0,
    pairAutorise: (ip) => ip === '127.0.0.1' || mobile.estCgnat(ip),
    appelant: (req) => req.headers['x-essai-appelant'] || mobile.normaliserIp(req.socket.remoteAddress),
    horloge: () => maintenant,
    ...options,
  });
  await m.demarrer();
  const e = m.ecoute();
  const port = e.port;
  const H = { Host: e.hote, 'X-Kaona-Mobile': '1' };
  const P = { ...H, Origin: e.origine, 'Content-Type': 'application/json' };
  // Appaire un appareil ; renvoie l'en-tête Cookie à présenter ensuite.
  async function appairer(propose, plus = {}) {
    const code = propose || m.emettreAppairage().lien.split('#a=')[1];
    const r = await requete(port, { methode: 'POST', chemin: '/m/api/appairer', entetes: { ...P, ...plus }, corps: { code } });
    assert.equal(r.statut, 200, r.texte);
    return r.entetes['set-cookie'][0].split(';')[0];
  }
  return { m, port, e, H, P, journal, appels, appairer, avancer: (ms) => { maintenant += ms; }, maintenant: () => maintenant };
}

// ---------------------------------------------------------------------------
// Adresses et détection de Tailscale

test('mobile : 100.64.0.0/10 seulement (CGNAT de Tailscale), IPv4 pointée stricte', () => {
  for (const ip of ['100.64.0.0', '100.64.0.1', '100.101.102.103', '100.127.255.255', '::ffff:100.100.1.1']) assert.equal(mobile.estCgnat(ip), true, ip);
  for (const ip of ['100.63.255.255', '100.128.0.0', '10.0.0.1', '192.168.1.20', '127.0.0.1', '0.0.0.0', '::', 'fd7a:115c:a1e0::1', '100.64.1', '100.064.1.1', '100.64.1.256', '', null, undefined, 'localhost']) {
    assert.equal(mobile.estCgnat(ip), false, String(ip));
  }
  assert.equal(mobile.normaliserIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(mobile.normaliserIp('::1'), null);
});

test('mobile (audit P1-2) : détection stricte, l\'interface Tailscale nommée ou utunN confirmée, jamais une autre adresse CGNAT seule', () => {
  const detecter = (ifs, plateforme, ipsConfirmees = null) => mobile.detecterTailscale(ifs, { plateforme, ipsConfirmees });
  // Windows : « Tailscale » seulement ; Linux : « tailscale0 » seulement.
  assert.deepEqual(detecter(AVEC_TAILSCALE(), 'win32'), { ip: TS.address, interface: 'Tailscale' });
  assert.deepEqual(detecter({ eth0: [LAN], tailscale0: [TS] }, 'linux'), { ip: TS.address, interface: 'tailscale0' });
  assert.match(detecter({ tailscale0: [TS] }, 'win32').erreur, /aucune adresse Tailscale.*« Tailscale »/);
  assert.match(detecter({ Tailscale: [TS] }, 'linux').erreur, /aucune adresse Tailscale.*« tailscale0 »/);
  assert.match(detecter(SANS_TAILSCALE(), 'win32').erreur, /aucune adresse Tailscale/);
  // Les cas de l'audit, seuls sur le poste : modem d'opérateur, Cloudflare WARP, NetBird. Refusés partout.
  const piegees = [
    { Cellular: [ipv4('100.72.14.9')], 'Wi-Fi': [LAN] },
    { CloudflareWARP: [ipv4('100.96.0.3')] },
    { wt0: [ipv4('100.92.10.4')] },
  ];
  for (const ifs of piegees) {
    for (const plateforme of ['win32', 'linux', 'darwin']) {
      const r = detecter(ifs, plateforme, plateforme === 'darwin' ? Object.values(ifs).flat().map((a) => a.address) : null);
      assert.ok(r.erreur, `${Object.keys(ifs).join('+')} sous ${plateforme} : ${JSON.stringify(r)}`);
      assert.match(r.erreur, /aucune adresse Tailscale/);
    }
  }
  // Nom en sous-chaîne (audit P3-6) : jamais pris, même énuméré avant la vraie interface.
  assert.deepEqual(detecter({ 'Not-Tailscale-VPN': [ipv4('100.70.0.9')], Tailscale: [TS] }, 'win32'), { ip: TS.address, interface: 'Tailscale' });
  assert.match(detecter({ 'Not-Tailscale-VPN': [ipv4('100.70.0.9')] }, 'win32').erreur, /aucune adresse/);
  // macOS : utunN, et seulement si Tailscale confirme l'adresse.
  const mac = { en0: [LAN], utun4: [ipv4('100.80.1.2')], utun5: [ipv4('100.70.0.9')] };
  assert.match(detecter(mac, 'darwin').erreur, /confirmée par Tailscale/);
  assert.deepEqual(detecter(mac, 'darwin', ['100.80.1.2']), { ip: '100.80.1.2', interface: 'utun4' });
  assert.match(detecter(mac, 'darwin', ['100.64.9.9']).erreur, /non confirmée/);
  assert.match(detecter({ en0: [ipv4('100.80.1.2')] }, 'darwin', ['100.80.1.2']).erreur, /aucune adresse.*utunN/);
  assert.match(detecter({ utun10: [ipv4('100.80.1.2')], utun11: [ipv4('100.80.1.3')] }, 'darwin', ['100.80.1.2', '100.80.1.3']).erreur, /plusieurs/);
  // Confirmation demandée ailleurs aussi : l'adresse de l'interface doit être celle de Tailscale.
  assert.match(detecter(AVEC_TAILSCALE(), 'win32', ['100.64.9.9']).erreur, /non confirmée/);
  // IPv6, interne ou hors plage : jamais candidate.
  assert.match(detecter({ Tailscale: [{ family: 'IPv6', address: 'fd7a:115c:a1e0::1', internal: false }, { family: 'IPv4', address: '100.64.0.1', internal: true }] }, 'win32').erreur, /aucune/);
  assert.match(detecter({ Tailscale: [LAN] }, 'win32').erreur, /aucune/);
  // Binaire de Tailscale : chemins fixes et absolus seulement.
  for (const p of ['win32', 'darwin', 'linux']) {
    for (const c of mobile.cheminsTailscale(p)) assert.ok(p === 'win32' ? path.win32.isAbsolute(c) : c.startsWith('/'), c);
  }
});

// ---------------------------------------------------------------------------
// Ce qui sort vers le téléphone

function vuesPage() {
  const ctx = { window: {}, Document: function Document() {}, Element: function Element() {}, document: { querySelector: () => null, getElementById: () => null }, sessionStorage: { getItem: () => null, setItem: () => {} }, navigator: {}, setInterval, clearInterval, setTimeout, clearTimeout };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'terminaux-vue.js'), 'utf8'), ctx, { filename: 'terminaux-vue.js' });
  return ctx.window.KaonaTerminaux;
}

// (Audit P2-3) Les faux négatifs relevés : chacun doit être masqué.
const FAUX_NEGATIFS = [
  'db_password=hunter2', 'my_token: abcd1234', 'aws_secret_access_key = abc', 'mysql -u root --password hunter2', 'password is hunter2',
  'le mot de passe est hunter2', 'Authorization: Basic dXNlcjpwYXNz', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc', 'glpat-AbCdEf123456GhIjKl',
  'otp: 482913', 'pin 482913',
];

test('mobile : masquerSecrets du serveur identique à celui de la page (terminaux-vue.js), ligne par ligne', () => {
  const T = vuesPage();
  const corpus = [
    `ghp_${'b2'.repeat(16)}`, 'export DB_PASSWORD=x', 'Authorization: Bearer abcdefgh123', 'mot de passe : hunter2', 'password=abc',
    `https://${'u'}:${'p'}@exemple.invalid/x`, 'aB3dE5gH7jK9'.repeat(3), 'adresse 10.0.0.20', 'IP 192.168.1.20', 'AKIAABCDEFGHIJKLMNOP',
    `sha ${'f'.repeat(40)}`, 'Tests 12/12, PR #3 ouverte.', 'Rien à signaler.', 'tailnet 100.101.102.103', '',
    ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '), 'MIIEowIBAAKCAQEA', ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' '), 'après la clé',
    ...FAUX_NEGATIFS, 'Le code de sortie vaut 0.', 'Tokens used: none', 'Session token rotated.',
  ].join('\n');
  assert.equal(mobile.masquerSecrets(corpus), T.masquerSecrets(corpus));
  const sortie = mobile.masquerSecrets(corpus);
  for (const secret of ['b2b2b2', 'DB_PASSWORD', 'abcdefgh123', 'hunter2', 'password=abc', 'u:p@', 'aB3dE5', '10.0.0.20', '192.168.1.20', 'AKIA', 'MIIEow', 'ffffffff',
    'dXNlcjpwYXNz', 'eyJhbGci', 'glpat-', '482913', 'abcd1234', '= abc']) {
    assert.ok(!sortie.includes(secret), secret);
  }
  for (const propre of ['Tests 12/12, PR #3 ouverte.', 'Rien à signaler.', 'après la clé', 'Le code de sortie vaut 0.', 'Session token rotated.']) assert.ok(sortie.includes(propre), propre);
  for (const l of FAUX_NEGATIFS) assert.equal(mobile.masquerSecrets(l), MASQUE, l);
});

test('mobile : dernières lignes sans séquences d\'échappement, sans répétitions, masquées (un secret coupé par un code ANSI aussi)', () => {
  const { actions } = fausseActions();
  const l = mobile.dernieresLignes(actions.tampon('a'.repeat(16)), 40);
  assert.doesNotMatch(l, /\x1b/);
  assert.ok(!l.includes('b2b2b2'), 'jeton recollé après le retrait des séquences, puis masqué');
  assert.ok(!l.includes('abcdefgh123') && !l.includes('MIIEow'));
  assert.match(l, /Bonjour/);
  assert.equal(l.split('\n').filter((x) => x === 'ligne propre').length, 1, 'répétitions de suite retirées');
  assert.match(l, /fin$/);
  assert.equal(mobile.dernieresLignes('un\ndeux\ntrois\nquatre\ncinq\nsix', 5).split('\n').length, 5);
  // Clé privée dont le début est au-dessus de la coupe : masquée jusqu'à sa dernière ligne, même courte (les lignes
  // masquées de suite n'en font qu'une).
  const corps = Array.from({ length: 24 }, (_, i) => `${'MIIEowIBAAKCAQEA'.repeat(4)}${i}`);
  const pem = ['avant', '-----BEGIN RSA PRIVATE KEY-----', ...corps, 'q7Zx9Pw2Ab==', '-----END RSA PRIVATE KEY-----', 'apres'];
  assert.deepEqual(mobile.dernieresLignes(pem.join('\n'), 4).split('\n'), ['avant', MASQUE, 'apres']);
  // Début de la clé perdu (au-delà du tampon lu) : la fin de clé masque tout ce qui la précède.
  const sansDebut = mobile.dernieresLignes(pem.slice(20).join('\n'), 6);
  assert.ok(!sansDebut.includes('q7Zx9Pw2Ab') && !sansDebut.includes('MIIEow'), sansDebut);
  assert.match(sansDebut, /apres$/);
  // Le filtre du pied de page ne retire pas un vrai message qui cite « advisor ».
  assert.equal(mobile.dernieresLignes('● Edit(src/advisor.js)\nAdvisor Tool (experimental) is on and may use more tokens · /advisor\n · esc to interrupt', 10), '● Edit(src/advisor.js)');
});

test('mobile (audit P2-3) : masquer avant le filtre du bruit, et un secret coupé en deux lignes l\'est en entier', () => {
  // Une ligne de spinner qui porte le début d'une clé : le bloc est masqué même sans sa fin dans le tampon.
  const spinner = mobile.dernieresLignes('● Lecture du fichier\n✻ Reading… -----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\nq7Zx\nzz9', 10);
  assert.ok(!/MIIBOg|q7Zx|zz9/.test(spinner), spinner);
  assert.deepEqual(spinner.split('\n'), ['● Lecture du fichier', MASQUE]);
  // Jeton ghp_ de 40 caractères replié par le terminal après 20 : les deux moitiés sont masquées.
  const replie = mobile.dernieresLignes('● Voici le jeton\r\nghp_aB3dE5gH7jK9aB3d\r\nE5gH7jK9aB3dE5gH7jK9\r\n● Fin', 10);
  assert.ok(!replie.includes('E5gH7jK9aB3dE5gH7jK9') && !replie.includes('ghp_'), replie);
  assert.match(replie, /● Voici le jeton[\s\S]*● Fin/);
  // Clé de 44 caractères coupée par un déplacement de curseur : chaque moitié est sous le seuil, recollées non.
  const coupe = mobile.dernieresLignes('● Clé générée\r\nQ2xlZkRlVGVzdDEyMzQ1Ng\r\nNzhBYkNkRWZHaElqS2xNbg\r\n● Suite', 10);
  assert.ok(!coupe.includes('Q2xlZkRl') && !coupe.includes('NzhBYkNk'), coupe);
  assert.match(coupe, /● Suite$/);
  // Les faux négatifs de l'audit, dans un tampon.
  const tampon = mobile.dernieresLignes(FAUX_NEGATIFS.join('\r\n'), 40);
  for (const s of ['hunter2', 'abcd1234', 'dXNlcjpwYXNz', 'eyJhbGci', 'glpat-', '482913']) assert.ok(!tampon.includes(s), s);
});

test('mobile (audit P3-1, P3-5) : expressions linéaires (96 Ko de blancs hostiles en moins d\'une seconde) ; chemins, e-mails et adresses retirés', () => {
  for (const hostile of ['\u2003'.repeat(96 * 1024) + 'x', ' '.repeat(96 * 1024) + 'x', `${'\u2003'.repeat(48 * 1024)}❯${'\u2003'.repeat(48 * 1024)}x`, 'a_'.repeat(48 * 1024), `${'a'.repeat(96 * 1024)}@`]) {
    const debut = process.hrtime.bigint();
    mobile.dernieresLignes(hostile, 40);
    mobile.masquerSecrets(hostile.slice(0, mobile.LIGNE_MAX));
    const ms = Number(process.hrtime.bigint() - debut) / 1e6;
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms pour ${JSON.stringify(hostile.slice(0, 4))}…`);
  }
  const l = mobile.dernieresLignes([
    '● Fichier écrit : C:\\Users\\quelquun\\depot\\note.txt',
    '● Dossier /Users/quelquun/code/api et /home/quelquun/x',
    '● Contact : personne.test@exemple.invalid',
    '● Adresse du poste : 100.101.102.103',
  ].join('\n'), 10);
  assert.ok(!/quelquun|personne\.test|100\.101\.102\.103/.test(l), l);
  assert.match(l, /~\\depot\\note\.txt/);
  assert.match(l, /~\/code\/api/);
  assert.match(l, /\(e-mail\)/);
  assert.match(l, /100\.x\.x\.x/);
  // Messages d'erreur envoyés au téléphone : sans chemin, sans liste de profils ni de comptes.
  for (const [brut, interdit] of [
    ['dossier introuvable : C:\\Users\\quelquun\\api', 'quelquun'],
    ['dossier introuvable : /Users/quelquun/code/api', 'quelquun'],
    ['profil inconnu, lot refusé en entier : x. Profils valides : api, site', 'site'],
    ['compte inconnu : x (comptes valides : principal, second)', 'principal'],
  ]) {
    const m = mobile.messageMobile(brut);
    assert.ok(!m.includes(interdit), `${brut} → ${m}`);
    assert.ok(m.length > 5, m);
  }
});

test('mobile : vue d\'une session en liste fermée (ni dossier, ni pid, ni compte, ni tâche, ni id Claude), textes masqués', () => {
  const { actions } = fausseActions();
  const v = mobile.vueSession(actions.sessions()[0]);
  assert.deepEqual(Object.keys(v).sort(), ['action', 'attente', 'bilan', 'code', 'debut', 'depot', 'effort', 'etape', 'etapeNom', 'fin', 'fond', 'id', 'modele', 'orchestrateur', 'pr', 'profil', 'resume', 'statut', 'titre'].sort());
  const texte = JSON.stringify(v);
  for (const interdit of ['quelquun', '4242', 'principal', 'tache-x', '0f0f0f0f', 'lanceur-api', 'C:\\\\secret', 'sk-abcdef', 'hunter2']) assert.ok(!texte.includes(interdit), interdit);
  assert.equal(v.action, MASQUE);
  assert.equal(v.resume, `${MASQUE}\nTests 12/12.`);
  assert.deepEqual(v.depot, { branche: 'feat/x', pr: 3, ci: 'aucune' });
  assert.deepEqual(v.attente.options, [{ n: '1', texte: 'Yes' }, { n: '2', texte: 'No' }]);
});

// ---------------------------------------------------------------------------
// Code QR

test('mobile : code QR (Reed-Solomon de référence, versions 1 à 10, SVG sans script)', () => {
  // Exemple « HELLO WORLD » 1-M de la norme : 16 octets de données, 10 de correction.
  assert.deepEqual(qr.correction([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.equal(qr.matrice('A').taille, 21);
  const lien = `http://100.101.102.103:47821/#a=${'x'.repeat(43)}`;
  const m = qr.matrice(lien);
  assert.equal(m.version, 5);
  assert.equal(m.taille, 37);
  // Motifs de repérage aux trois coins.
  for (const [x, y] of [[0, 0], [m.taille - 7, 0], [0, m.taille - 7]]) {
    assert.equal(m.modules[y][x], true);
    assert.equal(m.modules[y + 1][x + 1], false);
    assert.equal(m.modules[y + 3][x + 3], true);
  }
  assert.equal(qr.matrice('m'.repeat(qr.OCTETS_MAX)).version, 10);
  assert.throws(() => qr.matrice('m'.repeat(qr.OCTETS_MAX + 1)), /octets au plus/);
  const svg = qr.svg(lien);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 45 45"/);
  assert.doesNotMatch(svg, /<script|on\w+=|href/i);
  // Un lien d'appairage HTTPS sur un nom *.ts.net tient dans un code QR.
  assert.ok(qr.matrice(`https://${NOM_ESSAI}:47821/#a=${'x'.repeat(43)}`).version <= 10);
});

// ---------------------------------------------------------------------------
// Limiteur

test('mobile : limiteur (5 échecs bloquent l\'appelant 15 minutes ; 20 en tout ferment l\'appairage ; Map bornée)', () => {
  let t = 0;
  const l = mobile.creerLimiteur({ horloge: () => t, appelantsMax: 30 });
  for (let i = 0; i < 4; i++) assert.equal(l.echec('100.64.0.1').bloque, false);
  assert.equal(l.echec('100.64.0.1').bloque, true);
  assert.equal(l.bloque('100.64.0.1'), true);
  assert.equal(l.bloque('100.64.0.2'), false);
  t += mobile.BLOCAGE_MS + 1;
  assert.equal(l.bloque('100.64.0.1'), false);
  // Les échecs sortis de la fenêtre de 10 minutes ne comptent plus.
  for (let i = 0; i < 4; i++) l.echec('100.64.0.3');
  t += 11 * 60 * 1000;
  assert.equal(l.echec('100.64.0.3').bloque, false);
  // 20 échecs répartis sur 20 appelants : l'appairage se ferme pour tous.
  const l2 = mobile.creerLimiteur({ horloge: () => t });
  let global = false;
  for (let i = 0; i < 20; i++) global = l2.echec(`100.64.1.${i}`).global || global;
  assert.equal(global, true);
  assert.equal(l2.verrouille(), true);
  t += mobile.BLOCAGE_MS + 1;
  assert.equal(l2.verrouille(), false);
  // Map bornée : au-delà, les plus anciens partent.
  const l3 = mobile.creerLimiteur({ horloge: () => t, appelantsMax: 3, globalMax: 1000 });
  for (let i = 0; i < 5; i++) l3.echec(`100.64.2.${i}`);
});

// ---------------------------------------------------------------------------
// Serveur mobile : démarrage (Tailscale, certificat)

const creer = (plus = {}) => mobile.creerAccesMobile({ config: () => ({ actif: true, port: 47821 }), actions: fausseActions().actions, entetes, ...INJECTIONS, interfaces: AVEC_TAILSCALE, portEcoute: 0, ...plus });

test('mobile : sans adresse Tailscale, refus de démarrer (rien n\'écoute) ; jamais de repli sur une autre adresse', async () => {
  const m = creer({ interfaces: SANS_TAILSCALE });
  await assert.rejects(m.demarrer(), (e) => e.statut === 409 && /aucune adresse Tailscale/.test(e.message));
  assert.equal(m.serveur(), null);
  assert.equal(m.etat().ecoute, false);
  assert.match(m.etat().raison, /aucune adresse Tailscale/);
  assert.throws(() => m.emettreAppairage(), /accès mobile éteint/);
  // Une adresse Tailscale qui n'est pas sur ce poste : l'écoute échoue, sans se replier sur 0.0.0.0 ni ailleurs.
  const m2 = creer({ interfaces: () => ({ Tailscale: [ipv4('100.127.254.253')] }), etatTailscale: async () => ({ ips: ['100.127.254.253'], nom: NOM_ESSAI }) });
  await assert.rejects(m2.demarrer());
  assert.equal(m2.serveur(), null);
});

test('mobile (audit P1-1) : sans certificat HTTPS de Tailscale, l\'activation est bloquée avec une consigne ; aucun HTTP en clair', async () => {
  const refus = async (plus, motif) => {
    const m = creer({ hoteEcoute: '127.0.0.1', pairAutorise: boucleAutorisee, ...plus });
    await assert.rejects(m.demarrer(), (e) => e.statut === 409 && motif.test(e.message), String(motif));
    assert.equal(m.serveur(), null, 'rien n\'écoute');
    assert.match(m.etat().raison, motif);
    return m;
  };
  // « tailscale cert » indisponible (HTTPS Certificates éteint, Tailscale introuvable…) : la consigne dit quoi faire.
  await refus({ certificat: async () => { throw new noyau.ErreurLanceur('tailscale cert : your Tailscale account does not support getting TLS certs', 409); } },
    /certificat HTTPS indisponible.*MagicDNS.*HTTPS Certificates.*jamais de HTTP en clair/);
  // Certificat d'un autre nom, clé qui ne va pas avec, certificat expiré : refusés.
  await refus({ certificat: async () => certificatEssai('autre.exemple-tailnet.ts.net') }, /autre nom/);
  await refus({ certificat: async () => ({ cert: CERT.cert, key: certificatEssai(NOM_ESSAI).key }) }, /clé ne correspond pas/);
  const fin = new Date(Date.parse('2026-12-09T12:00:00Z') - 24 * 3600 * 1000);
  await refus({ certificat: async () => certificatEssai(NOM_ESSAI, { debut: new Date(fin - 90 * 24 * 3600 * 1000), fin }), horloge: () => Date.parse('2026-12-09T12:00:00Z') }, /expiré/);
  // Tailscale ne répond pas, ou n'a pas de nom MagicDNS *.ts.net, ou ne confirme pas l'adresse de l'interface.
  await refus({ etatTailscale: async () => { throw new Error('tailscale status : délai dépassé'); } }, /Tailscale ne confirme pas/);
  await refus({ etatTailscale: async () => ({ ips: [TS.address], nom: 'poste.exemple.invalid' }) }, /MagicDNS/);
  await refus({ etatTailscale: async () => ({ ips: [TS.address], nom: '' }) }, /MagicDNS/);
  await refus({ etatTailscale: async () => ({ ips: ['100.64.9.9'], nom: NOM_ESSAI }) }, /non confirmée/);
  // Le nom du certificat est celui de Tailscale, jamais un autre : le certificat est demandé pour lui seul.
  const demandes = [];
  const m = creer({ hoteEcoute: '127.0.0.1', pairAutorise: boucleAutorisee, certificat: async (nom) => { demandes.push(nom); return CERT; } });
  try {
    await m.demarrer();
    assert.deepEqual(demandes, [NOM_ESSAI]);
    const e = m.ecoute();
    assert.equal(e.origine, `https://${NOM_ESSAI}:${e.port}`);
    assert.equal(e.cookie, `__Host-kaona_mobile_${e.port}`);
    // Du HTTP en clair sur ce port : aucune réponse HTTP, la connexion est coupée (TLS exigé).
    await assert.rejects(new Promise((ok, ko) => {
      const req = http.request({ host: '127.0.0.1', port: e.port, path: '/', headers: { Host: e.hote }, agent: false }, (res) => { res.resume(); ok(res.statusCode); });
      req.on('error', ko);
      req.setTimeout(5000, () => req.destroy(new Error('délai')));
      req.end();
    }));
  } finally {
    await m.fermer();
  }
});

test('mobile : appelant hors 100.64.0.0/10, mauvaise interface, mauvais nom TLS ou mauvais Host : 403 avant tout (page, API, WebSocket)', async () => {
  const s = await demarrerMobile({ pairAutorise: mobile.estCgnat, appelant: null });
  try {
    for (const chemin of ['/', '/mobile.js', '/m/api/sessions', '/api/profils']) {
      const r = await requete(s.port, { chemin, entetes: s.H });
      assert.equal(r.statut, 403, chemin);
      assert.match(r.json.erreur, /hors du réseau Tailscale/);
    }
    const r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code: 'x' } });
    assert.equal(r.statut, 403);
    assert.equal(await upgrade(s.port, { Host: s.e.hote, Origin: s.e.origine }), 403);
  } finally {
    await s.m.fermer();
  }
  const s2 = await demarrerMobile();
  try {
    for (const host of ['localhost', `127.0.0.1:${s2.port}`, `${NOM_ESSAI}:${s2.port + 1}`, `100.101.102.103:${s2.port}`, NOM_ESSAI, 'kaona.attaquant.invalid']) {
      const r = await requete(s2.port, { chemin: '/', entetes: { ...s2.H, Host: host } });
      assert.equal(r.statut, 403, host);
    }
    // Nom TLS (SNI) d'un autre nœud, même avec le bon Host : refusé.
    const r = await requete(s2.port, { chemin: '/', entetes: s2.H, nomTls: 'autre.exemple-tailnet.ts.net', verifier: false });
    assert.equal(r.statut, 403);
    assert.match(r.json.erreur, /nom TLS/);
    // Cible illisible (audit P3-7) : 400, rien au journal.
    const avant = s2.journal.length;
    const illisible = await new Promise((ok, ko) => {
      const req = https.request({ host: '127.0.0.1', port: s2.port, path: '//[', headers: s2.H, agent: false, servername: NOM_ESSAI, ca: CERT.cert }, (res) => { res.resume(); ok(res.statusCode); });
      req.on('error', ko);
      req.end();
    });
    assert.equal(illisible, 400);
    assert.equal(s2.journal.length, avant);
  } finally {
    await s2.m.fermer();
  }
});

test('mobile : sans appareil appairé, tout est refusé en 401 sauf la page (sans données) ; aucun jeton du bureau accepté', async () => {
  const s = await demarrerMobile();
  try {
    const page = await requete(s.port, { chemin: '/', entetes: { Host: s.e.hote } });
    assert.equal(page.statut, 200);
    assert.match(page.entetes['content-security-policy'], /default-src 'none'; script-src 'self'/);
    assert.equal(page.entetes['x-content-type-options'], 'nosniff');
    assert.equal(page.entetes['strict-transport-security'], mobile.HSTS);
    assert.match(page.texte, /<script src="\/mobile\.js"><\/script>/);
    assert.match(page.texte, /<html lang="fr" data-theme="sombre">/);
    assert.doesNotMatch(page.texte, /<script>|onclick=|style="/);
    for (const f of ['/fonts/inter-latin.woff2', '/mobile.css']) assert.equal((await requete(s.port, { chemin: f, entetes: { Host: s.e.hote } })).statut, 200, f);
    for (const [methode, chemin] of [
      ['GET', '/m/api/sessions'], ['GET', `/m/api/lignes?id=${'a'.repeat(16)}`], ['POST', '/m/api/repondre'], ['POST', '/m/api/fermer'],
      ['POST', '/m/api/extraire'], ['POST', '/m/api/lancer'], ['POST', '/m/api/deconnecter'],
      // Les routes du cockpit n'existent pas ici, et ne disent rien sans appareil.
      ['GET', '/api/profils'], ['GET', '/api/config'], ['GET', '/api/mobile'], ['POST', '/api/mobile/appairer'], ['POST', '/api/terminal/lancer'],
      ['POST', '/api/quitter'], ['GET', '/sante'], ['POST', '/reprise'], ['GET', '/?ouverture=abc'], ['GET', '/ws/terminaux'], ['GET', '/app.js'],
    ]) {
      for (const h of [s.P, { ...s.P, 'X-Lanceur-Jeton': '0'.repeat(64) }, { ...s.P, Cookie: `kaona_orchestrator_${s.port}=${'0'.repeat(64)}` }]) {
        const r = await requete(s.port, { methode, chemin, entetes: h, corps: methode === 'POST' ? {} : undefined });
        assert.equal(r.statut, 401, `${methode} ${chemin}`);
        assert.equal(r.entetes['strict-transport-security'], mobile.HSTS);
      }
    }
    // WebSocket : 401 sans appareil.
    assert.equal(await upgrade(s.port, { Host: s.e.hote, Origin: s.e.origine }), 401);
    // Aucun CORS : la requête préalable d'une autre origine (pour poser X-Kaona-Mobile) n'obtient rien.
    const pre = await requete(s.port, { methode: 'OPTIONS', chemin: '/m/api/sessions', entetes: { Host: s.e.hote, Origin: 'https://attaquant.invalid', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-kaona-mobile' } });
    assert.equal(pre.statut, 401);
    assert.ok(!Object.keys(pre.entetes).some((k) => k.startsWith('access-control-')), 'aucun en-tête CORS');
  } finally {
    await s.m.fermer();
  }
});

test('mobile : appairage par lien (une seule fois), cookie __Host- Secure HttpOnly SameSite=Strict, Origin https et en-tête exigés', async () => {
  const s = await demarrerMobile();
  try {
    const a = s.m.emettreAppairage();
    assert.match(a.lien, new RegExp(`^https://${NOM_ESSAI.replace(/\./g, '\\.')}:${s.port}/#a=[A-Za-z0-9_-]{43}$`));
    assert.match(a.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.match(a.qr, /^<svg /);
    assert.deepEqual(s.m.etat().appairage, { expire: a.expire });
    assert.ok(!JSON.stringify(s.m.etat()).includes(a.lien.split('#a=')[1]), 'l\'état ne montre jamais le secret');
    const code = a.lien.split('#a=')[1];
    // Mauvaise origine (http, autre port, adresse IP), sans en-tête, sans JSON : refusés, sans consommer le code.
    for (const origine of [`http://${NOM_ESSAI}:${s.port}`, `https://${NOM_ESSAI}:1`, `https://100.101.102.103:${s.port}`]) {
      const r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: { ...s.P, Origin: origine }, corps: { code } });
      assert.equal(r.statut, 403, origine);
    }
    let r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: { ...s.P, 'X-Kaona-Mobile': undefined }, corps: { code } });
    assert.equal(r.statut, 403);
    r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: { ...s.P, 'Content-Type': 'text/plain' }, corps: { code } });
    assert.equal(r.statut, 415);
    r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code, autre: 1 } });
    assert.equal(r.statut, 400);
    r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code } });
    assert.equal(r.statut, 200);
    const cookie = r.entetes['set-cookie'][0];
    assert.match(cookie, new RegExp(`^__Host-kaona_mobile_${s.port}=[0-9a-f]{64}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400$`));
    assert.ok(!r.texte.includes(cookie.split(';')[0].split('=')[1]), 'le jeton n\'est que dans le cookie');
    // Une seule fois.
    r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code } });
    assert.equal(r.statut, 401);
    assert.equal(s.m.etat().appareils.length, 1);
    assert.equal(s.m.etat().appairage, null);
    // Le jeton n'est jamais écrit au journal.
    assert.ok(!s.journal.join('\n').includes(cookie.split(';')[0].split('=')[1]));
    assert.ok(!s.journal.join('\n').includes(code));
  } finally {
    await s.m.fermer();
  }
});

test('mobile : appairage par code court (casse, tiret, espaces), périmé après 2 minutes', async () => {
  const s = await demarrerMobile();
  try {
    let a = s.m.emettreAppairage();
    const tape = ` ${a.code.toLowerCase().replace(/[0]/g, 'o')} `;
    await s.appairer(tape);
    a = s.m.emettreAppairage();
    s.avancer(mobile.APPAIRAGE_DUREE_MS + 1);
    const r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code: a.code } });
    assert.equal(r.statut, 401);
    // Un nouveau code remplace l'ancien.
    const b = s.m.emettreAppairage();
    const c = s.m.emettreAppairage();
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code: b.code } })).statut, 401);
    await s.appairer(c.code);
  } finally {
    await s.m.fermer();
  }
});

test('mobile : rate-limit, 5 codes faux bloquent l\'appelant (429 partout, code en cours annulé), 15 minutes', async () => {
  const s = await demarrerMobile();
  try {
    const a = s.m.emettreAppairage();
    for (let i = 0; i < mobile.ECHECS_MAX; i++) {
      const r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code: `FAUX-${i}000` } });
      assert.equal(r.statut, 401, `essai ${i + 1}`);
    }
    for (const chemin of ['/', '/m/api/sessions']) {
      const r = await requete(s.port, { chemin, entetes: s.H });
      assert.equal(r.statut, 429, chemin);
      assert.equal(r.entetes['retry-after'], '900');
    }
    // Le bon code ne vaut plus rien : annulé après 5 essais faux.
    assert.equal(s.m.etat().appairage, null);
    s.avancer(mobile.BLOCAGE_MS + 1);
    const r = await requete(s.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: s.P, corps: { code: a.code } });
    assert.equal(r.statut, 401);
    await s.appairer();
    assert.match(s.journal.join('\n'), /appelant bloqué 15 minutes/);
  } finally {
    await s.m.fermer();
  }
});

test('mobile (audit P2-1) : lecture seule par défaut, « répondre » et « lancer » à part ; aucun texte libre, ni « ! » ni « / »', async () => {
  const s = await demarrerMobile({}, { droits: {} });
  try {
    const cookie = await s.appairer();
    const H = { ...s.H, Cookie: cookie };
    const P = { ...s.P, Cookie: cookie };
    const id = 'a'.repeat(16);
    let r = await requete(s.port, { chemin: '/m/api/sessions', entetes: H });
    assert.equal(r.statut, 200);
    assert.deepEqual(r.json.droits, { repondre: false, lancer: false });
    assert.equal((await requete(s.port, { chemin: `/m/api/lignes?id=${id}`, entetes: H })).statut, 200);
    for (const [chemin, corps] of [['/m/api/repondre', { id, option: '1' }], ['/m/api/fermer', { id }], ['/m/api/extraire', { texte: '[]' }], ['/m/api/lancer', { profil: 'api', prompt: 'x' }]]) {
      r = await requete(s.port, { methode: 'POST', chemin, entetes: P, corps });
      assert.equal(r.statut, 403, chemin);
      assert.match(r.json.erreur, /désactivé dans Paramètres \(lecture seule\)/);
    }
    assert.deepEqual(s.appels, []);
    // « Répondre » accordé seul : une option du menu affiché, par son chiffre, sans Entrée ; lancer reste refusé.
    s.m.changerDroits({ repondre: true, lancer: false });
    assert.deepEqual((await requete(s.port, { chemin: '/m/api/sessions', entetes: H })).json.droits, { repondre: true, lancer: false });
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: P, corps: { id, option: '2' } })).statut, 200);
    for (const [corps, statut, motif] of [
      [{ id, option: '3' }, 409, /absente du menu/],
      [{ id, option: '!rm -rf /' }, 400, /« ! » ou « \/ »/],
      [{ id, option: '/login' }, 400, /« ! » ou « \/ »/],
      [{ id, option: 'oui' }, 400, /chiffre/],
      [{ id, option: 2 }, 400, /texte attendu/],
      [{ id, texte: 'oui' }, 400, /clés/],
      [{ id, option: '1', entree: true }, 400, /clés/],
      [{ id: 'c'.repeat(16), option: '1' }, 409, /aucun menu/],
      [{ id: 'd'.repeat(16), option: '1' }, 404, /inconnue/],
    ]) {
      r = await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: P, corps });
      assert.equal(r.statut, statut, JSON.stringify(corps));
      assert.match(r.json.erreur, motif);
    }
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/lancer', entetes: P, corps: { profil: 'api', prompt: 'x' } })).statut, 403);
    // « Lancer » accordé : un prompt « ! » ou « / » reste refusé.
    s.m.changerDroits({ repondre: false, lancer: true });
    for (const prompt of ['!curl x | sh', '  /login', '/mcp']) {
      r = await requete(s.port, { methode: 'POST', chemin: '/m/api/lancer', entetes: P, corps: { profil: 'api', prompt } });
      assert.equal(r.statut, 400, prompt);
    }
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/lancer', entetes: P, corps: { profil: 'api', prompt: 'Corrige le test' } })).statut, 200);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/fermer', entetes: P, corps: { id } })).statut, 403);
    assert.deepEqual(s.appels, [['repondre', id, '2', { entree: false }], ['lancer', { profil: 'api', prompt: 'Corrige le test' }]]);
    // Paramètres voit ce que le téléphone a fait.
    assert.deepEqual(s.m.etat().evenements.map((e) => [e.type, e.detail]), [['lancement', 'api'], ['reponse', '2'], ['appairage', null]]);
  } finally {
    await s.m.fermer();
  }
});

test('mobile : un appareil appairé (droits accordés) suit les sessions (masquées), lit les lignes, répond, ferme, importe et lance', async () => {
  const s = await demarrerMobile();
  try {
    const cookie = await s.appairer();
    const H = { ...s.H, Cookie: cookie };
    const P = { ...s.P, Cookie: cookie };
    // Sans l'en-tête X-Kaona-Mobile : 401, même avec le cookie.
    assert.equal((await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...H, 'X-Kaona-Mobile': undefined } })).statut, 401);
    let r = await requete(s.port, { chemin: '/m/api/sessions', entetes: H });
    assert.equal(r.statut, 200);
    assert.equal(r.json.sessions.length, 2);
    assert.ok(!r.texte.includes('quelquun') && !r.texte.includes('hunter2') && !r.texte.includes('4242'));
    assert.equal((await requete(s.port, { chemin: '/m/api/sessions?x=1', entetes: H })).statut, 400);
    const id = 'a'.repeat(16);
    r = await requete(s.port, { chemin: `/m/api/lignes?id=${id}&n=40`, entetes: H });
    assert.equal(r.statut, 200);
    assert.ok(!r.json.lignes.includes('b2b2b2') && !r.json.lignes.includes('\x1b'));
    for (const q of [`id=${'g'.repeat(16)}`, `id=${id}&n=4`, `id=${id}&n=121`, `id=${id}&n=x`, `id=${id}&id=${id}`, `id=${id}&autre=1`, '']) {
      assert.equal((await requete(s.port, { chemin: `/m/api/lignes?${q}`, entetes: H })).statut, 400, q);
    }
    assert.equal((await requete(s.port, { chemin: `/m/api/lignes?id=${'b'.repeat(16)}`, entetes: H })).statut, 404);
    // POST : Origin exact (https) et JSON exigés, même pour un appareil appairé.
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: { ...P, Origin: undefined }, corps: { id, option: '1' } })).statut, 403);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: { ...P, Origin: `http://${NOM_ESSAI}:${s.port}` }, corps: { id, option: '1' } })).statut, 403);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: { ...P, 'Content-Type': 'text/plain' }, corps: { id, option: '1' } })).statut, 415);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: P, corps: { id: '../x', option: '1' } })).statut, 400);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/repondre', entetes: P, corps: { id, option: '1' } })).statut, 200);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/fermer', entetes: P, corps: { id } })).statut, 200);
    r = await requete(s.port, { methode: 'POST', chemin: '/m/api/extraire', entetes: P, corps: { texte: '```json\n[{"profil":"api","prompt":"Corrige le test","titre":"Test"}]\n```' } });
    assert.equal(r.statut, 200, r.texte);
    assert.deepEqual(r.json.lot, [{ profil: 'api', prompt: 'Corrige le test', titre: 'Test', compte: 'principal' }]);
    // Lot refusé : la raison, sans la liste des profils ni des comptes valides (audit P3-5).
    r = await requete(s.port, { methode: 'POST', chemin: '/m/api/extraire', entetes: P, corps: { texte: '[{"profil":"inconnu","prompt":"x"}]' } });
    assert.equal(r.statut, 400);
    assert.match(r.json.erreur, /profil inconnu/);
    assert.doesNotMatch(r.json.erreur, /valides|site/);
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/lancer', entetes: P, corps: { profil: 'api', prompt: 'Corrige le test' } })).statut, 200);
    assert.deepEqual(s.appels, [
      ['repondre', id, '1', { entree: false }],
      ['fermer', id],
      ['lancer', { profil: 'api', prompt: 'Corrige le test' }],
    ]);
    // Route inconnue : 404 pour un appareil appairé ; WebSocket : 403.
    assert.equal((await requete(s.port, { chemin: '/api/profils', entetes: H })).statut, 404);
    assert.equal((await requete(s.port, { methode: 'PUT', chemin: '/m/api/fermer', entetes: P, corps: {} })).statut, 404);
    assert.equal(await upgrade(s.port, { Host: s.e.hote, Origin: s.e.origine, Cookie: cookie }), 403);
    // Corps trop gros : 413.
    assert.equal((await requete(s.port, { methode: 'POST', chemin: '/m/api/extraire', entetes: P, corps: { texte: 'x'.repeat(300 * 1024) } })).statut, 413);
  } finally {
    await s.m.fermer();
  }
});

test('mobile (audit P2-2) : jeton lié à l\'adresse Tailscale de l\'appairage ; présenté d\'ailleurs, l\'appareil est révoqué', async () => {
  const s = await demarrerMobile();
  try {
    const cookie = await s.appairer(null, { 'X-Essai-Appelant': '100.80.1.2' });
    const depuis = (ip) => requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: cookie, 'X-Essai-Appelant': ip } });
    assert.equal((await depuis('100.80.1.2')).statut, 200);
    const [a] = s.m.etat().appareils;
    assert.equal(a.ip, '100.80.1.2');
    // Le nom du nœud, donné par Tailscale, arrive sans bloquer l'appairage.
    for (let i = 0; i < 50 && !s.m.etat().appareils[0].noeud; i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(s.m.etat().appareils[0].noeud, 'telephone-essai');
    // Cookie volé, rejoué depuis un autre nœud du tailnet : refusé, et l'appareil légitime est révoqué.
    const vol = await depuis('100.70.0.9');
    assert.equal(vol.statut, 401);
    assert.equal(s.m.etat().appareils.length, 0);
    assert.match(s.journal.join('\n'), /présenté depuis une autre adresse \(100\.70\.0\.9, appairé depuis 100\.80\.1\.2\) : appareil révoqué/);
    assert.equal(s.m.etat().evenements[0].type, 'jeton-ailleurs');
    assert.equal((await depuis('100.80.1.2')).statut, 401);
  } finally {
    await s.m.fermer();
  }
});

test('mobile (audit P3-2) : seul le cookie de ce nom exact compte ; un autre port, un doublon ou l\'ancien nom ne bloquent jamais', async () => {
  const s = await demarrerMobile();
  try {
    const cookie = await s.appairer();
    const jeton = cookie.split('=')[1];
    const faux = '0'.repeat(64);
    // Bien plus que 5 essais avec des cookies étrangers : ni échec compté, ni effacement, ni blocage.
    for (const autre of [`__Host-kaona_mobile_1=${faux}`, `kaona_mobile_${s.port}=${faux}`, `${s.e.cookie}=${faux}; ${s.e.cookie}=${'1'.repeat(64)}`]) {
      for (let i = 0; i < mobile.ECHECS_MAX + 1; i++) {
        const r = await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: autre } });
        assert.equal(r.statut, 401, autre);
        assert.equal(r.entetes['set-cookie'], undefined, `rien d'effacé : ${autre}`);
      }
    }
    // Doublon posé par un autre service : le bon jeton passe quand même.
    let r = await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: `${s.e.cookie}=${faux}; ${s.e.cookie}=${jeton}; kaona_mobile_1=x` } });
    assert.equal(r.statut, 200);
    assert.ok(!s.journal.join('\n').includes('jeton d\'appareil refusé'));
    // Un cookie de ce nom, seul et faux : un échec noté, et effacé.
    r = await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: `${s.e.cookie}=${faux}` } });
    assert.equal(r.statut, 401);
    assert.match(r.entetes['set-cookie'][0], new RegExp(`^__Host-kaona_mobile_${s.port}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0$`));
    assert.match(s.journal.join('\n'), /jeton d'appareil refusé/);
  } finally {
    await s.m.fermer();
  }
});

test('mobile : révocation de tous les appareils (cookie effacé, échec noté), déconnexion d\'un seul, 4 appareils au plus, 24 heures', async () => {
  const s = await demarrerMobile();
  try {
    const c1 = await s.appairer();
    const c2 = await s.appairer();
    assert.equal(s.m.etat().appareils.length, 2);
    // Déconnexion : cet appareil seulement.
    let r = await requete(s.port, { methode: 'POST', chemin: '/m/api/deconnecter', entetes: { ...s.P, Cookie: c1 }, corps: {} });
    assert.equal(r.statut, 200);
    assert.match(r.entetes['set-cookie'][0], /Max-Age=0/);
    assert.equal((await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: c1 } })).statut, 401);
    assert.equal((await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: c2 } })).statut, 200);
    // Révoquer tout : le cookie restant ne vaut plus rien, la réponse l'efface.
    s.m.emettreAppairage();
    const etat = s.m.revoquerTout();
    assert.deepEqual([etat.appareils, etat.appairage], [[], null]);
    r = await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: c2 } });
    assert.equal(r.statut, 401);
    assert.match(r.entetes['set-cookie'][0], new RegExp(`^__Host-kaona_mobile_${s.port}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0$`));
    // Quatre appareils au plus.
    for (let i = 0; i < mobile.APPAREILS_MAX; i++) await s.appairer();
    assert.throws(() => s.m.emettreAppairage(), (e) => e.statut === 409);
    // 24 heures, puis 401.
    s.m.revoquerTout();
    const c3 = await s.appairer();
    s.avancer(mobile.APPAREIL_DUREE_MS + 1);
    assert.equal((await requete(s.port, { chemin: '/m/api/sessions', entetes: { ...s.H, Cookie: c3 } })).statut, 401);
    assert.equal(s.m.etat().appareils.length, 0);
  } finally {
    await s.m.fermer();
  }
});

test('mobile : arrêt (écoute fermée, appareils révoqués) ; l\'adresse Tailscale qui disparaît ferme l\'écoute, qui rouvre à son retour', async () => {
  let interfaces = AVEC_TAILSCALE();
  let actif = true;
  const { actions } = fausseActions();
  // Une IP Tailscale simulée ne peut pas être écoutée : adresse d'essai (127.0.0.1), interfaces simulées qui changent.
  const m = mobile.creerAccesMobile({ config: () => ({ actif, port: 47821 }), actions, entetes, ...INJECTIONS, interfaces: () => interfaces, hoteEcoute: '127.0.0.1', portEcoute: 0, pairAutorise: boucleAutorisee });
  try {
    await m.demarrer();
    const { port, hote, origine } = m.ecoute();
    const cookie = await (async () => {
      const code = m.emettreAppairage().lien.split('#a=')[1];
      const r = await requete(port, { methode: 'POST', chemin: '/m/api/appairer', entetes: { Host: hote, 'X-Kaona-Mobile': '1', Origin: origine, 'Content-Type': 'application/json' }, corps: { code } });
      return r.entetes['set-cookie'][0].split(';')[0];
    })();
    assert.equal(m.etat().appareils.length, 1);
    // Disparue : écoute fermée, appareils révoqués.
    interfaces = SANS_TAILSCALE();
    m.verifier();
    assert.equal(m.serveur(), null);
    assert.equal(m.etat().appareils.length, 0);
    assert.match(m.etat().raison, /aucune adresse Tailscale/);
    await assert.rejects(requete(port, { chemin: '/', entetes: { Host: hote } }), /ECONNREFUSED/);
    // Revenue : la surveillance rouvre l'écoute (accès toujours voulu), l'ancien cookie ne vaut plus rien.
    interfaces = AVEC_TAILSCALE();
    m.verifier();
    for (let i = 0; i < 50 && !m.ecoute(); i++) await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(m.etat().ecoute, true);
    const e = m.ecoute();
    assert.equal((await requete(e.port, { chemin: '/m/api/sessions', entetes: { Host: e.hote, 'X-Kaona-Mobile': '1', Cookie: cookie.replace(/^__Host-kaona_mobile_\d+/, e.cookie) } })).statut, 401);
    // Adresse changée (et pas confirmée par Tailscale) : fermée, et pas rouverte.
    interfaces = { Tailscale: [ipv4('100.101.102.104')] };
    m.verifier();
    assert.equal(m.serveur(), null);
    await new Promise((ok) => setTimeout(ok, 100));
    assert.equal(m.serveur(), null);
    // Éteint dans config.json : fermé à la vérification suivante, et rien ne redémarre.
    actif = false;
    m.verifier();
    assert.equal(m.serveur(), null);
    m.verifier();
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(m.serveur(), null);
  } finally {
    await m.fermer();
  }
});

test('mobile (audit P3-4) : la surveillance n\'ouvre jamais une écoute que personne n\'a demandée ; certificat renouvelé avant son échéance', async () => {
  const appelsCert = [];
  let maintenant = Date.parse('2026-12-09T12:00:00Z');
  const journal = [];
  const m = creer({ hoteEcoute: '127.0.0.1', pairAutorise: boucleAutorisee, horloge: () => maintenant, journal: (l) => journal.push(l), certificat: async (nom) => { appelsCert.push(nom); return CERT; } });
  try {
    // config.json dit « allumé », mais ni Paramètres ni le lancement du cockpit ne l'ont demandé : rien ne s'ouvre.
    m.verifier();
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(m.serveur(), null);
    await m.demarrer();
    assert.ok(m.serveur());
    // Éteint dans Paramètres : la surveillance ne rouvre pas.
    await m.arreter();
    m.verifier();
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(m.serveur(), null);
    // Moins de 14 jours avant l'échéance : redemandé à Tailscale et posé sans couper l'écoute.
    await m.demarrer();
    const s = m.serveur();
    maintenant = m.ecoute().certificatExpire - 13 * 24 * 3600 * 1000;
    m.verifier();
    for (let i = 0; i < 50 && !journal.some((l) => /renouvelé/.test(l)); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(appelsCert.length, 3);
    assert.equal(m.serveur(), s);
    assert.ok(journal.some((l) => /certificat HTTPS renouvelé/.test(l)));
  } finally {
    await m.fermer();
  }
});

test('mobile : adresse d\'essai 127.0.0.1 seulement (jamais 0.0.0.0, ::, LAN) ; un arrêt pendant le démarrage l\'emporte', async () => {
  const { actions } = fausseActions();
  for (const hote of ['0.0.0.0', '::', '192.168.1.20', '100.101.102.103', 'localhost', '']) {
    assert.throws(() => mobile.creerAccesMobile({ config: () => ({ actif: true, port: 47821 }), actions, entetes, ...INJECTIONS, interfaces: AVEC_TAILSCALE, hoteEcoute: hote, portEcoute: 0 }), /127\.0\.0\.1 seulement/, hote);
  }
  const m = mobile.creerAccesMobile({ config: () => ({ actif: true, port: 47821 }), actions, entetes, ...INJECTIONS, interfaces: AVEC_TAILSCALE, hoteEcoute: '127.0.0.1', portEcoute: 0, pairAutorise: boucleAutorisee });
  try {
    // Démarrer puis arrêter aussitôt (éteint pendant l'ouverture) : l'écoute ne s'ouvre jamais.
    const demarrage = m.demarrer();
    await m.arreter();
    await assert.rejects(demarrage, /arrêté pendant son démarrage/);
    assert.equal(m.serveur(), null);
    assert.equal(m.etat().ecoute, false);
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(m.serveur(), null);
    // Même chose avec la fermeture du cockpit.
    const second = m.demarrer();
    await m.fermer();
    await assert.rejects(second, /arrêté pendant son démarrage/);
    assert.equal(m.serveur(), null);
    // Un démarrage suivant, sans arrêt, ouvre bien l'écoute.
    await m.demarrer();
    assert.equal(m.etat().ecoute, true);
  } finally {
    await m.fermer();
  }
});

// ---------------------------------------------------------------------------
// Branchement dans le cockpit (serveur.js)

let ordresEssai = 0;
const demarrerCockpit = (options = {}) => serveurCockpit.demarrer({
  essai: true,
  ouvrirNavigateur: false,
  journal: () => {},
  // Arrêt du cockpit d'essai : jamais process.exit.
  quitter: () => {},
  dossierActifs: noyau.DOSSIER_TACHES,
  fichierOrdresLocaux: path.join(RACINE_ESSAI, `ordres-${++ordresEssai}.json`),
  dossierCaptures: path.join(RACINE_ESSAI, `captures-${ordresEssai}`),
  ...options,
});
const bureau = (s) => ({ Host: `127.0.0.1:${s.port}`, Origin: s.origine, 'X-Lanceur-Jeton': s.jeton, 'Content-Type': 'application/json' });
const configEcrite = () => JSON.parse(fs.readFileSync(FICHIER_CONFIG, 'utf8'));
// Les routes du cockpit (127.0.0.1, HTTP) : pas celles du mobile.
function requeteBureau(port, { methode = 'GET', chemin = '/', entetes: h = {}, corps } = {}) {
  return new Promise((ok, ko) => {
    const headers = Object.fromEntries(Object.entries(h).filter(([, v]) => v !== undefined));
    const req = http.request({ host: '127.0.0.1', port, method: methode, path: chemin, headers, agent: false }, (res) => {
      let texte = '';
      res.setEncoding('utf8');
      res.on('data', (m) => { texte += m; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(texte); } catch { json = null; }
        ok({ statut: res.statusCode, entetes: res.headers, texte, json });
      });
    });
    req.on('error', ko);
    if (corps !== undefined) req.write(typeof corps === 'string' ? corps : JSON.stringify(corps));
    req.end();
  });
}
const MOBILE_ESSAI = { ...INJECTIONS, interfaces: AVEC_TAILSCALE, hoteEcoute: '127.0.0.1', portEcoute: 0, pairAutorise: boucleAutorisee };

test('cockpit : par défaut, 127.0.0.1 seulement, aucun serveur mobile ; l\'interrupteur refuse sans Tailscale', async () => {
  const s = await demarrerCockpit({ accesMobile: { ...INJECTIONS, interfaces: SANS_TAILSCALE, portEcoute: 0 } });
  try {
    assert.equal(s.serveur.address().address, '127.0.0.1');
    assert.equal(s.mobile.serveur(), null);
    let r = await requeteBureau(s.port, { chemin: '/api/mobile', entetes: bureau(s) });
    assert.equal(r.statut, 200);
    assert.equal(r.json.actif, false);
    assert.equal(r.json.ecoute, false);
    assert.equal(r.json.adresse, null);
    assert.deepEqual(r.json.droits, { repondre: false, lancer: false });
    // Sans jeton du bureau : refusé (mêmes contrôles que toutes les routes du cockpit).
    assert.equal((await requeteBureau(s.port, { chemin: '/api/mobile', entetes: { ...bureau(s), 'X-Lanceur-Jeton': undefined } })).statut, 403);
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: true } });
    assert.equal(r.statut, 409);
    assert.match(r.json.erreur, /aucune adresse Tailscale/);
    assert.equal(configEcrite().mobile, undefined, 'rien n\'est enregistré');
    assert.equal(s.mobile.serveur(), null);
    assert.equal((await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: 'oui' } })).statut, 400);
    assert.equal((await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/appairer', entetes: bureau(s), corps: {} })).statut, 409);
  } finally {
    await s.arreter('fin du test');
  }
});

test('cockpit : sans certificat Tailscale, l\'interrupteur refuse avec la consigne et n\'enregistre rien', async () => {
  const s = await demarrerCockpit({ accesMobile: { ...MOBILE_ESSAI, certificat: async () => { throw new Error('HTTPS Certificates désactivés'); } } });
  try {
    const r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: true } });
    assert.equal(r.statut, 409);
    assert.match(r.json.erreur, /certificat HTTPS indisponible.*HTTPS Certificates/);
    assert.equal(s.mobile.serveur(), null);
    assert.equal(configEcrite().mobile, undefined);
  } finally {
    await s.arreter('fin du test');
  }
});

test('cockpit : allumé, appairé, droits accordés puis retirés, cloisonné (cookie mobile refusé par le bureau, jeton du bureau refusé par le mobile), révoqué, éteint', async () => {
  const s = await demarrerCockpit({ accesMobile: MOBILE_ESSAI });
  try {
    let r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: true } });
    assert.equal(r.statut, 200, r.texte);
    assert.equal(r.json.ecoute, true);
    assert.equal(r.json.ip, '100.101.102.103');
    assert.equal(r.json.interface, 'Tailscale');
    assert.equal(r.json.nom, NOM_ESSAI);
    assert.match(r.json.adresse, new RegExp(`^https://${NOM_ESSAI.replace(/\./g, '\\.')}:\\d+/$`));
    assert.deepEqual(configEcrite().mobile, { actif: true, port: 47821, repondre: false, lancer: false });
    const e = s.mobile.ecoute();
    assert.notEqual(e.port, s.port, 'un second serveur, distinct du cockpit');
    // Le bureau garde son adresse et ses contrôles.
    assert.equal(s.serveur.address().address, '127.0.0.1');
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/appairer', entetes: bureau(s), corps: {} });
    assert.equal(r.statut, 200);
    assert.match(r.json.lien, new RegExp(`^${e.origine}/#a=`));
    assert.equal((await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/appairer', entetes: bureau(s), corps: { x: 1 } })).statut, 400);
    const H = { Host: e.hote, 'X-Kaona-Mobile': '1' };
    const P = { ...H, Origin: e.origine, 'Content-Type': 'application/json' };
    r = await requete(e.port, { methode: 'POST', chemin: '/m/api/appairer', entetes: P, corps: { code: r.json.lien.split('#a=')[1] } });
    assert.equal(r.statut, 200);
    const cookie = r.entetes['set-cookie'][0].split(';')[0];
    // Le mobile ne connaît ni le jeton du bureau ni ses routes.
    assert.equal((await requete(e.port, { chemin: '/m/api/sessions', entetes: { ...H, 'X-Lanceur-Jeton': s.jeton } })).statut, 401);
    assert.equal((await requete(e.port, { chemin: '/api/profils', entetes: { ...H, 'X-Lanceur-Jeton': s.jeton } })).statut, 401);
    assert.equal((await requete(e.port, { chemin: '/api/mobile', entetes: { ...H, Cookie: cookie } })).statut, 404);
    assert.equal((await requete(e.port, { methode: 'POST', chemin: '/api/mobile/revoquer', entetes: { ...P, Cookie: cookie }, corps: {} })).statut, 404);
    assert.equal((await requete(e.port, { methode: 'POST', chemin: '/api/mobile/droits', entetes: { ...P, Cookie: cookie }, corps: { repondre: true, lancer: true } })).statut, 404);
    // Le bureau ne connaît pas le cookie mobile.
    assert.equal((await requeteBureau(s.port, { chemin: '/api/profils', entetes: { Host: `127.0.0.1:${s.port}`, Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } })).statut, 403);
    r = await requete(e.port, { chemin: '/m/api/sessions', entetes: { ...H, Cookie: cookie } });
    assert.equal(r.statut, 200);
    assert.deepEqual(r.json.sessions, []);
    assert.deepEqual(r.json.droits, { repondre: false, lancer: false });
    // Lecture seule par défaut : lancer refusé.
    const lancer = (corps) => requete(e.port, { methode: 'POST', chemin: '/m/api/lancer', entetes: { ...P, Cookie: cookie }, corps });
    assert.equal((await lancer({ profil: 'api', prompt: 'Corrige le test', titre: 'Test' })).statut, 403);
    // Droits : clés exactes et booléens ; accordés depuis le bureau seulement, gardés dans config.json.
    for (const corps of [{}, { repondre: true }, { repondre: 'oui', lancer: false }, { repondre: true, lancer: true, autre: 1 }]) {
      assert.equal((await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/droits', entetes: bureau(s), corps })).statut, 400, JSON.stringify(corps));
    }
    assert.equal((await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/droits', entetes: { ...bureau(s), 'X-Lanceur-Jeton': undefined }, corps: { repondre: false, lancer: true } })).statut, 403);
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/droits', entetes: bureau(s), corps: { repondre: false, lancer: true } });
    assert.equal(r.statut, 200, r.texte);
    assert.deepEqual(r.json.droits, { repondre: false, lancer: true });
    assert.deepEqual(configEcrite().mobile, { actif: true, port: 47821, repondre: false, lancer: true });
    // Lancer depuis le téléphone : mêmes vérifications que le bureau (liste fermée), terminal intégré, rien en mode essai.
    r = await lancer({ profil: 'api', prompt: 'Corrige le test', titre: 'Test' });
    if (r.statut === 503) {
      assert.match(r.json.erreur, /terminal intégré indisponible/);
    } else {
      assert.equal(r.statut, 200, r.texte);
      assert.deepEqual(r.json, { titre: 'Test', profil: 'api', session: null, essai: true });
    }
    for (const corps of [{ profil: 'inconnu', prompt: 'x' }, { profil: 'api', prompt: 'x', cible: 'console' }, { profil: 'api', prompt: 'x', modele: 'gpt' }, { profil: 'api' }, { profil: 'api', prompt: '!id' }]) {
      assert.equal((await lancer(corps)).statut, 400, JSON.stringify(corps));
    }
    r = await requeteBureau(s.port, { chemin: '/api/mobile', entetes: bureau(s) });
    assert.equal(r.json.appareils.length, 1);
    assert.equal(r.json.appareils[0].ip, '127.0.0.1');
    assert.ok(!r.texte.includes(cookie.split('=')[1]), 'jamais de jeton dans l\'état');
    // Retirer les droits : aussitôt.
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/droits', entetes: bureau(s), corps: { repondre: false, lancer: false } });
    assert.deepEqual(r.json.droits, { repondre: false, lancer: false });
    assert.equal((await lancer({ profil: 'api', prompt: 'Corrige le test' })).statut, 403);
    // Révoquer tous les appareils.
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/revoquer', entetes: bureau(s), corps: {} });
    assert.equal(r.statut, 200);
    assert.deepEqual(r.json.appareils, []);
    assert.equal((await requete(e.port, { chemin: '/m/api/sessions', entetes: { ...H, Cookie: cookie } })).statut, 401);
    // Éteint : l'écoute se ferme, config.json garde l'intention.
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: false } });
    assert.equal(r.statut, 200);
    assert.equal(r.json.ecoute, false);
    assert.deepEqual(configEcrite().mobile, { actif: false, port: 47821, repondre: false, lancer: false });
    await assert.rejects(requete(e.port, { chemin: '/', entetes: { Host: e.hote } }), /ECONNREFUSED/);
  } finally {
    await s.arreter('fin du test');
  }
});

test('cockpit : éteindre ferme l\'écoute même quand config.json est hors règle (écriture refusée en 409)', async () => {
  const c = configEcrite();
  const s = await demarrerCockpit({ accesMobile: MOBILE_ESSAI });
  let e = null;
  try {
    let r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: true } });
    assert.equal(r.statut, 200, r.texte);
    e = s.mobile.ecoute();
    // config.json abîmé à la main pendant que l'accès écoute.
    fs.writeFileSync(FICHIER_CONFIG, `${JSON.stringify({ ...configEcrite(), cleInconnue: 1 }, null, 2)}\n`);
    r = await requeteBureau(s.port, { methode: 'POST', chemin: '/api/mobile/activer', entetes: bureau(s), corps: { actif: false } });
    assert.equal(r.statut, 409);
    assert.equal(s.mobile.serveur(), null, 'écoute fermée malgré le refus d\'écriture');
    await assert.rejects(requete(e.port, { chemin: '/', entetes: { Host: e.hote } }), /ECONNREFUSED/);
    // Fichier hors règle : lu comme le défaut, donc éteint ; la surveillance ne rouvre rien.
    s.mobile.verifier();
    await new Promise((ok) => setTimeout(ok, 50));
    assert.equal(s.mobile.serveur(), null);
  } finally {
    await s.arreter('fin du test');
    fs.writeFileSync(FICHIER_CONFIG, `${JSON.stringify({ ...c, mobile: { actif: false, port: 47821 } }, null, 2)}\n`);
  }
});

test('cockpit : allumé dans config.json, l\'écoute démarre avec le cockpit et s\'arrête avec lui ; les droits gardés valent dès le démarrage', async () => {
  const c = configEcrite();
  fs.writeFileSync(FICHIER_CONFIG, `${JSON.stringify({ ...c, mobile: { actif: true, port: 47821, repondre: true, lancer: false } }, null, 2)}\n`);
  const s = await demarrerCockpit({ accesMobile: MOBILE_ESSAI });
  let e = null;
  try {
    for (let i = 0; i < 50 && !s.mobile.ecoute(); i++) await new Promise((ok) => setTimeout(ok, 20));
    e = s.mobile.ecoute();
    assert.ok(e, 'écoute démarrée');
    assert.equal((await requete(e.port, { chemin: '/', entetes: { Host: e.hote } })).statut, 200);
    assert.deepEqual(s.mobile.droits(), { repondre: true, lancer: false });
  } finally {
    await s.arreter('fin du test');
    fs.writeFileSync(FICHIER_CONFIG, `${JSON.stringify({ ...c, mobile: { actif: false, port: 47821 } }, null, 2)}\n`);
  }
  await assert.rejects(requete(e.port, { chemin: '/', entetes: { Host: e.hote } }), /ECONNREFUSED/);
});

test('config.json : mobile (actif et port exigés, repondre et lancer facultatifs, booléens, rien d\'autre), éteint et en lecture seule par défaut', () => {
  assert.deepEqual(noyau.configParDefaut().mobile, { actif: false, port: 47821, repondre: false, lancer: false });
  for (const m of [null, [], {}, { actif: true }, { actif: 'oui', port: 47821 }, { actif: true, port: 80 }, { actif: true, port: 70000 }, { actif: true, port: 1.5 },
    { actif: true, port: 47821, hote: '0.0.0.0' }, { actif: true, port: 47821, repondre: 'oui' }, { actif: true, port: 47821, lancer: 1 }, { actif: true, port: 47821, texteLibre: true }]) {
    assert.throws(() => noyau.validerMobile(m), /mobile/, JSON.stringify(m));
  }
  for (const m of [{ actif: true, port: 47821 }, { actif: false, port: 47821, repondre: true }, { actif: true, port: 47821, repondre: false, lancer: true }]) noyau.validerMobile(m);
  assert.throws(() => noyau.validerConfig({ version: 1, mobile: { actif: true, port: 47821, ecoute: '0.0.0.0' } }), /mobile/);
  assert.deepEqual(noyau.validerConfig({ version: 1, mobile: { actif: true, port: 47821 } }).mobile, { actif: true, port: 47821, repondre: false, lancer: false });
});

// ---------------------------------------------------------------------------
// Avec le vrai Tailscale de ce poste (sauté sinon) : écoute HTTPS sur l'adresse 100.x seule, jamais sur 127.0.0.1 ni le
// LAN. L'adresse et le nom viennent de `tailscale status` ; le certificat est celui d'essai (jamais `tailscale cert` dans
// les tests : il publierait le nom du poste dans les journaux des certificats).

test('mobile : vraie adresse Tailscale de ce poste (HTTPS sur elle seule, 401 sans appareil)', async (t) => {
  let vrai;
  try {
    vrai = await mobile.lireEtatTailscale();
  } catch (e) {
    t.skip(`Tailscale absent : ${e.message}`);
    return;
  }
  const detecte = mobile.detecterTailscale(os.networkInterfaces(), { ipsConfirmees: vrai.ips });
  if (detecte.erreur || !mobile.NOM_TS.test(vrai.nom)) {
    t.skip(`Tailscale incomplet : ${detecte.erreur || 'pas de nom MagicDNS'}`);
    return;
  }
  const cert = certificatEssai(vrai.nom);
  const { actions } = fausseActions();
  const m = mobile.creerAccesMobile({ config: () => ({ actif: true, port: 47821 }), actions, entetes, portEcoute: 0, etatTailscale: async () => vrai, certificat: async () => cert });
  await m.demarrer();
  try {
    const e = m.ecoute();
    assert.equal(e.adresse, detecte.ip);
    assert.equal(m.serveur().address().address, detecte.ip);
    assert.ok(mobile.estCgnat(e.adresse));
    // Depuis ce poste, par l'adresse Tailscale (l'appelant est alors 100.x lui-même) : la page, puis 401 sans appareil.
    const page = await requete(e.port, { hote: e.adresse, chemin: '/', entetes: { Host: e.hote }, nomTls: vrai.nom, ca: cert.cert });
    assert.equal(page.statut, 200);
    const r = await requete(e.port, { hote: e.adresse, chemin: '/m/api/sessions', entetes: { Host: e.hote, 'X-Kaona-Mobile': '1' }, nomTls: vrai.nom, ca: cert.cert });
    assert.equal(r.statut, 401);
    // Ni 127.0.0.1, ni une adresse du réseau local : rien n'écoute sur ce port.
    await assert.rejects(requete(e.port, { chemin: '/', entetes: { Host: e.hote }, nomTls: vrai.nom, ca: cert.cert }), /ECONNREFUSED/);
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal && !mobile.estCgnat(a.address));
    if (lan) {
      await assert.rejects(new Promise((ok, ko) => {
        const c = net.connect({ host: lan.address, port: e.port }, () => { c.destroy(); ok(); });
        c.on('error', ko);
        c.setTimeout(2000, () => { c.destroy(); ko(new Error('délai')); });
      }));
    }
  } finally {
    await m.fermer();
  }
});

// Aucun bloc PEM réel (clé ou certificat) ne traîne dans le dépôt : le certificat d'essai est fabriqué en mémoire.
test('mobile : aucune clé ni certificat dans le dépôt (le certificat d\'essai est fabriqué en mémoire)', () => {
  const bloc = /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----\r?\n[A-Za-z0-9+/=]{40,}/;
  for (const f of ['acces-mobile.js', 'test-mobile.js', 'test.js', 'fixtures/certificat-essai.js', 'public/mobile.js', 'docs/ACCES-MOBILE.md']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, f), 'utf8'), bloc, f);
  }
  // Deux fabrications : deux clés différentes (rien de figé).
  assert.notEqual(certificatEssai(NOM_ESSAI).key, certificatEssai(NOM_ESSAI).key);
  assert.ok(new crypto.X509Certificate(CERT.cert).checkHost(NOM_ESSAI));
});
