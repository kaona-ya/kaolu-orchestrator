'use strict';
// Noyau de Kaona Orchestrator : configuration (dépôts, comptes, modèles), arguments de claude, fichiers de tâche.
// Partagé par serveur.js (le serveur local), config.js (Paramètres), terminaux.js (terminaux intégrés) et relais.js (le
// petit script lancé dans la console ou dans le pseudo-terminal). Aucune dépendance npm, aucun shell : tout ce qui part
// vers un processus est un tableau d'arguments.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ICI = __dirname;
const RELAIS = path.join(ICI, 'relais.js');

// Systèmes pris en charge : Windows et macOS. Jamais Linux (serveur, conteneur, image).
const PLATEFORMES_COCKPIT = ['win32', 'darwin'];

// ---------------------------------------------------------------------------
// Dossier de données de l'application, hors du dépôt Git : config.json, tâches, marqueurs de session, journaux, ordres
// et images jointes. %LOCALAPPDATA%\KaonaOrchestrator (Windows), ~/Library/Application Support/KaonaOrchestrator
// (macOS). Son ACL (Windows) ou ses droits 0700 (macOS) sont posés à chaque démarrage (securiserDossierTaches).
// KAONA_ORCHESTRATOR_DATA_DIR (chemin absolu) le remplace : réservé aux tests et à l'essai de l'application de bureau,
// pour ne jamais toucher la vraie configuration. Elle passe aux processus enfants (relais) avec l'environnement.
const VARIABLE_DONNEES = 'KAONA_ORCHESTRATOR_DATA_DIR';
const NOM_DOSSIER_DONNEES = 'KaonaOrchestrator';
function dossierDonneesAppli({ plateforme = process.platform, env = process.env, maison = os.homedir() } = {}) {
  const p = plateforme === 'win32' ? path.win32 : path.posix;
  const force = env[VARIABLE_DONNEES];
  if (typeof force === 'string' && force && p.isAbsolute(force) && !/[\u0000-\u001f]/.test(force)) return p.normalize(force);
  if (plateforme === 'darwin') return path.posix.join(maison, 'Library', 'Application Support', NOM_DOSSIER_DONNEES);
  return path.win32.join(env.LOCALAPPDATA || path.win32.join(maison, 'AppData', 'Local'), NOM_DOSSIER_DONNEES);
}
const DOSSIER_DONNEES = dossierDonneesAppli();
const FICHIER_CONFIG = path.join(DOSSIER_DONNEES, 'config.json');

// ---------------------------------------------------------------------------
// Modèles et efforts. Les alias standard de Claude Code CLI (`--model opus`, `sonnet`, `haiku`) ; un alias de plus (un
// modèle auquel le compte a accès) se déclare dans Paramètres : forme stricte (jamais un flag, jamais d'espace), liste
// fermée revérifiée par le serveur et par le relais.
const MODELES_STANDARD = Object.freeze(['opus', 'sonnet', 'haiku']);
const MODELE_PERSO = /^[a-z0-9][a-z0-9._[\]-]{0,62}$/;
const MODELES_PERSO_MAX = 10;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Réglages modifiables sur une carte avant le clic : listes fermées. Le navigateur n'envoie que des valeurs de ces listes.
const EFFORTS_REGLABLES = ['low', 'medium', 'high', 'max'];
const CLES_REGLAGES = ['modele', 'effort', 'worktree'];
// Clés facultatives d'une entrée de lot (orchestrateur, pont presse-papiers), en plus de profil et prompt.
// `titre` : un titre court, pour l'affichage seulement (pastille et tuile du terminal) ; il ne part ni dans le fichier de
// tâche, ni dans les arguments de claude.
const CLES_LOT_FACULTATIVES = ['compte', ...CLES_REGLAGES, 'titre'];
const TITRE_MAX = 80;
const TITRE_AUTO_MAX = 60;
const CLES_PROFIL = ['id', 'label', 'dossier', 'worktree', 'modele', 'effort'];
const CLES_COMPTE = ['id', 'label', 'dossierConfig'];
const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const LABEL_DEPOT = /^[\p{L}\p{N} ._()-]{1,40}$/u;
const LABEL_COMPTE = /^[\p{L}\p{N} ._()&—-]{1,60}$/u;
// Un compte Claude Code = un dossier de configuration de la CLI. `null` : la config par défaut (~/.claude),
// sinon un simple nom de dossier, toujours rangé dans le dossier de l'utilisateur (jamais un chemin).
const DOSSIER_CONFIG = /^\.claude-[a-z0-9-]{1,30}$/;
const VARIABLE_CONFIG = 'CLAUDE_CONFIG_DIR';
// Comptes par clé API (facturés à l'usage) : clé facultative `cleApi`, dont la seule valeur admise est « fichier ». La clé
// elle-même n'est jamais dans config.json : elle vit dans un fichier local du dossier de données de l'application,
// <dossier de données>/cles/<id>.txt, lu par le relais au vrai lancement seulement, puis posée dans l'environnement de
// claude et nulle part ailleurs (ni journal, ni réponse de l'API, ni fichier de tâche).
const CLES_COMPTE_FACULTATIVES = ['cleApi'];
const CLE_API_FICHIER = 'fichier';
const VARIABLE_CLE_API = 'ANTHROPIC_API_KEY';
// Variables d'authentification jamais héritées (toutes casses) : un compte abonnement ne reçoit jamais de clé, même si
// le cockpit a été démarré depuis une session qui en avait une ; un compte API ne reçoit que celle de son fichier.
const VARIABLES_CLE_API = Object.freeze([VARIABLE_CLE_API, 'ANTHROPIC_AUTH_TOKEN']);
// En plus, pour un compte API : aucun jeton d'abonnement hérité (la session ne parle qu'avec sa clé).
const VARIABLES_JETON_ABONNEMENT = Object.freeze(['CLAUDE_CODE_OAUTH_TOKEN']);
// Ce que l'aperçu montre à la place de la clé (deltaEnv) : jamais la clé, ni un morceau.
const MARQUEUR_CLE_API = '•••• (fichier local, lu au lancement, jamais affiché)';
// Préfixe des clés Anthropic, écrit en morceaux pour que la chaîne entière n'apparaisse jamais telle quelle dans le code.
// Une clé collée dans config.json (ou dans une requête de Paramètres) est refusée, sans jamais être recopiée.
const CLE_EN_CLAIR = new RegExp(['sk', 'ant', ''].join('-'), 'i');
// La clé du fichier : une ligne, caractères de jeton seulement (lettres, chiffres, - et _).
const FORME_CLE_API = /^[A-Za-z0-9_-]{20,512}$/;
const FICHIER_CLE_MAX = 4096;
const NOM_DOSSIER_CLES = 'cles';

// Flags que le lanceur ne doit jamais produire, même par erreur.
const FLAGS_INTERDITS = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-mode',
  '--settings',
  '--mcp-config',
  '--plugin-url',
  '--plugin-dir',
  '--add-dir',
  '--remote-control',
  '--cloud',
  '-p',
  '--print',
];

// La ligne de commande Windows plafonne à 32 767 caractères.
const LIGNE_MAX = 32000;
const PROMPT_MAX = 24000;

// (Audit P1-2) Fichiers de tâche (le prompt), marqueurs de session, instance.json et journaux : jamais dans %TEMP%
// (Everyone:FullControl sur certains postes), mais dans le dossier de données de l'application, sous le profil de
// l'utilisateur. Sous Windows, l'ACL du dossier de données et du dossier des tâches est posée explicitement à chaque
// démarrage (securiserDossierTaches) : héritage coupé, contrôle total pour l'utilisateur courant et SYSTEM seulement,
// par leurs SID (les noms de comptes sont traduits). Sur le Mac : droits 0700.
const DOSSIER_TACHES = path.join(DOSSIER_DONNEES, 'taches');
const NOM_TACHE = /^tache-[0-9a-f]{32}\.json$/;
// Programmes du système, appelés par leur chemin absolu (jamais par le PATH ni le dossier courant).
const SYSTEM32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const ICACLS = path.win32.join(SYSTEM32, 'icacls.exe');
const WHOAMI = path.win32.join(SYSTEM32, 'whoami.exe');
const SID_SYSTEME = 'S-1-5-18';
const SID = /^S-1-\d+(?:-\d+){1,14}$/;
const TACHE_DUREE_MAX_MS = 2 * 60 * 1000;

class ErreurLanceur extends Error {
  constructor(message, statut = 400) {
    super(message);
    this.statut = statut;
  }
}

function clesExactes(objet, attendues, ou) {
  if (!objet || typeof objet !== 'object' || Array.isArray(objet)) throw new ErreurLanceur(`${ou} : objet attendu`);
  const cles = Object.keys(objet).sort();
  const voulues = [...attendues].sort();
  if (cles.length !== voulues.length || cles.some((c, i) => c !== voulues[i])) {
    throw new ErreurLanceur(`${ou} : clés attendues ${voulues.join(', ')}, reçues ${cles.join(', ') || '(aucune)'}`);
  }
}

// Comme clesExactes, avec des clés facultatives en plus des obligatoires.
function clesAutorisees(objet, obligatoires, facultatives, ou) {
  if (!objet || typeof objet !== 'object' || Array.isArray(objet)) throw new ErreurLanceur(`${ou} : objet attendu`);
  const cles = Object.keys(objet);
  const manquantes = obligatoires.filter((c) => !cles.includes(c));
  const enTrop = cles.filter((c) => !obligatoires.includes(c) && !facultatives.includes(c));
  if (manquantes.length || enTrop.length) {
    const permises = [...obligatoires, ...facultatives.map((c) => `${c} (facultatif)`)].join(', ');
    throw new ErreurLanceur(`${ou} : clés attendues ${permises}, reçues ${cles.sort().join(', ') || '(aucune)'}`);
  }
}

const cheminsDe = (plateforme) => (plateforme === 'win32' ? path.win32 : path.posix);
// Windows ne distingue pas la casse des chemins ; sur le Mac, le chemin réel (relevé à l'enregistrement) sert tel quel.
const pourComparer = (plateforme, chemin) => (plateforme === 'win32' ? chemin.toLowerCase() : chemin);

const CHEMIN_MAX = 500;

// Forme du dossier d'un dépôt (sans toucher au disque) : absolu pour ce système, normalisé, sans caractère interdit,
// ni chemin réseau (UNC), ni racine d'un disque. `%` et `;` sont refusés : la console Windows développe les %VARIABLES%
// et Windows Terminal coupe sur « ; ».
function verifierFormeDossier(dossier, ou, { plateforme = process.platform } = {}) {
  const p = cheminsDe(plateforme);
  if (typeof dossier !== 'string' || !dossier || dossier.length > CHEMIN_MAX) throw new ErreurLanceur(`${ou} : chemin de ${CHEMIN_MAX} caractères au plus attendu`);
  if (/[\u0000-\u001f\u007f%;"<>|*?]/.test(dossier)) throw new ErreurLanceur(`${ou} : caractère interdit dans le chemin`);
  if (!p.isAbsolute(dossier)) throw new ErreurLanceur(`${ou} : chemin absolu attendu`);
  if (plateforme === 'win32') {
    if (!/^[A-Za-z]:\\/.test(dossier)) throw new ErreurLanceur(`${ou} : chemin local attendu (C:\\…), jamais un chemin réseau`);
    if (dossier.length <= 3) throw new ErreurLanceur(`${ou} : la racine d'un disque n'est pas un dépôt`);
  } else {
    if (dossier.includes('\\')) throw new ErreurLanceur(`${ou} : caractère interdit dans le chemin`);
    if (dossier === '/') throw new ErreurLanceur(`${ou} : la racine du disque n'est pas un dépôt`);
  }
  if (p.normalize(dossier) !== dossier || /[\\/]$/.test(dossier) || dossier.split(/[\\/]/).some((s) => s === '.' || s === '..')) {
    throw new ErreurLanceur(`${ou} : chemin non normalisé`);
  }
}

// Le dossier d'un dépôt sur le disque : il existe, c'est un dossier, son chemin réel est celui écrit (une jonction ou un
// lien qui mène ailleurs est refusé) et il contient `.git` (dossier, ou fichier d'un worktree).
function verifierDossier(dossier, ou, { plateforme = process.platform, realpath = fs.realpathSync.native, estDossier = (d) => fs.statSync(d).isDirectory(), existe = fs.existsSync } = {}) {
  verifierFormeDossier(dossier, ou, { plateforme });
  let reel;
  try {
    reel = realpath(dossier);
  } catch {
    throw new ErreurLanceur(`${ou} : dossier introuvable (${dossier})`);
  }
  if (pourComparer(plateforme, reel) !== pourComparer(plateforme, dossier)) throw new ErreurLanceur(`${ou} : le dossier mène ailleurs (${reel})`);
  if (!estDossier(reel)) throw new ErreurLanceur(`${ou} : ce n'est pas un dossier`);
  if (!existe(cheminsDe(plateforme).join(reel, '.git'))) throw new ErreurLanceur(`${ou} : pas un dépôt Git (aucun .git dans ${dossier})`);
}

// Un chemin tapé dans Paramètres : absolu, ou `~/…` (le dossier de l'utilisateur). Renvoie le chemin développé et
// normalisé (sans séparateur final), sans toucher au disque.
function cheminLocal(brut, ou, { plateforme = process.platform, maison = os.homedir() } = {}) {
  const p = cheminsDe(plateforme);
  if (typeof brut !== 'string') throw new ErreurLanceur(`${ou} : texte attendu`);
  const texte = brut.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!texte || texte.length > CHEMIN_MAX) throw new ErreurLanceur(`${ou} : chemin de ${CHEMIN_MAX} caractères au plus attendu`);
  if (/[\u0000-\u001f\u007f%;"<>|*?]/.test(texte)) throw new ErreurLanceur(`${ou} : caractère interdit dans le chemin`);
  // Ni « . » ni « .. » : le chemin écrit est celui qui sert.
  if (texte.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) throw new ErreurLanceur(`${ou} : chemin non normalisé`);
  if (plateforme !== 'win32' && texte.includes('\\')) throw new ErreurLanceur(`${ou} : caractère interdit dans le chemin`);
  let chemin = texte;
  if (texte === '~' || texte.startsWith('~/') || (plateforme === 'win32' && texte.startsWith('~\\'))) chemin = p.join(maison, texte.slice(2));
  if (!p.isAbsolute(chemin)) throw new ErreurLanceur(`${ou} : chemin absolu (ou ~/…) attendu`);
  // Sous Windows, « c:/x » devient « C:\x » ; les séparateurs doublés sont refusés.
  if (plateforme === 'win32') chemin = chemin.replace(/\//g, '\\').replace(/^([a-z]):/, (m, l) => `${l.toUpperCase()}:`);
  if (/[\\/]{2,}/.test(chemin)) throw new ErreurLanceur(`${ou} : chemin non normalisé`);
  const net = p.normalize(chemin);
  const sansFin = (c) => (p.parse(c).root === c ? c : c.replace(/[\\/]+$/, ''));
  if (sansFin(net) !== sansFin(chemin)) throw new ErreurLanceur(`${ou} : chemin non normalisé`);
  return sansFin(net);
}

// ---------------------------------------------------------------------------
// Configuration (config.json du dossier de données), écrite seulement par Paramètres (config.js), relue à chaque appel :
// le serveur, les Chantiers et le relais voient donc les mêmes dépôts et les mêmes comptes. Liste fermée de clés ;
// absente : la configuration de départ (aucun dépôt, le compte par défaut ~/.claude prêt). Un fichier hors règle n'est
// jamais réécrit en silence : la lecture le dit, et Paramètres propose de le mettre de côté.
const CONFIG_VERSION = 1;
const CONFIG_MAX = 256 * 1024;
const CLES_CONFIG = ['langue', 'theme', 'accent', 'raccourcis', 'largeurs', 'urlOrchestrateur', 'modules', 'fichierDocs', 'modelesPerso', 'depots', 'comptes', 'compteDefaut', 'depotOrchestrateur', 'mobile'];
const DEPOTS_MAX = 50;
const COMPTES_MAX = 10;
const ID_COMPTE_DEFAUT = 'default';
const LANGUES = ['fr', 'en'];
// (09/12) Thème de l'interface (design de la suite Kaona) : Sombre par défaut, Clair au choix dans Paramètres.
const THEMES = ['sombre', 'clair'];
const THEME_DEFAUT = 'sombre';
// Couleur d'accent de l'interface (liste fermée ; la première est celle par défaut).
const ACCENTS = ['#a99bff', '#7db4ff', '#5fd0c4', '#7fd88f', '#f0c76c', '#ff9f70', '#ff7f9f', '#c9ccd8'];
const ACCENT_DEFAUT = ACCENTS[0];
// Largeurs réglées à la main (barre de gauche, panneau de droite), en pixels.
const CLES_LARGEURS = ['largeur-barre', 'largeur-details'];
function validerLargeurs(l) {
  if (!l || typeof l !== 'object' || Array.isArray(l)) throw new ErreurLanceur('largeurs : objet attendu');
  clesAutorisees(l, [], CLES_LARGEURS, 'largeurs');
  for (const v of Object.values(l)) if (!Number.isInteger(v) || v < 200 || v > 600) throw new ErreurLanceur('largeurs : entier entre 200 et 600 attendu');
}
// Raccourcis clavier : { identifiant d'action: { combo, partout } }, 40 au plus.
function validerRaccourcis(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ErreurLanceur('raccourcis : objet attendu');
  const entrees = Object.entries(r);
  if (entrees.length > 40) throw new ErreurLanceur('raccourcis : 40 au plus');
  for (const [id, v] of entrees) {
    if (!/^[a-z0-9-]{1,40}$/.test(id)) throw new ErreurLanceur('raccourcis : identifiant invalide');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ErreurLanceur('raccourcis : entrée invalide');
    clesExactes(v, ['combo', 'partout'], 'raccourci');
    if (typeof v.combo !== 'string' || !/^[^\s+][^\s]{0,30}$/.test(v.combo) || typeof v.partout !== 'boolean') throw new ErreurLanceur('raccourcis : combinaison invalide');
  }
}
// Fond de chaque thème (--k-bg de style.css) : <meta name="theme-color"> de la page, et fond des contrôles natifs de la
// fenêtre de bureau (electron/politique.js, mêmes valeurs, vérifiées par test-bureau.js).
const COULEURS_THEME = Object.freeze({ sombre: '#0b0c10', clair: '#f3f4f8' });
const URL_ORCHESTRATEUR_DEFAUT = 'https://gemini.google.com/app';
const MODULES = ['docs'];
const MODULES_DEFAUT = Object.freeze({ docs: false });
// (09/12) Accès mobile distant (acces-mobile.js) : éteint par défaut ; allumé, un second serveur HTTPS écoute sur
// l'adresse Tailscale de ce poste seulement, sur ce port (1024 à 65535). Lecture seule par défaut : répondre (options de
// menu affichées, Fermer) et lancer (lot, cartes) sont deux droits à part, éteints tant qu'ils ne sont pas cochés.
const MOBILE_DEFAUT = Object.freeze({ actif: false, port: 47821, repondre: false, lancer: false });
const CLES_MOBILE_EN_PLUS = ['repondre', 'lancer'];

// Langue de départ : celle du système (français si sa locale l'est), sinon l'anglais.
function langueSysteme() {
  try {
    return /^fr\b/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? 'fr' : 'en';
  } catch {
    return 'en';
  }
}

function compteParDefaut(langue = 'en') {
  return { id: ID_COMPTE_DEFAUT, label: langue === 'fr' ? 'Compte par défaut' : 'Default account', dossierConfig: null };
}

function configParDefaut() {
  const langue = langueSysteme();
  return {
    version: CONFIG_VERSION,
    langue,
    theme: THEME_DEFAUT,
    accent: ACCENT_DEFAUT,
    raccourcis: {},
    largeurs: {},
    urlOrchestrateur: URL_ORCHESTRATEUR_DEFAUT,
    modules: { ...MODULES_DEFAUT },
    fichierDocs: null,
    modelesPerso: [],
    depots: [],
    comptes: [compteParDefaut(langue)],
    compteDefaut: ID_COMPTE_DEFAUT,
    depotOrchestrateur: null,
    mobile: { ...MOBILE_DEFAUT },
  };
}

// Adresse de l'orchestrateur Web (Gemini Web par défaut), ouverte dans le navigateur par défaut sur un clic. Renvoie
// l'adresse normalisée (URL.href), ou lève une erreur qui dit pourquoi elle est refusée : https seulement, ni
// identifiant, ni port, ni adresse IP, ni nom local (localhost, .local…), aucun caractère de contrôle ni espace
// (rundll32 reçoit l'adresse telle quelle), 500 caractères au plus.
const URL_MAX = 500;
function validerUrlOrchestrateur(brut) {
  const err = (t) => new ErreurLanceur(`adresse de l'orchestrateur Web : ${t}`);
  if (typeof brut !== 'string') throw err('texte attendu');
  const texte = brut.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!texte) throw err('vide');
  if (texte.length > URL_MAX) throw err(`${URL_MAX} caractères au plus`);
  if (/[\u0000-\u0020\u007f-\u00a0\u2028\u2029\u200b-\u200f\ufeff]/.test(texte)) throw err('espace ou caractère de contrôle interdit');
  if (/[\\"<>^`{|}]/.test(texte)) throw err('caractère interdit');
  let u;
  try {
    u = new URL(texte);
  } catch {
    throw err('illisible');
  }
  if (u.protocol !== 'https:') throw err('https:// seulement');
  if (u.username || u.password) throw err('identifiant interdit');
  if (u.port) throw err('port interdit');
  const hote = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hote) || /^[0-9.]+$/.test(hote) || hote.includes(':')) throw err('nom de site public attendu (ni adresse IP, ni nom local)');
  if (/(^|\.)(localhost|local|localdomain|internal|lan|home|arpa)$/.test(hote)) throw err('nom de site public attendu (ni adresse IP, ni nom local)');
  const href = u.href;
  if (href.length > URL_MAX || !href.startsWith(`https://${hote}/`)) throw err('hors règle');
  return href;
}

// { docs? } : booléens, clés de la liste fermée seulement.
// { actif, port, repondre?, lancer? } : actif et port exigés, repondre et lancer facultatifs (éteints s'ils manquent),
// aucune autre clé ; booléens, port entier de 1024 à 65535.
function validerMobile(mobile, statut = 400) {
  if (!mobile || typeof mobile !== 'object' || Array.isArray(mobile)) throw new ErreurLanceur('mobile : objet attendu', statut);
  const cles = Object.keys(mobile);
  if (!cles.includes('actif') || !cles.includes('port') || cles.some((k) => k !== 'actif' && k !== 'port' && !CLES_MOBILE_EN_PLUS.includes(k))) {
    throw new ErreurLanceur(`mobile : clés actif et port attendues (${CLES_MOBILE_EN_PLUS.join(', ')} en plus, facultatives)`, statut);
  }
  if (typeof mobile.actif !== 'boolean') throw new ErreurLanceur('mobile : actif doit valoir true ou false', statut);
  if (!Number.isInteger(mobile.port) || mobile.port < 1024 || mobile.port > 65535) throw new ErreurLanceur('mobile : port entier de 1024 à 65535 attendu', statut);
  for (const k of CLES_MOBILE_EN_PLUS) {
    if (mobile[k] !== undefined && typeof mobile[k] !== 'boolean') throw new ErreurLanceur(`mobile : ${k} doit valoir true ou false`, statut);
  }
  return mobile;
}

function validerModules(modules, statut = 400) {
  if (!modules || typeof modules !== 'object' || Array.isArray(modules)) throw new ErreurLanceur('modules : objet attendu', statut);
  for (const [cle, valeur] of Object.entries(modules)) {
    if (!MODULES.includes(cle)) throw new ErreurLanceur(`modules : ${cle.slice(0, 40)} inconnu (${MODULES.join(', ')})`, statut);
    if (typeof valeur !== 'boolean') throw new ErreurLanceur(`modules : ${cle} doit valoir true ou false`, statut);
  }
  return modules;
}

// Document de coordination (module « Document de coordination ») : un fichier Markdown local (STATE.md, PLAN.md…), lu
// seulement si le module est allumé. Forme seulement ici ; l'existence est vérifiée à l'enregistrement.
function verifierFormeFichierDocs(fichier, ou = 'fichierDocs', { plateforme = process.platform } = {}) {
  const p = cheminsDe(plateforme);
  if (typeof fichier !== 'string' || !fichier || fichier.length > CHEMIN_MAX) throw new ErreurLanceur(`${ou} : chemin de ${CHEMIN_MAX} caractères au plus attendu`);
  if (/[\u0000-\u001f\u007f%;"<>|*?]/.test(fichier) || (plateforme !== 'win32' && fichier.includes('\\'))) throw new ErreurLanceur(`${ou} : caractère interdit dans le chemin`);
  if (!p.isAbsolute(fichier) || (plateforme === 'win32' && !/^[A-Za-z]:\\/.test(fichier))) throw new ErreurLanceur(`${ou} : chemin local absolu attendu`);
  if (p.normalize(fichier) !== fichier) throw new ErreurLanceur(`${ou} : chemin non normalisé`);
  if (!/\.(md|markdown|txt)$/i.test(fichier)) throw new ErreurLanceur(`${ou} : fichier .md, .markdown ou .txt attendu`);
}

function validerModelesPerso(liste, statut = 400) {
  if (!Array.isArray(liste) || liste.length > MODELES_PERSO_MAX) throw new ErreurLanceur(`modèles personnalisés : liste de ${MODELES_PERSO_MAX} alias au plus attendue`, statut);
  const vus = new Set();
  for (const m of liste) {
    if (typeof m !== 'string' || !MODELE_PERSO.test(m)) throw new ErreurLanceur(`modèle personnalisé refusé : ${apercuValeur(m)} (minuscules, chiffres, . _ - [ ] ; commence par une lettre ou un chiffre)`, statut);
    if (MODELES_STANDARD.includes(m)) throw new ErreurLanceur(`modèle personnalisé : ${m} est déjà un modèle standard`, statut);
    if (vus.has(m)) throw new ErreurLanceur(`modèle personnalisé en double : ${m}`, statut);
    vus.add(m);
  }
  return liste;
}

// Un dépôt de la configuration (forme seulement : le dossier est vérifié sur le disque à l'enregistrement et à chaque
// lancement).
function validerProfil(p, modeles, { plateforme = process.platform } = {}) {
  const ou = `dépôt ${p && typeof p.id === 'string' ? p.id.slice(0, 40) : '?'}`;
  clesExactes(p, CLES_PROFIL, ou);
  if (typeof p.id !== 'string' || !ID.test(p.id)) throw new ErreurLanceur(`${ou} : id invalide (minuscules, chiffres et tirets, 2 à 41 caractères)`);
  if (typeof p.label !== 'string' || !LABEL_DEPOT.test(p.label)) throw new ErreurLanceur(`${ou} : nom invalide (lettres, chiffres, espaces, . _ ( ) -, 40 caractères au plus)`);
  verifierFormeDossier(p.dossier, ou, { plateforme });
  if (typeof p.worktree !== 'boolean') throw new ErreurLanceur(`${ou} : worktree doit valoir true ou false`);
  if (!modeles.includes(p.modele)) throw new ErreurLanceur(`${ou} : modèle hors liste (${modeles.join(', ')})`);
  if (!EFFORTS.includes(p.effort)) throw new ErreurLanceur(`${ou} : effort hors liste (${EFFORTS.join(', ')})`);
}

function validerProfils(liste, modeles = [...MODELES_STANDARD], options = {}) {
  if (!Array.isArray(liste) || liste.length > DEPOTS_MAX) throw new ErreurLanceur(`dépôts : liste de ${DEPOTS_MAX} au plus attendue`);
  const vus = new Set();
  for (const p of liste) {
    validerProfil(p, modeles, options);
    if (vus.has(p.id)) throw new ErreurLanceur(`dépôt ${p.id} : id en double`);
    vus.add(p.id);
  }
  return liste.map((p) => Object.freeze({ ...p }));
}

// Une clé API en clair quelque part dans `valeur` (clés et valeurs, à toute profondeur) ?
function contientCleEnClair(valeur) {
  let texte;
  try {
    texte = JSON.stringify(valeur);
  } catch {
    return false;
  }
  return typeof texte === 'string' && CLE_EN_CLAIR.test(texte);
}

// Comptes Claude Code : le compte par défaut (dossierConfig null, ~/.claude) est toujours là ; les autres sont des
// dossiers .claude-<nom> du dossier de l'utilisateur (CLAUDE_CONFIG_DIR). Un compte abonnement se connecte par la CLI
// officielle (`claude`, puis /login). Un compte par clé API (`cleApi: "fichier"`) ne garde ici que ce choix : la clé vit
// dans un fichier local (fichierCleApi), jamais dans config.json.
function validerComptes(donnees) {
  // Avant tout message qui citerait un id ou une valeur : une clé en clair n'importe où est refusée, et le message ne dit
  // que la place (jamais la valeur).
  if (donnees && typeof donnees === 'object' && Array.isArray(donnees.comptes)) {
    donnees.comptes.forEach((c, i) => {
      if (contientCleEnClair(c)) {
        throw new ErreurLanceur(`comptes, compte n° ${i + 1} : clé API en clair refusée ; la clé va dans un fichier local (${path.join(dossierDonneesAppli(), NOM_DOSSIER_CLES)}${path.sep}<id>.txt), la configuration dit seulement "cleApi": "${CLE_API_FICHIER}"`);
      }
    });
  }
  if (contientCleEnClair(donnees)) throw new ErreurLanceur('comptes : clé API en clair refusée');
  clesExactes(donnees, ['defaut', 'comptes'], 'comptes');
  if (!Array.isArray(donnees.comptes) || donnees.comptes.length === 0 || donnees.comptes.length > COMPTES_MAX) throw new ErreurLanceur(`comptes : liste de 1 à ${COMPTES_MAX} comptes attendue`);
  const vus = new Set();
  const dossiers = new Set();
  for (const c of donnees.comptes) {
    const ou = `compte ${c && typeof c.id === 'string' ? c.id.slice(0, 40) : '?'}`;
    clesAutorisees(c, CLES_COMPTE, CLES_COMPTE_FACULTATIVES, ou);
    if (typeof c.id !== 'string' || !ID.test(c.id)) throw new ErreurLanceur(`${ou} : id invalide (minuscules, chiffres et tirets, 2 à 41 caractères)`);
    if (vus.has(c.id)) throw new ErreurLanceur(`${ou} : id en double`);
    vus.add(c.id);
    if (typeof c.label !== 'string' || !LABEL_COMPTE.test(c.label)) throw new ErreurLanceur(`${ou} : nom invalide (60 caractères au plus)`);
    if (c.dossierConfig !== null && (typeof c.dossierConfig !== 'string' || !DOSSIER_CONFIG.test(c.dossierConfig))) {
      throw new ErreurLanceur(`${ou} : dossierConfig doit valoir null ou un nom de dossier .claude-<nom>`);
    }
    const cle = String(c.dossierConfig);
    if (dossiers.has(cle)) throw new ErreurLanceur(`${ou} : dossier de configuration déjà pris par un autre compte`);
    dossiers.add(cle);
    if (c.cleApi !== undefined) {
      // La valeur n'est jamais recopiée dans le message (ce pourrait être une clé d'une autre forme).
      if (c.cleApi !== CLE_API_FICHIER) throw new ErreurLanceur(`${ou} : cleApi n'admet qu'une valeur, "${CLE_API_FICHIER}" (la clé elle-même va dans le fichier local)`);
      // Un compte API a son propre dossier de config (jamais ~/.claude, celui de l'abonnement) et un id en -api.
      if (c.dossierConfig === null) throw new ErreurLanceur(`${ou} : un compte par clé API exige son propre dossierConfig (.claude-<nom>), jamais la config par défaut`);
      if (!c.id.endsWith('-api')) throw new ErreurLanceur(`${ou} : l'id d'un compte par clé API se termine par -api`);
    }
  }
  if (!dossiers.has('null')) throw new ErreurLanceur('comptes : le compte par défaut (~/.claude, dossierConfig null) doit rester dans la liste');
  if (!vus.has(donnees.defaut)) throw new ErreurLanceur('comptes : le compte choisi par défaut n\'est pas dans la liste');
  // Le compte par défaut reste un abonnement : une carte ou un lot sans « compte » n'est jamais facturé à l'usage.
  if (donnees.comptes.some((c) => c.id === donnees.defaut && c.cleApi !== undefined)) {
    throw new ErreurLanceur('comptes : le compte par défaut ne peut pas être un compte par clé API');
  }
  return Object.freeze({ defaut: donnees.defaut, liste: donnees.comptes.map((c) => Object.freeze({ ...c })) });
}

// Valide un config.json entier ; renvoie la configuration complète (valeurs de départ pour les clés absentes).
function validerConfig(donnees, { plateforme = process.platform } = {}) {
  if (!donnees || typeof donnees !== 'object' || Array.isArray(donnees)) throw new ErreurLanceur('config.json : objet attendu', 500);
  try {
    clesAutorisees(donnees, ['version'], CLES_CONFIG, 'config.json');
    if (donnees.version !== CONFIG_VERSION) throw new ErreurLanceur(`config.json : version ${CONFIG_VERSION} attendue`);
    const c = { ...configParDefaut(), ...donnees };
    if (!LANGUES.includes(c.langue)) throw new ErreurLanceur(`config.json : langue ${LANGUES.join(' ou ')} attendue`);
    if (!THEMES.includes(c.theme)) throw new ErreurLanceur(`config.json : thème ${THEMES.join(' ou ')} attendu`);
    if (validerUrlOrchestrateur(c.urlOrchestrateur) !== c.urlOrchestrateur) throw new ErreurLanceur('config.json : adresse de l\'orchestrateur Web non normalisée');
    if (!ACCENTS.includes(c.accent)) throw new ErreurLanceur('config.json : accent hors liste');
    validerRaccourcis(c.raccourcis);
    validerLargeurs(c.largeurs);
    validerModules(c.modules);
    c.modules = { ...MODULES_DEFAUT, ...c.modules };
    validerMobile(c.mobile);
    c.mobile = { actif: c.mobile.actif, port: c.mobile.port, repondre: c.mobile.repondre === true, lancer: c.mobile.lancer === true };
    if (c.fichierDocs !== null) verifierFormeFichierDocs(c.fichierDocs, 'config.json, fichierDocs', { plateforme });
    validerModelesPerso(c.modelesPerso);
    const modeles = [...MODELES_STANDARD, ...c.modelesPerso];
    c.depots = validerProfils(c.depots, modeles, { plateforme });
    const comptes = validerComptes({ defaut: c.compteDefaut, comptes: c.comptes });
    c.comptes = comptes.liste;
    if (c.depotOrchestrateur !== null && !c.depots.some((p) => p.id === c.depotOrchestrateur)) throw new ErreurLanceur('config.json : dépôt de l\'orchestrateur Claude inconnu');
    return c;
  } catch (e) {
    throw new ErreurLanceur(e.message.startsWith('config.json') ? e.message : `config.json : ${e.message}`, 500);
  }
}

function lireConfig(fichier = FICHIER_CONFIG, { plateforme = process.platform } = {}) {
  let brut;
  try {
    const st = fs.lstatSync(fichier);
    if (!st.isFile()) throw new ErreurLanceur('config.json : ce n\'est pas un vrai fichier', 500);
    if (st.size > CONFIG_MAX) throw new ErreurLanceur('config.json : fichier trop gros', 500);
    brut = fs.readFileSync(fichier, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return configParDefaut();
    if (e instanceof ErreurLanceur) throw e;
    throw new ErreurLanceur(`config.json illisible : ${e.code || e.message}`, 500);
  }
  let donnees;
  try {
    donnees = JSON.parse(brut.replace(/^\ufeff/, ''));
  } catch (e) {
    throw new ErreurLanceur(`config.json illisible : ${e.message}`, 500);
  }
  return validerConfig(donnees, { plateforme });
}

// Les modèles proposés : les alias standard, puis ceux déclarés dans Paramètres.
function modelesDisponibles(config = lireConfig()) {
  return [...MODELES_STANDARD, ...config.modelesPerso];
}

// Les dépôts de la configuration (aucun au premier lancement). Le dossier de chacun est vérifié sur le disque au lancement.
function chargerProfils(fichier = FICHIER_CONFIG) {
  return lireConfig(fichier).depots;
}

function chargerComptes(fichier = FICHIER_CONFIG) {
  const c = lireConfig(fichier);
  return validerComptes({ defaut: c.compteDefaut, comptes: c.comptes });
}

// `id` absent : le compte par défaut. Présent : il doit être dans la liste, sinon refus.
function trouverCompte(comptes, id) {
  if (id === undefined) id = comptes.defaut;
  if (typeof id !== 'string') throw new ErreurLanceur('compte : texte attendu');
  const c = comptes.liste.find((x) => x.id === id);
  if (!c) throw new ErreurLanceur(`compte inconnu : ${id.slice(0, 60)} (comptes valides : ${comptes.liste.map((x) => x.id).join(', ')})`);
  return c;
}

// Chemin du dossier de configuration du compte, ou null pour la config par défaut de la CLI.
function dossierConfigCompte(compte, maison = os.homedir()) {
  return compte.dossierConfig === null ? null : path.join(maison, compte.dossierConfig);
}

// Ce que le compte ajoute à l'environnement de claude, POUR L'AFFICHAGE SEULEMENT : {}, { CLAUDE_CONFIG_DIR }, et pour
// un compte API le nom de la variable de clé avec un marqueur (jamais la clé, que le serveur ne lit pas).
function deltaEnv(compte, maison = os.homedir()) {
  const dossier = dossierConfigCompte(compte, maison);
  const delta = dossier ? { [VARIABLE_CONFIG]: dossier } : {};
  if (compte.cleApi === CLE_API_FICHIER) delta[VARIABLE_CLE_API] = MARQUEUR_CLE_API;
  return delta;
}

// Une copie de `envBase` sans les variables `retirees` (comparées en majuscules : Windows ne distingue pas la casse).
function envSans(envBase, retirees) {
  const env = {};
  for (const [cle, valeur] of Object.entries(envBase)) {
    if (!retirees.includes(cle.toUpperCase())) env[cle] = valeur;
  }
  return env;
}

// Environnement des hôtes de console (pseudo-terminal du cockpit, console externe) : celui du cockpit, sans aucune clé
// API ni jeton d'API hérités. Le relais refait ensuite l'environnement de claude compte par compte (construireEnv).
function envSansCleApi(envBase = process.env) {
  return envSans(envBase, VARIABLES_CLE_API);
}

// Environnement de claude : une copie, jamais process.env lui-même ni les variables du système.
// Toute CLAUDE_CONFIG_DIR héritée (sous n'importe quelle casse, Windows ne les distingue pas) est retirée :
// le compte par défaut retrouve ainsi ~/.claude même si le cockpit a été démarré depuis une autre config.
// Toute ANTHROPIC_API_KEY ou ANTHROPIC_AUTH_TOKEN héritée aussi, pour tous les comptes : un compte abonnement reste sur
// son abonnement ; pour un compte API, CLAUDE_CODE_OAUTH_TOKEN en plus. La clé d'un compte API n'est PAS posée ici :
// seul le relais la lit (lireCleApi) et l'ajoute.
function construireEnv(compte, envBase = process.env, maison = os.homedir()) {
  const api = compte.cleApi === CLE_API_FICHIER;
  const env = envSans(envBase, [VARIABLE_CONFIG, ...VARIABLES_CLE_API, ...(api ? VARIABLES_JETON_ABONNEMENT : [])]);
  const dossier = dossierConfigCompte(compte, maison);
  if (dossier) env[VARIABLE_CONFIG] = dossier;
  return env;
}

// Dossier des fichiers de clé API de ce poste : <dossier de données de l'application>/cles, hors du dépôt Git
// (%LOCALAPPDATA%\KaonaOrchestrator\cles sous Windows, ~/Library/Application Support/KaonaOrchestrator/cles sur le Mac,
// ou KAONA_ORCHESTRATOR_DATA_DIR/cles). Protégé comme le dossier de données (ACL ou 0700, héritées). Aucun autre
// dossier n'est jamais consulté.
function dossierClesApi(options = {}) {
  const plateforme = options.plateforme || process.platform;
  const p = plateforme === 'win32' ? path.win32 : path.posix;
  return p.join(dossierDonneesAppli(options), NOM_DOSSIER_CLES);
}

// Fichier de clé d'un compte API : <dossier des clés>/<id>.txt (l'id est en liste fermée, validé par validerComptes).
function fichierCleApi(compte, options = {}) {
  if (!compte || compte.cleApi !== CLE_API_FICHIER) throw new ErreurLanceur(`compte ${compte && compte.id} : pas un compte par clé API`);
  if (typeof compte.id !== 'string' || !ID.test(compte.id)) throw new ErreurLanceur('compte : id invalide');
  const plateforme = options.plateforme || process.platform;
  const p = plateforme === 'win32' ? path.win32 : path.posix;
  return p.join(dossierClesApi(options), `${compte.id}.txt`);
}

// Le fichier de clé existe-t-il, non vide ? Vérifié par le serveur au lancement, SANS le lire (le contenu n'entre jamais
// dans le processus du cockpit). Absent, vide, lien ou dossier : refus avec le chemin attendu. null : pas un compte API.
function verifierFichierCleApi(compte, options = {}) {
  if (compte.cleApi !== CLE_API_FICHIER) return null;
  const fichier = fichierCleApi(compte, options);
  let st;
  try {
    st = fs.lstatSync(fichier);
  } catch (e) {
    if (e.code === 'ENOENT') throw new ErreurLanceur(`compte ${compte.id} : fichier de clé API absent, attendu ici : ${fichier} (une ligne, la clé seule ; voir README, « API-key accounts »)`);
    throw new ErreurLanceur(`compte ${compte.id} : fichier de clé API illisible (${e.code || 'erreur'}) : ${fichier}`);
  }
  if (!st.isFile()) throw new ErreurLanceur(`compte ${compte.id} : ${fichier} doit être un simple fichier (ni lien, ni dossier)`);
  if (st.size === 0) throw new ErreurLanceur(`compte ${compte.id} : fichier de clé API vide : ${fichier} (une ligne, la clé seule)`);
  if (st.size > FICHIER_CLE_MAX) throw new ErreurLanceur(`compte ${compte.id} : fichier de clé API trop gros (${FICHIER_CLE_MAX} octets au plus) : ${fichier}`);
  return fichier;
}

// Lit la clé d'un compte API. Appelée par le relais seulement, au vrai lancement, juste avant claude ; jamais par le
// serveur. Accepte UTF-8 (avec ou sans BOM) et UTF-16 LE avec BOM (ce qu'écrit `>` dans Windows PowerShell 5.1), fins
// de ligne LF ou CRLF, blancs autour retirés. Aucun message d'erreur ne cite le contenu : seulement le chemin et ce qui
// ne va pas.
function lireCleApi(compte, options = {}) {
  const fichier = verifierFichierCleApi(compte, options);
  if (!fichier) throw new ErreurLanceur(`compte ${compte.id} : pas un compte par clé API`);
  const octets = fs.readFileSync(fichier);
  let texte;
  if (octets.length >= 2 && octets[0] === 0xff && octets[1] === 0xfe) texte = octets.subarray(2).toString('utf16le');
  else texte = octets.toString('utf8').replace(/^﻿/, '');
  const cle = texte.trim();
  if (!cle) throw new ErreurLanceur(`compte ${compte.id} : fichier de clé API vide : ${fichier} (une ligne, la clé seule)`);
  if (!FORME_CLE_API.test(cle)) {
    throw new ErreurLanceur(`compte ${compte.id} : contenu inattendu dans ${fichier} (attendu : la clé seule, sur une ligne, sans espace ni « NOM= »)`);
  }
  return cle;
}

// Crée le dossier de configuration du compte s'il manque (au vrai lancement seulement, dans le relais).
// Un dossier existant qui serait une jonction vers ailleurs est refusé.
function assurerDossierConfig(compte, maison = os.homedir()) {
  const dossier = dossierConfigCompte(compte, maison);
  if (!dossier) return null;
  fs.mkdirSync(dossier, { recursive: true, mode: 0o700 });
  const reel = fs.realpathSync.native(dossier);
  // (09/12) La maison peut elle-même passer par un lien (macOS : /var -> /private/var, /tmp -> /private/tmp) : le chemin
  // réel du dossier est comparé à celui de son parent suivi de son nom. Seul le dossier du compte lui-même compte : s'il
  // est une jonction ou un lien qui mène ailleurs, il reste refusé.
  const attendu = path.join(fs.realpathSync.native(path.dirname(dossier)), path.basename(dossier));
  if (reel.toLowerCase() !== attendu.toLowerCase()) throw new ErreurLanceur(`compte ${compte.id} : le dossier de config mène ailleurs (${reel})`);
  if (!fs.statSync(reel).isDirectory()) throw new ErreurLanceur(`compte ${compte.id} : ${dossier} n'est pas un dossier`);
  return dossier;
}

// La commande à coller dans un terminal pour connecter un compte une fois (Claude Code s'ouvre avec la config du compte ;
// y taper /login, puis /exit). Le cockpit ne l'exécute jamais : elle est seulement copiée au clic. Windows : PowerShell
// (la variable est remise comme avant à la sortie) ; macOS : sh.
function commandeConnexion(compte, plateforme = process.platform) {
  if (plateforme === 'win32') {
    const valeur = compte.dossierConfig === null ? '$null' : `"$env:USERPROFILE\\${compte.dossierConfig}"`;
    return `$kaonaAvant = $env:${VARIABLE_CONFIG}; $env:${VARIABLE_CONFIG} = ${valeur}; claude; $env:${VARIABLE_CONFIG} = $kaonaAvant`;
  }
  return compte.dossierConfig === null ? `env -u ${VARIABLE_CONFIG} claude` : `${VARIABLE_CONFIG}="$HOME/${compte.dossierConfig}" claude`;
}

// ---------------------------------------------------------------------------
// Dossiers autorisés par compte (06/12) : la fenêtre « Do you trust the files in this folder? » de Claude Code bloque une
// session lancée avec un worktree tant que le dépôt n'a pas été autorisé une fois pour ce compte. Le cockpit le signale
// sur la carte, en LECTURE SEULE : il ouvre le .claude.json du compte (~/.claude.json pour la config par défaut,
// ~/<dossierConfig>/.claude.json sinon), n'y regarde que les clés de `projects` dont `hasTrustDialogAccepted` vaut true,
// et n'en garde que ces chemins. Les autres champs (compte, jetons, adresse, réglages, serveurs MCP) ne sont jamais
// décodés : le texte est parcouru sans JSON.parse, seuls les NOMS de clés sont lus, et la seule valeur examinée est le
// littéral `true` de hasTrustDialogAccepted. Rien n'est écrit, rien n'est renvoyé du fichier sauf ce oui ou non.
const FICHIER_CLAUDE_JSON = '.claude.json';
const CLAUDE_JSON_MAX = 32 * 1024 * 1024;
const CLE_AUTORISATION = 'hasTrustDialogAccepted';

// Fichier .claude.json du compte (là où Claude Code range ses `projects`).
function fichierClaudeJson(compte, maison = os.homedir()) {
  const dossier = dossierConfigCompte(compte, maison);
  return path.join(dossier || maison, FICHIER_CLAUDE_JSON);
}

const BLANCS_JSON = new Set([' ', '\t', '\n', '\r']);
function sauterBlancs(t, i) {
  while (i < t.length && BLANCS_JSON.has(t[i])) i++;
  return i;
}
function erreurJson() {
  // Jamais un extrait du fichier dans le message (il pourrait tomber sur un jeton).
  return new ErreurLanceur('.claude.json : JSON inattendu', 500);
}
// Fin d'une chaîne JSON qui commence à `i` (un guillemet) : l'index juste après le guillemet fermant.
function finChaine(t, i) {
  for (let j = i + 1; j < t.length; j++) {
    if (t[j] === '\\') j++;
    else if (t[j] === '"') return j + 1;
  }
  throw erreurJson();
}
// Fin d'une valeur JSON qui commence à `i`, sans la décoder (objet, tableau, chaîne, nombre, littéral).
function finValeur(t, i) {
  const c = t[i];
  if (c === '"') return finChaine(t, i);
  if (c === '{' || c === '[') {
    let profondeur = 0;
    for (let j = i; j < t.length; j++) {
      const x = t[j];
      if (x === '"') { j = finChaine(t, j) - 1; continue; }
      if (x === '{' || x === '[') profondeur++;
      else if (x === '}' || x === ']') { profondeur--; if (profondeur === 0) return j + 1; }
    }
    throw erreurJson();
  }
  let j = i;
  while (j < t.length && !BLANCS_JSON.has(t[j]) && t[j] !== ',' && t[j] !== '}' && t[j] !== ']') j++;
  if (j === i) throw erreurJson();
  return j;
}
// Parcourt les clés d'un objet JSON qui commence à `i` : surCle(nom, debutValeur, finValeur). Seul le nom est décodé.
function parcourirObjet(t, i, surCle) {
  i = sauterBlancs(t, i);
  if (t[i] !== '{') throw erreurJson();
  i = sauterBlancs(t, i + 1);
  if (t[i] === '}') return i + 1;
  for (;;) {
    if (t[i] !== '"') throw erreurJson();
    const finCle = finChaine(t, i);
    const nom = JSON.parse(t.slice(i, finCle));
    i = sauterBlancs(t, finCle);
    if (t[i] !== ':') throw erreurJson();
    const debut = sauterBlancs(t, i + 1);
    const fin = finValeur(t, debut);
    surCle(nom, debut, fin);
    i = sauterBlancs(t, fin);
    if (t[i] === '}') return i + 1;
    if (t[i] !== ',') throw erreurJson();
    i = sauterBlancs(t, i + 1);
  }
}

// Forme comparable d'un chemin de projet : séparateurs « / », sans « / » final ; sous Windows, sans casse.
function normaliserCheminProjet(chemin, plateforme = process.platform) {
  let c = String(chemin).replace(/\\/g, '/');
  while (c.length > 1 && c.endsWith('/') && !/^[A-Za-z]:\/$/.test(c)) c = c.slice(0, -1);
  return plateforme === 'win32' ? c.toLowerCase() : c;
}

// Les chemins autorisés d'un texte .claude.json : uniquement les clés de `projects` avec hasTrustDialogAccepted: true.
function projetsAutorises(texte, plateforme = process.platform) {
  if (typeof texte !== 'string') throw erreurJson();
  const autorises = new Set();
  let debutProjets = -1;
  parcourirObjet(texte, 0, (nom, debut, fin) => {
    if (nom === 'projects' && texte[debut] === '{') debutProjets = debut;
  });
  if (debutProjets < 0) return autorises;
  parcourirObjet(texte, debutProjets, (projet, debut) => {
    if (texte[debut] !== '{') return;
    parcourirObjet(texte, debut, (cle, d, f) => {
      if (cle === CLE_AUTORISATION && texte.slice(d, f) === 'true') autorises.add(normaliserCheminProjet(projet, plateforme));
    });
  });
  return autorises;
}

// Un dossier est autorisé si lui ou l'un de ses parents l'est (Claude Code hérite de l'autorisation d'un parent ;
// le worktree d'une carte, sous <dépôt>/.claude/worktrees/, hérite donc de celle du dépôt).
function dossierAutorise(dossier, autorises, plateforme = process.platform) {
  let c = normaliserCheminProjet(dossier, plateforme);
  const vus = new Set();
  while (!vus.has(c)) {
    if (autorises.has(c)) return true;
    vus.add(c);
    const i = c.lastIndexOf('/');
    if (i < 0) break;
    const parent = c.slice(0, i);
    c = parent === '' ? '/' : /^[a-z]:$/i.test(parent) ? `${parent}/` : parent;
  }
  return false;
}

// Lecture du .claude.json d'un compte, gardée en mémoire tant que le fichier ne change pas (taille et date).
// Un fichier absent : aucun dossier autorisé. Illisible, trop gros, lien ou dossier : inconnu (null), sans badge.
const cacheAutorisations = new Map();
function lireAutorisations(compte, { maison = os.homedir(), plateforme = process.platform } = {}) {
  const fichier = fichierClaudeJson(compte, maison);
  let st;
  try {
    st = fs.lstatSync(fichier);
  } catch (e) {
    return e.code === 'ENOENT' ? { fichier, autorises: new Set() } : { fichier, autorises: null };
  }
  if (!st.isFile() || st.size > CLAUDE_JSON_MAX) return { fichier, autorises: null };
  const cle = `${fichier}\u0000${plateforme}`;
  const avant = cacheAutorisations.get(cle);
  if (avant && avant.mtimeMs === st.mtimeMs && avant.size === st.size) return { fichier, autorises: avant.autorises };
  let autorises = null;
  try {
    autorises = projetsAutorises(fs.readFileSync(fichier, 'utf8'), plateforme);
  } catch {
    autorises = null;
  }
  cacheAutorisations.set(cle, { mtimeMs: st.mtimeMs, size: st.size, autorises });
  return { fichier, autorises };
}

// La commande à coller dans un terminal pour autoriser le dépôt une fois pour ce compte : Claude Code s'ouvre dans le
// dépôt, avec la config du compte, et pose sa question (répondre oui, puis /exit). Le cockpit ne l'exécute jamais : elle
// est seulement copiée au clic. Windows : PowerShell (la variable est remise comme avant à la sortie) ; macOS : sh.
function commandeAutorisation(dossier, compte, plateforme = process.platform) {
  if (plateforme === 'win32') {
    const lit = `'${String(dossier).replace(/'/g, "''")}'`;
    const valeur = compte.dossierConfig === null ? '$null' : `"$env:USERPROFILE\\${compte.dossierConfig}"`;
    return `Push-Location -LiteralPath ${lit}; $kaonaAvant = $env:${VARIABLE_CONFIG}; $env:${VARIABLE_CONFIG} = ${valeur}; claude; $env:${VARIABLE_CONFIG} = $kaonaAvant; Pop-Location`;
  }
  const lit = `'${String(dossier).replace(/'/g, "'\\''")}'`;
  const lancer = compte.dossierConfig === null ? `env -u ${VARIABLE_CONFIG} claude` : `${VARIABLE_CONFIG}="$HOME/${compte.dossierConfig}" claude`;
  return `(cd ${lit} && ${lancer})`;
}

// Ce que l'aperçu d'une carte dit de l'autorisation : { autorise: true | false | null, fichier, commande? }.
// `fichier` est montré en ~/… (l'écran de l'utilisateur seulement) ; la commande n'est donnée que si le dépôt reste à autoriser.
function autorisationCarte(dossier, compte, { maison = os.homedir(), plateforme = process.platform } = {}) {
  const { fichier, autorises } = lireAutorisations(compte, { maison, plateforme });
  const affiche = `~${path.sep}${path.relative(maison, fichier)}`;
  if (autorises === null) return { autorise: null, fichier: affiche };
  if (dossierAutorise(dossier, autorises, plateforme)) return { autorise: true, fichier: affiche };
  // Compte par clé API : pas de commande à coller (elle lancerait claude sans la clé, que seul le relais pose).
  // L'autorisation se fait en lançant la carte une fois sans worktree.
  if (compte.cleApi === CLE_API_FICHIER) return { autorise: false, fichier: affiche };
  return { autorise: false, fichier: affiche, commande: commandeAutorisation(dossier, compte, plateforme) };
}

function trouverProfil(profils, id) {
  if (typeof id !== 'string') throw new ErreurLanceur('profil : texte attendu');
  const p = profils.find((x) => x.id === id);
  if (!p) throw new ErreurLanceur(`profil inconnu : ${id.slice(0, 60)}`);
  return p;
}

function apercuValeur(v) {
  let t;
  try { t = JSON.stringify(v); } catch { t = typeof v; }
  return String(t).slice(0, 40);
}

// Ne garde que les réglages présents (une clé absente ou `undefined` : la valeur du profil).
function choisirReglages(source) {
  const r = {};
  for (const cle of CLES_REGLAGES) if (source && source[cle] !== undefined) r[cle] = source[cle];
  return r;
}

// Applique à un profil les réglages choisis sur la carte, chacun vérifié contre sa liste fermée :
// comparaison exacte (pas de casse, pas d'espace, pas de flag accolé), worktree seulement true ou false.
// Utilisé par l'aperçu, le lancement et le relais : la console revérifie ce que la carte a montré.
// `modeles` : les modèles proposés (standard et alias de Paramètres), relus dans config.json à défaut.
function appliquerReglages(profil, reglages = {}, modeles = undefined) {
  if (!reglages || typeof reglages !== 'object' || Array.isArray(reglages)) throw new ErreurLanceur('réglages : objet attendu');
  clesAutorisees(reglages, [], CLES_REGLAGES, 'réglages');
  const effectif = { ...profil };
  if (reglages.modele !== undefined) {
    const permis = modeles || modelesDisponibles();
    if (typeof reglages.modele !== 'string' || !permis.includes(reglages.modele)) {
      throw new ErreurLanceur(`modèle refusé : ${apercuValeur(reglages.modele)} (valeurs permises : ${permis.join(', ')})`);
    }
    effectif.modele = reglages.modele;
  }
  if (reglages.effort !== undefined) {
    if (typeof reglages.effort !== 'string' || !EFFORTS_REGLABLES.includes(reglages.effort)) {
      throw new ErreurLanceur(`effort refusé : ${apercuValeur(reglages.effort)} (valeurs permises : ${EFFORTS_REGLABLES.join(', ')})`);
    }
    effectif.effort = reglages.effort;
  }
  if (reglages.worktree !== undefined) {
    if (typeof reglages.worktree !== 'boolean') throw new ErreurLanceur(`worktree refusé : ${apercuValeur(reglages.worktree)} (true ou false)`);
    effectif.worktree = reglages.worktree;
  }
  return Object.freeze(effectif);
}

function validerPrompt(prompt) {
  if (typeof prompt !== 'string') throw new ErreurLanceur('prompt : texte attendu');
  if (!prompt.trim()) throw new ErreurLanceur('prompt vide');
  if (prompt.includes('\u0000')) throw new ErreurLanceur('prompt : caractère nul interdit');
  if (prompt.length > PROMPT_MAX) throw new ErreurLanceur(`prompt trop long (${prompt.length} caractères, ${PROMPT_MAX} au plus)`);
  return prompt;
}

// Titre court d'un chantier (clé « titre » d'un lot ou d'une carte) : une seule ligne, 80 caractères au plus, sans
// caractère de contrôle. Absent : undefined (le titre vient alors du prompt, voir titreDuPrompt).
function validerTitre(titre, ou = 'titre') {
  if (titre === undefined) return undefined;
  if (typeof titre !== 'string') throw new ErreurLanceur(`${ou} : texte attendu`);
  const t = titre.trim();
  if (!t) throw new ErreurLanceur(`${ou} : vide`);
  if (t.length > TITRE_MAX) throw new ErreurLanceur(`${ou} : ${TITRE_MAX} caractères au plus (${t.length} reçus)`);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(t)) throw new ErreurLanceur(`${ou} : une seule ligne, sans caractère de contrôle`);
  return t;
}

// Repli sans clé « titre » : la phrase « Objectif : … » (ou « Goal: … ») du prompt, coupée à la fin de sa première phrase.
function titreDuPrompt(prompt) {
  const m = /(?:^|\n)[\s>*_#-]*(?:\*\*)?(?:objectifs?|goals?)(?:\*\*)?\s*:\s*(?:\*\*)?([^\n]+)/i.exec(String(prompt || ''));
  if (!m) return null;
  let t = m[1].replace(/[*`_]/g, '').trim();
  const fin = /[.!?;](?:\s|$)/.exec(t);
  if (fin) t = t.slice(0, fin.index);
  t = t.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  t = t.charAt(0).toLocaleUpperCase('fr-FR') + t.slice(1);
  return t.length > TITRE_AUTO_MAX ? `${t.slice(0, TITRE_AUTO_MAX - 1).trimEnd()}…` : t;
}

// Le titre montré : celui de la carte, sinon l'objectif du prompt, sinon le libellé du profil.
function titreChantier(titre, prompt, profil) {
  return validerTitre(titre) || titreDuPrompt(prompt) || (profil && profil.label) || '';
}

function horodatage(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

// Longueur au pire de la ligne de commande une fois les arguments mis entre guillemets.
function longueurLigne(args) {
  return args.reduce((n, a) => n + a.length + (a.match(/["\\]/g) || []).length + 3, 0);
}

// La valeur de `--model` pour un modèle de la liste fermée (jamais un texte venu d'ailleurs) : l'alias lui-même, revérifié
// contre sa forme (jamais un flag).
function argModele(modele, modeles = undefined) {
  const permis = modeles || modelesDisponibles();
  if (typeof modele !== 'string' || !permis.includes(modele) || !MODELE_PERSO.test(modele)) {
    throw new ErreurLanceur(`modèle hors liste : ${apercuValeur(modele)}`, 500);
  }
  return modele;
}

// Les arguments passés à claude, dans l'ordre. Le prompt est toujours le dernier, après `--`.
// `sessionId` (facultatif, terminal intégré seulement) : un UUID tiré par le serveur, passé en `--session-id`.
// Le cockpit relit ainsi le dernier message de Claude dans le journal de cette session (lecture seule, bilan-session.js),
// sans jamais deviner le fichier « le plus récent ». Absent : les arguments restent ceux d'avant (console, aperçu).
// `modeles` : la liste fermée des modèles (config.json à défaut).
function construireArgs(profil, prompt, maintenant = new Date(), sessionId = undefined, modeles = undefined) {
  validerPrompt(prompt);
  const args = ['--model', argModele(profil.modele, modeles), '--effort', profil.effort, '--name', `${profil.label} (lanceur)`];
  if (sessionId !== undefined) {
    if (typeof sessionId !== 'string' || !UUID_SESSION.test(sessionId)) throw new ErreurLanceur('session : id invalide', 500);
    args.push('--session-id', sessionId);
  }
  // `--worktree` prend une valeur facultative : toujours la coller au flag, sinon il avalerait le prompt.
  if (profil.worktree) args.push(`--worktree=lanceur-${profil.id}-${horodatage(maintenant)}`);
  for (const a of args) {
    const flag = a.split('=')[0];
    if (FLAGS_INTERDITS.includes(flag)) throw new ErreurLanceur(`flag interdit : ${flag}`, 500);
  }
  args.push('--', prompt);
  if (longueurLigne(args) + 300 > LIGNE_MAX) throw new ErreurLanceur('prompt trop long pour la ligne de commande Windows');
  return args;
}

// ---------------------------------------------------------------------------
// Orchestrateur Claude (lecture seule) : une session Claude Code interactive qui lit le document de coordination et les
// bilans du cockpit, et propose un lot de chantiers. Elle ne modifie rien :
// - `--permission-mode plan` (seule valeur permise, jamais bypassPermissions ni acceptEdits) ;
// - `--tools=Read,Grep,Glob` : ni shell, ni écriture, ni accès au réseau ;
// - `--session-id` tiré par le serveur : le cockpit relit sa réponse dans le journal de la session (lecture seule), sans
//   copier-coller ;
// - jamais de worktree, et aucune session « en cours » pour les collisions de dépôt (elle n'écrit rien) ;
// - elle tourne dans UN dépôt, choisi dans Paramètres (le premier dépôt à défaut) : le relais refuse toute tâche
//   d'orchestrateur visant un autre dépôt.
function depotOrchestrateur(config = lireConfig()) {
  if (config.depotOrchestrateur !== null && config.depots.some((p) => p.id === config.depotOrchestrateur)) return config.depotOrchestrateur;
  return config.depots.length ? config.depots[0].id : null;
}
const ORCH_NOM = 'Orchestrateur Claude (lecture seule)';
const ORCH_OUTILS = 'Read,Grep,Glob';
const ARGS_LECTURE_SEULE = Object.freeze(['--permission-mode', 'plan', `--tools=${ORCH_OUTILS}`]);
const UUID_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function construireArgsOrchestrateur(profil, prompt, sessionId, modeles = undefined) {
  validerPrompt(prompt);
  if (typeof sessionId !== 'string' || !UUID_SESSION.test(sessionId)) throw new ErreurLanceur('orchestrateur : id de session invalide', 500);
  const args = ['--model', argModele(profil.modele, modeles), '--effort', profil.effort, '--name', ORCH_NOM, '--session-id', sessionId, ...ARGS_LECTURE_SEULE];
  // Mêmes flags interdits que pour une carte, à une seule exception : la paire exacte `--permission-mode plan`.
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].split('=')[0];
    if (!flag.startsWith('-')) continue;
    const lectureSeule = flag === '--permission-mode' && args[i] === flag && args[i + 1] === 'plan';
    if (FLAGS_INTERDITS.includes(flag) && !lectureSeule) throw new ErreurLanceur(`flag interdit : ${flag}`, 500);
  }
  args.push('--', prompt);
  if (longueurLigne(args) + 300 > LIGNE_MAX) throw new ErreurLanceur('contexte trop long pour la ligne de commande Windows');
  return args;
}

const ORCH_BILAN_MAX = 700;
const ORCH_SESSIONS_MAX = 12;
const ORCH_DEMANDE_MAX = 4000;

// Coupe un texte de session pour le contexte : une ligne qui ressemble à un secret (suite hexadécimale, jeton, adresse IP
// privée) est masquée, le reste est borné.
function texteSession(texte, max = ORCH_BILAN_MAX) {
  const lignes = String(texte || '').replace(/\r\n?/g, '\n').split('\n')
    .map((l) => (MOTIFS_SECRETS.some((m) => m.test(l)) || ressembleAUnJeton(l) ? '(ligne masquée)' : l));
  const t = lignes.join(' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// Le prompt de l'orchestrateur : rôle, listes fermées (profils, comptes, modèles, efforts), résumé du document de
// coordination (module « Docs de coordination »), bilans des terminaux du cockpit, images collées (chemins sur ce poste)
// et la demande de l'utilisateur. Rien n'est à copier à la main. En français ou en anglais (`langue`).
// `sessions` : les vues des terminaux intégrés (terminaux.liste()) ; `images` : chemins absolus vérifiés par le serveur ;
// `etatBrut` : le texte du document de coordination, ou null (module éteint, aucun fichier, fichier absent).
function construireContexteClaude({ profils, comptes, modeles = [...MODELES_STANDARD], etatBrut = null, fichierEtat = null, sessions = [], images = [], demande = '', resumeEtat = true, langue = 'fr' }) {
  if (typeof demande !== 'string') throw new ErreurLanceur('demande : texte attendu');
  if (demande.length > ORCH_DEMANDE_MAX) throw new ErreurLanceur(`demande trop longue (${demande.length} caractères, ${ORCH_DEMANDE_MAX} au plus)`);
  if (demande.includes('\u0000')) throw new ErreurLanceur('demande : caractère nul interdit');
  const en = langue === 'en';
  const etat = etatBrut === null || etatBrut === undefined ? null : expurgerEtat(etatBrut);
  const liste = profils.map((p) => `- ${p.id} : ${p.label}`).join('\n');
  const listeComptes = comptes.liste.map((c) => `- ${c.id} : ${c.label}${c.id === comptes.defaut ? (en ? ' (default)' : ' (par défaut)') : ''}`).join('\n');
  const vues = sessions.filter((s) => s && !s.orchestrateur).slice(-ORCH_SESSIONS_MAX);
  const blocs = vues.map((s) => {
    const statut = s.fin !== null && s.fin !== undefined
      ? `${en ? 'finished' : 'fini'}${s.code !== null && s.code !== undefined ? ` (code ${s.code})` : ''}`
      : (s.statut || (en ? 'running' : 'en cours'));
    return [
      `- ${texteSession(s.titre || s.label, TITRE_MAX)} : ${en ? 'profile' : 'profil'} ${s.profil}, ${en ? 'account' : 'compte'} ${s.compte}, ${s.modele}/${s.effort}${s.worktree ? ', worktree' : ''} ; ${statut} ; ${en ? 'step' : 'étape'} ${(s.etape || 0) + 1} ${s.etapeNom || ''}`.trim(),
      s.action ? `  ${en ? 'Last action' : 'Dernière action'} : ${texteSession(s.action, 200)}` : null,
      s.attente && s.attente.texte ? `  ${en ? 'WAITING' : 'EN ATTENTE'} : ${texteSession(s.attente.texte, 300)}` : null,
      s.bilan ? `  ${en ? 'Summary' : 'Bilan'} : ${texteSession(s.bilan)}` : null,
    ].filter(Boolean).join('\n');
  });
  const outils = ORCH_OUTILS.split(',').join(', ');
  // Sans le résumé (resumeEtat: false, le contexte serait trop long) : seul le chemin, l'orchestrateur le lit avec Read.
  const blocEtat = en
    ? (etat && resumeEtat
      ? `COORDINATION DOCUMENT (summary; ${etat.masquees} line(s) hidden; full file: ${fichierEtat}):\n${etat.texte || '(nothing to show)'}`
      : etat ? `COORDINATION DOCUMENT: summary too long for this context; read ${fichierEtat} with the Read tool.` : 'COORDINATION DOCUMENT: none.')
    : (etat && resumeEtat
      ? `DOCUMENT DE COORDINATION (résumé ; ${etat.masquees} ligne(s) masquée(s) ; le fichier complet : ${fichierEtat}) :\n${etat.texte || '(rien à montrer)'}`
      : etat ? `DOCUMENT DE COORDINATION : résumé trop long pour ce contexte ; lis ${fichierEtat} avec l'outil Read.` : 'DOCUMENT DE COORDINATION : aucun.');
  const lignes = en ? [
    `You are the read-only Claude orchestrator of the Kaona Orchestrator cockpit.`,
    `Read-only session: plan mode, tools ${outils} only. You never modify a file or run a command: you read, analyse and propose.`,
    'Your tasks will be reviewed, then launched by hand by the user, one click per launch, from "Cards to launch".',
    '',
    'VALID PROFILES (copy the id exactly; no other is accepted):',
    liste,
    '',
    'VALID CLAUDE CODE ACCOUNTS (optional "compte" key; absent = the default account):',
    listeComptes,
    '',
    blocEtat,
    '',
    vues.length ? `COCKPIT TERMINALS (${vues.length} session${vues.length > 1 ? 's' : ''}, summaries read from their output):\n${blocs.join('\n')}` : 'COCKPIT TERMINALS: no running session.',
    '',
    images.length ? `PASTED SCREENSHOTS (read them with the Read tool before answering):\n${images.map((c) => `- ${c}`).join('\n')}` : null,
    images.length ? '' : null,
    'ANSWER RULES:',
    '1. End your answer with ONE single ```json block holding an array, and no other JSON array:',
    '   [{"profil": "<id of a valid profile>", "titre": "<short task title>", "prompt": "<complete task instructions>"}]',
    `2. Required keys "profil" and "prompt". Optional keys: "titre" (one line, at most ${TITRE_MAX} characters), "compte" (a valid account id), "modele" (${modeles.join(', ')}), "effort" (${EFFORTS_REGLABLES.join(', ')}) and "worktree" (true or false, without quotes; true as soon as two tasks target the same profile). No other key; keep the JSON keys in French exactly as above. At most ${LOT_MAX} entries, at most ${PROMPT_MAX} characters per prompt.`,
    '3. Each prompt is self-contained and starts with "Goal: <one sentence>": goal, files involved, expected tests, when it is done.',
    '4. Never invent a profile, a path, a command-line option or a secret. If the user then asks for a correction, give the full batch again in a new block.',
    '',
    'MY REQUEST:',
    demande.trim() || 'Review the coordination document and the terminals, then propose the next useful tasks.',
  ] : [
    `Tu es l'${ORCH_NOM} du cockpit Kaona Orchestrator.`,
    `Session en lecture seule : mode plan, outils ${outils} seulement. Tu ne modifies aucun fichier et ne lances aucune commande : tu lis, tu analyses, tu proposes.`,
    'Tes chantiers seront relus puis lancés à la main par l\'utilisateur, un clic par lancement, depuis « Cartes à lancer ».',
    '',
    'PROFILS VALIDES (recopie l\'id exactement, aucun autre n\'est accepté) :',
    liste,
    '',
    'COMPTES CLAUDE CODE VALIDES (clé "compte" facultative ; absente = le compte par défaut) :',
    listeComptes,
    '',
    blocEtat,
    '',
    vues.length ? `TERMINAUX DU COCKPIT (${vues.length} session${vues.length > 1 ? 's' : ''}, bilans lus dans leur sortie) :\n${blocs.join('\n')}` : 'TERMINAUX DU COCKPIT : aucune session en cours.',
    '',
    images.length ? `CAPTURES COLLÉES (lis-les avec l'outil Read avant de répondre) :\n${images.map((c) => `- ${c}`).join('\n')}` : null,
    images.length ? '' : null,
    'RÈGLES DE RÉPONSE :',
    '1. Termine ta réponse par UN SEUL bloc ```json contenant un tableau, et aucun autre tableau JSON :',
    '   [{"profil": "<id d\'un profil valide>", "titre": "<titre court du chantier>", "prompt": "<consigne complète du chantier>"}]',
    `2. Clés obligatoires "profil" et "prompt". Clés facultatives : "titre" (une ligne, ${TITRE_MAX} caractères au plus), "compte" (un id de compte valide), "modele" (${modeles.join(', ')}), "effort" (${EFFORTS_REGLABLES.join(', ')}) et "worktree" (true ou false, sans guillemets ; true dès que deux chantiers visent le même profil). Aucune autre clé. ${LOT_MAX} entrées au plus, ${PROMPT_MAX} caractères au plus par prompt.`,
    '3. Chaque prompt est autonome, en français, et commence par « Objectif : <une phrase> » : objectif, fichiers concernés, tests attendus, critère de fin.',
    '4. N\'invente ni profil, ni chemin, ni option de ligne de commande, ni secret. Si l\'utilisateur te demande ensuite une correction, redonne le lot complet dans un nouveau bloc.',
    '',
    'MA DEMANDE :',
    demande.trim() || 'Fais le point sur le document de coordination et les terminaux, puis propose les prochains chantiers utiles.',
  ];
  const texte = lignes.filter((l) => l !== null).join('\n');
  // Trop long avec le résumé du document de coordination (beaucoup de terminaux, longue demande) : on recommence sans lui.
  if (resumeEtat && etat && texte.length > PROMPT_MAX) {
    return construireContexteClaude({ profils, comptes, modeles, etatBrut, fichierEtat, sessions, images, demande, resumeEtat: false, langue });
  }
  return { texte, masquees: etat ? etat.masquees : 0, etatTrouve: Boolean(etat), resumeEtat: Boolean(etat && resumeEtat), sessions: vues.length, images: images.length };
}

// Dossier de configuration réel d'un compte (là où Claude Code range `projects/`) : ~/.claude pour la config par défaut.
function dossierClaudeCompte(compte, maison = os.homedir()) {
  return dossierConfigCompte(compte, maison) || path.join(maison, '.claude');
}

const JOURNAL_SESSION_MAX = 32 * 1024 * 1024;
const DOSSIERS_PROJETS_MAX = 2000;

// Journal (.jsonl) d'une session Claude Code, retrouvé par son id dans <config>/projects/<dossier>/<id>.jsonl : d'abord le
// nom que Claude Code donne au dossier (chaque caractère hors [A-Za-z0-9] devient « - »), sinon une recherche bornée.
// null s'il n'existe pas (encore). Un lien ou un fichier trop gros est refusé.
function journalSession(compte, sessionId, dossier, { maison = os.homedir() } = {}) {
  if (typeof sessionId !== 'string' || !UUID_SESSION.test(sessionId)) throw new ErreurLanceur('orchestrateur : id de session invalide');
  const projets = path.join(dossierClaudeCompte(compte, maison), 'projects');
  const nom = `${sessionId}.jsonl`;
  const candidats = [path.join(projets, String(dossier).replace(/[^A-Za-z0-9]/g, '-'), nom)];
  try {
    for (const d of fs.readdirSync(projets).slice(0, DOSSIERS_PROJETS_MAX)) candidats.push(path.join(projets, d, nom));
  } catch { /* pas encore de dossier projects */ }
  for (const c of candidats) {
    let st;
    try { st = fs.lstatSync(c); } catch { continue; }
    if (!st.isFile()) throw new ErreurLanceur('orchestrateur : le journal de la session n\'est pas un vrai fichier', 500);
    if (st.size > JOURNAL_SESSION_MAX) throw new ErreurLanceur('orchestrateur : journal de session trop gros', 413);
    return c;
  }
  return null;
}

// Les textes des réponses de Claude dans un journal de session, du plus récent au plus ancien. Seuls les messages
// `assistant` sont lus, et seulement leurs blocs de texte (ni outils, ni pensées, ni le prompt).
function reponsesDuJournal(texte) {
  const reponses = [];
  for (const ligne of String(texte).split(/\r?\n/)) {
    if (!ligne.includes('"assistant"')) continue;
    let m;
    try { m = JSON.parse(ligne); } catch { continue; }
    if (!m || m.type !== 'assistant' || !m.message || !Array.isArray(m.message.content)) continue;
    const t = m.message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    if (t.trim()) reponses.push(t);
  }
  return reponses.reverse();
}

// Le dernier lot proposé par l'orchestrateur : la réponse la plus récente qui contient un tableau de chantiers, validé
// comme un import (tout ou rien). Un lot récent invalide est refusé avec sa raison : jamais de repli sur un plus ancien.
function lotDuJournal(texte, profils, comptes = chargerComptes(), modeles = undefined) {
  for (const r of reponsesDuJournal(texte)) {
    try {
      return extraireLot(r, profils, comptes, modeles);
    } catch (e) {
      if (/^aucun tableau JSON/.test(e.message)) continue;
      throw new ErreurLanceur(`dernier lot de l'orchestrateur refusé : ${e.message}`);
    }
  }
  throw new ErreurLanceur('l\'orchestrateur n\'a pas encore proposé de lot JSON [{"profil": …}] (attends la fin de sa réponse)');
}

// Emplacements connus de Claude Code (chemins fixes, jamais le PATH ni une requête). Sur le Mac : l'installeur natif
// (~/.local/bin), l'ancienne installation locale, Homebrew et /usr/local, puis les installations npm globales courantes
// (préfixe ~/.npm-global, Volta, nvm : la version de Node la plus récente d'abord).
function candidatsClaude({ plateforme = process.platform, maison = os.homedir(), lister = (d) => fs.readdirSync(d) } = {}) {
  if (plateforme === 'darwin') {
    let nvm = [];
    try {
      const versions = path.posix.join(maison, '.nvm', 'versions', 'node');
      nvm = lister(versions).filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
        .sort((a, b) => b.slice(1).split('.').map(Number).reduce((r, n, i) => r || n - Number(a.slice(1).split('.')[i]), 0))
        .slice(0, 10).map((v) => path.posix.join(versions, v, 'bin', 'claude'));
    } catch { /* pas de nvm */ }
    return [
      path.posix.join(maison, '.local', 'bin', 'claude'),
      path.posix.join(maison, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      path.posix.join(maison, '.npm-global', 'bin', 'claude'),
      path.posix.join(maison, '.volta', 'bin', 'claude'),
      ...nvm,
    ];
  }
  return [
    path.win32.join(maison, 'AppData', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.win32.join(maison, '.local', 'bin', 'claude.exe'),
  ];
}

function trouverClaude({ plateforme = process.platform, maison = os.homedir(), existe = fs.existsSync } = {}) {
  const candidats = candidatsClaude({ plateforme, maison });
  const trouve = candidats.find((c) => existe(c));
  if (!trouve) throw new ErreurLanceur(`${plateforme === 'darwin' ? 'claude' : 'claude.exe'} introuvable (cherché dans ${candidats.join(' ; ')})`, 500);
  return trouve;
}

// Console externe : Windows seulement (Windows Terminal, sinon la console Windows). Sur le Mac, le terminal intégré au
// cockpit (PTY Unix) la remplace.
function trouverTerminal({ plateforme = process.platform } = {}) {
  if (plateforme !== 'win32') throw new ErreurLanceur('console externe : Windows seulement ; sur le Mac, lance la carte dans le cockpit (terminal intégré)', 501);
  const wt = path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'wt.exe');
  if (fs.existsSync(wt)) return { type: 'wt', exe: wt };
  const conhost = 'C:\\Windows\\System32\\conhost.exe';
  if (fs.existsSync(conhost)) return { type: 'conhost', exe: conhost };
  throw new ErreurLanceur('aucun terminal trouvé (ni Windows Terminal ni console Windows)', 500);
}

// ---------------------------------------------------------------------------
// Fenêtre d'application : Edge puis Chrome en mode --app (ni barre d'adresse ni onglets), chacun avec son
// propre profil, gardé d'une fois sur l'autre (autorisation du presse-papiers retenue). Sinon le navigateur par défaut.

// Profils de ces navigateurs : dans le dossier de données de l'application (navigateurs/), jamais ailleurs.
const DOSSIER_APPLI = path.join(DOSSIER_DONNEES, 'navigateurs');
// (Audit P1-1) L'adresse ouverte porte le secret d'ouverture à usage unique (mode navigateur) : 64 caractères hex.
const ADRESSE_LOCALE = /^http:\/\/127\.0\.0\.1:\d{2,5}\/(?:\?ouverture=[0-9a-f]{64})?$/;

function trouverNavigateurs(existe = fs.existsSync, plateforme = process.platform) {
  if (plateforme === 'darwin') {
    return [
      { type: 'edge', exe: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { type: 'chrome', exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    ].filter((c) => existe(c.exe));
  }
  const env = process.env;
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidats = [
    { type: 'edge', exe: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { type: 'edge', exe: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { type: 'edge', exe: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { type: 'chrome', exe: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { type: 'chrome', exe: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { type: 'chrome', exe: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') },
  ];
  // Un seul candidat par type : le premier installé.
  const vus = new Set();
  return candidats.filter((c) => {
    if (vus.has(c.type) || !existe(c.exe)) return false;
    vus.add(c.type);
    return true;
  });
}

// Arguments de la fenêtre : l'adresse locale du lanceur, jamais un texte venu d'une requête.
function argsFenetre(navigateur, adresse) {
  if (!ADRESSE_LOCALE.test(adresse)) throw new ErreurLanceur(`adresse de fenêtre refusée : ${String(adresse).slice(0, 60)}`, 500);
  return [
    `--app=${adresse}`,
    `--user-data-dir=${path.join(DOSSIER_APPLI, `navigateur-${navigateur.type}`)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1360,900',
  ];
}

// Arguments de l'hôte de console. Ils ne contiennent que des chemins fixes, jamais le prompt :
// conhost développe les %VARIABLES% de sa ligne de commande et wt coupe sur « ; ».
function argsTerminal(terminal, profil, cheminTache) {
  const base = [process.execPath, RELAIS, cheminTache];
  const args = terminal.type === 'wt'
    ? ['-w', 'new', 'new-tab', '--title', `Claude - ${profil.label}`, '-d', profil.dossier, ...base]
    : base;
  for (const a of args) {
    if (/[%;"\r\n]/.test(a)) throw new ErreurLanceur(`argument de terminal refusé : ${a}`, 500);
  }
  return args;
}

// Arguments du relais dans un terminal intégré au cockpit (pseudo-terminal ConPTY) : `node relais.js <tâche> --integre`.
// Comme pour la console, rien que des chemins fixes, jamais le prompt (il reste dans le fichier de tâche). `relais` n'est
// remplacé que par les tests, depuis le code (jamais depuis une requête).
const ARG_INTEGRE = '--integre';
function argsRelaisIntegre(cheminTache, relais = RELAIS) {
  const args = [relais, cheminTache, ARG_INTEGRE];
  for (const a of args) {
    if (typeof a !== 'string' || /[%;"\r\n]/.test(a)) throw new ErreurLanceur(`argument du relais refusé : ${String(a).slice(0, 80)}`, 500);
  }
  return args;
}

// Ouvre une adresse avec le programme par défaut du système, sans shell : rundll32 sous Windows, open sur le Mac.
// `adresse` vient toujours du serveur (adresse locale du cockpit ou adresse Gemini revérifiée), jamais d'une requête.
// (08/12, audit P1-3) rundll32 par son chemin absolu (%SystemRoot%\System32) : un rundll32.exe posé dans le dossier
// courant ou plus tôt dans le PATH n'est jamais pris.
const RUNDLL32 = path.win32.join(SYSTEM32, 'rundll32.exe');
function commandeOuvrir(adresse, plateforme = process.platform) {
  if (plateforme === 'darwin') return { exe: '/usr/bin/open', args: [adresse] };
  return { exe: RUNDLL32, args: ['url.dll,FileProtocolHandler', adresse] };
}

// Comparaison en temps constant (jeton de session), partagée par les routes /api et l'upgrade WebSocket.
function egaliteConstante(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Valeur d'un cookie de l'en-tête Cookie ; null s'il manque ou s'il apparaît plusieurs fois (un cookie de même nom posé
// par une autre page de 127.0.0.1, sur un autre chemin, ne peut pas se faire passer pour le vrai).
function lireCookie(entete, nom) {
  if (typeof entete !== 'string' || !nom) return null;
  let valeur = null;
  let n = 0;
  for (const morceau of entete.split(';')) {
    const i = morceau.indexOf('=');
    if (i < 0 || morceau.slice(0, i).trim() !== nom) continue;
    n += 1;
    valeur = morceau.slice(i + 1).trim();
  }
  return n === 1 ? valeur : null;
}

// (08/12, audit P1-1) Authentification d'une requête du cockpit, partagée par les routes /api et l'upgrade WebSocket.
// Le jeton n'est plus jamais écrit dans la page. Deux chemins :
// - l'en-tête X-Lanceur-Jeton, posé par l'application de bureau sur les requêtes de sa session vers l'origine exacte du
//   serveur (electron/coquille.js) : la page ne le voit pas ;
// - en mode navigateur, un cookie HttpOnly; SameSite=Strict, reçu en échange d'un secret d'ouverture à usage unique.
//   Les cookies ignorent le port : une autre page de 127.0.0.1 est « same-site » et le recevrait. Le cookie ne vaut donc
//   que pour une requête de la même origine (Sec-Fetch-Site: same-origin ; à défaut, Origin exact).
// `cookie` : { nom, valeur }, ou null (aucun cookie possible). Renvoie 'entete', 'cookie' ou null (refusé).
function authentifierRequete(req, { jeton, cookie = null, origine }) {
  const h = (req && req.headers) || {};
  if (egaliteConstante(h['x-lanceur-jeton'] || '', jeton)) return 'entete';
  if (!cookie || !cookie.nom || !cookie.valeur) return null;
  const valeur = lireCookie(h.cookie, cookie.nom);
  if (valeur === null || !egaliteConstante(valeur, cookie.valeur)) return null;
  const site = h['sec-fetch-site'];
  const memeOrigine = site !== undefined ? site === 'same-origin' : (typeof origine === 'string' && h.origin === origine);
  return memeOrigine ? 'cookie' : null;
}

// SID de l'utilisateur courant, lu par whoami.exe (chemin absolu, sans shell) : `"poste\nom","S-1-5-21-…"`.
function sidUtilisateur(executer = execFileSync) {
  const sortie = String(executer(WHOAMI, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15000, shell: false }));
  const m = /"(S-1-[0-9-]+)"\s*$/.exec(sortie.trim());
  if (!m || !SID.test(m[1])) throw new ErreurLanceur('dossier des tâches : SID de l\'utilisateur illisible', 500);
  return m[1];
}

// Arguments d'icacls : héritage retiré (/inheritance:r), puis seulement l'utilisateur et SYSTEM, contrôle total, hérité
// par les fichiers et sous-dossiers créés ensuite ((OI)(CI)). /grant:r remplace leurs droits explicites éventuels.
function argsAclTaches(dossier, sid) {
  if (!SID.test(String(sid))) throw new ErreurLanceur('dossier des tâches : SID refusé', 500);
  return [dossier, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, `*${SID_SYSTEME}:(OI)(CI)F`, '/q'];
}

// Crée le dossier des tâches s'il manque et pose son ACL, une fois par processus et par dossier, avant la première
// écriture. Échec (icacls refuse, whoami muet) : erreur, rien n'est écrit dans un dossier mal protégé.
// Le dossier de données (DOSSIER_DONNEES : config.json, ordres, images) est protégé de la même façon, d'abord.
// Garde-fou : l'ACL n'est posée que sur ces deux dossiers dédiés (DOSSIER_DONNEES, DOSSIER_TACHES) ou sur un dossier que
// cet appel vient de créer (tests). Jamais sur un dossier existant quelconque (%TEMP%, un dossier du dépôt…) : icacls
// propagerait les nouveaux droits à tout ce qu'il contient.
const dossiersSecurises = new Set();
const memeDossier = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function securiserDossierTaches(dossier = DOSSIER_TACHES, { plateforme = process.platform, executer = execFileSync } = {}) {
  const cle = path.resolve(dossier).toLowerCase();
  if (dossiersSecurises.has(cle)) return dossier;
  if (memeDossier(dossier, DOSSIER_TACHES)) securiserDossierTaches(DOSSIER_DONNEES, { plateforme, executer });
  const existait = fs.existsSync(dossier);
  if (existait && !memeDossier(dossier, DOSSIER_TACHES) && !memeDossier(dossier, DOSSIER_DONNEES)) {
    throw new ErreurLanceur(`dossier des tâches : ACL refusée sur un dossier existant autre que ${DOSSIER_DONNEES} et ${DOSSIER_TACHES}`, 500);
  }
  fs.mkdirSync(dossier, { recursive: true, mode: 0o700 });
  if (plateforme === 'win32') {
    try {
      executer(ICACLS, argsAclTaches(dossier, sidUtilisateur(executer)), { windowsHide: true, timeout: 15000, shell: false, stdio: 'ignore' });
    } catch (e) {
      throw new ErreurLanceur(`dossier des tâches : ACL non posée sur ${dossier} (${String(e.message).split(/\r?\n/)[0].slice(0, 200)})`, 500);
    }
  } else {
    fs.chmodSync(dossier, 0o700);
  }
  dossiersSecurises.add(cle);
  return dossier;
}

// Dossier où écrire une tâche, un marqueur, instance.json ou un journal : le dossier dédié est protégé (ACL) ; tout
// autre dossier (tests, fichier passé par le code) est seulement créé s'il manque, jamais modifié.
function preparerDossier(dossier) {
  if (memeDossier(dossier, DOSSIER_TACHES)) return securiserDossierTaches();
  if (memeDossier(dossier, DOSSIER_DONNEES)) return securiserDossierTaches(DOSSIER_DONNEES);
  fs.mkdirSync(dossier, { recursive: true });
  return dossier;
}

// `cree` sert aussi d'horodatage au nom du worktree : le relais refait exactement les arguments affichés.
// `reglages` : seulement ce qui a été changé sur la carte ({} : les valeurs du profil). Le relais le revérifie.
// `orchestrateur` : { sessionId } pour l'Orchestrateur Claude (lecture seule) ; absent pour une carte.
// `session` (09/12) : l'id de session d'une carte lancée dans le cockpit (`--session-id`), jamais avec `orchestrateur`.
function ecrireTache(profilId, compteId, prompt, cree = Date.now(), reglages = {}, orchestrateur = undefined, session = undefined) {
  const choisis = choisirReglages(reglages);
  securiserDossierTaches();
  const nom = `tache-${crypto.randomBytes(16).toString('hex')}.json`;
  const chemin = path.join(DOSSIER_TACHES, nom);
  const tache = { v: 3, profil: profilId, compte: compteId, prompt, cree, reglages: choisis };
  if (orchestrateur !== undefined) {
    if (!orchestrateur || typeof orchestrateur.sessionId !== 'string' || !UUID_SESSION.test(orchestrateur.sessionId)) throw new ErreurLanceur('orchestrateur : id de session invalide', 500);
    tache.orchestrateur = { sessionId: orchestrateur.sessionId };
  }
  if (session !== undefined) {
    if (orchestrateur !== undefined || typeof session !== 'string' || !UUID_SESSION.test(session)) throw new ErreurLanceur('session : id invalide', 500);
    tache.session = session;
  }
  fs.writeFileSync(chemin, JSON.stringify(tache), { flag: 'wx', mode: 0o600 });
  return chemin;
}

// Lit une tâche puis l'efface : elle ne sert qu'une fois.
function lireTache(chemin) {
  if (typeof chemin !== 'string') throw new ErreurLanceur('tâche : chemin manquant');
  const resolu = path.resolve(chemin);
  if (path.dirname(resolu).toLowerCase() !== DOSSIER_TACHES.toLowerCase() || !NOM_TACHE.test(path.basename(resolu))) {
    throw new ErreurLanceur('tâche : chemin refusé');
  }
  let tache;
  try {
    tache = JSON.parse(fs.readFileSync(resolu, 'utf8'));
  } finally {
    try { fs.unlinkSync(resolu); } catch { /* déjà effacée */ }
  }
  clesAutorisees(tache, ['v', 'profil', 'compte', 'prompt', 'cree', 'reglages'], ['orchestrateur', 'session'], 'tâche');
  if (tache.session !== undefined && (tache.orchestrateur !== undefined || typeof tache.session !== 'string' || !UUID_SESSION.test(tache.session))) {
    throw new ErreurLanceur('tâche : id de session invalide');
  }
  if (tache.v !== 3 || typeof tache.cree !== 'number' || typeof tache.compte !== 'string') throw new ErreurLanceur('tâche : format inconnu');
  if (!tache.reglages || typeof tache.reglages !== 'object' || Array.isArray(tache.reglages)) throw new ErreurLanceur('tâche : réglages invalides');
  clesAutorisees(tache.reglages, [], CLES_REGLAGES, 'tâche, réglages');
  if (tache.orchestrateur !== undefined) {
    clesExactes(tache.orchestrateur, ['sessionId'], 'tâche, orchestrateur');
    if (typeof tache.orchestrateur.sessionId !== 'string' || !UUID_SESSION.test(tache.orchestrateur.sessionId)) throw new ErreurLanceur('tâche : id de session invalide');
    if (tache.profil !== depotOrchestrateur() || tache.reglages.worktree === true) throw new ErreurLanceur('tâche : orchestrateur hors de son dépôt');
  }
  if (Math.abs(Date.now() - tache.cree) > TACHE_DUREE_MAX_MS) throw new ErreurLanceur('tâche périmée (plus de 2 minutes)');
  return tache;
}

// ---------------------------------------------------------------------------
// Pont presse-papiers avec l'orchestrateur Web (Gemini Web par défaut) : contexte propre à copier, lot à réimporter.
// Rien ne part sur le réseau : le navigateur copie le texte, l'utilisateur le colle lui-même dans Gemini.

const LOT_MAX = 50;
const DOCS_MAX = 2 * 1024 * 1024;
const IMPORT_MAX = 200 * 1024;
const ETAT_MAX = 8000;
const LIGNE_ETAT_MAX = 400;
const ESSAIS_CROCHETS_MAX = 200;
const PROFONDEUR_MAX = 16;

// Une ligne (ou un titre de section) qui touche à l'un de ces sujets ne part pas dans le contexte.
// Le texte est comparé sans accents et en minuscules.
const SUJETS_MASQUES = [
  /audit/, /\bp[0-3]\b/, /\bp[0-3]-\d/, /jeton/, /token/, /\bcle(s|f|fs)?\b/, /\bkeys?\b/, /\.env\b/,
  /secret/, /mot de passe/, /passw/, /passphrase/, /transcri/, /credential/, /identifiants?\b/,
  /\bbearer\b/, /\bssh\b/, /hmac/, /sha-?256/, /empreinte/, /\.sig\b/, /signature/, /certificat/,
  /private/, /prive/, /\bapi[_-]?key/,
];
// Garde-fou de plus, sur le texte brut : longues suites hexadécimales ou base64, préfixes de jetons,
// adresses IP privées.
const MOTIFS_SECRETS = [
  /[0-9a-f]{32,}/i,
  /\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{8,}/,
  /\b(10\.\d{1,3}|127\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
];

function sansAccents(texte) {
  return texte.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// Une suite de 32 caractères base64 ou plus qui mêle minuscules, majuscules et chiffres ressemble
// à un jeton ; un long chemin ou un nom de fichier, non.
function ressembleAUnJeton(ligne) {
  return (ligne.match(/[A-Za-z0-9+/_-]{32,}={0,2}/g) || [])
    .some((s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s));
}

function ligneSensible(ligne) {
  const simple = sansAccents(ligne);
  return SUJETS_MASQUES.some((m) => m.test(simple)) || MOTIFS_SECRETS.some((m) => m.test(ligne)) || ressembleAUnJeton(ligne);
}

function cellules(ligne) {
  return ligne.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

// Résumé expurgé de STATE.md : une section dont le titre est sensible part en entier, une ligne sensible
// aussi. Une ligne de tableau masquée garde seulement son nom (première cellule) si celui-ci est propre.
function expurgerEtat(texte) {
  const sortie = [];
  let masquees = 0;
  let niveauMasque = 0;
  let total = 0;
  const lignes = String(texte).replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lignes.length; i++) {
    const ligne = lignes[i];
    const titre = /^(#{1,6})\s/.exec(ligne);
    if (titre) {
      const niveau = titre[1].length;
      if (niveauMasque && niveau > niveauMasque) { masquees++; continue; }
      niveauMasque = 0;
      if (ligneSensible(ligne)) { niveauMasque = niveau; masquees++; continue; }
    } else if (niveauMasque) {
      if (ligne.trim()) masquees++;
      continue;
    }
    if (!ligne.trim()) {
      if (sortie.length && sortie[sortie.length - 1] !== '') sortie.push('');
      continue;
    }
    let propre;
    if (/^\s*\|/.test(ligne)) {
      // Séparateur de tableau et ligne d'en-tête (celle qui précède un séparateur) : inutiles en liste.
      if (/^\s*\|[\s:|-]+\|?\s*$/.test(ligne)) continue;
      if (/^\s*\|[\s:|-]+\|?\s*$/.test(lignes[i + 1] || '')) continue;
      const c = cellules(ligne);
      if (!ligneSensible(ligne)) {
        propre = `- ${c.join(' · ')}`;
      } else {
        masquees++;
        propre = c[0] && !ligneSensible(c[0]) ? `- ${c[0]} · (détails masqués)` : null;
      }
    } else if (ligneSensible(ligne)) {
      masquees++;
      propre = null;
    } else {
      propre = ligne;
    }
    if (!propre) continue;
    if (propre.length > LIGNE_ETAT_MAX) propre = `${propre.slice(0, LIGNE_ETAT_MAX - 1)}…`;
    if (total + propre.length + 1 > ETAT_MAX) {
      sortie.push('(… résumé tronqué)');
      break;
    }
    sortie.push(propre);
    total += propre.length + 1;
  }
  while (sortie.length && sortie[sortie.length - 1] === '') sortie.pop();
  return { texte: sortie.join('\n'), masquees };
}

// Le document de coordination (module « Docs de coordination ») : null si aucun fichier n'est choisi, s'il manque, s'il
// est trop gros ou si ce n'est pas un vrai fichier (un lien est refusé).
function lireEtat(fichier = null) {
  if (typeof fichier !== 'string' || !fichier) return null;
  try {
    const st = fs.lstatSync(fichier);
    if (!st.isFile() || st.size > DOCS_MAX) return null;
    return fs.readFileSync(fichier, 'utf8');
  } catch {
    return null;
  }
}

// Le prompt à coller dans l'orchestrateur Web. Les profils n'y figurent que par id et label : ni dossier, ni modèle.
function construireContexte(profils, etatBrut, comptes = chargerComptes(), { modeles = [...MODELES_STANDARD], langue = 'fr' } = {}) {
  const en = langue === 'en';
  const etat = etatBrut === null || etatBrut === undefined ? null : expurgerEtat(etatBrut);
  const liste = profils.map((p) => `- ${p.id} : ${p.label}`).join('\n');
  const listeComptes = comptes.liste.map((c) => `- ${c.id} : ${c.label}${c.id === comptes.defaut ? (en ? ' (default)' : ' (par défaut)') : ''}`).join('\n');
  const lignes = en ? [
    'You prepare tasks for my local Claude Code launcher (Kaona Orchestrator).',
    'Each task will be reviewed, then launched by hand (one by one, or together with "Launch all"), in the folder of the chosen profile.',
    '',
    'VALID PROFILES (copy the id exactly; no other is accepted):',
    liste,
    '',
    'VALID CLAUDE CODE ACCOUNTS (optional "compte" key; absent = the default account):',
    listeComptes,
    '',
    etat
      ? `COORDINATION DOCUMENT (summary, without audits, secrets or transcripts; ${etat.masquees} line(s) hidden):\n${etat.texte || '(nothing to show)'}`
      : 'COORDINATION DOCUMENT: none.',
    '',
    'ANSWER RULES:',
    '1. Answer with ONE single ```json block holding an array, and nothing else in JSON:',
    '   [{"profil": "<id of a valid profile>", "titre": "<short task title>", "prompt": "<complete task instructions>"}]',
    `2. Required keys "profil" and "prompt". Optional keys: "titre" (short title shown on the terminal, one line, at most ${TITRE_MAX} characters), "compte" (a valid account id), "modele" (${modeles.join(', ')}), "effort" (${EFFORTS_REGLABLES.join(', ')}) and "worktree" (true or false, without quotes; true as soon as two tasks target the same profile). No other key; keep the JSON keys in French exactly as above. At most ${LOT_MAX} entries, at most ${PROMPT_MAX} characters per prompt.`,
    '3. Each prompt is self-contained and starts with "Goal: <one sentence>": goal, files involved, expected tests, when it is done.',
    '4. Never invent a profile, a path, a command-line option or a secret.',
    '',
    'MY REQUEST:',
    '',
  ] : [
    'Tu prépares des chantiers pour mon lanceur local de Claude Code (Kaona Orchestrator).',
    'Chaque chantier sera relu puis lancé à la main (un par un, ou ensemble avec « Tout lancer »), dans le dossier du profil choisi.',
    '',
    'PROFILS VALIDES (recopie l\'id exactement, aucun autre n\'est accepté) :',
    liste,
    '',
    'COMPTES CLAUDE CODE VALIDES (clé "compte" facultative ; absente = le compte par défaut) :',
    listeComptes,
    '',
    etat
      ? `DOCUMENT DE COORDINATION (résumé, sans audits, secrets ni transcriptions ; ${etat.masquees} ligne(s) masquée(s)) :\n${etat.texte || '(rien à montrer)'}`
      : 'DOCUMENT DE COORDINATION : aucun.',
    '',
    'RÈGLES DE RÉPONSE :',
    '1. Réponds avec UN SEUL bloc ```json contenant un tableau, et rien d\'autre en JSON :',
    '   [{"profil": "<id d\'un profil valide>", "titre": "<titre court du chantier>", "prompt": "<consigne complète du chantier>"}]',
    `2. Clés obligatoires "profil" et "prompt". Clés facultatives : "titre" (titre court affiché sur le terminal, une ligne, ${TITRE_MAX} caractères au plus), "compte" (un id de compte valide), "modele" (${modeles.join(', ')}), "effort" (${EFFORTS_REGLABLES.join(', ')}) et "worktree" (true ou false, sans guillemets ; true dès que deux chantiers visent le même profil). Aucune autre clé. ${LOT_MAX} entrées au plus, ${PROMPT_MAX} caractères au plus par prompt.`,
    '3. Chaque prompt est autonome, en français, et commence par « Objectif : <une phrase> » : objectif, fichiers concernés, tests attendus, critère de fin.',
    '4. N\'invente ni profil, ni chemin, ni option de ligne de commande, ni secret.',
    '',
    'MA DEMANDE :',
    '',
  ];
  return { texte: lignes.join('\n'), masquees: etat ? etat.masquees : 0, etatTrouve: Boolean(etat) };
}

// Prompt d'amorçage de l'orchestrateur Web (« Guide Gemini Web » du cockpit) : à coller une fois au début d'une
// conversation fraîche. Gemini y apprend son rôle d'orchestrateur externe (il propose, l'utilisateur relit et clique),
// le format exact du lot (listes fermées tirées de config.json : dépôts, comptes et modèles configurés dans Paramètres),
// le choix du modèle, de l'effort et du worktree, la lecture des bilans enrichis (résumé du journal, branche, PR,
// « CI GitHub : aucune » ou « active ») et les trois seules formes de réponse. Le mot FERMER et les libellés des bilans
// restent en français dans les deux langues : le cockpit les reconnaît tels quels. Aucun chemin, aucun secret ici.
const LANGUES_AMORCAGE = ['fr', 'en'];

function construireAmorcageGemini(profils, comptes = chargerComptes(), langue = 'fr', modelesListe = [...MODELES_STANDARD]) {
  if (!LANGUES_AMORCAGE.includes(langue)) throw new ErreurLanceur(`langue : ${LANGUES_AMORCAGE.join(' ou ')} attendue`);
  if (!Array.isArray(profils) || !profils.length) throw new ErreurLanceur('amorçage : aucun dépôt configuré (ajoute au moins un dépôt dans Paramètres)', 409);
  const en = langue === 'en';
  const liste = profils.map((p) => `- ${p.id} : ${p.label} (${p.modele}/${p.effort}${p.worktree ? ', worktree' : ''})`).join('\n');
  const defaut = en ? 'default' : 'par défaut';
  const listeComptes = comptes.liste.map((c) => `- ${c.id} : ${c.label}${c.id === comptes.defaut ? ` (${defaut})` : ''}`).join('\n');
  const modeles = modelesListe.join(', ');
  const perso = modelesListe.filter((m) => !MODELES_STANDARD.includes(m));
  const exemple = JSON.stringify([{
    profil: profils[0].id,
    titre: en ? 'Fix the login button' : 'Corriger le bouton de connexion',
    modele: 'sonnet',
    effort: 'medium',
    worktree: true,
    prompt: en
      ? 'Goal: fix the login button that stays disabled. Files: public/login.js. Tests: npm test. Done when the tests pass and a PR is open.'
      : 'Objectif : corriger le bouton de connexion qui reste grisé. Fichiers : public/login.js. Tests : npm test. Fini quand les tests passent et qu\'une PR est ouverte.',
  }]);
  const fr = [
    'Tu es l\'orchestrateur externe de mon cockpit « Kaona Orchestrator ». Le cockpit lance et suit plusieurs sessions Claude Code (CLI) sur mon ordinateur, chacune dans son terminal. Tu ne lances rien toi-même : tu proposes, je relis, je clique.',
    '',
    'TON RÔLE',
    '1. Je te décris un objectif et je colle parfois des contextes (état d\'un dépôt, notes, erreurs). Tu le découpes en chantiers indépendants et tu me rends un lot JSON, que j\'importe dans le cockpit (« Importer le lot »).',
    '2. Pendant le travail, je te colle des bilans (« Copier le bilan complet » ou « Copier la question »). Tu me dis quoi répondre à chaque session.',
    '3. Tu protèges mon quota Claude : ce qui se fait en local sans réflexion (copier un fichier, lancer une commande, lire un statut) va dans « Actions locales hors Claude », jamais dans une session.',
    '',
    'RÈGLES DE PRUDENCE (dans chaque lot et chaque réponse)',
    '- Aucun angle mort : ne présume jamais un chemin, un serveur, un canal de déploiement, un nom de branche ou un compte que je ne t\'ai pas donné. S\'il manque une information critique, demande-la, ou propose d\'abord une mini-carte « éclaireur » en lecture seule (effort low, aucune modification) qui la vérifie et me la rapporte.',
    '- Étape 0 : chaque prompt commence par une vérification, avant toute modification : le bon dépôt, la bonne branche, un état Git propre, ce qui est déjà fait. Si quelque chose ne correspond pas, la session s\'arrête et le dit.',
    '- Jamais de fusion ni de push automatiques sur un dépôt public : une branche par chantier et une PR ; la relecture, la fusion et la mise en ligne restent à moi.',
    '- Jamais d\'exposition d\'un service sur le réseau local en HTTP clair : il reste sur 127.0.0.1, ou passe par un canal chiffré et authentifié que je t\'ai indiqué.',
    '- Jamais de secret (clé, mot de passe, identifiant) dans un prompt, un lot ou une réponse.',
    '',
    'FORMAT DU LOT : un seul bloc ```json contenant un tableau, et aucun autre tableau JSON. Exemple :',
    '```json',
    exemple,
    '```',
    `- Clés obligatoires "profil" et "prompt". Clés facultatives (absentes = valeurs du profil) : "titre" (une ligne, ${TITRE_MAX} caractères au plus), "compte", "modele", "effort", "worktree" (true ou false, sans guillemets). Aucune autre clé. ${LOT_MAX} chantiers au plus, ${PROMPT_MAX} caractères au plus par prompt.`,
    '- Chaque prompt est autonome, commence par « Objectif : <une phrase> », puis donne les fichiers concernés, les tests attendus et le critère de fin.',
    '',
    'PROFILS VALIDES (recopie l\'id exactement ; entre parenthèses, ses réglages par défaut) :',
    liste,
    '',
    'COMPTES CLAUDE CODE VALIDES (clé "compte") :',
    listeComptes,
    '',
    `MODÈLES : ${modeles}. EFFORTS : ${EFFORTS_REGLABLES.join(', ')}.`,
    '',
    'CHOISIR MODÈLE, EFFORT ET WORKTREE',
    '- sonnet + low ou medium : tâches mécaniques, petites corrections, documentation.',
    '- haiku + low : tâches très simples et rapides (renommer, reformater, résumer un fichier).',
    '- opus + high : code natif ou compilé, refactor sur plusieurs fichiers, débogage difficile.',
    '- opus + max : audits de sécurité et revues critiques seulement (quota rare).',
    ...(perso.length ? [`- ${perso.join(', ')} : modèle${perso.length > 1 ? 's' : ''} ajouté${perso.length > 1 ? 's' : ''} dans les Paramètres du cockpit ; à proposer seulement quand je le demande.`] : []),
    '- worktree true dès que deux chantiers visent le même profil, ou que le dépôt a des modifications en cours ; false pour un chantier seul sur son dépôt.',
    '- Garde les réglages par défaut du profil quand rien ne justifie d\'en changer.',
    '',
    'LIRE UN BILAN',
    'Les bilans arrivent en français : une section « ## <titre> » par session, avec Statut, Étape (1 Analyse à 5 Terminé), Dernière action, EN ATTENTE (question ou menu), Résumé (le dernier message de Claude, lu dans le journal de la session), Dépôt (branche, worktree, PR), « CI GitHub : aucune » ou « CI GitHub : active », puis les dernières lignes du terminal.',
    '- « CI GitHub : aucune » : ce dépôt n\'a aucune CI. Ne demande jamais `gh pr checks` ni d\'attendre une CI.',
    '- PR ouverte (ou fusionnée), tests passés et rien en attente : le chantier est terminé.',
    '',
    'TES RÉPONSES À UN BILAN : une ligne par session, sous l\'une de ces trois formes seulement.',
    '1. <titre> : <texte exact à taper dans son terminal>   (pour un menu : le chiffre seul, ou « Entrée » pour l\'option surlignée)',
    '2. <titre> : FERMER   (chantier terminé, aucune action bloquante : je ferme la session sans rien y taper)',
    '3. <titre> : FERMER, puis, à la fin de ta réponse, un bloc « Actions locales hors Claude » avec les commandes exactes (PowerShell, bash ou gh) que je lancerai moi-même.',
    'Ensuite, une ligne : les sessions qui demandent mon attention en priorité.',
    '',
    'INTERDIT (gaspillage de quota)',
    '- Relancer une session terminée, ou écrire à une session d\'audit, pour copier un fichier déjà écrit, relire un résultat ou demander un statut : mets plutôt la commande dans « Actions locales hors Claude ».',
    '- Demander `gh pr checks` ou d\'attendre une CI quand le bilan dit « CI GitHub : aucune ».',
    '- Inventer un profil, un compte, un chemin, une option de ligne de commande ou un secret.',
    '- Lancer deux chantiers sur le même dépôt sans worktree.',
    '',
    'Ce texte peut aussi servir d\'instructions à un Skill de Gemini Web (les anciens « Gems ») : il reste alors valable d\'une conversation à l\'autre.',
    '',
    'Pour commencer, réponds seulement « Prêt », puis une ligne qui résume ton rôle. Je t\'enverrai ensuite mon objectif.',
  ];
  const anglais = [
    'You are the external orchestrator of my "Kaona Orchestrator" cockpit. The cockpit launches and monitors several Claude Code (CLI) sessions on my computer, each in its own terminal. You never launch anything yourself: you propose, I review, I click.',
    '',
    'YOUR ROLE',
    '1. I describe a goal and sometimes paste context (repository state, notes, errors). You split it into independent tasks and give me a JSON batch, which I import into the cockpit ("Import batch").',
    '2. While the work runs, I paste summaries ("Copy full summary" or "Copy question"). You tell me what to answer each session.',
    '3. You protect my Claude quota: anything that can be done locally without thinking (copying a file, running a command, reading a status) goes into "Local actions outside Claude", never into a session.',
    '',
    'SAFETY RULES (in every batch and every answer)',
    '- No blind spots: never assume a path, a server, a deployment channel, a branch name or an account I have not given you. If a critical piece of information is missing, ask for it, or first suggest a small read-only "scout" card (effort low, no change) that checks it and reports back.',
    '- Step 0: every prompt starts with a check, before any change: the right repository, the right branch, a clean Git state, what is already done. If something does not match, the session stops and says so.',
    '- Never an automatic merge or push on a public repository: one branch per task and a PR; review, merge and release stay with me.',
    '- Never expose a service on the local network over plain HTTP: it stays on 127.0.0.1, or goes through an encrypted, authenticated channel I have named.',
    '- Never a secret (key, password, credential) in a prompt, a batch or an answer.',
    '',
    'BATCH FORMAT: a single ```json block holding one array, and no other JSON array. Example:',
    '```json',
    exemple,
    '```',
    `- Required keys "profil" and "prompt". Optional keys (absent = the profile's defaults): "titre" (one line, at most ${TITRE_MAX} characters), "compte", "modele", "effort", "worktree" (true or false, without quotes). No other key. At most ${LOT_MAX} tasks, at most ${PROMPT_MAX} characters per prompt.`,
    '- Keep the JSON keys in French exactly as above. Each prompt is self-contained, starts with "Goal: <one sentence>", then lists the files involved, the expected tests and when it is done.',
    '',
    'VALID PROFILES (copy the id exactly; in brackets, its default settings):',
    liste,
    '',
    'VALID CLAUDE CODE ACCOUNTS ("compte" key):',
    listeComptes,
    '',
    `MODELS: ${modeles}. EFFORTS: ${EFFORTS_REGLABLES.join(', ')}.`,
    '',
    'CHOOSING MODEL, EFFORT AND WORKTREE',
    '- sonnet + low or medium: mechanical tasks, small fixes, documentation.',
    '- haiku + low: very simple, quick tasks (renaming, reformatting, summarising a file).',
    '- opus + high: native or compiled code, multi-file refactors, hard debugging.',
    '- opus + max: security audits and critical reviews only (scarce quota).',
    ...(perso.length ? [`- ${perso.join(', ')}: model${perso.length > 1 ? 's' : ''} added in the cockpit Settings; only suggest ${perso.length > 1 ? 'them' : 'it'} when I ask.`] : []),
    '- worktree true as soon as two tasks target the same profile, or the repository has uncommitted changes; false for a single task on its repository.',
    '- Keep the profile defaults when nothing justifies a change.',
    '',
    'READING A SUMMARY',
    'Summaries arrive in French: one "## <titre>" section per session, with Statut (status), Étape (step 1 Analyse to 5 Terminé), Dernière action (last action), EN ATTENTE (waiting: a question or a menu), Résumé (Claude\'s last message, read from the session log), Dépôt (branch, worktree, PR), "CI GitHub : aucune" (no CI) or "CI GitHub : active", then the last terminal lines.',
    '- "CI GitHub : aucune" means this repository has no CI at all. Never ask for `gh pr checks` or to wait for CI.',
    '- PR open (or merged), tests passed and nothing waiting: the task is done.',
    '',
    'YOUR ANSWERS TO A SUMMARY: one line per session, in one of these three forms only.',
    '1. <titre> : <exact text to type in its terminal>   (for a menu: the digit alone, or "Entrée" for the highlighted option)',
    '2. <titre> : FERMER   (task done, nothing blocking: I close the session without typing anything; keep the French word FERMER, the cockpit recognises it)',
    '3. <titre> : FERMER, then, at the end of your answer, a "Local actions outside Claude" block with the exact commands (PowerShell, bash or gh) I will run myself.',
    'Then one line: the sessions that need my attention first.',
    '',
    'FORBIDDEN (quota waste)',
    '- Restarting a finished session, or writing to an audit session, to copy a file it already wrote, re-read a result or ask for a status: put the command in "Local actions outside Claude" instead.',
    '- Asking for `gh pr checks` or to wait for CI when the summary says "CI GitHub : aucune".',
    '- Inventing a profile, an account, a path, a command-line option or a secret.',
    '- Launching two tasks on the same repository without a worktree.',
    '',
    'This text can also serve as the instructions of a Gemini Web Skill (formerly "Gems"): it then stays valid from one conversation to the next.',
    '',
    'To start, reply only "Ready", then one line summing up your role. I will then send you my goal.',
  ];
  return { texte: (en ? anglais : fr).join('\n'), langue };
}

// Trouve la fin du tableau JSON qui commence à `debut` (un « [ »), en tenant compte des chaînes.
function finDuTableau(texte, debut) {
  const pile = [];
  let dansChaine = false;
  for (let i = debut; i < texte.length; i++) {
    const c = texte[i];
    if (dansChaine) {
      if (c === '\\') i++;
      else if (c === '"') dansChaine = false;
      continue;
    }
    if (c === '"') dansChaine = true;
    else if (c === '[' || c === '{') {
      // Un lot a deux niveaux : au-delà, ce n'en est pas un.
      if (pile.push(c) > PROFONDEUR_MAX) return -1;
    }
    else if (c === ']' || c === '}') {
      if (pile.pop() !== (c === ']' ? '[' : '{')) return -1;
      if (pile.length === 0) return i;
    }
  }
  return -1;
}

function ressembleAUnLot(valeur) {
  return Array.isArray(valeur) && valeur.length > 0 &&
    valeur.every((e) => e && typeof e === 'object' && !Array.isArray(e) && 'profil' in e);
}

// Extrait LE tableau [{ "profil", "prompt", "compte"?, "modele"?, "effort"?, "worktree"? }] d'un texte copié (réponse de Gemini, avec ou sans ```json),
// puis le valide contre les profils. Tout ou rien : un seul profil inconnu et le lot entier est refusé.
function extraireLot(texte, profils, comptes = chargerComptes(), modeles = undefined) {
  if (typeof texte !== 'string') throw new ErreurLanceur('texte attendu');
  if (texte.length > IMPORT_MAX) throw new ErreurLanceur(`texte trop long (${texte.length} caractères, ${IMPORT_MAX} au plus)`);
  const source = texte.replace(/^﻿/, '');
  if (!source.trim()) throw new ErreurLanceur('presse-papiers vide');

  const trouves = [];
  // Seuls les « [ » jamais refermés coûtent cher (lecture jusqu'à la fin du texte) : ce sont eux qu'on plafonne.
  // Les crochets ordinaires d'une réponse ([lien], [2 au total]) ne comptent pas.
  let ouverts = 0;
  for (let i = source.indexOf('['); i !== -1 && ouverts < ESSAIS_CROCHETS_MAX; i = source.indexOf('[', i + 1)) {
    const fin = finDuTableau(source, i);
    if (fin === -1) { ouverts++; continue; }
    let valeur;
    try {
      valeur = JSON.parse(source.slice(i, fin + 1));
    } catch {
      continue;
    }
    // Un JSON valide est sauté en entier : un lot ne se cache pas à l'intérieur d'un autre tableau.
    if (ressembleAUnLot(valeur)) {
      const canon = JSON.stringify(valeur);
      if (!trouves.some((t) => t.canon === canon)) trouves.push({ valeur, canon });
    }
    i = fin;
  }
  if (trouves.length === 0) {
    throw new ErreurLanceur('aucun tableau JSON [{"profil": "…", "prompt": "…"}] trouvé dans le texte');
  }
  if (trouves.length > 1) {
    throw new ErreurLanceur(`${trouves.length} tableaux JSON différents trouvés : garde un seul bloc et réessaie`);
  }

  const lot = trouves[0].valeur;
  if (lot.length > LOT_MAX) throw new ErreurLanceur(`lot trop long (${lot.length} entrées, ${LOT_MAX} au plus)`);
  const ids = profils.map((p) => p.id);
  const inconnus = [];
  lot.forEach((e, n) => {
    const ou = `entrée ${n + 1}`;
    clesAutorisees(e, ['profil', 'prompt'], CLES_LOT_FACULTATIVES, ou);
    if (typeof e.profil !== 'string' || typeof e.prompt !== 'string') throw new ErreurLanceur(`${ou} : textes attendus`);
    if (e.compte !== undefined && typeof e.compte !== 'string') throw new ErreurLanceur(`${ou} : compte, texte attendu`);
    if (!ids.includes(e.profil)) inconnus.push(`${ou} « ${e.profil.slice(0, 60)} »`);
  });
  if (inconnus.length) {
    throw new ErreurLanceur(`profil inconnu, lot refusé en entier : ${inconnus.join(', ')}. Profils valides : ${ids.join(', ')}`);
  }
  const idsComptes = comptes.liste.map((c) => c.id);
  const comptesInconnus = lot
    .map((e, n) => (e.compte !== undefined && !idsComptes.includes(e.compte) ? `entrée ${n + 1} « ${e.compte.slice(0, 60)} »` : null))
    .filter(Boolean);
  if (comptesInconnus.length) {
    throw new ErreurLanceur(`compte inconnu, lot refusé en entier : ${comptesInconnus.join(', ')}. Comptes valides : ${idsComptes.join(', ')}`);
  }
  // Réglages facultatifs (modele, effort, worktree) : mêmes listes fermées que sur une carte, revérifiés
  // ensuite à l'aperçu, au lancement et par le relais.
  lot.forEach((e, n) => {
    try {
      validerPrompt(e.prompt);
      appliquerReglages(trouverProfil(profils, e.profil), choisirReglages(e), modeles);
      validerTitre(e.titre);
    } catch (err) {
      throw new ErreurLanceur(`entrée ${n + 1} : ${err.message}`);
    }
  });
  // Sortie identique à l'ancienne pour un lot sans réglages ni titre : seules les clés présentes sont recopiées.
  return lot.map((e) => ({
    profil: e.profil,
    compte: trouverCompte(comptes, e.compte).id,
    prompt: e.prompt,
    ...choisirReglages(e),
    ...(e.titre !== undefined ? { titre: validerTitre(e.titre) } : {}),
  }));
}

// ---------------------------------------------------------------------------
// Lancements en parallèle (« Tout lancer ») et sessions en cours.
// Deux sessions Claude Code dans le même dossier sans worktree se marchent dessus (index git, fichiers) :
// dès qu'un dépôt revient plusieurs fois dans un même départ, ou qu'une session lancée par le cockpit y tourne
// encore, la carte doit avoir Worktree = Oui.

const TOUT_LANCER_MAX = 12;
const NOM_MARQUEUR = /^actif-[0-9a-f]{32}\.json$/;
const CLES_MARQUEUR = ['v', 'pid', 'profil', 'dossier', 'worktree', 'tache', 'depuis'];

// `lancements` : les profils effectifs (réglages appliqués) des cartes à lancer ; `actives` : les sessions en cours
// ({ profil, dossier, worktree }). Tout ou rien : la première collision refuse le départ entier.
function verifierCollisions(lancements, actives = []) {
  const parDossier = new Map();
  for (const p of lancements) {
    const cle = p.dossier.toLowerCase();
    if (!parDossier.has(cle)) parDossier.set(cle, []);
    parDossier.get(cle).push(p);
  }
  const problemes = [];
  for (const groupe of parDossier.values()) {
    if (groupe.length > 1 && groupe.some((p) => !p.worktree)) {
      problemes.push(`${groupe[0].dossier} visé par ${groupe.length} cartes (${groupe.map((p) => p.id).join(', ')}) : Worktree = Oui exigé sur chacune`);
    }
  }
  for (const p of lancements) {
    if (p.worktree) continue;
    const enCours = actives.filter((a) => a.dossier.toLowerCase() === p.dossier.toLowerCase());
    if (enCours.length) {
      problemes.push(`${p.dossier} : ${enCours.length} session${enCours.length > 1 ? 's' : ''} Claude Code déjà en cours (${enCours.map((a) => a.profil).join(', ')}) : Worktree = Oui exigé pour ${p.id}`);
    }
  }
  if (problemes.length) throw new ErreurLanceur(`lancement refusé, même dépôt sans worktree : ${problemes.join(' ; ')}`, 409);
}

function pidVivant(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Écrit par le relais tant que claude.exe tourne : dit au cockpit qu'une session occupe ce dossier.
function ecrireMarqueur({ profil, dossier, worktree, tache }, dossierActifs = DOSSIER_TACHES, pid = process.pid) {
  preparerDossier(dossierActifs);
  const chemin = path.join(dossierActifs, `actif-${crypto.randomBytes(16).toString('hex')}.json`);
  fs.writeFileSync(chemin, JSON.stringify({ v: 1, pid, profil, dossier, worktree, tache, depuis: Date.now() }), { flag: 'wx', mode: 0o600 });
  return chemin;
}

// Sessions en cours : marqueurs bien formés dont le relais vit encore. Un marqueur d'une console fermée
// brutalement (relais mort) est effacé au passage.
function lireMarqueurs(dossierActifs = DOSSIER_TACHES, estVivant = pidVivant) {
  let noms;
  try {
    noms = fs.readdirSync(dossierActifs).filter((n) => NOM_MARQUEUR.test(n));
  } catch {
    return [];
  }
  const actives = [];
  for (const nom of noms) {
    const chemin = path.join(dossierActifs, nom);
    let m;
    try {
      m = JSON.parse(fs.readFileSync(chemin, 'utf8'));
      clesExactes(m, CLES_MARQUEUR, 'marqueur');
    } catch {
      continue;
    }
    if (m.v !== 1 || !Number.isInteger(m.pid) || typeof m.dossier !== 'string' || typeof m.profil !== 'string' || typeof m.worktree !== 'boolean') continue;
    if (!estVivant(m.pid)) {
      try { fs.unlinkSync(chemin); } catch { /* déjà effacé */ }
      continue;
    }
    actives.push({ profil: m.profil, dossier: m.dossier, worktree: m.worktree, tache: String(m.tache), depuis: m.depuis, pid: m.pid });
  }
  return actives;
}

// ---------------------------------------------------------------------------
// Cloisonnement : le cockpit et ses routes d'exécution n'existent que sur un poste Windows ou macOS, en local.
// Refus de démarrer ailleurs : autre système (un serveur Linux, une image), conteneur ou NODE_ENV=production.
function refusModeLocal({ platform = process.platform, env = process.env, existe = fs.existsSync } = {}) {
  if (!PLATEFORMES_COCKPIT.includes(platform)) return `système ${platform} : le cockpit ne tourne que sur un poste Windows ou macOS`;
  if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production') return 'NODE_ENV=production : le cockpit ne tourne jamais en production';
  if (existe('/.dockerenv')) return 'conteneur détecté : le cockpit ne tourne pas dans une image';
  return null;
}

// Adresses acceptées pour l'appelant : la boucle locale IPv4 (le serveur n'écoute que sur 127.0.0.1).
function adresseLocale(adresse) {
  return adresse === '127.0.0.1' || adresse === '::ffff:127.0.0.1';
}

module.exports = {
  ErreurLanceur,
  CLES_LOT_FACULTATIVES,
  TITRE_MAX,
  validerTitre,
  titreDuPrompt,
  titreChantier,
  TOUT_LANCER_MAX,
  verifierCollisions,
  pidVivant,
  ecrireMarqueur,
  lireMarqueurs,
  refusModeLocal,
  PLATEFORMES_COCKPIT,
  adresseLocale,
  commandeOuvrir,
  verifierFormeDossier,
  verifierDossier,
  cheminLocal,
  candidatsClaude,
  TACHE_DUREE_MAX_MS,
  VARIABLE_DONNEES,
  DOSSIER_DONNEES,
  FICHIER_CONFIG,
  CONFIG_VERSION,
  CONFIG_MAX,
  CLES_CONFIG,
  DEPOTS_MAX,
  COMPTES_MAX,
  ID_COMPTE_DEFAUT,
  LANGUES,
  THEMES,
  THEME_DEFAUT,
  ACCENTS,
  ACCENT_DEFAUT,
  validerRaccourcis,
  validerLargeurs,
  COULEURS_THEME,
  URL_ORCHESTRATEUR_DEFAUT,
  MODULES,
  MODULES_DEFAUT,
  MOBILE_DEFAUT,
  validerMobile,
  langueSysteme,
  compteParDefaut,
  configParDefaut,
  validerUrlOrchestrateur,
  validerModules,
  verifierFormeFichierDocs,
  validerModelesPerso,
  validerProfil,
  validerConfig,
  lireConfig,
  modelesDisponibles,
  VARIABLE_CONFIG,
  DOSSIER_CONFIG,
  validerComptes,
  chargerComptes,
  trouverCompte,
  commandeConnexion,
  argModele,
  depotOrchestrateur,
  ORCH_NOM,
  ORCH_OUTILS,
  ARGS_LECTURE_SEULE,
  UUID_SESSION,
  ORCH_DEMANDE_MAX,
  construireArgsOrchestrateur,
  construireContexteClaude,
  dossierClaudeCompte,
  journalSession,
  reponsesDuJournal,
  lotDuJournal,
  dossierConfigCompte,
  fichierClaudeJson,
  projetsAutorises,
  normaliserCheminProjet,
  dossierAutorise,
  lireAutorisations,
  commandeAutorisation,
  autorisationCarte,
  deltaEnv,
  construireEnv,
  envSansCleApi,
  CLE_API_FICHIER,
  VARIABLE_CLE_API,
  VARIABLES_CLE_API,
  VARIABLES_JETON_ABONNEMENT,
  MARQUEUR_CLE_API,
  NOM_DOSSIER_CLES,
  contientCleEnClair,
  dossierClesApi,
  fichierCleApi,
  verifierFichierCleApi,
  lireCleApi,
  assurerDossierConfig,
  clesAutorisees,
  LOT_MAX,
  IMPORT_MAX,
  expurgerEtat,
  lireEtat,
  construireContexte,
  LANGUES_AMORCAGE,
  construireAmorcageGemini,
  MOTIFS_SECRETS,
  ressembleAUnJeton,
  extraireLot,
  RELAIS,
  DOSSIER_TACHES,
  dossierDonneesAppli,
  sidUtilisateur,
  argsAclTaches,
  securiserDossierTaches,
  preparerDossier,
  SID_SYSTEME,
  ICACLS,
  RUNDLL32,
  MODELES_STANDARD,
  MODELE_PERSO,
  MODELES_PERSO_MAX,
  EFFORTS,
  EFFORTS_REGLABLES,
  CLES_REGLAGES,
  CLES_PROFIL,
  choisirReglages,
  appliquerReglages,
  DOSSIER_APPLI,
  trouverNavigateurs,
  argsFenetre,
  FLAGS_INTERDITS,
  PROMPT_MAX,
  validerProfils,
  chargerProfils,
  trouverProfil,
  validerPrompt,
  construireArgs,
  longueurLigne,
  trouverClaude,
  trouverTerminal,
  argsTerminal,
  ARG_INTEGRE,
  argsRelaisIntegre,
  egaliteConstante,
  lireCookie,
  authentifierRequete,
  ADRESSE_LOCALE,
  ecrireTache,
  lireTache,
  clesExactes,
};
