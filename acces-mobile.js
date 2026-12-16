'use strict';
// Accès mobile distant (opt-in, réseau Tailscale seulement, HTTPS seulement) : un second serveur, distinct du cockpit,
// pour suivre les sessions depuis un téléphone. Voir docs/ACCES-MOBILE.md (modèle de menace, liste des routes, limites).
// - Éteint par défaut (config.json : mobile.actif = false) : ce serveur n'existe pas, le cockpit n'écoute que sur
//   127.0.0.1. Allumé dans Paramètres, il écoute en plus sur l'adresse IPv4 Tailscale de ce poste (100.64.0.0/10) et sur
//   elle seule : jamais 0.0.0.0, jamais l'adresse du réseau local. Si l'adresse disparaît ou change, il s'arrête (et tous
//   les appareils sont révoqués).
// - (Audit P1-2) Détection stricte : l'interface nommée « Tailscale » (Windows) ou « tailscale0 » (Linux), une utunN
//   sous macOS ; l'adresse est ensuite confirmée par Tailscale lui-même (`tailscale status --json`, binaire par chemin
//   fixe, sans shell). Une autre interface en 100.64.0.0/10 (modem d'opérateur, Cloudflare WARP, NetBird) n'est jamais
//   prise, même seule.
// - (Audit P1-1) HTTPS seulement, avec le certificat de `tailscale cert` pour le nom MagicDNS du poste (*.ts.net) :
//   sans certificat, l'accès reste éteint et Paramètres dit quoi faire. Il n'existe aucun HTTP en clair, ni en lecture
//   ni en écriture. Cookie `__Host-` (Secure; HttpOnly; SameSite=Strict; Path=/), HSTS, SNI, Host et Origin exacts sur
//   le nom *.ts.net et le port.
// - Chaque requête est revérifiée : arrivée sur l'adresse Tailscale écoutée (socket.localAddress), appelant dans
//   100.64.0.0/10, nom TLS (SNI) et Host exacts (contre le rebinding DNS), puis blocage temporaire de l'appelant après
//   des échecs répétés.
// - Authentification propre à ce serveur, jamais celle du cockpit (ni X-Lanceur-Jeton, ni le cookie du bureau) :
//   l'appairage se fait depuis Paramètres (127.0.0.1 seulement) par un code QR / lien, ou un code court, à usage unique,
//   valable 2 minutes, échangé par POST contre un jeton d'appareil (256 bits). Seule l'empreinte SHA-256 du jeton est
//   gardée, en mémoire (jamais dans config.json ni le journal) : un redémarrage du cockpit révoque tout.
// - (Audit P2-2) Le jeton est lié à l'adresse Tailscale de l'appareil qui l'a obtenu : présenté depuis une autre
//   adresse, il est révoqué. Paramètres affiche cette adresse (et le nom du nœud quand Tailscale le donne).
// - (Audit P2-1) Lecture seule par défaut : sessions et dernières lignes. Deux droits à part, éteints tant qu'ils ne
//   sont pas cochés dans Paramètres : « répondre » (une option de menu réellement affichée, par son chiffre, et Fermer)
//   et « lancer » (import d'un lot, lancement d'une carte dans un terminal intégré). Aucun texte libre n'est tapé dans
//   un terminal depuis le téléphone ; un texte ou un prompt qui commence par « ! » ou « / » est refusé.
// - Chaque appel /m/api/ exige aussi l'en-tête X-Kaona-Mobile (une page d'une autre origine ne peut pas le poser sans
//   CORS, que ce serveur ne répond jamais), et chaque POST l'Origin exact et du JSON. Aucun WebSocket : 401 ou 403.
// - Tout texte venu des terminaux passe par masquerSecrets côté serveur avant de partir (avant le filtre du bruit), et
//   les chemins d'utilisateur, e-mails et adresses Tailscale sont remplacés ; les messages d'erreur aussi. La vue d'une
//   session est une liste fermée de champs : ni dossier, ni pid, ni compte, ni identifiant interne.

const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const noyau = require('./noyau');
const suivi = require('./suivi');
const bilanSession = require('./bilan-session');
const qr = require('./qr');

const PUBLIC = path.join(__dirname, 'public');
const PORT_DEFAUT = 47821;
// (Audit P1-1, P3-2) Préfixe __Host- : Secure, Path=/, sans Domain (le navigateur le refuse autrement) ; le port dans le
// nom, et seul ce nom exact compte (un cookie d'un autre port ou d'un autre service est ignoré, jamais un échec).
const PREFIXE_COOKIE = '__Host-kaona_mobile_';
const ENTETE_MOBILE = 'x-kaona-mobile';
const HSTS = 'max-age=31536000';
// Appairage : un seul à la fois, 2 minutes, 5 essais faux au plus ; un lien (256 bits, base64url) et un code court à
// taper (8 caractères Crockford, 40 bits), l'un ou l'autre, une seule fois.
const APPAIRAGE_DUREE_MS = 2 * 60 * 1000;
const APPAIRAGE_ESSAIS_MAX = 5;
const ALPHABET_CODE = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// Appareils : 4 au plus, 24 heures chacun (puis nouvel appairage).
const APPAREILS_MAX = 4;
const APPAREIL_DUREE_MS = 24 * 60 * 60 * 1000;
// Échecs (code d'appairage faux, jeton inconnu ou périmé) : 5 en 10 minutes bloquent l'appelant 15 minutes ; 20 en
// 10 minutes, tous appelants confondus, ferment l'appairage 15 minutes (le code en cours est annulé).
const ECHECS_MAX = 5;
const ECHECS_GLOBAL_MAX = 20;
const FENETRE_ECHECS_MS = 10 * 60 * 1000;
const BLOCAGE_MS = 15 * 60 * 1000;
const APPELANTS_MAX = 256;
const SURVEILLANCE_MS = 15000;
// Un redémarrage automatique raté (certificat, Tailscale) n'est retenté qu'après 5 minutes ; le certificat est
// renouvelé quand il lui reste moins de 14 jours.
const ESSAI_APRES_ECHEC_MS = 5 * 60 * 1000;
const CERT_RENOUVELER_MS = 14 * 24 * 60 * 60 * 1000;
const CERT_ESSAI_APRES_ECHEC_MS = 60 * 60 * 1000;
const TAILSCALE_DELAI_MS = 10000;
const TAILSCALE_CERT_DELAI_MS = 120000;
const CORPS_MAX = 256 * 1024;
const LIGNES_DEFAUT = 40;
const LIGNES_BORNES = [5, 120];
const TAMPON_LU = 96 * 1024;
// (Audit P3-1) Une ligne est bornée avant tout motif : aucune expression ne voit plus de 2000 caractères d'un coup.
const LIGNE_MAX = 2000;
const EVENEMENTS_MAX = 12;
const ID_TERMINAL = /^[0-9a-f]{16}$/;
const MASQUE = bilanSession.MASQUE;
const DEBUT_CLE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const FIN_CLE = /-----END [A-Z ]*PRIVATE KEY-----/;
// Nom MagicDNS du poste : des étiquettes DNS, terminé par .ts.net.
const NOM_TS = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/;
const FICHIERS = {
  '/': { fichier: 'mobile.html', type: 'text/html; charset=utf-8' },
  '/mobile.js': { fichier: 'mobile.js', type: 'text/javascript; charset=utf-8' },
  '/mobile.css': { fichier: 'mobile.css', type: 'text/css; charset=utf-8' },
  '/icone.png': { fichier: 'icone.png', type: 'image/png', binaire: true },
  // La police Inter de la suite, servie d'ici (aucune autre origine).
  '/fonts/inter-latin.woff2': { fichier: 'fonts/inter-latin.woff2', type: 'font/woff2', binaire: true },
  '/fonts/inter-latin-ext.woff2': { fichier: 'fonts/inter-latin-ext.woff2', type: 'font/woff2', binaire: true },
};
const ROUTES_GET = ['/m/api/sessions', '/m/api/lignes'];
const ROUTES_POST = ['/m/api/appairer', '/m/api/repondre', '/m/api/fermer', '/m/api/extraire', '/m/api/lancer', '/m/api/deconnecter'];
const DROITS = ['repondre', 'lancer'];

// ---------------------------------------------------------------------------
// Adresses

// Une adresse IPv4 telle que Node la donne (« ::ffff:100.64.1.2 » pour une IPv4 vue par une socket IPv6) : la forme
// pointée, ou null.
function normaliserIp(adresse) {
  const a = String(adresse || '').replace(/^::ffff:/i, '');
  return /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(a) && a.split('.').every((o) => Number(o) <= 255 && String(Number(o)) === o) ? a : null;
}

// 100.64.0.0/10 (CGNAT, l'espace des adresses Tailscale) : 100.64.0.0 à 100.127.255.255.
function estCgnat(adresse) {
  const a = normaliserIp(adresse);
  if (!a) return false;
  const [o1, o2] = a.split('.').map(Number);
  return o1 === 100 && o2 >= 64 && o2 <= 127;
}

// (Audit P1-2, P3-6) Les seuls noms d'interface pris pour Tailscale, en entier (jamais une sous-chaîne) : « Tailscale »
// sous Windows, « tailscale0 » sous Linux ; sous macOS, une utunN, toujours confirmée par Tailscale.
const UTUN = /^utun\d{1,3}$/;
const nomsTailscale = (plateforme) => (plateforme === 'win32' ? ['Tailscale'] : ['tailscale0']);
const interfaceAttendue = (plateforme) => (plateforme === 'darwin' ? 'utunN (macOS)' : `« ${nomsTailscale(plateforme)[0]} »`);

// Les adresses candidates : IPv4, pas internes, dans 100.64.0.0/10, sur une interface Tailscale de la plateforme.
function candidatsTailscale(interfaces, plateforme = process.platform) {
  const accepte = plateforme === 'darwin' ? (nom) => UTUN.test(nom) : (nom) => nomsTailscale(plateforme).includes(nom);
  const candidates = [];
  for (const [nom, adresses] of Object.entries(interfaces || {})) {
    if (!accepte(nom)) continue;
    for (const a of adresses || []) {
      const famille = a && (a.family === 'IPv4' || a.family === 4);
      if (famille && !a.internal && estCgnat(a.address)) candidates.push({ ip: normaliserIp(a.address), interface: nom });
    }
  }
  return candidates;
}

const erreurAucuneAdresse = (plateforme) => `aucune adresse Tailscale (100.64.0.0/10) sur l'interface ${interfaceAttendue(plateforme)} : démarre Tailscale, puis réessaie (une autre interface en 100.64.0.0/10, d'opérateur ou d'un autre VPN, n'est jamais prise)`;

// L'adresse Tailscale de ce poste. `ipsConfirmees` : les adresses IPv4 que Tailscale donne pour ce poste (tailscale
// status) ; exigées sous macOS, où le nom utunN ne suffit pas. Renvoie { ip, interface } ou { erreur }.
function detecterTailscale(interfaces = os.networkInterfaces(), { plateforme = process.platform, ipsConfirmees = null } = {}) {
  let candidates = candidatsTailscale(interfaces, plateforme);
  if (!candidates.length) return { erreur: erreurAucuneAdresse(plateforme) };
  if (ipsConfirmees !== null) {
    candidates = candidates.filter((c) => ipsConfirmees.includes(c.ip));
    if (!candidates.length) return { erreur: 'adresse de l\'interface non confirmée par Tailscale (tailscale status) : accès mobile refusé' };
  } else if (plateforme === 'darwin') {
    return { erreur: 'macOS : l\'adresse utunN doit être confirmée par Tailscale (tailscale status) : accès mobile refusé' };
  }
  if (candidates.length > 1) return { erreur: `plusieurs adresses Tailscale candidates (${candidates.map((c) => c.interface).join(', ')}) : accès mobile refusé` };
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Tailscale lui-même : binaire par chemin fixe (jamais par le PATH), sans shell, avec délai.

function cheminsTailscale(plateforme = process.platform) {
  if (plateforme === 'win32') return ['C:\\Program Files\\Tailscale\\tailscale.exe'];
  if (plateforme === 'darwin') return ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale'];
  return ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale'];
}

function executerTailscale(args, { plateforme = process.platform, delaiMs = TAILSCALE_DELAI_MS } = {}) {
  return new Promise((ok, ko) => {
    const chemins = cheminsTailscale(plateforme);
    const exe = chemins.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } });
    if (!exe) {
      ko(new noyau.ErreurLanceur(`Tailscale introuvable (${chemins.join(', ')}) : installe Tailscale, puis réessaie`, 409));
      return;
    }
    execFile(exe, args, { windowsHide: true, shell: false, timeout: delaiMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, sortie, erreurs) => {
      if (!err) { ok(String(sortie)); return; }
      const texte = String(erreurs || err.message || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 300);
      ko(new noyau.ErreurLanceur(`tailscale ${args[0]} : ${err.killed ? 'délai dépassé' : texte || 'échec'}`, 409));
    });
  });
}

// L'état de ce poste vu par Tailscale : ses adresses IPv4 et son nom MagicDNS (sans le point final).
async function lireEtatTailscale({ plateforme = process.platform } = {}) {
  const sortie = await executerTailscale(['status', '--json'], { plateforme });
  let d;
  try { d = JSON.parse(sortie); } catch { throw new noyau.ErreurLanceur('tailscale status : réponse illisible', 409); }
  if (!d || d.BackendState !== 'Running') throw new noyau.ErreurLanceur(`Tailscale n'est pas connecté (${String(d && d.BackendState).slice(0, 30)}) : connecte-toi, puis réessaie`, 409);
  const self = d.Self || {};
  const ips = (Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).map(normaliserIp).filter((ip) => ip && estCgnat(ip));
  return { ips, nom: String(self.DNSName || '').replace(/\.$/, '').toLowerCase() };
}

// Certificat du nom MagicDNS (Let's Encrypt, par Tailscale) : écrit sur la sortie standard, jamais sur le disque.
async function certificatTailscale(nom, { plateforme = process.platform } = {}) {
  const sortie = await executerTailscale(['cert', '--cert-file', '-', '--key-file', '-', nom], { plateforme, delaiMs: TAILSCALE_CERT_DELAI_MS });
  const certs = sortie.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g);
  const cle = sortie.match(/-----BEGIN (?:EC |RSA )?PRIVATE KEY-----[A-Za-z0-9+/=\s]+?-----END (?:EC |RSA )?PRIVATE KEY-----/);
  if (!certs || !cle) throw new noyau.ErreurLanceur('tailscale cert : certificat ou clé absents de la réponse', 409);
  return { cert: `${certs.join('\n')}\n`, key: `${cle[0]}\n` };
}

// Le nom du nœud Tailscale d'un appareil (tailscale whois), pour Paramètres : rien de plus, null si inconnu.
async function nomNoeudTailscale(ip, { plateforme = process.platform } = {}) {
  if (!estCgnat(ip)) return null;
  const d = JSON.parse(await executerTailscale(['whois', '--json', ip], { plateforme }));
  const n = d && d.Node ? d.Node.ComputedName || (d.Node.Hostinfo && d.Node.Hostinfo.Hostname) || d.Node.Name : null;
  return n ? String(n).replace(/\.$/, '') : null;
}

const consigneCertificat = (raison) => `certificat HTTPS indisponible (${raison}). Dans la console d'administration Tailscale, active MagicDNS et « HTTPS Certificates » (onglet DNS), vérifie que « tailscale cert » marche sur ce poste, puis réessaie. Sans certificat, l'accès mobile reste éteint : jamais de HTTP en clair`;

// Le certificat doit valoir pour ce nom, aller avec sa clé et ne pas être expiré. Renvoie son échéance (ms).
function verifierCertificat({ cert, key } = {}, nom, maintenant = Date.now()) {
  let x;
  let k;
  try {
    x = new crypto.X509Certificate(cert);
    k = crypto.createPrivateKey(key);
  } catch {
    throw new noyau.ErreurLanceur(consigneCertificat('certificat ou clé illisible'), 409);
  }
  if (!x.checkHost(nom)) throw new noyau.ErreurLanceur(consigneCertificat(`certificat émis pour un autre nom que ${nom}`), 409);
  if (!x.checkPrivateKey(k)) throw new noyau.ErreurLanceur(consigneCertificat('la clé ne correspond pas au certificat'), 409);
  const fin = Date.parse(x.validTo);
  if (!(fin > maintenant)) throw new noyau.ErreurLanceur(consigneCertificat('certificat expiré'), 409);
  return fin;
}

// ---------------------------------------------------------------------------
// Ce qui sort vers le téléphone

// Le même filtre que la page (terminaux-vue.js, masquerSecrets) et que le bilan pour Gemini (bilan-session.js) : une
// ligne qui ressemble à un secret est remplacée en entier, un bloc de clé privée aussi.
function masquerSecrets(texte) {
  let dansCle = false;
  return String(texte === null || texte === undefined ? '' : texte).split('\n').map((l) => {
    if (DEBUT_CLE.test(l)) dansCle = true;
    if (dansCle) {
      if (FIN_CLE.test(l)) dansCle = false;
      return MASQUE;
    }
    return bilanSession.ligneSecrete(l) ? MASQUE : l;
  }).join('\n');
}

// Une adresse de réseau privé (100.64.0.0/10) ne masque pas toute la ligne pour le téléphone : elle est remplacée avant le filtre.
const ADRESSE_TAILSCALE = /(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d)/g;

// (Audit P3-5) Ce que le téléphone n'a pas à lire, même sans secret : le dossier de l'utilisateur (remplacé par ~),
// les e-mails, les adresses Tailscale. Motifs bornés, sans quantificateurs qui se chevauchent.
function anonymiser(texte) {
  return String(texte)
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\\/\s"'<>|:*?]{1,100}/gi, '~')
    .replace(/(?<![A-Za-z0-9_.~-])\/(?:Users|home)\/[^/\s"'<>|:*?]{1,100}/g, '~')
    .replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g, '(e-mail)')
    .replace(ADRESSE_TAILSCALE, '100.x.x.x');
}

// (Audit P3-5) Un message d'erreur pour le téléphone : sans chemin (remplacé), sans la liste des profils ou comptes
// valides, anonymisé, court.
function messageMobile(message) {
  return anonymiser(String(message || '').slice(0, LIGNE_MAX)
    .replace(/\s*[.(]\s*(?:profils|comptes) valides\s*:[^)\n]*\)?/gi, '')
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:\\[^\s"'<>|]{0,300}/g, '(chemin)')
    .replace(/(?<![\w.~:/-])~?\/[^\s"'<>|/]{1,100}(?:\/[^\s"'<>|/]{1,100}){1,30}\/?/g, '(chemin)'))
    .slice(0, 300);
}

const masque = (t) => (typeof t === 'string' ? anonymiser(masquerSecrets(t.replace(ADRESSE_TAILSCALE, '100.x.x.x'))) : null);

// Le bruit des redessins de Claude Code, illisible sur un téléphone : images du spinner et compteurs (« ✻ Grooving… »,
// « 416 thinking with low effort », « · 7s · ↓ 985 tokens », un chiffre ou une lettre seuls), pied de page et invite vide,
// astuces. Restent les messages (●), les résultats d'outils (⎿), les options d'un menu (« 3. No ») et les fins de tour.
// (Audit P3-1) Jamais deux \s* de suite ni « \s*.* » : les lignes arrivent sans blancs de fin (trimEnd).
const BRUIT = [
  /^\s*(?:[✢✶✻✽*·]\s*)?[A-Z][a-z]+(?:ing|ed)…/,
  /thinking with \w+ effort|thought for \d+s\)/,
  /↓\s*[\d.]+k?\s/,
  // Invite vide, puis pied de page : des formes complètes de Claude Code, pas un mot isolé (« src/advisor.js » reste).
  /^\s*[❯>]$/,
  /shift\+tab to cycle|\? for shortcuts|← for agents|· \/effort|· \/advisor$|· esc to interrupt\)?$|of your (?:weekly|daily|session|\d+-hour) limit/,
  /^\s*(?:⎿\s*)?Tip:/,
];
const OPTION_MENU = /^\s*(?:[❯>]\s*)?\d+\.\s+\S/;
const lettres = (l) => (l.match(/\p{L}/gu) || []).length;
function bruit(l) {
  if (OPTION_MENU.test(l) || /⎿/.test(l) && !/Tip:/.test(l)) return false;
  return lettres(l) < 2 || BRUIT.some((m) => m.test(l));
}

// (Audit P2-3) Un secret replié par le terminal, ou coupé par un déplacement de curseur, s'étale sur plusieurs lignes.
// Une suite de lignes sans espace faites de caractères de jeton (avec un chiffre, une casse mêlée ou + / = _) est
// masquée en entier si l'une d'elles l'est, si elle touche une ligne masquée, ou si ses morceaux recollés ressemblent à
// un secret.
const SUITE_JETON = /^\s*[A-Za-z0-9+/=_.~-]{4,}$/;
const fragmentJeton = (l) => SUITE_JETON.test(l) && (/\d/.test(l) || /[a-z][A-Z]/.test(l) || /[+/=_]/.test(l));
function masquerSuites(brutes, masquees) {
  const sortie = masquees.slice();
  for (let i = 0; i < brutes.length;) {
    if (!fragmentJeton(brutes[i])) { i += 1; continue; }
    let j = i;
    while (j < brutes.length && fragmentJeton(brutes[j])) j += 1;
    const voisine = (i > 0 && masquees[i - 1] === MASQUE) || (j < brutes.length && masquees[j] === MASQUE);
    const dedans = masquees.slice(i, j).includes(MASQUE);
    const recolle = brutes.slice(i, j).map((l) => l.trim()).join('').slice(0, 8 * LIGNE_MAX);
    if (voisine || dedans || (j - i > 1 && bilanSession.ligneSecrete(recolle))) for (let k = i; k < j; k++) sortie[k] = MASQUE;
    i = j;
  }
  return sortie;
}

// Les dernières lignes lisibles d'un terminal : la fin du tampon, sans séquences d'échappement ni décor, masquée PUIS
// filtrée (sans lignes vides, sans bruit de redessin, sans répétitions de suite), anonymisée.
function dernieresLignes(tampon, n = LIGNES_DEFAUT) {
  const net = suivi.nettoyer(String(tampon || '').slice(-TAMPON_LU)).replace(ADRESSE_TAILSCALE, '100.x.x.x');
  const brutes = net.split('\n').map((l) => (l.length > LIGNE_MAX ? l.slice(0, LIGNE_MAX) : l).trimEnd());
  // Masquer tout le texte lu d'abord : un bloc de clé privée dont le début est au-dessus de la coupe, ou sur une ligne
  // qui serait retirée comme bruit, reste masqué jusqu'à sa dernière ligne (même courte).
  const masquees = masquerSuites(brutes, masquerSecrets(brutes.join('\n')).split('\n'));
  // Une fin de clé sans son début (coupé par la limite du tampon) masque aussi tout ce qui la précède.
  const finCle = brutes.findIndex((l) => FIN_CLE.test(l));
  if (finCle > 0 && !brutes.slice(0, finCle).some((l) => DEBUT_CLE.test(l))) {
    for (let i = 0; i < finCle; i++) masquees[i] = MASQUE;
  }
  const lignes = [];
  for (const l of masquees) {
    if (!l.trim() || (l !== MASQUE && bruit(l)) || l === lignes[lignes.length - 1]) continue;
    lignes.push(l);
  }
  return lignes.slice(-n).map(anonymiser).join('\n');
}

// La vue d'une session pour le téléphone, en liste fermée de champs : ni dossier, ni pid, ni compte, ni tâche, ni id de
// session Claude. Les textes lus dans la sortie passent par masquerSecrets et anonymiser.
function vueSession(v) {
  const a = v.attente;
  return {
    id: v.id,
    titre: masque(v.titre || v.label || v.profil) || '',
    profil: v.profil,
    statut: v.statut,
    etape: v.etape,
    etapeNom: v.etapeNom,
    action: masque(v.action),
    attente: a ? {
      type: a.type,
      texte: masque(a.texte),
      options: (a.options || []).slice(0, 6).map((o) => ({ n: String(o.n), texte: masque(o.texte) })),
      surlignee: masque(a.surlignee),
    } : null,
    fond: masque(v.fond),
    bilan: masque(v.bilan),
    resume: masque(v.resume),
    pr: Number.isInteger(v.pr) ? v.pr : null,
    depot: v.depot ? { branche: masque(v.depot.branche), pr: Number.isInteger(v.depot.pr) ? v.depot.pr : null, ci: v.depot.ci === 'active' || v.depot.ci === 'aucune' ? v.depot.ci : null } : null,
    modele: v.modele,
    effort: v.effort,
    orchestrateur: Boolean(v.orchestrateur),
    debut: v.debut,
    fin: v.fin,
    code: v.code,
  };
}

// ---------------------------------------------------------------------------
// Secrets

const base64url = (octets) => octets.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const empreinte = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function codeCourt() {
  const octets = crypto.randomBytes(8);
  let c = '';
  for (const o of octets) c += ALPHABET_CODE[o & 31];
  return c;
}

// Ce que tape l'utilisateur : majuscules, sans espaces ni tirets ; I, L, O, U lus comme Crockford (1, 1, 0, V).
function normaliserCode(propose) {
  return String(propose).toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0').replace(/U/g, 'V');
}

// (Audit P3-2) Les valeurs des cookies de ce nom exact (10 au plus) ; les autres noms sont ignorés.
function cookiesNommes(entete, nom) {
  if (typeof entete !== 'string' || entete.length > 8192) return [];
  const valeurs = [];
  for (const morceau of entete.split(';')) {
    const i = morceau.indexOf('=');
    if (i > 0 && morceau.slice(0, i).trim() === nom && valeurs.length < 10) valeurs.push(morceau.slice(i + 1).trim());
  }
  return valeurs;
}

// ---------------------------------------------------------------------------
// Limiteur : échecs par appelant (Map bornée) et en tout.

function creerLimiteur({ horloge = Date.now, max = ECHECS_MAX, globalMax = ECHECS_GLOBAL_MAX, fenetreMs = FENETRE_ECHECS_MS, blocageMs = BLOCAGE_MS, appelantsMax = APPELANTS_MAX } = {}) {
  const appelants = new Map();
  let globaux = [];
  let verrouGlobal = 0;
  const recents = (liste, t) => liste.filter((x) => t - x < fenetreMs);
  return {
    bloque(ip) {
      const e = appelants.get(ip);
      return Boolean(e && e.jusqua > horloge());
    },
    // Appairage fermé pour tous (trop d'échecs en tout).
    verrouille: () => verrouGlobal > horloge(),
    // Note un échec ; renvoie { bloque, global } (global : le seuil de tous les appelants vient d'être atteint).
    echec(ip) {
      const t = horloge();
      let e = appelants.get(ip);
      if (!e) {
        while (appelants.size >= appelantsMax) appelants.delete(appelants.keys().next().value);
        e = { echecs: [], jusqua: 0 };
        appelants.set(ip, e);
      }
      e.echecs = recents(e.echecs, t);
      e.echecs.push(t);
      if (e.echecs.length >= max) { e.jusqua = t + blocageMs; e.echecs = []; }
      globaux = recents(globaux, t);
      globaux.push(t);
      let global = false;
      if (globaux.length >= globalMax) { verrouGlobal = t + blocageMs; globaux = []; global = true; }
      return { bloque: e.jusqua > t, global };
    },
    reussite(ip) { appelants.delete(ip); },
    vider() { appelants.clear(); globaux = []; verrouGlobal = 0; },
  };
}

// ---------------------------------------------------------------------------
// Le serveur mobile

// `config()` : { actif, port, repondre, lancer } (config.json). `actions` : ce que le cockpit permet d'ici (voir
// serveur.js). `entetes(type)` : les en-têtes de sécurité du cockpit (CSP stricte, nosniff…).
// Pour les tests seulement (jamais depuis une requête, jamais depuis config.json) : `plateforme`, `interfaces`,
// `etatTailscale`, `certificat`, `nomNoeud`, `hoteEcoute` (écouter ailleurs que sur l'adresse détectée), `portEcoute`,
// `pairAutorise`, `appelant`, `horloge`, `surveillanceMs`.
function creerAccesMobile({
  config,
  actions,
  entetes,
  journal = () => {},
  plateforme = process.platform,
  interfaces = () => os.networkInterfaces(),
  etatTailscale = () => lireEtatTailscale({ plateforme }),
  certificat = (nom) => certificatTailscale(nom, { plateforme }),
  nomNoeud = (ip) => nomNoeudTailscale(ip, { plateforme }),
  hoteEcoute = null,
  portEcoute = null,
  pairAutorise = estCgnat,
  appelant = null,
  horloge = Date.now,
  surveillanceMs = SURVEILLANCE_MS,
} = {}) {
  // L'adresse d'essai ne peut être que la boucle locale : jamais 0.0.0.0 ni une autre adresse, même dans un test.
  if (hoteEcoute !== null && hoteEcoute !== '127.0.0.1') throw new noyau.ErreurLanceur('accès mobile : adresse d\'essai 127.0.0.1 seulement', 500);
  const limiteur = creerLimiteur({ horloge });
  const ipAppelant = appelant || ((req) => normaliserIp(req.socket && req.socket.remoteAddress));
  // Chaque arrêt change de génération : un démarrage en cours lancé avant lui referme son écoute au lieu de l'ouvrir.
  let generation = 0;
  // empreinte du jeton -> { id, cree, expire, vu, agent, ip, noeud }
  const appareils = new Map();
  let appairage = null;
  let serveur = null;
  // { adresse, port, nom, hote, origine, ip, interface, cookie, certificatExpire }
  let ecoute = null;
  let raison = null;
  let demarrage = null;
  let minuterie = null;
  // (Audit P3-4) Écoute voulue : par un geste dans Paramètres ou au lancement du cockpit, jamais par la seule lecture
  // de config.json. La surveillance ne rouvre que ce qu'elle a fermé elle-même (adresse disparue puis revenue).
  let voulu = false;
  let prochainEssai = 0;
  let renouvellement = null;
  let prochainRenouvellement = 0;
  // (Audit P2-1) Droits du téléphone, lus au démarrage du cockpit puis changés par Paramètres seulement.
  let droits = { repondre: false, lancer: false };
  try {
    const c = config();
    droits = { repondre: c.repondre === true, lancer: c.lancer === true };
  } catch { /* config.json hors règle : lecture seule */ }
  // Ce que les téléphones ont fait (Paramètres l'affiche) : les derniers événements, sans contenu.
  const evenements = [];

  const entetesMobile = (type) => ({ ...entetes(type), 'Strict-Transport-Security': HSTS });
  const repondre = (res, statut, objet, plus = {}) => {
    res.writeHead(statut, { ...entetesMobile('application/json; charset=utf-8'), ...plus });
    res.end(JSON.stringify(objet));
  };
  const attributsCookie = 'Path=/; Secure; HttpOnly; SameSite=Strict';
  const effacerCookie = () => `${ecoute.cookie}=; ${attributsCookie}; Max-Age=0`;

  function noter(type, appareil, detail = null) {
    evenements.push({ t: horloge(), type, appareil: appareil ? appareil.id : null, ip: appareil ? appareil.ip : null, detail });
    while (evenements.length > EVENEMENTS_MAX) evenements.shift();
  }

  function purger() {
    const t = horloge();
    for (const [h, a] of appareils) if (a.expire <= t) appareils.delete(h);
    if (appairage && appairage.expire <= t) appairage = null;
  }

  function revoquerTout(raisonJournal = 'révocation demandée dans Paramètres') {
    const n = appareils.size;
    appareils.clear();
    appairage = null;
    if (serveur) serveur.closeAllConnections();
    if (n || raisonJournal) journal(`[mobile] ${n} appareil${n > 1 ? 's' : ''} révoqué${n > 1 ? 's' : ''} (${raisonJournal})`);
    return n;
  }

  // L'appareil d'une requête (cookie de ce nom exact, jeton lié à l'adresse de l'appelant), ou null. `presente` : un
  // cookie de ce nom était là ; `unique` : une seule fois (seul ce cas compte comme un échec).
  function authentifier(req, distante) {
    if (!ecoute) return { appareil: null, presente: false, unique: false };
    const valeurs = cookiesNommes(req.headers.cookie, ecoute.cookie);
    if (!valeurs.length) return { appareil: null, presente: false, unique: false };
    purger();
    for (const v of valeurs) {
      if (!/^[0-9a-f]{64}$/.test(v)) continue;
      const cle = empreinte(v);
      const a = appareils.get(cle);
      if (!a) continue;
      // (Audit P2-2) Présenté depuis une autre adresse que celle de l'appairage : jeton volé, appareil révoqué.
      if (a.ip !== distante) {
        appareils.delete(cle);
        noter('jeton-ailleurs', a, distante);
        journal(`[mobile] jeton de l'appareil ${a.id} présenté depuis une autre adresse (${distante}, appairé depuis ${a.ip}) : appareil révoqué`);
        return { appareil: null, presente: true, unique: true };
      }
      a.vu = horloge();
      return { appareil: a, cle, presente: true, unique: true };
    }
    return { appareil: null, presente: true, unique: valeurs.length === 1 };
  }

  // Appairage émis depuis Paramètres (127.0.0.1 seulement) : remplace le précédent.
  function emettreAppairage() {
    if (!ecoute) throw new noyau.ErreurLanceur(`accès mobile éteint${raison ? ` : ${raison}` : ''}`, 409);
    if (limiteur.verrouille()) throw new noyau.ErreurLanceur('appairage fermé 15 minutes : trop de codes faux', 429);
    purger();
    if (appareils.size >= APPAREILS_MAX) throw new noyau.ErreurLanceur(`${APPAREILS_MAX} appareils au plus : révoque-les avant d'en appairer un autre`, 409);
    const lien = base64url(crypto.randomBytes(32));
    const code = codeCourt();
    appairage = { lien, code, expire: horloge() + APPAIRAGE_DUREE_MS, essais: 0 };
    const adresse = `${ecoute.origine}/#a=${lien}`;
    journal('[mobile] code d\'appairage émis (2 minutes, une seule fois)');
    return { lien: adresse, code: `${code.slice(0, 4)}-${code.slice(4)}`, expire: appairage.expire, dureeMs: APPAIRAGE_DUREE_MS, qr: qr.svg(adresse) };
  }

  // Échange d'un code d'appairage (lien ou code court) contre un jeton d'appareil, lié à l'adresse de l'appelant. Faux :
  // null (l'appelant est noté).
  function consommerAppairage(propose, distante) {
    purger();
    if (!appairage || typeof propose !== 'string' || propose.length > 100) return null;
    const lien = noyau.egaliteConstante(propose, appairage.lien);
    const court = noyau.egaliteConstante(normaliserCode(propose), appairage.code);
    if (!lien && !court) {
      appairage.essais += 1;
      if (appairage.essais >= APPAIRAGE_ESSAIS_MAX) {
        appairage = null;
        journal('[mobile] code d\'appairage annulé : trop d\'essais faux');
      }
      return null;
    }
    appairage = null;
    if (appareils.size >= APPAREILS_MAX) return null;
    const jeton = crypto.randomBytes(32).toString('hex');
    const t = horloge();
    appareils.set(empreinte(jeton), { id: crypto.randomBytes(4).toString('hex'), cree: t, expire: t + APPAREIL_DUREE_MS, vu: t, agent: '', ip: distante, noeud: null });
    return jeton;
  }

  function lireCorps(req) {
    return new Promise((ok, ko) => {
      if (Number(req.headers['content-length'] || 0) > CORPS_MAX) {
        req.resume();
        ko(new noyau.ErreurLanceur('requête trop grosse', 413));
        return;
      }
      let taille = 0;
      const morceaux = [];
      req.on('data', (m) => { taille += m.length; if (taille <= CORPS_MAX) morceaux.push(m); });
      req.on('end', () => (taille > CORPS_MAX ? ko(new noyau.ErreurLanceur('requête trop grosse', 413)) : ok(Buffer.concat(morceaux).toString('utf8'))));
      req.on('error', ko);
    });
  }

  function lireJson(texte) {
    let d;
    try { d = JSON.parse(texte); } catch { throw new noyau.ErreurLanceur('JSON invalide'); }
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new noyau.ErreurLanceur('requête : objet attendu');
    return d;
  }

  const idTerminal = (id) => {
    if (typeof id !== 'string' || !ID_TERMINAL.test(id)) throw new noyau.ErreurLanceur('terminal : id invalide');
    return id;
  };

  // (Audit P2-1) Un droit coché dans Paramètres, sinon 403 : lecture seule.
  function exiger(droit) {
    if (!droits[droit]) throw new noyau.ErreurLanceur(`${droit === 'repondre' ? 'répondre' : 'lancer'} depuis le téléphone : désactivé dans Paramètres (lecture seule)`, 403);
  }
  const COMMANDE = /^\s*[!/]/;

  // Contrôles communs à chaque requête et à chaque poignée de main WebSocket. Renvoie null ou { statut, erreur }.
  function controler(req) {
    if (!ecoute) return { statut: 403, erreur: 'accès mobile éteint' };
    const locale = normaliserIp(req.socket && req.socket.localAddress);
    if (locale !== ecoute.adresse) return { statut: 403, erreur: 'interface refusée' };
    const distante = ipAppelant(req);
    if (!distante || !pairAutorise(distante)) return { statut: 403, erreur: 'appelant hors du réseau Tailscale' };
    if (limiteur.bloque(distante)) return { statut: 429, erreur: 'trop d\'échecs : réessaie dans 15 minutes' };
    if (!req.socket || req.socket.servername !== ecoute.nom) return { statut: 403, erreur: 'nom TLS refusé' };
    if (String(req.headers.host || '').toLowerCase() !== ecoute.hote) return { statut: 403, erreur: 'hôte refusé' };
    return null;
  }

  async function traiter(req, res) {
    const refus = controler(req);
    if (refus) {
      req.resume();
      return repondre(res, refus.statut, { erreur: refus.erreur }, refus.statut === 429 ? { 'Retry-After': String(BLOCAGE_MS / 1000) } : {});
    }
    const distante = ipAppelant(req);
    // (Audit P3-7) Une cible illisible : 400, sans pile au journal.
    let url;
    try { url = new URL(req.url, ecoute.origine); } catch { req.resume(); return repondre(res, 400, { erreur: 'adresse illisible' }); }

    // La page (sans données) : de quoi s'appairer. Rien d'autre sans authentification.
    if (req.method === 'GET' && FICHIERS[url.pathname] && !url.search) {
      const f = FICHIERS[url.pathname];
      let contenu;
      try {
        contenu = fs.readFileSync(path.join(PUBLIC, f.fichier), f.binaire ? null : 'utf8');
      } catch {
        return repondre(res, 404, { erreur: 'introuvable' });
      }
      if (f.fichier === 'mobile.html') {
        const langue = actions.langue() === 'en' ? 'en' : 'fr';
        const theme = noyau.THEMES.includes(actions.theme()) ? actions.theme() : noyau.THEMES[0];
        contenu = contenu.replace('<html lang="fr" data-theme="sombre">', `<html lang="${langue}" data-theme="${theme}">`)
          .replace(`<meta name="theme-color" content="${noyau.COULEURS_THEME.sombre}">`, `<meta name="theme-color" content="${noyau.COULEURS_THEME[theme]}">`);
      }
      res.writeHead(200, entetesMobile(f.type));
      return res.end(contenu);
    }

    const estPost = req.method === 'POST' && ROUTES_POST.includes(url.pathname);
    const estGet = req.method === 'GET' && ROUTES_GET.includes(url.pathname);
    const entete = req.headers[ENTETE_MOBILE] === '1';

    // Appairage : la seule route sans appareil. En-tête, Origin exact et JSON exigés ; un code faux est un échec noté.
    if (estPost && url.pathname === '/m/api/appairer') {
      if (!entete || req.headers.origin !== ecoute.origine) { req.resume(); return repondre(res, 403, { erreur: 'origine refusée' }); }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) { req.resume(); return repondre(res, 415, { erreur: 'JSON attendu' }); }
      if (limiteur.verrouille()) { req.resume(); return repondre(res, 429, { erreur: 'appairage fermé 15 minutes : trop de codes faux' }, { 'Retry-After': String(BLOCAGE_MS / 1000) }); }
      const d = lireJson(await lireCorps(req));
      noyau.clesExactes(d, ['code'], 'requête');
      const jeton = consommerAppairage(d.code, distante);
      if (!jeton) {
        const e = limiteur.echec(distante);
        if (e.global) { appairage = null; journal('[mobile] appairage fermé 15 minutes : trop de codes faux'); }
        journal(`[mobile] code d'appairage refusé (${distante})${e.bloque ? ' : appelant bloqué 15 minutes' : ''}`);
        return repondre(res, 401, { erreur: 'code refusé (faux, déjà servi ou périmé) : génère un nouveau code dans Paramètres' });
      }
      limiteur.reussite(distante);
      const cle = empreinte(jeton);
      const a = appareils.get(cle);
      a.agent = String(req.headers['user-agent'] || '').replace(/[^\x20-\x7e]/g, '').slice(0, 80);
      noter('appairage', a);
      journal(`[mobile] appareil ${a.id} appairé (${distante})`);
      // Le nom du nœud Tailscale, pour Paramètres seulement (sans attendre, sans conséquence s'il manque).
      Promise.resolve().then(() => nomNoeud(distante)).then((n) => {
        if (appareils.get(cle) === a && typeof n === 'string') a.noeud = n.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 63) || null;
      }).catch(() => {});
      return repondre(res, 200, { appaire: true, expire: a.expire }, { 'Set-Cookie': `${ecoute.cookie}=${jeton}; ${attributsCookie}; Max-Age=${APPAREIL_DUREE_MS / 1000}` });
    }

    // Tout le reste : un appareil appairé et l'en-tête, sinon 401 (un cookie de ce nom, seul et qui ne vaut rien, est
    // un échec noté et effacé, pour que le téléphone ne le renvoie plus).
    const { appareil, cle, presente, unique } = authentifier(req, distante);
    if (!appareil || !entete) {
      req.resume();
      const echec = presente && !appareil && unique;
      if (echec) {
        const e = limiteur.echec(distante);
        journal(`[mobile] jeton d'appareil refusé (${distante})${e.bloque ? ' : appelant bloqué 15 minutes' : ''}`);
      }
      return repondre(res, 401, { erreur: 'appareil non appairé' }, echec ? { 'Set-Cookie': effacerCookie() } : {});
    }
    if (!estGet && !estPost) { req.resume(); return repondre(res, 404, { erreur: 'introuvable' }); }

    if (estGet) {
      if (url.pathname === '/m/api/sessions') {
        if ([...url.searchParams.keys()].length) return repondre(res, 400, { erreur: 'aucun paramètre attendu' });
        return repondre(res, 200, { sessions: actions.sessions().map(vueSession), maintenant: horloge(), appareil: { id: appareil.id, expire: appareil.expire }, droits: { ...droits } });
      }
      // /m/api/lignes?id=<16 hex>&n=<5..120>
      const cles = [...url.searchParams.keys()];
      if (cles.some((k) => k !== 'id' && k !== 'n') || url.searchParams.getAll('id').length !== 1 || url.searchParams.getAll('n').length > 1) return repondre(res, 400, { erreur: 'paramètres : id et n seulement' });
      const id = idTerminal(url.searchParams.get('id'));
      const n = url.searchParams.has('n') ? Number(url.searchParams.get('n')) : LIGNES_DEFAUT;
      if (!Number.isInteger(n) || n < LIGNES_BORNES[0] || n > LIGNES_BORNES[1]) return repondre(res, 400, { erreur: `n : entier de ${LIGNES_BORNES[0]} à ${LIGNES_BORNES[1]}` });
      return repondre(res, 200, { id, lignes: dernieresLignes(actions.tampon(id), n) });
    }

    if (req.headers.origin !== ecoute.origine) { req.resume(); return repondre(res, 403, { erreur: 'origine refusée' }); }
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) { req.resume(); return repondre(res, 415, { erreur: 'JSON attendu' }); }
    const d = lireJson(await lireCorps(req));
    if (url.pathname === '/m/api/repondre') {
      // (Audit P2-1) Une option de menu réellement affichée, par son chiffre seul (sans Entrée) ; jamais de texte libre.
      exiger('repondre');
      noyau.clesExactes(d, ['id', 'option'], 'requête');
      const id = idTerminal(d.id);
      if (typeof d.option !== 'string') throw new noyau.ErreurLanceur('option : texte attendu');
      if (COMMANDE.test(d.option)) throw new noyau.ErreurLanceur('commande « ! » ou « / » refusée depuis le téléphone');
      if (!/^\d{1,2}$/.test(d.option)) throw new noyau.ErreurLanceur('option : le chiffre d\'une option du menu affiché');
      const v = actions.sessions().find((s) => s.id === id);
      if (!v) throw new noyau.ErreurLanceur('session inconnue', 404);
      const vue = vueSession(v);
      if (vue.statut !== 'attente' || !vue.attente || vue.attente.type !== 'choix') throw new noyau.ErreurLanceur('aucun menu à choix affiché pour cette session', 409);
      if (!vue.attente.options.some((o) => o.n === d.option)) throw new noyau.ErreurLanceur('option absente du menu affiché', 409);
      const envoye = await actions.repondre(id, d.option, { entree: false });
      noter('reponse', appareil, d.option);
      journal(`[mobile] option ${d.option} envoyée au terminal ${id} depuis l'appareil ${appareil.id}`);
      return repondre(res, 200, { envoye });
    }
    if (url.pathname === '/m/api/fermer') {
      exiger('repondre');
      noyau.clesExactes(d, ['id'], 'requête');
      await actions.fermer(idTerminal(d.id));
      noter('fermeture', appareil);
      journal(`[mobile] terminal ${d.id} fermé depuis l'appareil ${appareil.id}`);
      return repondre(res, 200, { ferme: true });
    }
    if (url.pathname === '/m/api/extraire') {
      exiger('lancer');
      noyau.clesExactes(d, ['texte'], 'requête');
      return repondre(res, 200, { lot: actions.extraire(d.texte) });
    }
    if (url.pathname === '/m/api/lancer') {
      exiger('lancer');
      if (typeof d.prompt === 'string' && COMMANDE.test(d.prompt)) throw new noyau.ErreurLanceur('commande « ! » ou « / » refusée depuis le téléphone');
      const r = await actions.lancer(d);
      noter('lancement', appareil, r.profil);
      journal(`[mobile] carte ${r.profil} lancée dans un terminal intégré depuis l'appareil ${appareil.id}`);
      return repondre(res, 200, r);
    }
    // /m/api/deconnecter : cet appareil seulement.
    noyau.clesExactes(d, [], 'requête');
    appareils.delete(cle);
    noter('deconnexion', appareil);
    journal(`[mobile] appareil ${appareil.id} déconnecté par lui-même`);
    return repondre(res, 200, { deconnecte: true }, { 'Set-Cookie': effacerCookie() });
  }

  // Aucun WebSocket sur l'accès mobile : 401 sans appareil, 403 avec (les mêmes contrôles d'abord).
  function refuserUpgrade(req, socket) {
    socket.on('error', () => {});
    const refus = controler(req);
    const statut = refus ? refus.statut : (authentifier(req, ipAppelant(req)).appareil ? 403 : 401);
    const corps = JSON.stringify({ erreur: refus ? refus.erreur : statut === 401 ? 'appareil non appairé' : 'WebSocket indisponible sur l\'accès mobile' });
    const raisons = { 401: 'Unauthorized', 403: 'Forbidden', 429: 'Too Many Requests' };
    try {
      socket.end(`HTTP/1.1 ${statut} ${raisons[statut] || 'Refused'}\r\nConnection: close\r\nCache-Control: no-store\r\nStrict-Transport-Security: ${HSTS}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(corps)}\r\n\r\n${corps}`);
    } catch { /* déjà fermé */ }
    setTimeout(() => socket.destroy(), 50).unref();
  }

  function validerPort(p) {
    if (!Number.isInteger(p) || p < 0 || p > 65535) throw new noyau.ErreurLanceur('accès mobile : port invalide', 500);
    return p;
  }

  // Ouvre l'écoute : interface Tailscale, confirmation par Tailscale (adresse et nom *.ts.net), certificat, puis HTTPS
  // sur l'adresse Tailscale seule. Un refus garde sa raison pour Paramètres ; rien n'écoute alors.
  function ouvrir() {
    if (demarrage) return demarrage;
    if (serveur) return Promise.resolve(etat());
    const gen = generation;
    const arrete = () => new noyau.ErreurLanceur('accès mobile arrêté pendant son démarrage', 409);
    const tache = (async () => {
      const ifs = interfaces();
      if (!candidatsTailscale(ifs, plateforme).length) throw new noyau.ErreurLanceur(erreurAucuneAdresse(plateforme), 409);
      let ts;
      try {
        ts = await etatTailscale();
      } catch (e) {
        throw new noyau.ErreurLanceur(`Tailscale ne confirme pas l'adresse de ce poste : ${e.message}`, 409);
      }
      if (gen !== generation) throw arrete();
      const t = detecterTailscale(ifs, { plateforme, ipsConfirmees: Array.isArray(ts && ts.ips) ? ts.ips : [] });
      if (t.erreur) throw new noyau.ErreurLanceur(t.erreur, 409);
      const nom = String((ts && ts.nom) || '').toLowerCase();
      if (!NOM_TS.test(nom)) throw new noyau.ErreurLanceur(`nom MagicDNS *.ts.net introuvable (${nom.slice(0, 80) || 'aucun'}) : active MagicDNS dans la console d'administration Tailscale (onglet DNS), puis réessaie`, 409);
      let c;
      try {
        c = await certificat(nom);
      } catch (e) {
        throw new noyau.ErreurLanceur(consigneCertificat(e.message), 409);
      }
      if (gen !== generation) throw arrete();
      const certificatExpire = verifierCertificat(c, nom, horloge());
      const adresse = hoteEcoute || t.ip;
      // Garde-fou : jamais une adresse joker, jamais hors 100.64.0.0/10 (sauf l'adresse d'essai injectée par les tests).
      if (!hoteEcoute && !estCgnat(adresse)) throw new noyau.ErreurLanceur('accès mobile : adresse hors 100.64.0.0/10 refusée', 500);
      const port = validerPort(portEcoute !== null ? portEcoute : config().port);
      const s = https.createServer({ key: c.key, cert: c.cert, minVersion: 'TLSv1.2' }, (req, res) => {
        traiter(req, res).catch((e) => {
          const statut = e instanceof noyau.ErreurLanceur ? e.statut : 500;
          if (statut === 500) journal(`[mobile] erreur : ${e.stack || e.message}`);
          if (!res.headersSent) repondre(res, statut, { erreur: statut === 500 ? 'erreur interne' : messageMobile(e.message) });
        });
      });
      s.headersTimeout = 10000;
      s.requestTimeout = 15000;
      s.maxConnections = 32;
      s.on('upgrade', refuserUpgrade);
      s.on('clientError', (e, socket) => { try { socket.destroy(); } catch { /* déjà fermé */ } });
      s.on('tlsClientError', (e, socket) => { try { socket.destroy(); } catch { /* déjà fermé */ } });
      await new Promise((ok, ko) => {
        s.once('error', ko);
        s.listen({ port, host: adresse, exclusive: true }, ok);
      });
      const a = s.address();
      if (!a || a.address !== adresse) {
        s.close();
        throw new noyau.ErreurLanceur('accès mobile : adresse d\'écoute inattendue', 500);
      }
      // Arrêté (éteint, cockpit fermé, adresse disparue) pendant ce démarrage : l'écoute ne s'ouvre pas.
      if (gen !== generation) {
        s.close();
        throw arrete();
      }
      serveur = s;
      const hote = `${nom}:${a.port}`;
      ecoute = { adresse, port: a.port, nom, hote, origine: `https://${hote}`, ip: t.ip, interface: t.interface, cookie: `${PREFIXE_COOKIE}${a.port}`, certificatExpire };
      raison = null;
      journal(`[mobile] accès mobile ouvert sur https://${hote}/ (interface ${t.interface})`);
      return etat();
    })();
    const suite = tache.catch((e) => {
      let texte = e.message;
      if (e.code === 'EADDRINUSE') texte = `port ${portEcoute !== null ? portEcoute : config().port} déjà pris sur l'adresse Tailscale`;
      else if (!(e instanceof noyau.ErreurLanceur)) texte = `écoute impossible : ${e.message}`;
      // Un démarrage dépassé par un arrêt ne réécrit pas la raison de cet arrêt.
      if (gen === generation) raison = texte;
      throw e instanceof noyau.ErreurLanceur ? e : new noyau.ErreurLanceur(texte, 409);
    }).finally(() => { if (demarrage === suite) demarrage = null; });
    demarrage = suite;
    return suite;
  }

  // Démarrage voulu (Paramètres, lancement du cockpit avec l'accès allumé).
  function demarrer() {
    voulu = true;
    prochainEssai = 0;
    return ouvrir();
  }

  // Arrête l'écoute et révoque tout (appareils, code en cours). `garderVoulu` : arrêt par la surveillance (adresse
  // disparue), qui rouvrira quand l'adresse reviendra ; sinon l'écoute n'est plus voulue.
  function arreter(raisonJournal = 'accès mobile éteint', { garderVoulu = false } = {}) {
    generation += 1;
    demarrage = null;
    if (!garderVoulu) voulu = false;
    const s = serveur;
    serveur = null;
    if (s) {
      revoquerTout(raisonJournal);
      s.close();
      s.closeAllConnections();
      journal(`[mobile] accès mobile fermé (${raisonJournal})`);
    } else {
      appareils.clear();
      appairage = null;
    }
    ecoute = null;
    limiteur.vider();
    return Promise.resolve(etat());
  }

  // Certificat proche de son échéance : redemandé à Tailscale, puis posé sur l'écoute ouverte (sans la couper).
  function renouveler() {
    if (renouvellement || !ecoute || horloge() < prochainRenouvellement) return;
    const s = serveur;
    const { nom } = ecoute;
    renouvellement = (async () => {
      const c = await certificat(nom);
      const fin = verifierCertificat(c, nom, horloge());
      if (serveur !== s || !ecoute) return;
      s.setSecureContext({ key: c.key, cert: c.cert, minVersion: 'TLSv1.2' });
      ecoute.certificatExpire = fin;
      journal('[mobile] certificat HTTPS renouvelé');
    })().catch((e) => {
      prochainRenouvellement = horloge() + CERT_ESSAI_APRES_ECHEC_MS;
      journal(`[mobile] renouvellement du certificat impossible : ${e.message}`);
    }).finally(() => { renouvellement = null; });
  }

  // Toutes les 15 secondes : l'adresse Tailscale écoutée est-elle toujours sur son interface ? Disparue ou changée :
  // arrêt. Revenue (accès toujours voulu et allumé dans config.json) : réouverture, avec la confirmation par Tailscale.
  // Éteint dans config.json : arrêt. Jamais d'ouverture sur la seule foi de config.json (audit P3-4).
  function verifier() {
    let actif = false;
    try { actif = config().actif === true; } catch { actif = false; }
    if (!actif) {
      if (serveur) arreter('accès mobile éteint dans config.json');
      voulu = false;
      return;
    }
    const ifs = interfaces();
    const candidates = candidatsTailscale(ifs, plateforme);
    if (serveur) {
      const encore = candidates.some((c) => c.interface === ecoute.interface && c.ip === ecoute.ip);
      if (!encore) {
        arreter(candidates.length ? 'adresse Tailscale changée' : 'adresse Tailscale disparue', { garderVoulu: true });
        raison = candidates.length ? 'adresse Tailscale changée : réouverture en cours' : erreurAucuneAdresse(plateforme);
      } else if (ecoute.certificatExpire - horloge() < CERT_RENOUVELER_MS) {
        renouveler();
      }
    }
    if (!serveur && !demarrage && voulu && candidates.length && horloge() >= prochainEssai) {
      ouvrir().catch((e) => {
        prochainEssai = horloge() + ESSAI_APRES_ECHEC_MS;
        journal(`[mobile] réouverture impossible : ${e.message}`);
      });
    }
    if (!serveur && !candidates.length) raison = erreurAucuneAdresse(plateforme);
  }

  function surveiller() {
    clearInterval(minuterie);
    minuterie = setInterval(verifier, surveillanceMs);
    minuterie.unref();
  }

  function fermer() {
    clearInterval(minuterie);
    minuterie = null;
    return arreter('cockpit arrêté');
  }

  // (Audit P2-1) Droits du téléphone, depuis Paramètres seulement.
  function changerDroits(d) {
    const avant = droits;
    droits = { repondre: d.repondre === true, lancer: d.lancer === true };
    if (avant.repondre !== droits.repondre || avant.lancer !== droits.lancer) {
      journal(`[mobile] droits du téléphone : répondre ${droits.repondre ? 'oui' : 'non'}, lancer ${droits.lancer ? 'oui' : 'non'}`);
    }
    return etat();
  }

  // Ce que Paramètres affiche (127.0.0.1 seulement) : jamais un jeton ni un code.
  function etat() {
    purger();
    let c = { actif: false, port: PORT_DEFAUT };
    try { c = config(); } catch { /* config.json hors règle : éteint */ }
    return {
      actif: c.actif === true,
      ecoute: Boolean(serveur && ecoute),
      adresse: ecoute ? `${ecoute.origine}/` : null,
      nom: ecoute ? ecoute.nom : null,
      ip: ecoute ? ecoute.ip : null,
      interface: ecoute ? ecoute.interface : null,
      port: ecoute ? ecoute.port : c.port,
      certificatExpire: ecoute ? ecoute.certificatExpire : null,
      raison: serveur ? null : raison,
      droits: { ...droits },
      appairage: appairage ? { expire: appairage.expire } : null,
      appareils: [...appareils.values()].map((a) => ({ id: a.id, cree: a.cree, vu: a.vu, expire: a.expire, agent: a.agent, ip: a.ip, noeud: a.noeud })),
      appareilsMax: APPAREILS_MAX,
      verrouille: limiteur.verrouille(),
      evenements: evenements.slice().reverse(),
    };
  }

  return {
    demarrer,
    arreter,
    fermer,
    surveiller,
    verifier,
    etat,
    emettreAppairage,
    changerDroits,
    droits: () => ({ ...droits }),
    revoquerTout: () => { revoquerTout(); return etat(); },
    serveur: () => serveur,
    // Pour les tests : l'adresse d'écoute.
    ecoute: () => (ecoute ? { ...ecoute } : null),
  };
}

module.exports = {
  PORT_DEFAUT,
  PREFIXE_COOKIE,
  ENTETE_MOBILE,
  HSTS,
  APPAIRAGE_DUREE_MS,
  APPAIRAGE_ESSAIS_MAX,
  APPAREILS_MAX,
  APPAREIL_DUREE_MS,
  ECHECS_MAX,
  ECHECS_GLOBAL_MAX,
  BLOCAGE_MS,
  ESSAI_APRES_ECHEC_MS,
  CERT_RENOUVELER_MS,
  LIGNE_MAX,
  ROUTES_GET,
  ROUTES_POST,
  DROITS,
  FICHIERS,
  NOM_TS,
  normaliserIp,
  estCgnat,
  candidatsTailscale,
  detecterTailscale,
  cheminsTailscale,
  lireEtatTailscale,
  verifierCertificat,
  masquerSecrets,
  anonymiser,
  messageMobile,
  dernieresLignes,
  vueSession,
  normaliserCode,
  cookiesNommes,
  creerLimiteur,
  creerAccesMobile,
};
