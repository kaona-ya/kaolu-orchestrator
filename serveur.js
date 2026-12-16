'use strict';
// Serveur local de Kaona Orchestrator : onglets Accueil (sessions, import du lot, cartes à lancer), Chantiers (dépôts,
// ordres perso d'ordres-locaux.js, document de coordination) et Terminaux (Claude Code), plus Paramètres (config.js).
// - Refuse de démarrer hors d'un poste Windows ou macOS (autre système, conteneur, NODE_ENV=production).
// - Écoute seulement sur 127.0.0.1, port éphémère choisi par le système ; un appelant qui ne vient pas
//   de 127.0.0.1 est refusé.
// - Jeton de session en mémoire, exigé sur toutes les routes /api et le WebSocket. (08/12, audit P1-1) Il n'est plus
//   jamais écrit dans la page : l'application de bureau le pose elle-même (en-tête X-Lanceur-Jeton, par sa session
//   Electron, vers l'origine exacte du serveur) ; en mode navigateur, l'adresse ouverte porte un secret d'ouverture à
//   usage unique, échangé contre un cookie de session HttpOnly; SameSite=Strict (voir noyau.authentifierRequete).
// - En-tête Host exact (contre le rebinding DNS), Origin exact sur les POST, pas de CORS.
// - Le navigateur n'envoie que { profil, prompt, compte?, modele?, effort?, worktree? } : tout le reste vient de
//   config.json (dépôts, comptes, modèles), et chaque réglage est vérifié contre sa liste fermée.
// - Paramètres (config.js) : chaque changement de config.json passe par une route POST qui suit les mêmes règles que
//   les autres (127.0.0.1, Host, Origin, JSON, jeton) et ne reçoit qu'un changement en clés exactes, revalidé en entier.
// - Orchestrateur Claude (07/12) : une session en lecture seule (mode plan, outils Read, Grep, Glob), lancée sur un clic ;
//   la page n'envoie que { cible, compte?, modele?, effort?, demande?, captures? (ids) }, le contexte est assemblé ici.
// - Aucune requête sortante de lui-même. Deux exceptions, chacune sur un clic : « Ouvrir Gemini Web » (l'adresse de
//   l'orchestrateur Web, ouverte par le navigateur par défaut du système), et Paramètres > Mises à jour (`git fetch` et
//   `git pull --ff-only` vers le dépôt « origin » de l'application seulement, voir mises-a-jour.js ; jamais en mode essai).
// - config.json, ordres perso et images jointes aux consignes : dans le dossier de données de l'application, sur ce
//   poste seulement, jamais dans le dépôt Git.
// - Terminaux intégrés (terminaux.js) : Claude Code dans un pseudo-terminal ConPTY, relié à la page par un WebSocket qui
//   passe les mêmes contrôles (127.0.0.1, Host, Origin, jeton). Sans node-pty, tout le reste marche comme avant.
// - (09/12) Accès mobile distant (acces-mobile.js), éteint par défaut : allumé dans Paramètres, un SECOND serveur, en
//   HTTPS seulement (certificat de « tailscale cert »), écoute sur l'adresse Tailscale de ce poste seulement, avec sa
//   propre authentification (appairage, cookie d'appareil lié à l'adresse du téléphone) et une liste fermée de routes,
//   en lecture seule tant que Paramètres n'accorde pas « répondre » ou « lancer ». Ce serveur-ci reste sur 127.0.0.1
//   avec ses contrôles, inchangés ; l'appairage, les droits, la révocation et l'interrupteur ne sont joignables que d'ici.
//
// Options : --sans-navigateur (n'ouvre pas de fenêtre), --essai (ne lance rien, renvoie ce qui serait lancé),
// --fenetre (mode application, démarré par start-windows.vbs --navigateur : sans console, une seule instance,
// arrêt à la fermeture de la fenêtre ou par « Quitter le lanceur », journal dans un fichier),
// --coquille (démarré par l'application de bureau Electron, electron/main.js, avec un canal IPC : pas de navigateur, la
// coquille ouvre la fenêtre ; elle demande l'état et l'arrêt par ce canal, et sa disparition arrête tout, voir
// brancherCoquille).

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const noyau = require('./noyau');
const { construireChantiers } = require('./chantiers');
const terminauxModule = require('./terminaux');
const ordresLocaux = require('./ordres-locaux');
const configModule = require('./config');
const capturesLocales = require('./captures-locales');
const bilanSession = require('./bilan-session');
const miroirContexte = require('./miroir-contexte');
const misesAJourModule = require('./mises-a-jour');
const relance = require('./relance');
const accesMobileModule = require('./acces-mobile');

const PUBLIC = path.join(__dirname, 'public');
const FICHIERS = {
  '/': { fichier: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { fichier: 'app.js', type: 'text/javascript; charset=utf-8' },
  // (08/12) Bascule Français / English : dictionnaire et traduction de la page, chargés avant tout le reste.
  '/i18n.js': { fichier: 'i18n.js', type: 'text/javascript; charset=utf-8' },
  '/i18n-en.js': { fichier: 'i18n-en.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { fichier: 'style.css', type: 'text/css; charset=utf-8' },
  '/theme-g.css': { fichier: 'theme-g.css', type: 'text/css; charset=utf-8' },
  '/aura-g.css': { fichier: 'aura-g.css', type: 'text/css; charset=utf-8' },
  '/aura-g.js': { fichier: 'aura-g.js', type: 'text/javascript; charset=utf-8' },
  '/coque-g.css': { fichier: 'coque-g.css', type: 'text/css; charset=utf-8' },
  '/coque-g.js': { fichier: 'coque-g.js', type: 'text/javascript; charset=utf-8' },
  '/raccourcis-regles.js': { fichier: 'raccourcis-regles.js', type: 'text/javascript; charset=utf-8' },
  '/raccourcis.js': { fichier: 'raccourcis.js', type: 'text/javascript; charset=utf-8' },
  '/icone.png': { fichier: 'icone.png', type: 'image/png', binaire: true },
  '/terminaux-vue.js': { fichier: 'terminaux-vue.js', type: 'text/javascript; charset=utf-8' },
  '/orchestrateur-vue.js': { fichier: 'orchestrateur-vue.js', type: 'text/javascript; charset=utf-8' },
  '/orchestrateur-claude-vue.js': { fichier: 'orchestrateur-claude-vue.js', type: 'text/javascript; charset=utf-8' },
  '/parametres-vue.js': { fichier: 'parametres-vue.js', type: 'text/javascript; charset=utf-8' },
  // xterm.js 6.0.0 et son FitAddon 0.11.0 (licence MIT, vendor/xterm/LICENSE) : copiés ici, jamais chargés d'ailleurs.
  '/vendor/xterm/xterm.js': { fichier: 'vendor/xterm/xterm.js', type: 'text/javascript; charset=utf-8' },
  '/vendor/xterm/addon-fit.js': { fichier: 'vendor/xterm/addon-fit.js', type: 'text/javascript; charset=utf-8' },
  '/vendor/xterm/xterm.css': { fichier: 'vendor/xterm/xterm.css', type: 'text/css; charset=utf-8' },
  // (09/12) Police Inter de la suite Kaona (variable 100-900, latin et latin étendu ; licence SIL OFL 1.1,
  // public/fonts/OFL.txt) : copiée ici, jamais chargée d'ailleurs.
  '/fonts/inter-latin.woff2': { fichier: 'fonts/inter-latin.woff2', type: 'font/woff2', binaire: true },
  '/fonts/inter-latin-ext.woff2': { fichier: 'fonts/inter-latin-ext.woff2', type: 'font/woff2', binaire: true },
};
const CORPS_MAX = 256 * 1024;
// « Tout lancer » envoie toutes les cartes d'un coup : 12 prompts de 24 000 caractères, en UTF-8.
const CORPS_TOUT_MAX = 1024 * 1024;
// Une image jointe aux consignes : 5 Mo au plus, en base64 dans un objet JSON.
const CORPS_IMAGE_MAX = capturesLocales.BASE64_MAX + 4096;
const ANTI_DOUBLON_MS = 5000;
const NOM_INSTANCE = 'kaona-orchestrator';
const FICHIER_INSTANCE = path.join(noyau.DOSSIER_TACHES, 'instance.json');
const FICHIER_JOURNAL = path.join(noyau.DOSSIER_TACHES, 'lanceur.log');
const ID_FENETRE = /^[0-9a-f]{32}$/;
// Mode fenêtre : délai avant l'arrêt quand la dernière fenêtre se ferme (une actualisation la rouvre avant),
// et arrêt si aucune fenêtre ne s'est jamais présentée.
const GRACE_FERMETURE_MS = 5000;
const DELAI_SANS_FENETRE_MS = 3 * 60 * 1000;
// Un navigateur qui rend la main en moins de 3 s a passé la fenêtre à une instance déjà ouverte :
// sa sortie ne dit rien de la fenêtre.
const VIE_MIN_NAVIGATEUR_MS = 3000;
// Des terminaux intégrés tournent encore : un délai plus long avant l'arrêt, le temps de rouvrir une fenêtre
// (raccourci) sans perdre les sessions.
const GRACE_TERMINAUX_MS = 15000;
const ID_TERMINAL = /^[0-9a-f]{16}$/;
const CIBLES = ['console', 'cockpit'];
// (08/12, audit P1-1) Mode navigateur : secret d'ouverture (64 hex, une seule fois, 2 minutes), échangé sur GET / contre
// le cookie de session `kaona_orchestrator_<port>` (port dans le nom : les cookies de 127.0.0.1 ne distinguent pas les ports).
// Une seconde fenêtre (second double-clic) obtient le sien par POST /reprise, avec le secret de reprise d'instance.json
// (dossier des tâches, ACL de l'utilisateur seul), jamais depuis un navigateur.
const SECRET = /^[0-9a-f]{64}$/;
const OUVERTURE_DUREE_MS = 2 * 60 * 1000;
const OUVERTURES_MAX = 16;
const PREFIXE_COOKIE = 'kaona_orchestrator_';
// Paramètres : une route par changement de config.json, chacune vers une seule méthode de config.js (clés exactes, le
// fichier entier revalidé avant d'être écrit).
const ROUTES_CONFIG = Object.freeze({
  '/api/config/depot': 'enregistrerDepot',
  '/api/config/depot/supprimer': 'supprimerDepot',
  '/api/config/compte': 'enregistrerCompte',
  '/api/config/compte/supprimer': 'supprimerCompte',
  '/api/config/compte/defaut': 'choisirCompteDefaut',
  '/api/config/modeles': 'changerModeles',
  '/api/config/orchestrateur': 'choisirDepotOrchestrateur',
  '/api/config/docs': 'changerFichierDocs',
  '/api/config/mettre-de-cote': 'mettreDeCote',
});
// Routes POST : Origin exact, JSON, jeton. Celles des terminaux intégrés suivent les mêmes règles.
const ROUTES_POST = [
  '/api/apercu', '/api/lancer', '/api/lancer-tout', '/api/extraire', '/api/fenetre', '/api/quitter',
  '/api/terminal/lancer', '/api/terminal/lancer-tout', '/api/terminal/arreter', '/api/terminal/retirer',
  '/api/terminal/repondre', '/api/terminal/arreter-fermer', '/api/terminal/retirer-termines',
  '/api/gemini',
  '/api/ordres-locaux/creer', '/api/ordres-locaux/modifier', '/api/ordres-locaux/clore', '/api/ordres-locaux/rouvrir',
  '/api/preferences/gemini', '/api/captures/ajouter', '/api/captures/supprimer',
  '/api/orchestrateur-claude/apercu', '/api/orchestrateur-claude/lancer', '/api/orchestrateur-claude/lot',
  '/api/preferences/langue', '/api/preferences/theme', '/api/preferences/accent', '/api/preferences/raccourcis', '/api/preferences/largeurs', '/api/preferences/modules',
  '/api/preferences/miroir', '/api/miroir/exporter',
  '/api/mises-a-jour/verifier', '/api/mises-a-jour/installer', '/api/mises-a-jour/redemarrer',
  ...Object.keys(ROUTES_CONFIG),
  // (09/12) Accès mobile (Paramètres) : interrupteur, droits du téléphone, code d'appairage, révocation. Jamais sur le
  // serveur mobile.
  '/api/mobile/activer', '/api/mobile/droits', '/api/mobile/appairer', '/api/mobile/revoquer',
];
// Orchestrateur Claude (lecture seule) : les images collées dans son panneau (8 au plus) et les sessions lancées depuis ce
// cockpit, gardées en mémoire pour relire leur réponse (jamais écrites sur le disque).
// (Bêta) Miroir de contexte : objectifs des sessions gardés en mémoire (la phrase « Objectif : … » du prompt), jamais
// écrits ailleurs que dans le miroir, et seulement s'il est actif.
const OBJECTIFS_MAX = 64;
const ORCH_IMAGES_MAX = 8;
const ORCH_MEMOIRE_MAX = 20;
const CLES_ORCHESTRATEUR = ['cible', 'compte', 'modele', 'effort', 'demande', 'captures'];

// Onglet Accueil : l'orchestrateur Web (Gemini Web par défaut) s'ouvre dans le navigateur par défaut du système (celui
// où l'utilisateur est connecté à son abonnement), jamais dans la fenêtre du cockpit. Adresse par défaut ci-dessous ;
// Paramètres peut en choisir une autre (config.json), toujours en https, revérifiée avant chaque ouverture. La requête
// qui ouvre l'orchestrateur Web ne porte jamais d'adresse : elle ne fait que demander.
const URL_GEMINI = noyau.URL_ORCHESTRATEUR_DEFAUT;

// Ouvre une adresse dans le navigateur par défaut (rundll32 sous Windows, open sur le Mac), sans shell ni console.
function ouvrirDansNavigateur(adresse) {
  const { exe, args } = noyau.commandeOuvrir(adresse);
  execFile(exe, args, { shell: false, windowsHide: true }, () => {});
}

// CSP stricte. Deux ajouts pour les terminaux, sur la page seulement : le WebSocket du cockpit, nommé en entier
// (ws://127.0.0.1:<port>), et un nonce tiré à chaque réponse pour les <style> que xterm.js crée à l'exécution
// (jamais 'unsafe-inline').
function csp({ nonce = null, ws = null } = {}) {
  return [
    "default-src 'none'",
    "script-src 'self'",
    `style-src 'self'${nonce ? ` 'nonce-${nonce}'` : ''}`,
    `connect-src 'self'${ws ? ` ${ws}` : ''}`,
    "img-src 'self' data:",
    // (09/12) La police Inter, servie par le cockpit lui-même (/fonts/) : aucune autre origine.
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function entetes(type, options) {
  return {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': csp(options),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

function repondreJson(res, statut, objet) {
  res.writeHead(statut, entetes('application/json; charset=utf-8'));
  res.end(JSON.stringify(objet));
}

function lireCorps(req, max = CORPS_MAX) {
  return new Promise((ok, ko) => {
    const trop = () => new noyau.ErreurLanceur('requête trop grosse', 413);
    if (Number(req.headers['content-length'] || 0) > max) {
      req.resume();
      ko(trop());
      return;
    }
    let taille = 0;
    const morceaux = [];
    req.on('data', (m) => {
      taille += m.length;
      // Au-delà de la limite, le reste est lu et jeté : la réponse 413 part quand même.
      if (taille <= max) morceaux.push(m);
    });
    req.on('end', () => (taille > max ? ko(trop()) : ok(Buffer.concat(morceaux).toString('utf8'))));
    req.on('error', ko);
  });
}

function lireJson(corps) {
  try {
    return JSON.parse(corps);
  } catch {
    throw new noyau.ErreurLanceur('JSON invalide');
  }
}

const egaliteConstante = noyau.egaliteConstante;

function vueProfil(p) {
  return { id: p.id, label: p.label, dossier: p.dossier, worktree: p.worktree, modele: p.modele, effort: p.effort };
}

// Le chemin complet du dossier de config est montré à l'écran (local seulement), jamais envoyé à Gemini.
// Compte par clé API : `cleApi` dit seulement d'où vient la clé et où poser son fichier, jamais la clé (le serveur ne la
// lit pas).
function vueCompte(c) {
  const vue = { id: c.id, label: c.label, dossierConfig: noyau.dossierConfigCompte(c) };
  if (c.cleApi === noyau.CLE_API_FICHIER) vue.cleApi = { source: noyau.CLE_API_FICHIER, fichier: noyau.fichierCleApi(c) };
  return vue;
}

// Ouvre l'adresse locale dans une fenêtre d'application (Edge, puis Chrome), sinon dans le navigateur par défaut.
// `surFermeture` est appelé quand le navigateur démarré ici se ferme après avoir vraiment tenu la fenêtre.
function ouvrirFenetre(adresse, { journal = () => {}, surFermeture = null } = {}) {
  const navigateurs = noyau.trouverNavigateurs();
  const essayer = (i) => {
    if (i >= navigateurs.length) {
      journal('[lanceur] ni Edge ni Chrome : navigateur par défaut');
      ouvrirDansNavigateur(adresse);
      return;
    }
    const n = navigateurs[i];
    const debut = Date.now();
    let enfant;
    try {
      enfant = spawn(n.exe, noyau.argsFenetre(n, adresse), { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
    } catch (e) {
      journal(`[lanceur] ${n.type} n'a pas démarré : ${e.message}`);
      essayer(i + 1);
      return;
    }
    enfant.once('error', (e) => {
      journal(`[lanceur] ${n.type} n'a pas démarré : ${e.message}`);
      essayer(i + 1);
    });
    enfant.once('exit', () => {
      const duree = Date.now() - debut;
      if (surFermeture && duree >= VIE_MIN_NAVIGATEUR_MS) surFermeture(n.type);
    });
    enfant.unref();
  };
  essayer(0);
}

// Cherche une instance déjà ouverte (mode fenêtre) : le fichier ne donne que le port et le pid, jamais le jeton ;
// l'instance est sondée avant d'être reprise, car le fichier peut dater d'un lanceur arrêté brutalement.
async function trouverInstance({ fichier = FICHIER_INSTANCE, essai = false } = {}) {
  let info;
  try {
    info = JSON.parse(fs.readFileSync(fichier, 'utf8'));
  } catch {
    return null;
  }
  if (!info || !Number.isInteger(info.port) || info.port < 1024 || info.port > 65535 || !Number.isInteger(info.pid)) return null;
  const hote = `127.0.0.1:${info.port}`;
  const reponse = await new Promise((ok) => {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: '/sante', headers: { Host: hote }, timeout: 1500 }, (res) => {
      let texte = '';
      res.setEncoding('utf8');
      res.on('data', (m) => { texte += m.slice(0, 1000); });
      res.on('end', () => {
        try { ok(res.statusCode === 200 ? JSON.parse(texte) : null); } catch { ok(null); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => ok(null));
    req.end();
  });
  if (!reponse || reponse.lanceur !== NOM_INSTANCE || reponse.pid !== info.pid || reponse.essai !== essai) return null;
  // (08/12) Le secret de reprise : de quoi demander à l'instance une adresse d'ouverture pour une fenêtre de plus.
  return { port: info.port, pid: info.pid, origine: `http://${hote}`, ...(SECRET.test(info.reprise || '') ? { reprise: info.reprise } : {}) };
}

// Adresse d'ouverture d'une fenêtre de plus sur une instance déjà ouverte : POST /reprise avec son secret de reprise.
// null si l'instance refuse ou ne répond pas.
function demanderOuverture(instance) {
  if (!instance || !SECRET.test(instance.reprise || '')) return Promise.resolve(null);
  return new Promise((ok) => {
    const req = http.request({
      host: '127.0.0.1', port: instance.port, path: '/reprise', method: 'POST', timeout: 3000,
      headers: { Host: `127.0.0.1:${instance.port}`, 'X-Lanceur-Reprise': instance.reprise, 'Content-Length': 0 },
    }, (res) => {
      let texte = '';
      res.setEncoding('utf8');
      res.on('data', (m) => { texte += m.slice(0, 1000); });
      res.on('end', () => {
        let ouverture = null;
        try { ouverture = res.statusCode === 200 ? JSON.parse(texte).ouverture : null; } catch { /* illisible */ }
        ok(SECRET.test(ouverture || '') ? `${instance.origine}/?ouverture=${ouverture}` : null);
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => ok(null));
    req.end();
  });
}

function demarrer({
  essai = false,
  ouvrirNavigateur = true,
  journal = console.log,
  fenetre = false,
  fichierInstance = null,
  quitter = () => process.exit(0),
  graceFermetureMs = GRACE_FERMETURE_MS,
  delaiSansFenetreMs = DELAI_SANS_FENETRE_MS,
  dossierActifs = noyau.DOSSIER_TACHES,
  // Terminaux intégrés : chargement de node-pty et ws (un faux dans les tests), délai d'arrêt avec des terminaux actifs,
  // et, pour les tests seulement, un script à la place de relais.js (jamais depuis une requête).
  chargementTerminaux = undefined,
  essaiMoteur = undefined,
  graceTerminauxMs = GRACE_TERMINAUX_MS,
  relaisPty = noyau.RELAIS,
  // Pour les tests seulement : un faux navigateur (jamais depuis une requête).
  ouvrirUrl = ouvrirDansNavigateur,
  // Ordres personnels (ordres.json du dossier de données) ; un autre fichier dans les tests, jamais depuis une requête.
  fichierOrdresLocaux = ordresLocaux.FICHIER,
  // Configuration (config.json) et images des consignes (captures/) : d'autres fichiers dans les tests, jamais depuis
  // une requête.
  fichierConfig = noyau.FICHIER_CONFIG,
  dossierCaptures = capturesLocales.DOSSIER,
  // Pour les tests seulement : la recherche de claude montrée dans Paramètres.
  trouverClaudeConfig = undefined,
  // Dossier où lire les .claude.json des comptes (badge « dépôt à autoriser ») : le dossier de l'utilisateur ; un dossier
  // d'essai pour les tests, jamais le vrai ~/.claude.json.
  maisonClaude = os.homedir(),
  // Mises à jour (Paramètres) : le dossier de l'application (un dépôt d'essai dans les tests, jamais depuis une requête),
  // et la relance après installation (posée par principal() selon le mode ; null : redémarrage à faire à la main).
  dossierApplication = __dirname,
  gitMisesAJour = null,
  relancer = null,
  // Accès mobile : pour les tests seulement (jamais depuis une requête) : interfaces réseau, adresse et port d'écoute,
  // contrôle de l'appelant (voir acces-mobile.creerAccesMobile).
  accesMobile: optionsMobile = {},
  // (Bêta) Miroir de contexte : registre, validation du dossier et git, pour les tests seulement (jamais depuis une
  // requête). Les réglages et le registre sont à côté de config.json.
  optionsMiroir = {},
} = {}) {
  // Cloisonnement : jamais sur un serveur, dans une image ou en production, même par erreur.
  const refus = noyau.refusModeLocal();
  if (refus) return Promise.reject(new Error(`cockpit refusé : ${refus}`));
  // (08/12, audit P1-2) Dossier des tâches créé et protégé (ACL) avant toute écriture ; sinon, pas de cockpit.
  try {
    noyau.securiserDossierTaches();
  } catch (e) {
    return Promise.reject(new Error(`cockpit refusé : ${e.message}`));
  }
  // La configuration (dépôts, comptes, modèles) est relue et revérifiée à chaque requête : un changement fait dans
  // Paramètres vaut aussitôt, et un fichier hors règle bloque tout lancement (Paramètres dit pourquoi et propose de le
  // mettre de côté). Aucun dépôt (premier lancement) : le cockpit démarre et ouvre Paramètres.
  const parametres = configModule.creerConfig({ fichier: fichierConfig, maison: maisonClaude, ...(trouverClaudeConfig ? { trouverClaude: trouverClaudeConfig } : {}) });
  const cfg = () => noyau.lireConfig(fichierConfig);
  const depots = () => cfg().depots;
  const comptes = () => noyau.chargerComptes(fichierConfig);
  const modeles = () => noyau.modelesDisponibles(cfg());
  // Le document de coordination, seulement si le module est allumé et qu'un fichier est choisi.
  const docsActifs = () => {
    const c = cfg();
    return c.modules.docs === true && c.fichierDocs ? c.fichierDocs : null;
  };
  // (09/12) Bilan enrichi pour Gemini : dernier message lu dans le journal de la session (lecture seule, id tiré ici),
  // branche, worktree, PR et CI GitHub du dossier de travail. Rien ne part sur le réseau.
  const lecteurBilans = bilanSession.creerLecteurBilans({ maison: maisonClaude, chargerComptes: comptes });
  const terminaux = terminauxModule.creerTerminaux({
    chargement: chargementTerminaux || terminauxModule.chargerMoteur(),
    journal,
    ...(essaiMoteur ? { essaiMoteur } : {}),
    enrichir: (v) => lecteurBilans.enrichir(v),
  });
  let pont = null;
  const ordres = ordresLocaux.creerStockage({ fichier: fichierOrdresLocaux, profils: depots });
  const captures = capturesLocales.creerCaptures({ dossier: dossierCaptures });
  const misesAJour = misesAJourModule.creerMisesAJour({ dossier: dossierApplication, essai, journal, ...(gitMisesAJour ? { git: gitMisesAJour } : {}) });
  // (Bêta) Miroir de contexte sanitisé : inactif tant que Paramètres ne l'a pas allumé avec un dossier valide (aucune
  // minuterie sinon). Écriture seule : le dossier miroir n'est jamais lu.
  const objectifs = new Map();
  const prefsMiroir = miroirContexte.creerPreferencesMiroir({ fichier: path.join(path.dirname(fichierConfig), miroirContexte.NOM_PREFS) });
  const miroir = miroirContexte.creerMiroir({
    lirePrefs: () => prefsMiroir.lire(),
    chargerProfils: depots,
    sessions: () => terminaux.liste(),
    tampon: (id) => terminaux.tampon(id),
    sessionsActives: () => sessionsActives(),
    objectifDe: (id) => objectifs.get(id) || null,
    // Module « Docs de coordination » éteint : le document n'est pas lu.
    lireEtat: () => noyau.lireEtat(docsActifs()),
    fichierRegistre: path.join(path.dirname(fichierConfig), miroirContexte.NOM_REGISTRE),
    journal,
    ...optionsMiroir,
  });
  function noterObjectif(id, texte) {
    if (!id || !texte) return;
    objectifs.set(id, texte);
    while (objectifs.size > OBJECTIFS_MAX) objectifs.delete(objectifs.keys().next().value);
  }
  const vueRelance = () => ({ relance: Boolean(relancer) && !essai, plateforme: process.platform });
  // (09/12) Accès mobile : ce que le téléphone peut faire, rien de plus (voir acces-mobile.js), selon les droits cochés
  // dans Paramètres. Lancer : une carte du lot, dans un terminal intégré seulement, par les mêmes vérifications que
  // /api/terminal/lancer.
  const mobile = accesMobileModule.creerAccesMobile({
    config: () => parametres.mobile(),
    entetes,
    journal,
    actions: {
      langue: () => parametres.langue(),
      theme: () => parametres.theme(),
      sessions: () => terminaux.liste(),
      tampon: (id) => terminaux.tampon(id),
      repondre: (id, texte, options) => terminaux.repondre(id, texte, options),
      fermer: (id) => terminaux.arreterEtRetirer(id),
      extraire: (texte) => noyau.extraireLot(texte, depots(), comptes(), modeles()),
      lancer: async (donnees) => {
        const pret = preparerDonnees(donnees);
        const r = await lancer(pret, 'cockpit');
        return { titre: pret.titre, profil: pret.profil.id, session: r.session || null, essai: r.essai };
      },
    },
    ...optionsMobile,
  });
  // Les images de plus de 7 jours partent au démarrage (seulement les noms tirés par captures-locales.js).
  try {
    const n = captures.purger();
    if (n) journal(`[lanceur] ${n} image${n > 1 ? 's' : ''} de consignes de plus de 7 jours retirée${n > 1 ? 's' : ''}`);
  } catch (e) {
    journal(`[lanceur] purge des images impossible : ${e.message}`);
  }
  const jeton = crypto.randomBytes(32).toString('hex');
  // (08/12, audit P1-1) Mode navigateur : valeur du cookie de session, secrets d'ouverture en cours (secret -> échéance)
  // et secret de reprise (écrit dans instance.json, mode fenêtre seulement). Rien de cela n'atteint la page ni /sante.
  const valeurCookie = crypto.randomBytes(32).toString('hex');
  const reprise = crypto.randomBytes(32).toString('hex');
  const ouvertures = new Map();
  let nomCookie = null;
  const recents = new Map();
  // Lancements partis dont le relais n'a pas encore posé son marqueur (nom de tâche -> session).
  const enAttente = new Map();
  // Dernière seconde prise par profil pour un nom de worktree : deux cartes du même profil lancées dans la
  // même seconde auraient sinon le même worktree.
  const secondesWorktree = new Map();
  const fenetres = new Set();
  let origine = null;
  let hote = null;
  let minuterieArret = null;
  let arrete = false;
  let serveur = null;
  // Orchestrateur Claude : les sessions lancées par ce cockpit ({ sessionId, compte, dossier, debut, cible }).
  const orchestrations = [];

  // Secret d'ouverture à usage unique (mode navigateur) : 2 minutes, 16 en attente au plus (le plus ancien part).
  function emettreOuverture() {
    const maintenant = Date.now();
    for (const [s, fin] of ouvertures) if (fin < maintenant) ouvertures.delete(s);
    while (ouvertures.size >= OUVERTURES_MAX) ouvertures.delete(ouvertures.keys().next().value);
    const secret = crypto.randomBytes(32).toString('hex');
    ouvertures.set(secret, maintenant + OUVERTURE_DUREE_MS);
    return secret;
  }
  // Consomme un secret d'ouverture : vrai s'il était en attente et pas périmé. Il est retiré dans tous les cas.
  function consommerOuverture(propose) {
    if (!SECRET.test(String(propose || ''))) return false;
    let trouve = null;
    for (const s of ouvertures.keys()) if (egaliteConstante(s, propose)) trouve = s;
    if (!trouve) return false;
    const fin = ouvertures.get(trouve);
    ouvertures.delete(trouve);
    return fin >= Date.now();
  }
  const adresseOuverture = () => `${origine}/?ouverture=${emettreOuverture()}`;
  const cookieSession = () => (nomCookie ? { nom: nomCookie, valeur: valeurCookie } : null);

  // Arrêt du cockpit, par tous les chemins (Quitter, dernière fenêtre fermée, navigateur fermé, aucune fenêtre en
  // 3 minutes, signal) : les terminaux intégrés encore actifs sont d'abord arrêtés proprement (Ctrl+C, puis arbre de
  // processus tué), pour ne laisser aucun processus orphelin. Sans terminal actif, l'arrêt est immédiat (synchrone).
  function arreter(raison) {
    if (arrete) return Promise.resolve();
    arrete = true;
    clearTimeout(minuterieArret);
    miroir.arreter();
    journal(`[lanceur] arrêt : ${raison}`);
    const finir = () => {
      if (pont) pont.fermer();
      mobile.fermer();
      if (fichierInstance) {
        try {
          const info = JSON.parse(fs.readFileSync(fichierInstance, 'utf8'));
          if (info.pid === process.pid && info.port === serveur.address().port) fs.unlinkSync(fichierInstance);
        } catch { /* déjà effacé */ }
      }
      serveur.close();
      serveur.closeAllConnections();
      quitter();
    };
    const actifs = terminaux.nbVivantes();
    if (!actifs) {
      finir();
      return Promise.resolve();
    }
    journal(`[lanceur] arrêt de ${actifs} ${actifs > 1 ? 'terminaux' : 'terminal'} intégré${actifs > 1 ? 's' : ''}`);
    return terminaux.arreterTout().catch(() => {}).then(finir);
  }

  function planifierArret(delai, raison) {
    clearTimeout(minuterieArret);
    // Des terminaux tournent encore : on laisse le temps de rouvrir une fenêtre avant de les arrêter.
    const attente = terminaux.nbVivantes() ? Math.max(delai, graceTerminauxMs) : delai;
    minuterieArret = setTimeout(() => arreter(raison), attente);
    minuterieArret.unref();
  }

  function annulerArret() {
    clearTimeout(minuterieArret);
    minuterieArret = null;
  }

  // Sessions Claude Code en cours : marqueurs des relais vivants, plus les départs récents dont le relais
  // n'a pas encore démarré (2 minutes au plus, la durée de vie d'une tâche).
  // Les terminaux intégrés vivants comptent aussi, dès leur départ (avant même le marqueur de leur relais).
  function sessionsActives() {
    const marqueurs = noyau.lireMarqueurs(dossierActifs);
    const vus = new Set(marqueurs.map((m) => m.tache));
    const integres = terminaux.actives();
    for (const i of integres) {
      const m = marqueurs.find((x) => x.tache === i.tache);
      if (m) m.integre = true;
    }
    const sansMarqueur = integres.filter((i) => !vus.has(i.tache));
    for (const i of integres) vus.add(i.tache);
    for (const [nom, s] of enAttente) {
      if (vus.has(nom) || Date.now() - s.depuis > noyau.TACHE_DUREE_MAX_MS) enAttente.delete(nom);
    }
    return [...marqueurs, ...sansMarqueur, ...enAttente.values()];
  }

  function preparer(corps) {
    return preparerDonnees(lireJson(corps));
  }

  function preparerDonnees(donnees) {
    // `compte` est facultatif (absent : le compte par défaut de Paramètres), mais un compte inconnu est refusé.
    // `modele`, `effort` et `worktree` sont facultatifs (absents : les valeurs du dépôt), chacun en liste fermée.
    // `titre` est facultatif et ne sert qu'à l'affichage : ni la tâche, ni les arguments de claude ne le voient.
    noyau.clesAutorisees(donnees, ['profil', 'prompt'], ['compte', ...noyau.CLES_REGLAGES, 'titre'], 'requête');
    const config = cfg();
    const liste = noyau.modelesDisponibles(config);
    const base = noyau.trouverProfil(config.depots, donnees.profil);
    // Le dossier du dépôt est revérifié sur le disque (dossier réel, .git) : déplacé ou supprimé depuis, rien ne part.
    noyau.verifierDossier(base.dossier, `dépôt ${base.id}`);
    const reglages = noyau.choisirReglages(donnees);
    const profil = noyau.appliquerReglages(base, reglages, liste);
    const compte = noyau.trouverCompte(comptes(), donnees.compte);
    const args = noyau.construireArgs(profil, donnees.prompt, new Date(), undefined, liste);
    const titre = noyau.titreChantier(donnees.titre, donnees.prompt, base);
    return { base, profil, reglages, compte, prompt: donnees.prompt, args, titre };
  }

  function vuePreparee(pret) {
    return {
      titre: pret.titre,
      profil: vueProfil(pret.profil),
      defauts: { modele: pret.base.modele, effort: pret.base.effort, worktree: pret.base.worktree },
      compte: vueCompte(pret.compte),
    };
  }

  // `cible` : 'console' (une console Windows, comme avant) ou 'cockpit' (un terminal intégré, pseudo-terminal ConPTY).
  // Mêmes vérifications pour les deux : liste fermée, double clic, collisions de dépôt, tâche à usage unique, relais.
  async function lancer({ profil, reglages, compte, prompt, titre }, cible = 'console') {
    if (!CIBLES.includes(cible)) throw new noyau.ErreurLanceur('cible inconnue');
    if (cible === 'cockpit' && !terminaux.disponible()) {
      const d = terminaux.diagnostic();
      throw new noyau.ErreurLanceur(`terminal intégré indisponible : ${d.raison} (${d.correction}) ; « Ouvrir en console externe » marche toujours`, 503);
    }
    const cle = crypto.createHash('sha256')
      .update(`${profil.id}\u0000${compte.id}\u0000${profil.modele}\u0000${profil.effort}\u0000${profil.worktree}\u0000${prompt}`)
      .digest('hex');
    const avant = recents.get(cle);
    if (avant && Date.now() - avant < ANTI_DOUBLON_MS) throw new noyau.ErreurLanceur('ce lancement vient déjà de partir', 409);
    // Même dépôt qu'une session en cours : Worktree = Oui exigé, aussi pour un lancement carte par carte.
    noyau.verifierCollisions([profil], sessionsActives());
    // Compte par clé API : son fichier doit exister (non lu ici ; le relais le lira), sinon refus avec le chemin attendu,
    // avant l'anti-double-clic (une fois le fichier posé, le même clic repart aussitôt).
    noyau.verifierFichierCleApi(compte);
    recents.set(cle, Date.now());
    // Même horodatage pour la réponse et pour le relais : le nom du worktree affiché est celui qui sera créé.
    let instant = Date.now();
    if (profil.worktree) {
      const derniere = secondesWorktree.get(profil.id);
      if (derniere !== undefined && Math.floor(instant / 1000) <= derniere) instant = (derniere + 1) * 1000;
      secondesWorktree.set(profil.id, Math.floor(instant / 1000));
    }
    const maintenant = new Date(instant);
    // (09/12) Terminal intégré : un id de session tiré ici (`--session-id`), pour relire le dernier message de Claude
    // dans son journal (bilan pour Gemini). La console externe garde ses arguments d'avant.
    const sessionId = cible === 'cockpit' ? crypto.randomUUID() : undefined;
    const args = noyau.construireArgs(profil, prompt, maintenant, sessionId, modeles());
    const worktreeNom = (args.find((a) => a.startsWith('--worktree=')) || '').slice('--worktree='.length) || null;
    const terminal = cible === 'cockpit' ? { type: 'cockpit' } : noyau.trouverTerminal();
    const claude = noyau.trouverClaude();
    const env = noyau.deltaEnv(compte);
    if (essai) return { terminal: terminal.type, claude, args, env, essai: true };

    if (cible === 'cockpit') {
      const tache = noyau.ecrireTache(profil.id, compte.id, prompt, maintenant.getTime(), reglages, undefined, sessionId);
      const nomTache = path.basename(tache);
      enAttente.set(nomTache, { profil: profil.id, dossier: profil.dossier, worktree: profil.worktree, depuis: Date.now() });
      let session;
      try {
        // Même chaîne que la console : `node relais.js <tâche> --integre`, chemins fixes, environnement du cockpit sans
        // clé API ni jeton hérités (le relais pose CLAUDE_CONFIG_DIR, et la clé d'un compte API, pour claude seulement).
        session = await terminaux.lancer(
          { fichier: process.execPath, args: noyau.argsRelaisIntegre(tache, relaisPty), cwd: profil.dossier, env: noyau.envSansCleApi() },
          { profil: profil.id, label: profil.label, titre: titre || profil.label, dossier: profil.dossier, worktree: profil.worktree, modele: profil.modele, effort: profil.effort, compte: compte.id, tache: nomTache, sessionId, worktreeNom },
        );
      } catch (e) {
        recents.delete(cle);
        enAttente.delete(nomTache);
        try { fs.unlinkSync(tache); } catch { /* déjà effacée */ }
        if (e instanceof noyau.ErreurLanceur) throw e;
        throw new noyau.ErreurLanceur(`le terminal intégré n'a pas démarré : ${e.message}`, 500);
      }
      enAttente.delete(nomTache);
      noterObjectif(session.id, miroirContexte.objectifDuPrompt(prompt) || titre || null);
      journal(`[lanceur] ${new Date().toLocaleTimeString('fr-FR')} ${profil.id} lancé dans le cockpit, compte ${compte.id}, ${profil.modele}/${profil.effort}${profil.worktree ? '/worktree' : ''} (prompt de ${prompt.length} caractères)`);
      return { terminal: 'cockpit', session: session.id, claude, args, env, essai: false };
    }

    // L'hôte de console hérite de l'environnement du lanceur, sans CLAUDE_CONFIG_DIR ajoutée :
    // c'est le relais qui la pose, pour claude.exe seulement.
    const tache = noyau.ecrireTache(profil.id, compte.id, prompt, maintenant.getTime(), reglages);
    enAttente.set(path.basename(tache), { profil: profil.id, dossier: profil.dossier, worktree: profil.worktree, depuis: Date.now() });
    try {
      await ouvrirConsole(terminal, profil, tache);
    } catch (e) {
      recents.delete(cle);
      enAttente.delete(path.basename(tache));
      throw e;
    }
    journal(`[lanceur] ${new Date().toLocaleTimeString('fr-FR')} ${profil.id} lancé, compte ${compte.id}, ${profil.modele}/${profil.effort}${profil.worktree ? '/worktree' : ''} (${terminal.type}, prompt de ${prompt.length} caractères)`);
    return { terminal: terminal.type, claude, args, env, essai: false };
  }

  // Une console externe qui démarre le relais sur une tâche (sans shell, chemins fixes). Une console qui ne démarre pas
  // efface sa tâche.
  async function ouvrirConsole(terminal, profil, tache) {
    const enfant = spawn(terminal.exe, noyau.argsTerminal(terminal, profil, tache), {
      cwd: profil.dossier,
      // L'hôte de console n'hérite d'aucune clé API ni jeton (le relais refait l'environnement de claude).
      env: noyau.envSansCleApi(),
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    });
    try {
      await new Promise((ok, ko) => {
        enfant.once('spawn', ok);
        enfant.once('error', ko);
      });
    } catch (e) {
      try { fs.unlinkSync(tache); } catch { /* déjà effacée */ }
      throw new noyau.ErreurLanceur(`la console n'a pas démarré : ${e.message}`, 500);
    }
    enfant.unref();
  }

  // ---------------------------------------------------------------------------
  // Orchestrateur Claude (lecture seule) : une session Claude Code interactive dans le dossier du dépôt choisi dans
  // Paramètres (le premier dépôt à défaut), en mode plan avec les seuls outils Read, Grep et Glob. Son contexte (document
  // de coordination, bilans des terminaux, images collées) est assemblé ici, sans copier-coller ; la page n'envoie que
  // des choix en liste fermée, une demande et des ids d'images.

  // Les images collées : des ids tirés par captures-locales.js, changés ici en chemins (jamais un chemin venu de la page).
  function cheminsImages(ids) {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > ORCH_IMAGES_MAX) throw new noyau.ErreurLanceur(`captures : liste de ${ORCH_IMAGES_MAX} ids au plus attendue`);
    return [...new Set(ids)].map((id) => captures.chemin(id));
  }

  function preparerOrchestrateur(donnees) {
    noyau.clesAutorisees(donnees, [], CLES_ORCHESTRATEUR, 'requête');
    const config = cfg();
    const liste = noyau.modelesDisponibles(config);
    const id = noyau.depotOrchestrateur(config);
    if (!id) throw new noyau.ErreurLanceur('aucun dépôt configuré : ajoute au moins un dépôt dans Paramètres', 409);
    const base = noyau.trouverProfil(config.depots, id);
    noyau.verifierDossier(base.dossier, `dépôt ${base.id}`);
    // Jamais de worktree : la session ne fait que lire.
    const reglages = { ...noyau.choisirReglages({ modele: donnees.modele, effort: donnees.effort }), worktree: false };
    const profil = noyau.appliquerReglages(base, reglages, liste);
    const lesComptes = comptes();
    const compte = noyau.trouverCompte(lesComptes, donnees.compte);
    const fichierDocs = docsActifs();
    const contexte = noyau.construireContexteClaude({
      profils: config.depots,
      comptes: lesComptes,
      modeles: liste,
      etatBrut: noyau.lireEtat(fichierDocs),
      fichierEtat: fichierDocs,
      sessions: terminaux.liste(),
      images: cheminsImages(donnees.captures),
      demande: donnees.demande === undefined ? '' : donnees.demande,
      langue: config.langue,
    });
    return { base, profil, reglages, compte, prompt: contexte.texte, contexte };
  }

  function vueOrchestrateur(pret, args) {
    const { texte, ...resume } = pret.contexte;
    return {
      titre: noyau.ORCH_NOM,
      profil: vueProfil(pret.profil),
      compte: vueCompte(pret.compte),
      modeleCli: noyau.argModele(pret.profil.modele, modeles()),
      contexte: { ...resume, longueur: texte.length },
      prompt: texte,
      args,
      env: noyau.deltaEnv(pret.compte),
    };
  }

  async function lancerOrchestrateur(donnees) {
    const cible = donnees && donnees.cible;
    if (!CIBLES.includes(cible)) throw new noyau.ErreurLanceur('cible : cockpit ou console');
    const pret = preparerOrchestrateur(donnees);
    const { profil, compte, prompt, reglages } = pret;
    if (cible === 'cockpit' && !terminaux.disponible()) {
      const d = terminaux.diagnostic();
      throw new noyau.ErreurLanceur(`terminal intégré indisponible : ${d.raison} (${d.correction}) ; la console externe marche toujours`, 503);
    }
    // Double clic : mêmes choix dans les 5 secondes, refusé (le contexte, lui, bouge avec les terminaux).
    const cle = crypto.createHash('sha256')
      .update(`orchestrateur\u0000${compte.id}\u0000${profil.modele}\u0000${profil.effort}\u0000${donnees.demande || ''}\u0000${JSON.stringify(donnees.captures || [])}`)
      .digest('hex');
    const avant = recents.get(cle);
    if (avant && Date.now() - avant < ANTI_DOUBLON_MS) throw new noyau.ErreurLanceur('cet orchestrateur vient déjà de partir', 409);
    const sessionId = crypto.randomUUID();
    const args = noyau.construireArgsOrchestrateur(profil, prompt, sessionId, modeles());
    const terminal = cible === 'cockpit' ? { type: 'cockpit' } : noyau.trouverTerminal();
    const claude = noyau.trouverClaude();
    noyau.verifierFichierCleApi(compte);
    if (essai) return { ...vueOrchestrateur(pret, args), terminal: terminal.type, claude, essai: true };
    recents.set(cle, Date.now());
    const tache = noyau.ecrireTache(profil.id, compte.id, prompt, Date.now(), reglages, { sessionId });
    const nomTache = path.basename(tache);
    let session = null;
    try {
      if (cible === 'cockpit') {
        session = await terminaux.lancer(
          { fichier: process.execPath, args: noyau.argsRelaisIntegre(tache, relaisPty), cwd: profil.dossier, env: noyau.envSansCleApi() },
          { profil: profil.id, label: profil.label, titre: noyau.ORCH_NOM, dossier: profil.dossier, worktree: false, modele: profil.modele, effort: profil.effort, compte: compte.id, tache: nomTache, orchestrateur: true, sessionId },
        );
      } else {
        await ouvrirConsole(terminal, { ...profil, label: noyau.ORCH_NOM }, tache);
      }
    } catch (e) {
      recents.delete(cle);
      try { fs.unlinkSync(tache); } catch { /* déjà effacée */ }
      if (e instanceof noyau.ErreurLanceur) throw e;
      throw new noyau.ErreurLanceur(`l'orchestrateur n'a pas démarré : ${e.message}`, 500);
    }
    if (session) noterObjectif(session.id, `${noyau.ORCH_NOM} (lecture seule)`);
    orchestrations.push({ sessionId, compte: compte.id, dossier: profil.dossier, debut: Date.now(), cible });
    if (orchestrations.length > ORCH_MEMOIRE_MAX) orchestrations.shift();
    journal(`[lanceur] ${new Date().toLocaleTimeString('fr-FR')} Orchestrateur Claude (lecture seule) lancé ${cible === 'cockpit' ? 'dans le cockpit' : `en console (${terminal.type})`}, compte ${compte.id}, ${profil.modele}/${profil.effort} (contexte de ${prompt.length} caractères)`);
    return { ...vueOrchestrateur(pret, args), terminal: terminal.type, claude, essai: false, sessionId, ...(session ? { session: session.id } : {}) };
  }

  // Le dernier lot de l'orchestrateur, lu dans le journal de sa session (lecture seule, messages de Claude seulement) et
  // validé comme un import. `sessionId` facultatif : sinon le dernier orchestrateur lancé depuis ce cockpit.
  function lotOrchestrateur(donnees) {
    noyau.clesAutorisees(donnees, [], ['sessionId'], 'requête');
    if (donnees.sessionId !== undefined && (typeof donnees.sessionId !== 'string' || !noyau.UUID_SESSION.test(donnees.sessionId))) {
      throw new noyau.ErreurLanceur('orchestrateur : id de session invalide');
    }
    const o = donnees.sessionId === undefined
      ? orchestrations[orchestrations.length - 1]
      : orchestrations.find((x) => x.sessionId === donnees.sessionId);
    if (!o) throw new noyau.ErreurLanceur('aucun Orchestrateur Claude lancé depuis ce cockpit (ou plus de 20 lancements depuis)', 404);
    const lesComptes = comptes();
    const compte = noyau.trouverCompte(lesComptes, o.compte);
    const fichier = noyau.journalSession(compte, o.sessionId, o.dossier, { maison: maisonClaude });
    if (!fichier) throw new noyau.ErreurLanceur('journal de la session introuvable : l\'orchestrateur n\'a pas encore répondu', 404);
    const lot = noyau.lotDuJournal(fs.readFileSync(fichier, 'utf8'), depots(), lesComptes, modeles());
    return { lot, sessionId: o.sessionId };
  }

  // Les fenêtres ouvertes se présentent (id tiré par la page, gardé à l'actualisation) et préviennent en se fermant.
  function signalerFenetre(donnees) {
    noyau.clesExactes(donnees, ['id', 'ouverte'], 'requête');
    if (typeof donnees.id !== 'string' || !ID_FENETRE.test(donnees.id)) throw new noyau.ErreurLanceur('fenêtre : id invalide');
    if (typeof donnees.ouverte !== 'boolean') throw new noyau.ErreurLanceur('fenêtre : ouverte doit valoir true ou false');
    if (donnees.ouverte) {
      fenetres.add(donnees.id);
      if (fenetre) annulerArret();
    } else {
      fenetres.delete(donnees.id);
      if (fenetre && fenetres.size === 0) planifierArret(graceFermetureMs, 'dernière fenêtre fermée');
    }
    return { fenetres: fenetres.size, arretAuto: fenetre };
  }

  // « Tout lancer » : toutes les cartes sont vérifiées (profil, compte, réglages, prompt), puis jugées ensemble
  // contre les collisions de dépôt, avant le premier départ. Tout ou rien pour la vérification ; ensuite chaque
  // console part l'une après l'autre et son résultat est rendu à part.
  async function lancerTout(donnees, cible = 'console') {
    noyau.clesExactes(donnees, ['cartes'], 'requête');
    const { cartes } = donnees;
    if (!Array.isArray(cartes) || cartes.length === 0) throw new noyau.ErreurLanceur('cartes : liste non vide attendue');
    if (cartes.length > noyau.TOUT_LANCER_MAX) {
      throw new noyau.ErreurLanceur(`trop de cartes (${cartes.length}, ${noyau.TOUT_LANCER_MAX} au plus d'un coup)`);
    }
    const prets = cartes.map((c, n) => {
      try {
        return preparerDonnees(c);
      } catch (e) {
        throw new noyau.ErreurLanceur(`carte ${n + 1} : ${e.message}`, e.statut || 400);
      }
    });
    noyau.verifierCollisions(prets.map((p) => p.profil), sessionsActives());
    // Fichiers de clé des comptes API, vérifiés (sans être lus) avant le premier départ : tout ou rien.
    prets.forEach((p, n) => {
      try {
        noyau.verifierFichierCleApi(p.compte);
      } catch (e) {
        throw new noyau.ErreurLanceur(`carte ${n + 1} : ${e.message}`, e.statut || 400);
      }
    });
    const resultats = [];
    for (const pret of prets) {
      try {
        resultats.push({ ok: true, ...vuePreparee(pret), ...(await lancer(pret, cible)) });
      } catch (e) {
        resultats.push({ ok: false, erreur: e.message });
      }
    }
    return { resultats };
  }

  async function traiter(req, res) {
    // Appelant hors de la boucle locale : refusé, quel que soit l'en-tête Host.
    if (!noyau.adresseLocale(req.socket.remoteAddress)) return repondreJson(res, 403, { erreur: 'appelant refusé' });
    // Host exact : un autre nom qui pointerait vers 127.0.0.1 est refusé.
    if (req.headers.host !== hote) return repondreJson(res, 421, { erreur: 'hôte refusé' });
    const url = new URL(req.url, origine);

    // (08/12, audit P1-1) Mode navigateur : l'adresse ouverte par le cockpit porte un secret d'ouverture à usage unique,
    // échangé ici contre le cookie de session, puis renvoi vers / (le secret quitte la barre d'adresse et l'historique).
    // Un secret inconnu, déjà servi ou périmé : renvoi vers / sans cookie (la page dira de rouvrir le cockpit).
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('ouverture')) {
      const valide = url.searchParams.getAll('ouverture').length === 1 && consommerOuverture(url.searchParams.get('ouverture'));
      if (!valide) journal('[lanceur] secret d\'ouverture refusé (inconnu, déjà servi ou périmé)');
      res.writeHead(303, {
        ...entetes('text/plain; charset=utf-8'),
        Location: '/',
        ...(valide ? { 'Set-Cookie': `${nomCookie}=${valeurCookie}; Path=/; HttpOnly; SameSite=Strict` } : {}),
      });
      return res.end();
    }

    // Seconde fenêtre du mode navigateur (second double-clic sur le raccourci) : le lanceur qui l'ouvre a lu le secret
    // de reprise dans instance.json ; il reçoit un secret d'ouverture neuf. Jamais depuis un navigateur (Origin ou
    // Sec-Fetch-Site présents : refusé), seulement si ce serveur a écrit instance.json.
    if (req.method === 'POST' && url.pathname === '/reprise') {
      req.resume();
      const navigateur = req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined;
      if (!fichierInstance || navigateur || !egaliteConstante(req.headers['x-lanceur-reprise'] || '', reprise)) return repondreJson(res, 403, { erreur: 'reprise refusée' });
      return repondreJson(res, 200, { ouverture: emettreOuverture() });
    }

    if (req.method === 'GET' && FICHIERS[url.pathname]) {
      const f = FICHIERS[url.pathname];
      // Une image se lit en octets : la lire en texte la corromprait.
      let contenu;
      try {
        contenu = fs.readFileSync(path.join(PUBLIC, f.fichier), f.binaire ? null : 'utf8');
      } catch {
        return repondreJson(res, 404, { erreur: 'introuvable' });
      }
      if (f.fichier === 'index.html') {
        const nonce = crypto.randomBytes(16).toString('base64');
        // Langue de la page (config.json, liste fermée fr / en) : posée avant le premier rendu, sans autre texte que ces
        // deux valeurs et les deux noms de l'application.
        const langue = parametres.langue() === 'en' ? 'en' : 'fr';
        // (09/12) Thème (liste fermée sombre / clair) : posé de même avant le premier rendu, sans éclair de l'autre thème ;
        // la couleur de la barre (theme-color) suit, et la coquille de bureau y accorde les contrôles natifs de Windows.
        const theme = noyau.THEMES.includes(parametres.theme()) ? parametres.theme() : noyau.THEME_DEFAUT;
        // (08/12, audit P1-1) Plus de jeton dans la page : seulement le nonce, la langue, le thème et le titre.
        contenu = contenu.replace('__NONCE__', nonce)
          .replace('<html lang="fr" data-theme="sombre">', `<html lang="${langue}" data-theme="${theme}">`)
          .replace(`<meta name="theme-color" content="${noyau.COULEURS_THEME.sombre}">`, `<meta name="theme-color" content="${noyau.COULEURS_THEME[theme]}">`)
          .replace('<meta name="accent" content="#a99bff">', `<meta name="accent" content="${noyau.ACCENTS.includes(parametres.accent()) ? parametres.accent() : noyau.ACCENT_DEFAUT}">`)
          .replace('<meta name="largeurs" content="">', `<meta name="largeurs" content="${Object.entries(parametres.largeurs()).map(([k, v]) => `${k}=${v}`).join(';')}">`)
          .replace('<title>Kaona Orchestrator</title>', `<title>${langue === 'en' ? 'Kaona Orchestrator' : 'Kaona Orchestrateur'}</title>`);
        res.writeHead(200, entetes(f.type, { nonce, ws: `ws://${hote}` }));
        return res.end(contenu);
      }
      res.writeHead(200, entetes(f.type));
      return res.end(contenu);
    }

    // Sonde sans jeton pour la reprise d'une instance : elle ne dit que « je suis le lanceur », son pid et son mode.
    if (req.method === 'GET' && url.pathname === '/sante') {
      return repondreJson(res, 200, { lanceur: NOM_INSTANCE, pid: process.pid, essai });
    }

    if (!url.pathname.startsWith('/api/')) return repondreJson(res, 404, { erreur: 'introuvable' });
    if (!noyau.authentifierRequete(req, { jeton, cookie: cookieSession(), origine })) return repondreJson(res, 403, { erreur: 'jeton refusé' });

    if (req.method === 'GET' && url.pathname === '/api/profils') {
      const config = cfg();
      const lesComptes = comptes();
      return repondreJson(res, 200, {
        profils: config.depots.map(vueProfil),
        toutLancerMax: noyau.TOUT_LANCER_MAX,
        comptes: lesComptes.liste.map(vueCompte),
        compteDefaut: lesComptes.defaut,
        modeles: noyau.modelesDisponibles(config),
        orchestrateur: { nom: noyau.ORCH_NOM, profil: noyau.depotOrchestrateur(config), outils: noyau.ORCH_OUTILS, demandeMax: noyau.ORCH_DEMANDE_MAX, imagesMax: ORCH_IMAGES_MAX },
        efforts: noyau.EFFORTS_REGLABLES,
        essai,
        fenetre,
        promptMax: noyau.PROMPT_MAX,
      });
    }

    // Contexte propre pour Gemini : profils (id et label) et résumé expurgé du document de coordination (module allumé).
    if (req.method === 'GET' && url.pathname === '/api/contexte') {
      const config = cfg();
      return repondreJson(res, 200, noyau.construireContexte(config.depots, noyau.lireEtat(docsActifs()), comptes(), { modeles: noyau.modelesDisponibles(config), langue: config.langue }));
    }

    // Terminaux intégrés : diagnostic du moteur (vérifié au premier appel) et sessions.
    if (req.method === 'GET' && url.pathname === '/api/terminaux') {
      await terminaux.verifier();
      return repondreJson(res, 200, { moteur: terminaux.diagnostic(), sessions: terminaux.liste(), max: terminauxModule.SESSIONS_MAX, essai });
    }


    // Chantiers : dépôts de Paramètres, document de coordination (module allumé) et sessions en cours, lus sur ce poste.
    if (req.method === 'GET' && url.pathname === '/api/chantiers') {
      const config = cfg();
      return repondreJson(res, 200, await construireChantiers(config.depots, { fichierDocs: config.fichierDocs, docs: config.modules.docs, sessions: sessionsActives() }));
    }

    // Ordres personnels, lus dans ordres.json (dossier de données, ce poste seulement).
    if (req.method === 'GET' && url.pathname === '/api/ordres-locaux') {
      return repondreJson(res, 200, { ordres: ordres.liste() });
    }

    // Paramètres : la configuration entière (dépôts et leur état sur le disque, comptes et la commande de connexion de
    // chacun, modèles, langue, adresse de l'orchestrateur Web, modules, emplacement de claude). Aucun secret.
    if (req.method === 'GET' && (url.pathname === '/api/config' || url.pathname === '/api/preferences')) {
      return repondreJson(res, 200, parametres.vue());
    }

    // Prompt d'amorçage de Gemini Web (« Guide Gemini Web ») : listes fermées de config.json (dépôts, comptes, modèles),
    // en français ou en anglais (?langue=fr|en, liste fermée). Rien d'autre : ni chemin, ni document, ni secret.
    if (req.method === 'GET' && url.pathname === '/api/amorcage') {
      const config = cfg();
      const langue = url.searchParams.get('langue') || config.langue;
      if (!noyau.LANGUES_AMORCAGE.includes(langue)) throw new noyau.ErreurLanceur(`langue : ${noyau.LANGUES_AMORCAGE.join(' ou ')} attendue`);
      return repondreJson(res, 200, noyau.construireAmorcageGemini(config.depots, comptes(), langue, noyau.modelesDisponibles(config)));
    }

    // (Bêta) Miroir de contexte : réglages, prêt ou pourquoi, heure et fichiers du dernier export.
    if (req.method === 'GET' && url.pathname === '/api/miroir') {
      return repondreJson(res, 200, miroir.etat());
    }

    // Accès mobile : état de l'écoute Tailscale, appareils appairés (sans jeton), code en cours (son échéance seulement).
    if (req.method === 'GET' && url.pathname === '/api/mobile') {
      return repondreJson(res, 200, mobile.etat());
    }

    // Mises à jour : version et état Git du dossier de l'application, lus sur ce poste (aucun réseau).
    if (req.method === 'GET' && url.pathname === '/api/mises-a-jour') {
      return repondreJson(res, 200, { ...(await misesAJour.etat()), ...vueRelance() });
    }

    if (req.method === 'POST' && ROUTES_POST.includes(url.pathname)) {
      if (req.headers.origin !== origine) return repondreJson(res, 403, { erreur: 'origine refusée' });
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        return repondreJson(res, 415, { erreur: 'JSON attendu' });
      }
      const tout = url.pathname === '/api/lancer-tout' || url.pathname === '/api/terminal/lancer-tout';
      const corps = await lireCorps(req, url.pathname === '/api/captures/ajouter' ? CORPS_IMAGE_MAX : tout ? CORPS_TOUT_MAX : CORPS_MAX);
      if (url.pathname === '/api/lancer-tout') return repondreJson(res, 200, await lancerTout(lireJson(corps)));
      if (url.pathname === '/api/terminal/lancer-tout') return repondreJson(res, 200, await lancerTout(lireJson(corps), 'cockpit'));
      if (url.pathname === '/api/fenetre') return repondreJson(res, 200, signalerFenetre(lireJson(corps)));
      if (url.pathname === '/api/quitter') {
        // Garde-fou de fermeture : des terminaux intégrés tournent encore, l'arrêt doit être confirmé explicitement
        // ({ "arreterTerminaux": true }, rien d'autre), sinon 409 avec leur nombre.
        const d = lireJson(corps);
        if (!d || typeof d !== 'object' || Array.isArray(d)) throw new noyau.ErreurLanceur('requête : objet attendu');
        if (Object.keys(d).length) noyau.clesExactes(d, ['arreterTerminaux'], 'requête');
        if (d.arreterTerminaux !== undefined && d.arreterTerminaux !== true) throw new noyau.ErreurLanceur('arreterTerminaux doit valoir true');
        const actifs = terminaux.nbVivantes();
        if (actifs && d.arreterTerminaux !== true) {
          return repondreJson(res, 409, { erreur: `${actifs} ${actifs > 1 ? 'terminaux' : 'terminal'} intégré${actifs > 1 ? 's' : ''} encore actif${actifs > 1 ? 's' : ''} : confirme leur arrêt`, terminauxActifs: actifs });
        }
        res.once('finish', () => setImmediate(() => arreter('« Quitter »')));
        return repondreJson(res, 200, actifs ? { arret: true, terminauxArretes: actifs } : { arret: true });
      }
      // Mises à jour : vérifier (git fetch origin) et installer (git pull --ff-only origin), corps exactement {} ;
      // redémarrer, avec le même garde-fou que « Quitter » pour les terminaux intégrés actifs.
      if (url.pathname === '/api/mises-a-jour/verifier' || url.pathname === '/api/mises-a-jour/installer') {
        noyau.clesExactes(lireJson(corps), [], 'requête');
        const r = url.pathname === '/api/mises-a-jour/verifier' ? await misesAJour.verifier() : await misesAJour.installer();
        // Même vue que GET : la page remplace son état par cette réponse (Redémarrer dépend de `relance`).
        return repondreJson(res, 200, { ...r, ...vueRelance() });
      }
      if (url.pathname === '/api/mises-a-jour/redemarrer') {
        const d = lireJson(corps);
        if (!d || typeof d !== 'object' || Array.isArray(d)) throw new noyau.ErreurLanceur('requête : objet attendu');
        if (Object.keys(d).length) noyau.clesExactes(d, ['arreterTerminaux'], 'requête');
        if (d.arreterTerminaux !== undefined && d.arreterTerminaux !== true) throw new noyau.ErreurLanceur('arreterTerminaux doit valoir true');
        if (essai) return repondreJson(res, 200, { redemarrage: false, essai: true });
        if (!relancer) throw new noyau.ErreurLanceur('redémarrage automatique indisponible dans ce mode : arrête le cockpit, puis relance-le', 409);
        const actifs = terminaux.nbVivantes();
        if (actifs && d.arreterTerminaux !== true) {
          return repondreJson(res, 409, { erreur: `${actifs} ${actifs > 1 ? 'terminaux' : 'terminal'} intégré${actifs > 1 ? 's' : ''} encore actif${actifs > 1 ? 's' : ''} : confirme leur arrêt`, terminauxActifs: actifs });
        }
        const a = misesAJour.installee() || {};
        res.once('finish', () => setImmediate(() => {
          try {
            relancer({ npmCi: a.npmCi === true, raccourci: a.raccourci === true });
          } catch (e) {
            journal(`[lanceur] relance impossible : ${e.message}`);
          }
          arreter('redémarrage après mise à jour');
        }));
        return repondreJson(res, 200, { redemarrage: true, ...(actifs ? { terminauxArretes: actifs } : {}) });
      }
      // Routes sans paramètre : le corps doit être exactement {}.
      if (url.pathname === '/api/terminal/retirer-termines' || url.pathname === '/api/gemini') {
        noyau.clesExactes(lireJson(corps), [], 'requête');
        if (url.pathname === '/api/terminal/retirer-termines') return repondreJson(res, 200, { retires: terminaux.retirerTerminees() });
        // Orchestrateur Web : l'adresse de Paramètres (revérifiée), sinon celle par défaut, navigateur par défaut ; rien
        // en mode essai.
        if (essai) return repondreJson(res, 200, { ouvert: false, essai: true });
        ouvrirUrl(parametres.urlOrchestrateur());
        journal('[lanceur] orchestrateur Web ouvert dans le navigateur par défaut');
        return repondreJson(res, 200, { ouvert: true });
      }
      // Accès mobile : { actif } ; allumé, l'écoute démarre d'abord (refus sans adresse Tailscale : rien n'est enregistré),
      // puis config.json garde l'intention. Éteint : écoute fermée et appareils révoqués d'abord, puis config.json (un
      // fichier hors règle refuse l'écriture, mais l'écoute est déjà fermée et se lit alors comme éteinte).
      if (url.pathname === '/api/mobile/activer') {
        const d = lireJson(corps);
        noyau.clesExactes(d, ['actif'], 'requête');
        if (typeof d.actif !== 'boolean') throw new noyau.ErreurLanceur('actif doit valoir true ou false');
        if (d.actif) {
          await mobile.demarrer();
          try {
            parametres.changerMobile({ actif: true });
          } catch (e) {
            await mobile.arreter('config.json refusé');
            throw e;
          }
        } else {
          await mobile.arreter();
          parametres.changerMobile({ actif: false });
        }
        return repondreJson(res, 200, mobile.etat());
      }
      // (Audit P2-1) Droits du téléphone : { repondre, lancer }, booléens. Retirer un droit vaut aussitôt, même si
      // config.json refuse l'écriture ; en accorder un exige que config.json l'ait gardé.
      if (url.pathname === '/api/mobile/droits') {
        const d = lireJson(corps);
        noyau.clesExactes(d, ['repondre', 'lancer'], 'requête');
        if (typeof d.repondre !== 'boolean' || typeof d.lancer !== 'boolean') throw new noyau.ErreurLanceur('repondre et lancer doivent valoir true ou false');
        const avant = mobile.droits();
        mobile.changerDroits({ repondre: avant.repondre && d.repondre, lancer: avant.lancer && d.lancer });
        parametres.changerMobile({ repondre: d.repondre, lancer: d.lancer });
        return repondreJson(res, 200, mobile.changerDroits(d));
      }
      // Code d'appairage (QR, lien, code court ; 2 minutes, une seule fois) et révocation : corps exactement {}.
      if (url.pathname === '/api/mobile/appairer' || url.pathname === '/api/mobile/revoquer') {
        noyau.clesExactes(lireJson(corps), [], 'requête');
        if (url.pathname === '/api/mobile/appairer') return repondreJson(res, 200, mobile.emettreAppairage());
        return repondreJson(res, 200, mobile.revoquerTout());
      }
      // Adresse de l'orchestrateur Web : { url } (https, site public seulement ; "" = Gemini Web, l'adresse par défaut).
      if (url.pathname === '/api/preferences/gemini') return repondreJson(res, 200, parametres.changerUrl(lireJson(corps)));
      // Langue du cockpit : { langue } ('fr' ou 'en'), gardée dans config.json.
      if (url.pathname === '/api/preferences/langue') return repondreJson(res, 200, parametres.changerLangue(lireJson(corps)));
      // (09/12) Thème du cockpit : { theme } ('sombre' ou 'clair'), gardé dans config.json.
      if (url.pathname === '/api/preferences/theme') return repondreJson(res, 200, parametres.changerTheme(lireJson(corps)));
      if (url.pathname === '/api/preferences/accent') return repondreJson(res, 200, parametres.changerAccent(lireJson(corps)));
      if (url.pathname === '/api/preferences/largeurs') return repondreJson(res, 200, parametres.changerLargeurs(lireJson(corps)));
      if (url.pathname === '/api/preferences/raccourcis') return repondreJson(res, 200, parametres.changerRaccourcis(lireJson(corps)));
      // Modules du cockpit : { docs } (booléen), gardés dans config.json.
      if (url.pathname === '/api/preferences/modules') return repondreJson(res, 200, parametres.changerModules(lireJson(corps)));
      // (Bêta) Miroir de contexte : { miroirBetaActif?, miroirBetaDossier?, miroirBetaIntervalleSec?, miroirBetaPause? }.
      // Le dossier est vérifié sur le disque ici (chemin réel enregistré), puis avant chaque export ; "" le retire.
      if (url.pathname === '/api/preferences/miroir') {
        const d = lireJson(corps);
        if (d && typeof d === 'object' && !Array.isArray(d) && typeof d.miroirBetaDossier === 'string') {
          const net = d.miroirBetaDossier.replace(/^[ \t]+|[ \t]+$/g, '');
          d.miroirBetaDossier = net ? miroir.validerDossier(net) : '';
        }
        prefsMiroir.changer(d);
        miroir.replanifier();
        return repondreJson(res, 200, miroir.etat());
      }
      // « Exporter maintenant » : refusé (409) tant que le miroir n'est pas actif avec un dossier valide ; permis en pause.
      if (url.pathname === '/api/miroir/exporter') {
        noyau.clesExactes(lireJson(corps), [], 'requête');
        await miroir.exporter();
        return repondreJson(res, 200, miroir.etat());
      }
      // Paramètres : dépôts, comptes, modèles, dépôt de l'orchestrateur Claude, document de coordination (clés exactes).
      if (Object.prototype.hasOwnProperty.call(ROUTES_CONFIG, url.pathname)) return repondreJson(res, 200, parametres[ROUTES_CONFIG[url.pathname]](lireJson(corps)));
      // Images des consignes : { type, donnees } (base64), ou { id } pour en retirer une.
      if (url.pathname === '/api/captures/ajouter') return repondreJson(res, 200, captures.ajouter(lireJson(corps)));
      if (url.pathname === '/api/captures/supprimer') return repondreJson(res, 200, captures.supprimer(lireJson(corps)));
      if (url.pathname === '/api/terminal/repondre') {
        // Réponse rapide de l'onglet Orchestrateur : { id, texte, entree? }, une ligne, puis Entrée sauf entree: false
        // (une option de menu, choisie par son chiffre). Voir terminaux.repondre.
        const d = lireJson(corps);
        noyau.clesAutorisees(d, ['id', 'texte'], ['entree'], 'requête');
        if (typeof d.id !== 'string' || !ID_TERMINAL.test(d.id)) throw new noyau.ErreurLanceur('terminal : id invalide');
        if (d.entree !== undefined && typeof d.entree !== 'boolean') throw new noyau.ErreurLanceur('entree : true ou false');
        return repondreJson(res, 200, { envoye: await terminaux.repondre(d.id, d.texte, { entree: d.entree !== false }) });
      }
      if (url.pathname === '/api/terminal/arreter' || url.pathname === '/api/terminal/retirer' || url.pathname === '/api/terminal/arreter-fermer') {
        const d = lireJson(corps);
        noyau.clesExactes(d, ['id'], 'requête');
        if (typeof d.id !== 'string' || !ID_TERMINAL.test(d.id)) throw new noyau.ErreurLanceur('terminal : id invalide');
        if (url.pathname === '/api/terminal/retirer') {
          terminaux.retirer(d.id);
          return repondreJson(res, 200, { retire: true });
        }
        if (url.pathname === '/api/terminal/arreter-fermer') {
          return repondreJson(res, 200, { session: await terminaux.arreterEtRetirer(d.id), retire: true });
        }
        return repondreJson(res, 200, { session: await terminaux.arreter(d.id) });
      }
      // Ordres personnels : créer, modifier, clore ou rouvrir. Clés exactes, profil de la liste fermée, titre d'une ligne,
      // note bornée ; rien n'est lancé d'ici (« Préparer un chantier » passe par une carte et /api/apercu).
      if (url.pathname.startsWith('/api/ordres-locaux/')) {
        const d = lireJson(corps);
        if (url.pathname === '/api/ordres-locaux/creer') return repondreJson(res, 200, { ordre: ordres.creer(d) });
        if (url.pathname === '/api/ordres-locaux/modifier') return repondreJson(res, 200, { ordre: ordres.modifier(d) });
        return repondreJson(res, 200, { ordre: ordres.changerStatut(d, url.pathname === '/api/ordres-locaux/clore' ? 'clos' : 'ouvert') });
      }
      // Orchestrateur Claude (lecture seule) : aperçu (arguments et contexte exacts, rien ne part), lancement sur un clic,
      // et lecture de son dernier lot (validé comme un import ; chaque carte repasse ensuite par /api/apercu).
      if (url.pathname === '/api/orchestrateur-claude/apercu') {
        const pret = preparerOrchestrateur(lireJson(corps));
        return repondreJson(res, 200, vueOrchestrateur(pret, noyau.construireArgsOrchestrateur(pret.profil, pret.prompt, crypto.randomUUID())));
      }
      if (url.pathname === '/api/orchestrateur-claude/lancer') return repondreJson(res, 200, await lancerOrchestrateur(lireJson(corps)));
      if (url.pathname === '/api/orchestrateur-claude/lot') return repondreJson(res, 200, lotOrchestrateur(lireJson(corps)));
      // Import d'un texte copié : renvoie le lot validé, ne lance rien. Chaque carte repasse par /api/apercu.
      if (url.pathname === '/api/extraire') {
        const donnees = lireJson(corps);
        noyau.clesExactes(donnees, ['texte'], 'requête');
        return repondreJson(res, 200, { lot: noyau.extraireLot(donnees.texte, depots(), comptes(), modeles()) });
      }
      const pret = preparer(corps);
      if (url.pathname === '/api/apercu') {
        // Carte avec worktree : le dépôt est-il déjà autorisé pour ce compte ? Lecture seule du .claude.json du compte
        // (seules les clés de `projects` avec hasTrustDialogAccepted: true), jamais bloquante : le lancement reste permis.
        const autorisation = pret.profil.worktree ? noyau.autorisationCarte(pret.profil.dossier, pret.compte, { maison: maisonClaude }) : undefined;
        return repondreJson(res, 200, { ...vuePreparee(pret), args: pret.args, env: noyau.deltaEnv(pret.compte), ...(autorisation ? { autorisation } : {}) });
      }
      const r = await lancer(pret, url.pathname === '/api/terminal/lancer' ? 'cockpit' : 'console');
      return repondreJson(res, 200, { ...vuePreparee(pret), ...r });
    }

    return repondreJson(res, 405, { erreur: 'méthode refusée' });
  }

  serveur = http.createServer((req, res) => {
    traiter(req, res).catch((e) => {
      const statut = e instanceof noyau.ErreurLanceur ? e.statut : 500;
      if (statut === 500) journal(`[lanceur] erreur : ${e.stack || e.message}`);
      if (!res.headersSent) repondreJson(res, statut, { erreur: e.message });
    });
  });
  serveur.headersTimeout = 10000;
  serveur.requestTimeout = 15000;
  // Pont WebSocket des terminaux : contrôles refaits à l'upgrade (appelant, Host, Origin, jeton).
  pont = terminauxModule.brancherPont(serveur, terminaux, () => ({ hote, origine, jeton, cookie: cookieSession() }), { journal });

  return new Promise((ok, ko) => {
    serveur.on('error', ko);
    serveur.listen(0, '127.0.0.1', () => {
      const { port } = serveur.address();
      hote = `127.0.0.1:${port}`;
      origine = `http://${hote}`;
      nomCookie = `${PREFIXE_COOKIE}${port}`;
      if (fichierInstance) {
        // Le secret de reprise (jamais le jeton) : instance.json est dans le dossier des tâches, ACL de l'utilisateur seul.
        noyau.preparerDossier(path.dirname(fichierInstance));
        fs.writeFileSync(fichierInstance, JSON.stringify({ pid: process.pid, port, essai, reprise }), { mode: 0o600 });
      }
      if (fenetre) planifierArret(delaiSansFenetreMs, 'aucune fenêtre ne s\'est ouverte');
      // Accès mobile allumé dans config.json : l'écoute Tailscale démarre (sans adresse Tailscale, Paramètres dit
      // pourquoi et la surveillance réessaie toutes les 15 secondes).
      if (parametres.mobile().actif) mobile.demarrer().catch((e) => journal(`[mobile] accès mobile non démarré : ${e.message}`));
      mobile.surveiller();
      // (Bêta) Miroir : une minuterie seulement s'il est allumé avec un dossier valide et pas en pause.
      miroir.demarrer();
      if (ouvrirNavigateur) {
        ouvrirFenetre(adresseOuverture(), {
          journal,
          // Toutes les fenêtres du lanceur partagent le profil du navigateur démarré ici : sa sortie veut dire
          // qu'elles sont toutes fermées.
          surFermeture: fenetre ? (type) => planifierArret(graceFermetureMs, `fenêtre ${type} fermée`) : null,
        });
      }
      ok({ serveur, port, origine, jeton, arreter, terminaux, adresseOuverture, mobile, miroir });
    });
  });
}

// Journal du mode fenêtre : un fichier, puisqu'il n'y a pas de console. Gardé petit.
function journalFichier(fichier = FICHIER_JOURNAL) {
  noyau.preparerDossier(path.dirname(fichier));
  try {
    if (fs.statSync(fichier).size > 512 * 1024) fs.renameSync(fichier, `${fichier}.1`);
  } catch { /* pas encore de journal */ }
  return (ligne) => {
    try { fs.appendFileSync(fichier, `${new Date().toISOString()} ${ligne}\n`); } catch { /* disque plein : tant pis */ }
  };
}

// Mode coquille (application de bureau Electron) : le canal IPC du processus parent. Messages en liste fermée :
//   reçus  { t: 'etat' }                               -> { t: 'etat', terminaux: <nombre de terminaux vivants> }
//          { t: 'quitter', arreterTerminaux: bool }    -> arrêt propre ; refusé ({ t: 'refus', terminaux }) si des
//                                                         terminaux tournent sans arreterTerminaux: true
//   envoyé { t: 'pret', origine, pid, jeton }          l'adresse locale de la page et le jeton de session (08/12, audit
//                                                      P1-1) : la coquille le pose elle-même sur les requêtes de sa
//                                                      session vers cette origine ; la page ne le reçoit plus
// La coquille qui disparaît (fermée, plantée, tuée) coupe le canal : le cockpit arrête alors ses terminaux et s'arrête,
// sans orphelin. Tout autre message est ignoré et noté au journal.
function brancherCoquille({ arreter, terminaux, origine, jeton }, canal, { journal = () => {}, pid = process.pid } = {}) {
  const envoyer = (m) => {
    try { if (canal.connected !== false) canal.send(m); } catch { /* canal déjà fermé */ }
  };
  canal.on('message', (m) => {
    try {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw new noyau.ErreurLanceur('message : objet attendu');
      if (m.t === 'etat') {
        noyau.clesExactes(m, ['t'], 'message');
        envoyer({ t: 'etat', terminaux: terminaux.nbVivantes() });
      } else if (m.t === 'quitter') {
        noyau.clesExactes(m, ['t', 'arreterTerminaux'], 'message');
        if (typeof m.arreterTerminaux !== 'boolean') throw new noyau.ErreurLanceur('message : arreterTerminaux doit valoir true ou false');
        const actifs = terminaux.nbVivantes();
        if (actifs && !m.arreterTerminaux) return envoyer({ t: 'refus', terminaux: actifs });
        arreter('« Quitter » de l\'application de bureau');
      } else {
        throw new noyau.ErreurLanceur('message : type inconnu');
      }
    } catch (e) {
      journal(`[lanceur] message de la coquille refusé : ${e.message}`);
    }
  });
  canal.on('disconnect', () => arreter('application de bureau fermée'));
  envoyer({ t: 'pret', origine, pid, jeton });
}

// Relance après une mise à jour : relance.js, détaché et caché, attend la fin de ces processus (le serveur, et
// l'application de bureau qui le porte), refait ce qu'il faut (npm ci, raccourci), puis rouvre l'application.
function relanceur(mode, pids) {
  return ({ npmCi = false, raccourci = false } = {}) => {
    const enfant = spawn(process.execPath, relance.argumentsRelance({ pids, npmCi, raccourci, mode }), {
      cwd: __dirname, detached: true, stdio: 'ignore', shell: false, windowsHide: true,
    });
    enfant.on('error', () => {});
    enfant.unref();
  };
}

// Signaux (console fermée, Ctrl+C dans lancer.cmd --console, arrêt du système) : arrêt propre des terminaux intégrés,
// et en tout dernier recours, à la sortie du processus, fermeture de chaque pseudo-terminal.
function surveillerSortie({ arreter, terminaux }) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(signal, () => { arreter(`signal ${signal}`); });
  }
  process.on('exit', () => terminaux.fermerToutSync());
}

async function principal() {
  const essai = process.argv.includes('--essai');
  const ouvrirNavigateur = !process.argv.includes('--sans-navigateur');
  const fenetre = process.argv.includes('--fenetre');
  // Application de bureau : seulement avec le canal IPC de la coquille (sinon, rien à piloter).
  if (process.argv.includes('--coquille')) {
    if (typeof process.send !== 'function') throw new Error('--coquille sans canal IPC : lancer l\'application de bureau (electron/main.js)');
    const journal = journalFichier();
    const s = await demarrer({ essai, ouvrirNavigateur: false, journal, relancer: relanceur('bureau', [process.pid, process.ppid]) });
    surveillerSortie(s);
    brancherCoquille(s, process, { journal });
    journal(`[lanceur] prêt pour l'application de bureau sur ${s.origine}/ (pid ${process.pid}${essai ? ', mode essai' : ''})`);
    return;
  }
  if (!fenetre) {
    const s = await demarrer({ essai, ouvrirNavigateur });
    surveillerSortie(s);
    console.log(`Kaona Orchestrator prêt sur ${s.origine}/${essai ? ' (mode essai : rien ne sera lancé)' : ''}`);
    // Sans fenêtre ouverte par le cockpit : une adresse d'ouverture à usage unique (2 minutes), pour une seule fenêtre.
    if (!ouvrirNavigateur) console.log(`Adresse d'ouverture (une seule fois, 2 minutes) : ${s.adresseOuverture()}`);
    console.log('Ferme cette fenêtre (ou « Quitter ») pour arrêter le cockpit.');
    return;
  }
  const journal = journalFichier();
  // Une instance tourne déjà : on lui ouvre une fenêtre de plus et on s'en va.
  const deja = await trouverInstance({ essai });
  if (deja) {
    // (08/12, audit P1-1) La fenêtre de plus s'ouvre avec un secret d'ouverture demandé à l'instance (secret de reprise
    // d'instance.json). Refus ou silence : une nouvelle instance démarre, comme sans fichier.
    const adresse = ouvrirNavigateur ? await demanderOuverture(deja) : null;
    if (adresse || !ouvrirNavigateur) {
      journal(`[lanceur] instance déjà ouverte (pid ${deja.pid}) : nouvelle fenêtre sur ${deja.origine}/`);
      if (adresse) ouvrirFenetre(adresse, { journal });
      return;
    }
    journal(`[lanceur] instance déjà ouverte (pid ${deja.pid}) sans adresse d'ouverture : nouvelle instance`);
  }
  const s = await demarrer({ essai, ouvrirNavigateur, journal, fenetre: true, fichierInstance: FICHIER_INSTANCE, relancer: relanceur('fenetre', [process.pid]) });
  surveillerSortie(s);
  journal(`[lanceur] prêt sur ${s.origine}/ (pid ${process.pid}${essai ? ', mode essai' : ''})`);
}

if (require.main === module) {
  principal().catch((e) => {
    const texte = `Le cockpit n'a pas démarré : ${e.message}`;
    console.error(texte);
    if (process.argv.includes('--fenetre') || process.argv.includes('--coquille')) {
      try { journalFichier()(texte); } catch { /* rien à faire de plus */ }
    }
    // L'application de bureau affiche la raison (elle n'a pas de console).
    if (process.argv.includes('--coquille') && typeof process.send === 'function') {
      try { process.send({ t: 'erreur', message: texte.slice(0, 600) }); } catch { /* canal fermé */ }
    }
    process.exitCode = 1;
    if (typeof process.disconnect === 'function' && process.connected) process.disconnect();
  });
}

module.exports = { demarrer, trouverInstance, demanderOuverture, brancherCoquille, csp, FICHIER_JOURNAL, ROUTES_POST, ROUTES_CONFIG, URL_GEMINI };
