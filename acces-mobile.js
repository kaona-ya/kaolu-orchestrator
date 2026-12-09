'use strict';
// Accès mobile distant (opt-in, réseau Tailscale seulement) : un second serveur HTTP, distinct du cockpit, pour suivre
// les sessions depuis un téléphone. Voir docs/ACCES-MOBILE.md (modèle de menace, liste des routes, limites connues).
// - Éteint par défaut (config.json : mobile.actif = false) : ce serveur n'existe pas, le cockpit n'écoute que sur
//   127.0.0.1. Allumé dans Paramètres, il écoute en plus sur l'adresse IPv4 Tailscale de ce poste (100.64.0.0/10) et sur
//   elle seule : jamais 0.0.0.0, jamais l'adresse du réseau local. Sans adresse Tailscale, il ne démarre pas ; si
//   l'adresse disparaît ou change, il s'arrête (et tous les appareils sont révoqués).
// - Chaque requête est revérifiée : arrivée sur l'adresse Tailscale écoutée (socket.localAddress), appelant dans
//   100.64.0.0/10, Host exact (contre le rebinding DNS), puis blocage temporaire de l'appelant après des échecs répétés.
// - Authentification propre à ce serveur, jamais celle du cockpit (ni X-Lanceur-Jeton, ni le cookie du bureau) :
//   l'appairage se fait depuis Paramètres (127.0.0.1 seulement) par un code QR / lien, ou un code court, à usage unique,
//   valable 2 minutes, échangé par POST contre un jeton d'appareil (256 bits) dans un cookie HttpOnly; SameSite=Strict.
//   Seule l'empreinte SHA-256 du jeton est gardée, en mémoire (jamais dans config.json ni le journal) : un redémarrage
//   du cockpit révoque tout. « Révoquer tous les appareils » vide la liste et coupe les connexions ouvertes.
// - Chaque appel /m/api/ exige aussi l'en-tête X-Kaona-Mobile (une page d'une autre origine ne peut pas le poser sans
//   CORS, que ce serveur ne répond jamais), et chaque POST l'Origin exact et du JSON. Aucun WebSocket : 401 ou 403.
// - Liste fermée de routes : sessions (vue réduite), dernières lignes d'un terminal, réponse à un terminal, Fermer,
//   import d'un lot JSON, lancement d'une carte dans un terminal intégré, déconnexion de l'appareil. Rien d'autre du
//   cockpit (Paramètres, mises à jour, Quitter, WebSocket des terminaux, consoles externes) n'est joignable d'ici.
// - Tout texte venu des terminaux passe par masquerSecrets côté serveur avant de partir : chemins, pid, compte et
//   identifiants internes ne sortent jamais.

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const noyau = require('./noyau');
const suivi = require('./suivi');
const bilanSession = require('./bilan-session');
const qr = require('./qr');

const PUBLIC = path.join(__dirname, 'public');
const PORT_DEFAUT = 47821;
const PREFIXE_COOKIE = 'kaona_mobile_';
const ENTETE_MOBILE = 'x-kaona-mobile';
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
const CORPS_MAX = 256 * 1024;
const LIGNES_DEFAUT = 40;
const LIGNES_BORNES = [5, 120];
const TAMPON_LU = 96 * 1024;
const ID_TERMINAL = /^[0-9a-f]{16}$/;
const MASQUE = bilanSession.MASQUE;
const FICHIERS = {
  '/': { fichier: 'mobile.html', type: 'text/html; charset=utf-8' },
  '/mobile.js': { fichier: 'mobile.js', type: 'text/javascript; charset=utf-8' },
  '/mobile.css': { fichier: 'mobile.css', type: 'text/css; charset=utf-8' },
  '/icone.png': { fichier: 'icone.png', type: 'image/png', binaire: true },
};
const ROUTES_GET = ['/m/api/sessions', '/m/api/lignes'];
const ROUTES_POST = ['/m/api/appairer', '/m/api/repondre', '/m/api/fermer', '/m/api/extraire', '/m/api/lancer', '/m/api/deconnecter'];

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

// L'adresse Tailscale de ce poste, lue dans les interfaces réseau : IPv4, pas la boucle locale, dans 100.64.0.0/10.
// Une interface nommée Tailscale (Windows « Tailscale », Linux « tailscale0 ») passe d'abord ; sinon (macOS : utunN)
// une seule candidate est acceptée, plusieurs sont refusées (un autre VPN ou un opérateur peut aussi employer cet espace).
// Renvoie { ip, interface } ou { erreur }.
function detecterTailscale(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [nom, adresses] of Object.entries(interfaces || {})) {
    for (const a of adresses || []) {
      const famille = a && (a.family === 'IPv4' || a.family === 4);
      if (famille && !a.internal && estCgnat(a.address)) candidates.push({ ip: normaliserIp(a.address), interface: nom });
    }
  }
  const nommees = candidates.filter((c) => /tailscale/i.test(c.interface));
  if (nommees.length) return nommees[0];
  if (candidates.length === 1) return candidates[0];
  if (!candidates.length) return { erreur: 'aucune adresse Tailscale (100.64.0.0/10) active sur ce poste : démarre Tailscale, puis réessaie' };
  return { erreur: `plusieurs adresses 100.64.0.0/10 sans interface Tailscale nommée (${candidates.map((c) => c.interface).join(', ')}) : accès mobile refusé` };
}

// ---------------------------------------------------------------------------
// Ce qui sort vers le téléphone

// Le même filtre que la page (terminaux-vue.js, masquerSecrets) et que le bilan pour Gemini (bilan-session.js) : une
// ligne qui ressemble à un secret est remplacée en entier, un bloc de clé privée aussi.
function masquerSecrets(texte) {
  let dansCle = false;
  return String(texte === null || texte === undefined ? '' : texte).split('\n').map((l) => {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(l)) dansCle = true;
    if (dansCle) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(l)) dansCle = false;
      return MASQUE;
    }
    return bilanSession.ligneSecrete(l) ? MASQUE : l;
  }).join('\n');
}

const masque = (t) => (typeof t === 'string' ? masquerSecrets(t) : null);

// Le bruit des redessins de Claude Code, illisible sur un téléphone : images du spinner et compteurs (« ✻ Grooving… »,
// « 416 thinking with low effort », « · 7s · ↓ 985 tokens », un chiffre ou une lettre seuls), pied de page et invite vide,
// astuces. Restent les messages (●), les résultats d'outils (⎿), les options d'un menu (« 3. No ») et les fins de tour.
const BRUIT = [
  /^\s*[✢✶✻✽*·]?\s*[A-Z][a-z]+(?:ing|ed)…/,
  /thinking with \w+ effort|thought for \d+s\)/,
  /↓\s*[\d.]+k?\s/,
  // Pied de page : des formes complètes de Claude Code, pas un mot isolé (un chemin « src/advisor.js » reste).
  /^\s*(?:[❯>]\s*|.*(?:shift\+tab to cycle|\? for shortcuts|← for agents|· \/effort|· \/advisor\s*$|· esc to interrupt\)?\s*$|of your (?:weekly|daily|session|\d+-hour) limit).*)$/,
  /^\s*⎿?\s*Tip:/,
];
const OPTION_MENU = /^\s*[❯>]?\s*\d+\.\s+\S/;
const lettres = (l) => (l.match(/\p{L}/gu) || []).length;
function bruit(l) {
  if (OPTION_MENU.test(l) || /⎿/.test(l) && !/Tip:/.test(l)) return false;
  return lettres(l) < 2 || BRUIT.some((m) => m.test(l));
}

// Les dernières lignes lisibles d'un terminal : la fin du tampon, sans séquences d'échappement ni décor, sans lignes
// vides, sans bruit de redessin ni répétitions de suite, masquée.
function dernieresLignes(tampon, n = LIGNES_DEFAUT) {
  const net = suivi.nettoyer(String(tampon || '').slice(-TAMPON_LU));
  const lignes = [];
  for (const brute of net.split('\n')) {
    const l = brute.replace(/\s+$/, '');
    if (!l.trim() || bruit(l) || l === lignes[lignes.length - 1]) continue;
    lignes.push(l);
  }
  // Masquer tout le texte lu, puis couper : un bloc de clé privée dont le début est au-dessus de la coupe reste masqué
  // jusqu'à sa dernière ligne (même courte). Une fin de clé sans son début (coupé par la limite du tampon) masque aussi
  // tout ce qui la précède.
  const masquees = masquerSecrets(lignes.join('\n')).split('\n');
  const finCle = masquees.findIndex((l) => /-----END [A-Z ]*PRIVATE KEY-----/.test(l));
  if (finCle > 0 && !masquees.slice(0, finCle).some((l) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(l))) {
    for (let i = 0; i < finCle; i++) masquees[i] = MASQUE;
  }
  return masquees.slice(-n).join('\n');
}

// La vue d'une session pour le téléphone, en liste fermée de champs : ni dossier, ni pid, ni compte, ni tâche, ni id de
// session Claude. Les textes lus dans la sortie passent par masquerSecrets.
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

// `config()` : { actif, port } (config.json). `actions` : ce que le cockpit permet d'ici (voir serveur.js).
// `entetes(type)` : les en-têtes de sécurité du cockpit (CSP stricte, nosniff…).
// Pour les tests seulement (jamais depuis une requête, jamais depuis config.json) : `interfaces`, `hoteEcoute` (écouter
// ailleurs que sur l'adresse détectée), `portEcoute`, `pairAutorise`, `horloge`, `surveillanceMs`.
function creerAccesMobile({
  config,
  actions,
  entetes,
  journal = () => {},
  interfaces = () => os.networkInterfaces(),
  hoteEcoute = null,
  portEcoute = null,
  pairAutorise = estCgnat,
  horloge = Date.now,
  surveillanceMs = SURVEILLANCE_MS,
} = {}) {
  // L'adresse d'essai ne peut être que la boucle locale : jamais 0.0.0.0 ni une autre adresse, même dans un test.
  if (hoteEcoute !== null && hoteEcoute !== '127.0.0.1') throw new noyau.ErreurLanceur('accès mobile : adresse d\'essai 127.0.0.1 seulement', 500);
  const limiteur = creerLimiteur({ horloge });
  // Chaque arrêt change de génération : un démarrage en cours lancé avant lui referme son écoute au lieu de l'ouvrir.
  let generation = 0;
  // empreinte du jeton -> { id, cree, expire, vu, agent }
  const appareils = new Map();
  let appairage = null;
  let serveur = null;
  // { adresse, port, hote, origine, ip, interface, cookie }
  let ecoute = null;
  let raison = null;
  let demarrage = null;
  let minuterie = null;

  const repondre = (res, statut, objet, plus = {}) => {
    res.writeHead(statut, { ...entetes('application/json; charset=utf-8'), ...plus });
    res.end(JSON.stringify(objet));
  };
  const effacerCookie = () => `${ecoute.cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;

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

  // L'appareil d'une requête (cookie de ce serveur seulement), ou null. `presente` : un cookie était là (compte comme
  // un échec s'il ne vaut rien).
  function authentifier(req) {
    if (!ecoute) return { appareil: null, presente: false };
    const valeur = noyau.lireCookie(req.headers.cookie, ecoute.cookie);
    if (valeur === null) return { appareil: null, presente: /(?:^|;\s*)kaona_mobile_/.test(String(req.headers.cookie || '')) };
    purger();
    if (!/^[0-9a-f]{64}$/.test(valeur)) return { appareil: null, presente: true };
    const a = appareils.get(empreinte(valeur));
    if (!a) return { appareil: null, presente: true };
    a.vu = horloge();
    return { appareil: a, cle: empreinte(valeur), presente: true };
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

  // Échange d'un code d'appairage (lien ou code court) contre un jeton d'appareil. Faux : null (l'appelant est noté).
  function consommerAppairage(propose) {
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
    appareils.set(empreinte(jeton), { id: crypto.randomBytes(4).toString('hex'), cree: t, expire: t + APPAREIL_DUREE_MS, vu: t, agent: '' });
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

  // Contrôles communs à chaque requête et à chaque poignée de main WebSocket. Renvoie null ou { statut, erreur }.
  function controler(req) {
    if (!ecoute) return { statut: 403, erreur: 'accès mobile éteint' };
    const locale = normaliserIp(req.socket && req.socket.localAddress);
    if (locale !== ecoute.adresse) return { statut: 403, erreur: 'interface refusée' };
    const distante = normaliserIp(req.socket && req.socket.remoteAddress);
    if (!distante || !pairAutorise(distante)) return { statut: 403, erreur: 'appelant hors du réseau Tailscale' };
    if (limiteur.bloque(distante)) return { statut: 429, erreur: 'trop d\'échecs : réessaie dans 15 minutes' };
    if (req.headers.host !== ecoute.hote) return { statut: 403, erreur: 'hôte refusé' };
    return null;
  }

  async function traiter(req, res) {
    const refus = controler(req);
    if (refus) {
      req.resume();
      return repondre(res, refus.statut, { erreur: refus.erreur }, refus.statut === 429 ? { 'Retry-After': String(BLOCAGE_MS / 1000) } : {});
    }
    const distante = normaliserIp(req.socket.remoteAddress);
    const url = new URL(req.url, ecoute.origine);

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
        contenu = contenu.replace('<html lang="fr">', `<html lang="${langue}">`);
      }
      res.writeHead(200, entetes(f.type));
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
      const jeton = consommerAppairage(d.code);
      if (!jeton) {
        const e = limiteur.echec(distante);
        if (e.global) { appairage = null; journal('[mobile] appairage fermé 15 minutes : trop de codes faux'); }
        journal(`[mobile] code d'appairage refusé (${distante})${e.bloque ? ' : appelant bloqué 15 minutes' : ''}`);
        return repondre(res, 401, { erreur: 'code refusé (faux, déjà servi ou périmé) : génère un nouveau code dans Paramètres' });
      }
      limiteur.reussite(distante);
      const a = appareils.get(empreinte(jeton));
      a.agent = String(req.headers['user-agent'] || '').replace(/[^\x20-\x7e]/g, '').slice(0, 80);
      journal(`[mobile] appareil ${a.id} appairé (${distante})`);
      return repondre(res, 200, { appaire: true, expire: a.expire }, { 'Set-Cookie': `${ecoute.cookie}=${jeton}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${APPAREIL_DUREE_MS / 1000}` });
    }

    // Tout le reste : un appareil appairé et l'en-tête, sinon 401 (un cookie présenté qui ne vaut rien est un échec noté
    // et effacé, pour que le téléphone ne le renvoie plus).
    const { appareil, cle, presente } = authentifier(req);
    if (!appareil || !entete) {
      req.resume();
      if (presente && !appareil) {
        const e = limiteur.echec(distante);
        journal(`[mobile] jeton d'appareil refusé (${distante})${e.bloque ? ' : appelant bloqué 15 minutes' : ''}`);
      }
      return repondre(res, 401, { erreur: 'appareil non appairé' }, presente && !appareil ? { 'Set-Cookie': effacerCookie() } : {});
    }
    if (!estGet && !estPost) { req.resume(); return repondre(res, 404, { erreur: 'introuvable' }); }

    if (estGet) {
      if (url.pathname === '/m/api/sessions') {
        if ([...url.searchParams.keys()].length) return repondre(res, 400, { erreur: 'aucun paramètre attendu' });
        return repondre(res, 200, { sessions: actions.sessions().map(vueSession), maintenant: horloge(), appareil: { id: appareil.id, expire: appareil.expire } });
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
      noyau.clesAutorisees(d, ['id', 'texte'], ['entree'], 'requête');
      if (d.entree !== undefined && typeof d.entree !== 'boolean') throw new noyau.ErreurLanceur('entree : true ou false');
      const envoye = await actions.repondre(idTerminal(d.id), d.texte, { entree: d.entree !== false });
      journal(`[mobile] réponse envoyée au terminal ${d.id} depuis l'appareil ${appareil.id}`);
      return repondre(res, 200, { envoye });
    }
    if (url.pathname === '/m/api/fermer') {
      noyau.clesExactes(d, ['id'], 'requête');
      await actions.fermer(idTerminal(d.id));
      journal(`[mobile] terminal ${d.id} fermé depuis l'appareil ${appareil.id}`);
      return repondre(res, 200, { ferme: true });
    }
    if (url.pathname === '/m/api/extraire') {
      noyau.clesExactes(d, ['texte'], 'requête');
      return repondre(res, 200, { lot: actions.extraire(d.texte) });
    }
    if (url.pathname === '/m/api/lancer') {
      const r = await actions.lancer(d);
      journal(`[mobile] carte ${r.profil} lancée dans un terminal intégré depuis l'appareil ${appareil.id}`);
      return repondre(res, 200, r);
    }
    // /m/api/deconnecter : cet appareil seulement.
    noyau.clesExactes(d, [], 'requête');
    appareils.delete(cle);
    journal(`[mobile] appareil ${appareil.id} déconnecté par lui-même`);
    return repondre(res, 200, { deconnecte: true }, { 'Set-Cookie': effacerCookie() });
  }

  // Aucun WebSocket sur l'accès mobile : 401 sans appareil, 403 avec (les mêmes contrôles d'abord).
  function refuserUpgrade(req, socket) {
    socket.on('error', () => {});
    const refus = controler(req);
    const statut = refus ? refus.statut : (authentifier(req).appareil ? 403 : 401);
    const corps = JSON.stringify({ erreur: refus ? refus.erreur : statut === 401 ? 'appareil non appairé' : 'WebSocket indisponible sur l\'accès mobile' });
    const raisons = { 401: 'Unauthorized', 403: 'Forbidden', 429: 'Too Many Requests' };
    try {
      socket.end(`HTTP/1.1 ${statut} ${raisons[statut] || 'Refused'}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(corps)}\r\n\r\n${corps}`);
    } catch { /* déjà fermé */ }
    setTimeout(() => socket.destroy(), 50).unref();
  }

  function validerPort(p) {
    if (!Number.isInteger(p) || p < 0 || p > 65535) throw new noyau.ErreurLanceur('accès mobile : port invalide', 500);
    return p;
  }

  // Démarre l'écoute sur l'adresse Tailscale. Sans adresse : refus (raison gardée pour Paramètres), rien n'écoute.
  function demarrer() {
    if (demarrage) return demarrage;
    if (serveur) return Promise.resolve(etat());
    const gen = generation;
    const tache = (async () => {
      const t = detecterTailscale(interfaces());
      if (t.erreur) {
        raison = t.erreur;
        throw new noyau.ErreurLanceur(t.erreur, 409);
      }
      const adresse = hoteEcoute || t.ip;
      // Garde-fou : jamais une adresse joker, jamais hors 100.64.0.0/10 (sauf l'adresse d'essai injectée par les tests).
      if (!hoteEcoute && !estCgnat(adresse)) throw new noyau.ErreurLanceur('accès mobile : adresse hors 100.64.0.0/10 refusée', 500);
      const port = validerPort(portEcoute !== null ? portEcoute : config().port);
      const s = http.createServer((req, res) => {
        traiter(req, res).catch((e) => {
          const statut = e instanceof noyau.ErreurLanceur ? e.statut : 500;
          if (statut === 500) journal(`[mobile] erreur : ${e.stack || e.message}`);
          if (!res.headersSent) repondre(res, statut, { erreur: statut === 500 ? 'erreur interne' : e.message });
        });
      });
      s.headersTimeout = 10000;
      s.requestTimeout = 15000;
      s.maxConnections = 32;
      s.on('upgrade', refuserUpgrade);
      s.on('clientError', (e, socket) => { try { socket.destroy(); } catch { /* déjà fermé */ } });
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
        throw new noyau.ErreurLanceur('accès mobile arrêté pendant son démarrage', 409);
      }
      serveur = s;
      const hote = `${adresse}:${a.port}`;
      ecoute = { adresse, port: a.port, hote, origine: `http://${hote}`, ip: t.ip, interface: t.interface, cookie: `${PREFIXE_COOKIE}${a.port}` };
      raison = null;
      journal(`[mobile] accès mobile ouvert sur http://${hote}/ (interface ${t.interface})`);
      return etat();
    })();
    const suivi = tache.catch((e) => {
      let texte = e.message;
      if (e.code === 'EADDRINUSE') texte = `port ${portEcoute !== null ? portEcoute : config().port} déjà pris sur l'adresse Tailscale`;
      else if (!(e instanceof noyau.ErreurLanceur)) texte = `écoute impossible : ${e.message}`;
      // Un démarrage dépassé par un arrêt ne réécrit pas la raison de cet arrêt.
      if (gen === generation) raison = texte;
      throw e instanceof noyau.ErreurLanceur ? e : new noyau.ErreurLanceur(texte, 409);
    }).finally(() => { if (demarrage === suivi) demarrage = null; });
    demarrage = suivi;
    return suivi;
  }

  // Arrête l'écoute et révoque tout (appareils, code en cours).
  function arreter(raisonJournal = 'accès mobile éteint') {
    generation += 1;
    demarrage = null;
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

  // Toutes les 15 secondes : l'adresse Tailscale écoutée est-elle toujours là ? Disparue ou changée : arrêt. Revenue
  // (accès toujours allumé dans config.json) : redémarrage.
  function verifier() {
    let actif = false;
    try { actif = config().actif === true; } catch { actif = false; }
    if (!actif) {
      if (serveur) arreter('accès mobile éteint dans config.json');
      return;
    }
    const t = detecterTailscale(interfaces());
    if (serveur && (t.erreur || t.ip !== ecoute.ip)) {
      arreter(t.erreur ? 'adresse Tailscale disparue' : 'adresse Tailscale changée');
      raison = t.erreur || null;
    }
    if (!serveur && !demarrage && !t.erreur) demarrer().catch((e) => journal(`[mobile] redémarrage impossible : ${e.message}`));
    if (t.erreur && !serveur) raison = t.erreur;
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

  // Ce que Paramètres affiche (127.0.0.1 seulement) : jamais un jeton ni un code.
  function etat() {
    purger();
    let c = { actif: false, port: PORT_DEFAUT };
    try { c = config(); } catch { /* config.json hors règle : éteint */ }
    return {
      actif: c.actif === true,
      ecoute: Boolean(serveur && ecoute),
      adresse: ecoute ? `${ecoute.origine}/` : null,
      ip: ecoute ? ecoute.ip : null,
      interface: ecoute ? ecoute.interface : null,
      port: ecoute ? ecoute.port : c.port,
      raison: serveur ? null : raison,
      appairage: appairage ? { expire: appairage.expire } : null,
      appareils: [...appareils.values()].map((a) => ({ id: a.id, cree: a.cree, vu: a.vu, expire: a.expire, agent: a.agent })),
      appareilsMax: APPAREILS_MAX,
      verrouille: limiteur.verrouille(),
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
  APPAIRAGE_DUREE_MS,
  APPAIRAGE_ESSAIS_MAX,
  APPAREILS_MAX,
  APPAREIL_DUREE_MS,
  ECHECS_MAX,
  ECHECS_GLOBAL_MAX,
  BLOCAGE_MS,
  ROUTES_GET,
  ROUTES_POST,
  FICHIERS,
  normaliserIp,
  estCgnat,
  detecterTailscale,
  masquerSecrets,
  dernieresLignes,
  vueSession,
  normaliserCode,
  creerLimiteur,
  creerAccesMobile,
};
