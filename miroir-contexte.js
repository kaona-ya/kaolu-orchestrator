'use strict';
// (Bêta) Miroir de contexte sanitisé : un instantané expurgé des sessions du cockpit et des dépôts configurés, écrit
// dans un dossier local choisi dans « Paramètres », pour qu'un autre outil (un agent, un dossier synchronisé) le lise.
// - Opt-in : rien ne tourne tant que la case Bêta n'est pas cochée ET qu'un dossier valide n'est pas réglé. Aucun
//   dossier par défaut, aucune minuterie créée tant que le miroir est inactif.
// - Réglages dans miroir.json, à côté de config.json (dossier de données de l'application) : config.json garde sa liste
//   de clés, et reste lisible par une version sans le miroir.
// - Sens unique : le cockpit écrit dans ce dossier, il ne le lit jamais (ni lecture de fichier, ni liste, ni
//   surveillance). Ce qui y est posé par d'autres n'entre donc jamais dans le cockpit. La liste des fichiers écrits
//   par le miroir est tenue hors du dossier, dans le dossier de données de l'application (registre) ; le marqueur
//   .kaona-miroir.json est seulement écrit, pour qui ouvre le dossier.
// - Dossier vérifié à l'enregistrement et avant chaque export (chemin réel) : ni racine de disque, ni dossier système,
//   ni lien ou jonction, ni dossier dans un dépôt Git (ou contenant un dépôt configuré).
// - Écriture atomique (fichier temporaire, puis renommage) de ses propres fichiers seulement : un fichier déjà présent
//   que le registre ne connaît pas n'est jamais écrasé, et aucun fichier déjà là n'est supprimé.
// - Contenu plafonné et expurgé : chaque ligne passe par bilan-session.expurger (ce qui ressemble à un secret est
//   masqué, les chemins personnels remplacés ; ce filtre ne garantit pas tout), les dossiers des dépôts deviennent <id>,
//   et une liste noire écarte .env*, clés, fichiers d'identifiants, dossiers privés et binaires. Seuls les dépôts
//   configurés sont lus, par `git` sans shell.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const noyau = require('./noyau');
const bilanSession = require('./bilan-session');
const chantiers = require('./chantiers');
const suivi = require('./suivi');

const PREFS_DEFAUT = Object.freeze({ miroirBetaActif: false, miroirBetaDossier: '', miroirBetaIntervalleSec: 60, miroirBetaPause: false });
const CLES_PREFS = Object.freeze(Object.keys(PREFS_DEFAUT));
const INTERVALLE_MIN = 30;
const INTERVALLE_MAX = 3600;
const CHEMIN_MAX = 500;
const MARQUEUR = '.kaona-miroir.json';
const FICHIER_ETAT_GLOBAL = 'etat-global.md';
// Plafonds : un instantané lisible, jamais un journal brut.
const ETAT_GLOBAL_MAX = 48 * 1024;
const SESSION_MAX = 16 * 1024;
const DIFF_MAX = 64 * 1024;
const LIGNE_MAX = 1000;
const STATUT_LIGNES_MAX = 40;
const DIFF_FICHIERS_MAX = 40;
const SORTIE_LIGNES = 40;
const SORTIE_MAX = 4000;
const EXTRAIT_ETAT_MAX = 6000;
const COMMITS = 5;
const OBJECTIF_MAX = 400;
const REGISTRE_FICHIERS_MAX = 500;
const REGISTRE_DOSSIERS_MAX = 8;
const NOM_PREFS = 'miroir.json';
const NOM_REGISTRE = 'miroir-registre.json';
const PREFS_TAILLE_MAX = 16 * 1024;
const REGISTRE_DEFAUT = path.join(noyau.dossierDonneesAppli(), NOM_REGISTRE);
// Au-delà, une ligne coupée n'est plus examinée en entier pour savoir si elle porte un secret.
const EXAMEN_MAX = 4 * LIGNE_MAX;

// ---------------------------------------------------------------------------
// Liste noire absolue : ces chemins (relatifs à un dépôt) ne sont jamais lus ni cités dans un diff.

const NOMS_INTERDITS = [
  /^\.env/i,
  /\.(key|pem|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^(comptes|accounts|secrets|service[_-]?account)([._-][\w.-]{0,40})?\.(json|ya?ml|toml|ini|txt)$/i,
  /^(\.netrc|\.npmrc|\.pypirc|credentials(\.json)?)$/i,
];
const DOSSIERS_INTERDITS = [/^\.(ssh|git|gnupg|aws|azure|kube|docker)$/i, /^\.?(secrets?|private|confidential)$/i, /^audits?([-_].{0,60})?$/i];
// Fichiers texte cités dans un diff : extensions de code et de texte seulement (tout le reste est tenu pour binaire).
const EXTENSIONS_TEXTE = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'txt', 'css', 'scss', 'html', 'htm', 'vue', 'svelte',
  'rs', 'toml', 'swift', 'kt', 'kts', 'gradle', 'java', 'xml', 'plist', 'yml', 'yaml', 'py', 'sh', 'ps1', 'psm1',
  'cmd', 'bat', 'vbs', 'sql', 'go', 'c', 'h', 'cpp', 'hpp', 'm', 'mm', 'csv', 'ini', 'cfg', 'conf', 'svg',
]);
const NOMS_TEXTE = new Set(['dockerfile', 'makefile', 'license', 'readme', 'codeowners', '.gitignore', '.gitattributes', '.dockerignore', '.editorconfig']);

// Un chemin de dépôt qu'aucun fichier du miroir ne doit citer : liste noire, chemin absolu, remontée (..).
function cheminInterdit(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 400) return true;
  if (/[\u0000-\u001f]/.test(rel) || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return true;
  const parties = rel.split(/[\\/]+/).filter(Boolean);
  if (!parties.length || parties.some((p) => p === '..' || p === '.')) return true;
  const nom = parties[parties.length - 1];
  if (NOMS_INTERDITS.some((m) => m.test(nom))) return true;
  // Chaque segment, le dernier compris : `git status` cite un dossier non suivi tel quel (« ?? secrets/ »).
  return parties.some((d) => DOSSIERS_INTERDITS.some((m) => m.test(d)));
}

// Un fichier dont le diff peut être cité : pas sur la liste noire, et texte selon son nom.
function fichierTexteAutorise(rel) {
  if (cheminInterdit(rel)) return false;
  const nom = rel.split(/[\\/]+/).pop().toLowerCase();
  if (NOMS_TEXTE.has(nom)) return true;
  const point = nom.lastIndexOf('.');
  return point > 0 && EXTENSIONS_TEXTE.has(nom.slice(point + 1));
}

// ---------------------------------------------------------------------------
// Validation du dossier cible (sens unique : rien n'y est lu, seuls son chemin réel et ses parents sont examinés).

function erreur(texte, statut = 400) {
  return new noyau.ErreurLanceur(`miroir : ${texte}`, statut);
}

const cheminsDe = (plateforme) => (plateforme === 'win32' ? path.win32 : path.posix);
const pourComparer = (plateforme, c) => (plateforme === 'win32' ? c.toLowerCase() : c);

// `enfant` est `parent` ou en dessous (séparateur exigé : /x/ab n'est pas sous /x/a).
function sousOuEgal(enfant, parent, plateforme) {
  const p = cheminsDe(plateforme);
  const e = pourComparer(plateforme, p.resolve(enfant));
  const r = pourComparer(plateforme, p.resolve(parent));
  if (e === r) return true;
  return e.startsWith(r.endsWith(p.sep) ? r : r + p.sep);
}

// Dossiers système et dossiers de l'application : le miroir n'écrit ni dedans, ni dessous. `exacts` : refusés eux-mêmes
// seulement (le dossier de l'utilisateur, la racine des comptes), leurs sous-dossiers restent permis.
function dossiersSystemeParDefaut({ plateforme = process.platform, env = process.env, maison = os.homedir() } = {}) {
  const p = cheminsDe(plateforme);
  const dedans = [];
  const exacts = [maison];
  if (plateforme === 'win32') {
    for (const v of ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'APPDATA', 'LOCALAPPDATA']) {
      if (env[v]) dedans.push(env[v]);
    }
    const disque = env.SystemDrive || 'C:';
    dedans.push(`${disque}\\Windows`, `${disque}\\Program Files`, `${disque}\\Program Files (x86)`, `${disque}\\ProgramData`);
    exacts.push(`${disque}\\Users`);
    dedans.push(p.join(maison, 'AppData'));
  } else {
    dedans.push('/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private', '/var', '/tmp', '/dev', '/opt', '/cores');
    dedans.push(p.join(maison, 'Library'));
    exacts.push('/Users', '/Volumes', '/home');
  }
  // Le cockpit, ses données et les configurations de Claude Code et de SSH.
  dedans.push(__dirname, noyau.dossierDonneesAppli({ plateforme, env, maison }), p.join(maison, '.ssh'), p.join(maison, '.claude'));
  return { dedans, exacts };
}

// Renvoie le chemin réel du dossier, ou lève une erreur qui dit pourquoi il est refusé.
// `profils` : les dépôts configurés (dossiers locaux). Les autres options servent aux tests.
function validerDossierMiroir(brut, {
  profils = [],
  plateforme = process.platform,
  env = process.env,
  maison = os.homedir(),
  realpath = fs.realpathSync.native,
  lstat = fs.lstatSync,
  stat = fs.statSync,
  dossiersSysteme = undefined,
} = {}) {
  const p = cheminsDe(plateforme);
  if (typeof brut !== 'string') throw erreur('dossier : texte attendu');
  const texte = brut.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!texte) throw erreur('aucun dossier choisi');
  if (texte.length > CHEMIN_MAX) throw erreur(`dossier : ${CHEMIN_MAX} caractères au plus`);
  if (/[\u0000-\u001f\u007f%"<>|*?]/.test(texte)) throw erreur('dossier : caractère interdit');
  if (plateforme === 'win32') {
    if (/^[\\/]{2}/.test(texte)) throw erreur('dossier réseau ou de périphérique refusé (\\\\…)');
    if (!/^[A-Za-z]:[\\/]/.test(texte) || texte.indexOf(':', 2) !== -1) throw erreur('dossier : chemin absolu attendu (lettre de lecteur)');
  } else if (texte.includes('\\') || !texte.startsWith('/')) {
    throw erreur('dossier : chemin absolu attendu');
  }
  if (texte.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) throw erreur('dossier : chemin non normalisé (. ou ..)');
  const net = p.normalize(texte);
  const sansFin = p.parse(net).root === net ? net : net.replace(/[\\/]+$/, '');
  if (p.parse(sansFin).root === sansFin) throw erreur('racine d\'un disque refusée : choisis un sous-dossier');
  let reel;
  try {
    reel = realpath(sansFin);
  } catch {
    throw erreur(`dossier introuvable (${sansFin})`);
  }
  // Un lien, une jonction ou un lecteur substitué qui mène ailleurs : refusé (le chemin écrit est celui qui sert).
  if (pourComparer(plateforme, reel.replace(/[\\/]+$/, '')) !== pourComparer(plateforme, sansFin)) {
    throw erreur(`le dossier mène ailleurs (lien, jonction ou raccourci) : ${reel}`);
  }
  let st;
  try {
    st = stat(reel);
  } catch {
    throw erreur('dossier illisible');
  }
  if (!st.isDirectory()) throw erreur('ce n\'est pas un dossier');
  const systeme = dossiersSysteme || dossiersSystemeParDefaut({ plateforme, env, maison });
  for (const d of systeme.dedans) {
    if (d && sousOuEgal(reel, d, plateforme)) throw erreur('dossier système ou de l\'application refusé');
  }
  for (const d of systeme.exacts) {
    if (d && pourComparer(plateforme, p.resolve(d)) === pourComparer(plateforme, reel)) throw erreur('dossier système ou de l\'application refusé');
  }
  // Les configurations de Claude Code du dossier personnel (.claude, .claude-<compte>) : ni elles, ni dessous.
  let maisonReelle = maison;
  try {
    maisonReelle = realpath(maison);
  } catch { /* dossier personnel introuvable : son chemin tel quel */ }
  for (const m of [maison, maisonReelle]) {
    if (!sousOuEgal(reel, m, plateforme)) continue;
    const tete = p.relative(p.resolve(m), reel).split(p.sep)[0];
    if (/^\.claude/i.test(tete)) throw erreur('dossier système ou de l\'application refusé');
  }
  // Sous /Volumes (Mac), le premier niveau est la racine d'un disque.
  if (plateforme === 'darwin' && /^\/Volumes\/[^/]+$/.test(reel)) throw erreur('racine d\'un disque refusée : choisis un sous-dossier');
  // Ni dans un dépôt Git (lui-même ou un parent contient .git), ni dans un dépôt configuré, ni au-dessus de l'un d'eux.
  let d = reel;
  for (let i = 0; i < 64; i++) {
    let present = false;
    try {
      lstat(p.join(d, '.git'));
      present = true;
    } catch { /* absent */ }
    if (present) throw erreur(d === reel ? 'ce dossier est un dépôt Git (.git) : refusé' : 'ce dossier est dans un dépôt Git : refusé');
    const parent = p.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  for (const pr of profils) {
    if (!pr || typeof pr.dossier !== 'string') continue;
    if (sousOuEgal(reel, pr.dossier, plateforme)) throw erreur(`dossier dans le dépôt configuré ${pr.id} : refusé`);
    if (sousOuEgal(pr.dossier, reel, plateforme)) throw erreur(`dossier qui contient le dépôt configuré ${pr.id} : refusé`);
  }
  return reel.replace(/[\\/]+$/, '') || reel;
}

// Forme des préférences du miroir (sans toucher au disque) : clés de la liste fermée, types et bornes.
function validerPrefsMiroir(d, statut = 400) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw erreur('réglages : objet attendu', statut);
  if (d.miroirBetaActif !== undefined && typeof d.miroirBetaActif !== 'boolean') throw erreur('miroirBetaActif : true ou false', statut);
  if (d.miroirBetaPause !== undefined && typeof d.miroirBetaPause !== 'boolean') throw erreur('miroirBetaPause : true ou false', statut);
  if (d.miroirBetaDossier !== undefined) {
    if (typeof d.miroirBetaDossier !== 'string' || d.miroirBetaDossier.length > CHEMIN_MAX) throw erreur(`miroirBetaDossier : texte de ${CHEMIN_MAX} caractères au plus`, statut);
    if (/[\u0000-\u001f\u007f]/.test(d.miroirBetaDossier)) throw erreur('miroirBetaDossier : caractère interdit', statut);
  }
  if (d.miroirBetaIntervalleSec !== undefined) {
    const n = d.miroirBetaIntervalleSec;
    if (!Number.isInteger(n) || n < INTERVALLE_MIN || n > INTERVALLE_MAX) throw erreur(`miroirBetaIntervalleSec : entier de ${INTERVALLE_MIN} à ${INTERVALLE_MAX}`, statut);
  }
  return d;
}

// ---------------------------------------------------------------------------
// Expurgation du contenu.

// Les dossiers des dépôts, sous toutes leurs formes (\, \\, /, Git Bash /e/…), deviennent <id>.
function masqueDepots(profils) {
  const motifs = [];
  for (const pr of profils || []) {
    if (!pr || typeof pr.dossier !== 'string' || !pr.dossier) continue;
    const parties = pr.dossier.split(/[\\/]+/).filter(Boolean);
    if (!parties.length) continue;
    const echap = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let tete = '';
    if (/^[A-Za-z]:$/.test(parties[0])) {
      const l = parties.shift()[0];
      tete = `(?:${echap(l)}:|/${echap(l)}|/mnt/${echap(l)})`;
    }
    const corps = parties.map(echap).join('(?:\\\\{1,2}|/)');
    motifs.push({ re: new RegExp(`${tete}(?:\\\\{1,2}|/)${corps}(?![\\w.-])`, 'gi'), id: pr.id });
  }
  // Les plus longs d'abord : un dépôt dont le nom en prolonge un autre est remplacé en entier.
  motifs.sort((a, b) => b.re.source.length - a.re.source.length);
  return (texte) => motifs.reduce((t, m) => t.replace(m.re, `<${m.id}>`), texte);
}

// Une ligne trop longue est coupée ; si elle porte un secret avant la coupe ou autour d'elle, elle est masquée en entier
// (la coupe pourrait sinon laisser le début d'un secret que les motifs ne reconnaîtraient plus).
function couperLigne(l) {
  if (l.length <= LIGNE_MAX) return l;
  return bilanSession.ligneSecrete(l.slice(0, EXAMEN_MAX)) ? bilanSession.MASQUE : `${l.slice(0, LIGNE_MAX - 1)}…`;
}

// Une ligne : coupée, chemins des dépôts remplacés, puis expurgée (secrets, chemins personnels).
function nettoyerTexte(texte, max, depots) {
  const lignes = String(texte || '').replace(/\r\n?/g, '\n').split('\n')
    .map(couperLigne)
    .map((l) => (depots ? depots(l) : l));
  return bilanSession.expurger(lignes.join('\n'), max);
}

// Un diff texte : chaque ligne de contenu est testée sans son préfixe (+, -, espace), puis remise avec lui. Un bloc de
// clé privée est masqué en entier, de BEGIN à END (l'état est tenu ici : expurger ne voit qu'une ligne à la fois).
function expurgerDiff(texte, autorises, depots) {
  const sortie = [];
  let garde = false;
  let dansCle = false;
  for (const brute of String(texte || '').replace(/\r\n?/g, '\n').split('\n')) {
    const coupee = couperLigne(brute);
    // Masquée à la coupe : le préfixe du diff (+, -, espace) est gardé.
    const ligne = coupee === bilanSession.MASQUE && /^[+\- ]/.test(brute) ? brute[0] + coupee : coupee;
    const tete = /^diff --git a\/(.+) b\/(.+)$/.exec(ligne);
    if (tete) {
      // Défense en profondeur : seuls les fichiers demandés (liste noire déjà appliquée) passent.
      garde = autorises.has(tete[1]) && autorises.has(tete[2]) && fichierTexteAutorise(tete[1]);
      dansCle = false;
      if (garde) sortie.push(ligne);
      continue;
    }
    if (!garde) continue;
    if (/^Binary files /.test(ligne) || /^GIT binary patch/.test(ligne)) { sortie.push('(binaire : écarté)'); garde = false; continue; }
    const m = /^([+\- ])(.*)$/.exec(ligne);
    if (m && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(m[2])) dansCle = true;
    if (m && dansCle) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(m[2])) dansCle = false;
      sortie.push(`${m[1]}${bilanSession.MASQUE}`);
      continue;
    }
    if (m && !/^(\+\+\+|---) /.test(ligne)) {
      const propre = bilanSession.expurger(depots ? depots(m[2]) : m[2], LIGNE_MAX + 50);
      sortie.push(`${m[1]}${propre}`);
    } else {
      sortie.push(bilanSession.expurger(depots ? depots(ligne) : ligne, LIGNE_MAX + 50));
    }
  }
  return sortie.join('\n');
}

function plafonner(texte, max, note = '\n(… coupé : plafond du miroir)\n') {
  if (Buffer.byteLength(texte, 'utf8') <= max) return texte;
  let t = texte.slice(0, max);
  while (Buffer.byteLength(t, 'utf8') > max - note.length - 4) t = t.slice(0, Math.floor(t.length * 0.9));
  return `${t.replace(/\n[^\n]*$/, '')}${note}`;
}

// La phrase « Objectif : … » du prompt (en entier, 400 caractères au plus), sinon null.
function objectifDuPrompt(prompt) {
  const m = /(?:^|\n)[\s>*_#-]*(?:\*\*)?objectifs?(?:\*\*)?\s*:\s*(?:\*\*)?([^\n]+)/i.exec(String(prompt || ''));
  if (!m) return null;
  const t = m[1].replace(/[*`]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > OBJECTIF_MAX ? `${t.slice(0, OBJECTIF_MAX - 1).trimEnd()}…` : t;
}

// ---------------------------------------------------------------------------
// Lecture des dépôts (dépôts configurés seulement, `git` sans shell ni réseau).

// `git status --porcelain=v1 -z` : [{ xy, chemin }] (un renommage garde le nouveau nom).
function lireStatutCourt(sortie) {
  const r = [];
  const morceaux = String(sortie || '').split('\0');
  for (let i = 0; i < morceaux.length; i++) {
    const m = morceaux[i];
    if (m.length < 4) continue;
    const xy = m.slice(0, 2);
    r.push({ xy, chemin: m.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return r;
}

// Les lignes « XY chemin » propres à citer, la liste noire remplacée par un compte.
function lignesStatut(entrees) {
  const lignes = [];
  let masques = 0;
  for (const e of entrees) {
    if (cheminInterdit(e.chemin)) { masques++; continue; }
    if (lignes.length < STATUT_LIGNES_MAX) lignes.push(`${e.xy} ${e.chemin}`);
  }
  const reste = entrees.length - masques - lignes.length;
  if (reste > 0) lignes.push(`(… ${reste} autre${reste > 1 ? 's' : ''})`);
  if (masques) lignes.push(`(${masques} fichier${masques > 1 ? 's' : ''} sur la liste noire, non cité${masques > 1 ? 's' : ''})`);
  return lignes;
}

// ---------------------------------------------------------------------------
// Les réglages (miroir.json). Absent ou hors règle : les défauts, donc miroir inactif.

function creerPreferencesMiroir({ fichier, fsx = fs }) {
  // { prefs, erreur } : `erreur` dit pourquoi le fichier présent est refusé.
  function charger() {
    let brut;
    try {
      const st = fsx.lstatSync(fichier);
      if (!st.isFile() || st.size > PREFS_TAILLE_MAX) return { prefs: {}, erreur: `${NOM_PREFS} : fichier refusé` };
      brut = fsx.readFileSync(fichier, 'utf8');
    } catch (e) {
      return e && e.code === 'ENOENT' ? { prefs: {}, erreur: null } : { prefs: {}, erreur: `${NOM_PREFS} illisible` };
    }
    try {
      const d = JSON.parse(brut.replace(/^\ufeff/, ''));
      validerPrefsMiroir(d);
      noyau.clesAutorisees(d, [], CLES_PREFS, NOM_PREFS);
      return { prefs: d, erreur: null };
    } catch {
      return { prefs: {}, erreur: `${NOM_PREFS} hors règle` };
    }
  }

  const lire = () => ({ ...PREFS_DEFAUT, ...charger().prefs });

  return {
    lire,
    // { miroirBetaActif?, miroirBetaDossier?, miroirBetaIntervalleSec?, miroirBetaPause? } (au moins une clé). Le dossier
    // arrive déjà vérifié sur le disque par le serveur. Un fichier hors règle n'est jamais remplacé par un clic.
    changer(donnees) {
      if (!donnees || typeof donnees !== 'object' || Array.isArray(donnees) || !Object.keys(donnees).length) throw erreur('réglages : objet non vide attendu');
      noyau.clesAutorisees(donnees, [], CLES_PREFS, 'requête');
      validerPrefsMiroir(donnees);
      const { prefs, erreur: raison } = charger();
      if (raison) throw erreur(`${raison} : rien n'est enregistré (corrige le fichier ou supprime-le)`, 409);
      noyau.preparerDossier(path.dirname(fichier));
      const temp = `${fichier}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        fsx.writeFileSync(temp, `${JSON.stringify({ ...prefs, ...donnees }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        fsx.renameSync(temp, fichier);
      } catch (e) {
        try { fsx.unlinkSync(temp); } catch { /* déjà parti */ }
        throw erreur(`écriture de ${NOM_PREFS} impossible (${e.code || e.message})`, 500);
      }
      return lire();
    },
  };
}

// ---------------------------------------------------------------------------
// Le miroir.

function creerMiroir({
  lirePrefs = () => ({ ...PREFS_DEFAUT }),
  chargerProfils = () => noyau.chargerProfils(),
  sessions = () => [],
  tampon = () => '',
  sessionsActives = () => [],
  objectifDe = () => null,
  lireEtat = () => null,
  executerGit = chantiers.git,
  fichierRegistre = REGISTRE_DEFAUT,
  fsx = fs,
  horloge = Date.now,
  journal = () => {},
  optionsValidation = {},
  premierDelaiMs = 2000,
  // Reçus de sessions gardés au registre (les plus récents) ; les fichiers fixes (marqueur, état global, diffs) y restent
  // toujours. Plus petit dans les tests.
  recusMax = REGISTRE_FICHIERS_MAX,
} = {}) {
  let minuterie = null;
  let enCours = null;
  let dernier = null;
  let arrete = false;

  function prefs() {
    const p = { ...PREFS_DEFAUT, ...(lirePrefs() || {}) };
    try {
      validerPrefsMiroir(p);
    } catch {
      return { ...PREFS_DEFAUT };
    }
    return p;
  }

  // { pret, dossier (réel), raison } : prêt seulement si la case est cochée ET le dossier valide.
  function verifier(p = prefs()) {
    if (!p.miroirBetaActif) return { pret: false, dossier: null, raison: 'miroir désactivé' };
    if (!p.miroirBetaDossier) return { pret: false, dossier: null, raison: 'aucun dossier choisi' };
    try {
      const profils = chargerProfils();
      return { pret: true, dossier: validerDossierMiroir(p.miroirBetaDossier, { profils, ...optionsValidation }), raison: null };
    } catch (e) {
      return { pret: false, dossier: null, raison: e.message };
    }
  }

  // --- Registre (hors du dossier miroir) : les fichiers que le miroir a écrits, par dossier.
  const cleDossier = (d) => (process.platform === 'win32' ? d.toLowerCase() : d);

  function lireRegistre() {
    try {
      const r = JSON.parse(fsx.readFileSync(fichierRegistre, 'utf8'));
      if (r && r.v === 1 && r.dossiers && typeof r.dossiers === 'object' && !Array.isArray(r.dossiers)) return r;
    } catch { /* absent ou illisible : vide */ }
    return { v: 1, dossiers: {} };
  }

  function ecrireRegistre(r) {
    const cles = Object.keys(r.dossiers);
    // Les dossiers les plus anciens partent au-delà du plafond.
    cles.sort((a, b) => (r.dossiers[a].maj || 0) - (r.dossiers[b].maj || 0));
    while (cles.length > REGISTRE_DOSSIERS_MAX) delete r.dossiers[cles.shift()];
    noyau.preparerDossier(path.dirname(fichierRegistre));
    const temp = `${fichierRegistre}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fsx.writeFileSync(temp, JSON.stringify(r), { flag: 'wx', mode: 0o600 });
      fsx.renameSync(temp, fichierRegistre);
    } catch (e) {
      try { fsx.unlinkSync(temp); } catch { /* déjà parti */ }
      throw e;
    }
  }

  // --- Écriture : jamais de lecture du dossier, seulement lstat sur les chemins à écrire.
  function infoChemin(chemin) {
    try {
      return fsx.lstatSync(chemin);
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
  }

  // Le sous-dossier `nom` du miroir : créé s'il manque ; un lien, une jonction ou un fichier à sa place : refusé.
  function sousDossier(cible, nom) {
    const chemin = path.join(cible, nom);
    const st = infoChemin(chemin);
    if (!st) {
      fsx.mkdirSync(chemin);
      return chemin;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw erreur(`${nom} : pas un vrai dossier (lien ou fichier) : rien n'y est écrit`, 409);
    return chemin;
  }

  // Écrit `rel` dans `cible` (temporaire puis renommage), sauf si un fichier inconnu du registre est déjà là.
  function ecrireAtomique(cible, rel, contenu, connus) {
    const parties = rel.split('/');
    const dossier = parties.length > 1 ? sousDossier(cible, parties[0]) : cible;
    const chemin = path.join(dossier, parties[parties.length - 1]);
    const st = infoChemin(chemin);
    if (st && (st.isSymbolicLink() || !st.isFile())) return { rel, ecrit: false, raison: 'pas un fichier ordinaire' };
    if (st && !connus.has(rel)) return { rel, ecrit: false, raison: 'fichier tiers déjà présent : jamais écrasé' };
    const temp = `${chemin}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fsx.writeFileSync(temp, contenu, { flag: 'wx', mode: 0o600 });
      fsx.renameSync(temp, chemin);
    } catch (e) {
      try { fsx.unlinkSync(temp); } catch { /* déjà parti */ }
      return { rel, ecrit: false, raison: `écriture impossible (${e.code || e.message})` };
    }
    return { rel, ecrit: true };
  }

  // --- Contenu.
  async function etatDepot(profil, actifs) {
    const base = { id: profil.id, label: profil.label, branche: bilanSession.brancheGit(profil.dossier), git: true };
    if (!infoDepot(profil.dossier)) return { ...base, git: false, entrees: [], commits: [] };
    const [statut, log] = await Promise.all([
      executerGit(profil.dossier, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
      executerGit(profil.dossier, ['log', `-${COMMITS}`, '--no-color', '--format=%h %cs %s']),
    ]);
    const entrees = statut === null ? [] : lireStatutCourt(statut);
    const commits = log === null ? [] : log.split('\n').filter(Boolean).slice(0, COMMITS);
    const sessionLa = actifs.some((s) => s && (s.profil === profil.id || (typeof s.dossier === 'string' && sousOuEgal(s.dossier, profil.dossier, process.platform))));
    return { ...base, erreur: statut === null ? 'git status a échoué' : null, entrees, commits, externe: entrees.length > 0 && !sessionLa, sessionLa };
  }

  function infoDepot(dossier) {
    try {
      fs.lstatSync(path.join(dossier, '.git'));
      return true;
    } catch {
      return false;
    }
  }

  async function diffDepot(profil, depots) {
    const num = await executerGit(profil.dossier, ['diff', '--numstat', '-z', '--no-renames', '--no-color', '--no-ext-diff', 'HEAD']);
    if (num === null) return null;
    const autorises = [];
    let ecartes = 0;
    for (const m of num.split('\0')) {
      const r = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(m);
      if (!r) continue;
      const binaire = r[1] === '-' || r[2] === '-';
      if (binaire || !fichierTexteAutorise(r[3]) || autorises.length >= DIFF_FICHIERS_MAX) { ecartes++; continue; }
      autorises.push(r[3]);
    }
    if (!autorises.length && !ecartes) return null;
    const entete = [`# Diff de <${profil.id}> (HEAD -> copie de travail), ${new Date(horloge()).toISOString()}`,
      `# ${autorises.length} fichier${autorises.length > 1 ? 's' : ''} texte cité${autorises.length > 1 ? 's' : ''}${ecartes ? `, ${ecartes} écarté${ecartes > 1 ? 's' : ''} (liste noire, binaire ou plafond)` : ''}`, ''];
    if (!autorises.length) return entete.join('\n');
    const texte = await executerGit(profil.dossier, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--',
      ...autorises.map((f) => `:(literal)${f}`)]);
    if (texte === null) return `${entete.join('\n')}(diff trop gros ou illisible)\n`;
    return plafonner(`${entete.join('\n')}${expurgerDiff(texte, new Set(autorises), depots)}\n`, DIFF_MAX);
  }

  function groupe(v) {
    const type = v.attente && v.attente.type;
    if (v.fin === null && (type === 'question' || type === 'choix')) return 'attente';
    if (v.fin !== null || type === 'fini') return 'terminee';
    return 'active';
  }

  const ligneSession = (v, depots) => {
    const d = v.depot || {};
    const bouts = [`statut ${v.statut}`, `profil ${v.profil}`, `${v.modele}/${v.effort}`];
    if (v.etapeNom) bouts.push(`étape ${v.etapeNom}`);
    if (d.branche) bouts.push(`branche ${d.branche}`);
    if (d.pr) bouts.push(`PR #${d.pr}`);
    return nettoyerTexte(`- ${v.titre || v.label || v.profil} (${v.id}) : ${bouts.join(' · ')}`, LIGNE_MAX, depots);
  };

  async function fichiersModifiesSession(v, profils) {
    const profil = profils.find((p) => p.id === v.profil);
    if (!profil) return [];
    let travail = profil.dossier;
    if (v.worktreeNom && /^[\w.-]{1,120}$/.test(v.worktreeNom)) {
      const wt = path.join(profil.dossier, '.claude', 'worktrees', v.worktreeNom);
      if (sousOuEgal(wt, profil.dossier, process.platform) && infoDepot(wt)) travail = wt;
    }
    const s = await executerGit(travail, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
    return s === null ? ['(git status a échoué)'] : lignesStatut(lireStatutCourt(s));
  }

  async function recuSession(v, profils, depots) {
    const sortieBrute = (() => {
      try { return suivi.nettoyer(String(tampon(v.id) || '').slice(-256 * 1024)); } catch { return ''; }
    })();
    const fin = sortieBrute.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-SORTIE_LIGNES).join('\n');
    const modifies = await fichiersModifiesSession(v, profils);
    const a = v.attente || null;
    let blocage = '(aucun)';
    if (v.fin !== null && v.code !== 0 && v.code !== null) blocage = `fin en erreur (code ${v.code})`;
    else if (a && (a.type === 'question' || a.type === 'choix')) blocage = `attend une réponse : ${a.texte || ''}`;
    const statut = groupe(v) === 'attente' ? 'en attente de réponse' : groupe(v) === 'terminee' ? 'terminée' : 'active';
    const lignes = [
      `# Session ${v.titre || v.label || v.profil}`,
      '',
      `- Id : ${v.id}`,
      `- Profil : ${v.profil} · ${v.modele}/${v.effort}${v.worktree ? ' · worktree' : ''} · compte ${v.compte}`,
      `- Statut : ${statut} (${v.statut}${v.code !== null && v.code !== undefined ? `, code ${v.code}` : ''})`,
      `- Étape : ${v.etapeNom || '?'}`,
      `- Début : ${v.debut ? new Date(v.debut).toISOString() : '?'}${v.fin ? ` · fin : ${new Date(v.fin).toISOString()}` : ''}`,
    ];
    if (v.depot) lignes.push(`- Dépôt : branche ${v.depot.branche || '?'}${v.depot.worktree ? ` · worktree ${v.depot.worktree}` : ''}${v.depot.pr ? ` · PR #${v.depot.pr}` : ''}`);
    lignes.push('', '## Objectif', '', objectifDe(v.id) || '(non noté)', '', '## Fichiers modifiés', '', '```', ...(modifies.length ? modifies : ['(aucun)']), '```',
      '', '## Dernier blocage ou erreur', '', blocage, '');
    const resume = (v.resume && v.resume.texte) || v.bilan;
    if (resume) lignes.push('## Résumé', '', resume, '');
    lignes.push('## Fin de sortie (filtrée)', '', '```', nettoyerTexte(fin, SORTIE_MAX, depots) || '(rien)', '```', '');
    return plafonner(nettoyerTexte(lignes.join('\n'), SESSION_MAX * 2, depots), SESSION_MAX);
  }

  async function construire() {
    const profils = chargerProfils();
    const depots = masqueDepots(profils);
    const vues = sessions().filter((v) => v && typeof v.id === 'string' && /^[0-9a-f]{16}$/.test(v.id));
    let actifs = [];
    try { actifs = sessionsActives() || []; } catch { actifs = []; }
    const fichiers = new Map();
    const groupes = { attente: [], active: [], terminee: [] };
    for (const v of vues) groupes[groupe(v)].push(v);

    const etats = [];
    for (const p of profils) etats.push(await etatDepot(p, actifs));
    const maintenant = new Date(horloge()).toISOString();
    const md = [
      '# État global (miroir du cockpit, Bêta)',
      '',
      `Instantané du ${maintenant}. Écrit par le cockpit, jamais relu par lui. Contenu expurgé (secrets masqués, chemins remplacés).`,
      '',
      `## Sessions en attente de réponse (${groupes.attente.length})`, '',
      ...(groupes.attente.length ? groupes.attente.map((v) => ligneSession(v, depots)) : ['(aucune)']), '',
      `## Sessions actives (${groupes.active.length})`, '',
      ...(groupes.active.length ? groupes.active.map((v) => ligneSession(v, depots)) : ['(aucune)']), '',
      `## Sessions terminées (${groupes.terminee.length})`, '',
      ...(groupes.terminee.length ? groupes.terminee.map((v) => ligneSession(v, depots)) : ['(aucune)']), '',
      '## Dépôts des profils', '',
    ];
    const externes = etats.filter((e) => e.externe).map((e) => e.id);
    md.push(externes.length
      ? `Modifications hors session du cockpit (autre agent ou édition à la main) : ${externes.join(', ')}.`
      : 'Aucune modification hors session du cockpit.', '');
    for (const e of etats) {
      md.push(`### ${e.label} (${e.id})`, '');
      if (!e.git) { md.push('- Pas de dépôt Git.', ''); continue; }
      md.push(`- Branche : ${e.branche || '?'}`);
      md.push(`- Fichiers modifiés : ${e.entrees.length}${e.externe ? ' · modifié hors session du cockpit' : e.sessionLa ? ' · session du cockpit en cours' : ''}`);
      if (e.erreur) md.push(`- ${e.erreur}`);
      if (e.entrees.length) md.push('', '```', ...lignesStatut(e.entrees), '```');
      if (e.commits.length) md.push('', 'Commits récents :', '', ...e.commits.map((c) => `- ${c}`));
      md.push('');
    }
    const etatBrut = lireEtat();
    if (etatBrut !== null && etatBrut !== undefined) {
      const ex = noyau.expurgerEtat(etatBrut);
      md.push('## Extrait filtré du document de coordination', '', nettoyerTexte(ex.texte, EXTRAIT_ETAT_MAX, depots) || '(vide)', '');
    }
    fichiers.set(FICHIER_ETAT_GLOBAL, plafonner(nettoyerTexte(md.join('\n'), ETAT_GLOBAL_MAX * 2, depots), ETAT_GLOBAL_MAX));
    for (const v of vues) fichiers.set(`sessions/${v.id}.md`, await recuSession(v, profils, depots));
    for (const e of etats) {
      if (!e.git || !e.entrees.length) continue;
      const p = profils.find((x) => x.id === e.id);
      const diff = await diffDepot(p, depots);
      if (diff) fichiers.set(`diffs/${e.id}.diff`, diff);
    }
    return fichiers;
  }

  // Les fichiers connus, plafonnés : les fixes (marqueur, état global, diffs) toujours, les reçus les plus récents.
  function plafonnerConnus(connus) {
    const tous = [...connus];
    const recus = tous.filter((f) => f.startsWith('sessions/'));
    return [...tous.filter((f) => !f.startsWith('sessions/')), ...recus.slice(Math.max(0, recus.length - recusMax))];
  }

  async function exporterMaintenant() {
    const v = verifier();
    if (!v.pret) throw erreur(`inactif : ${v.raison}`, 409);
    const cible = v.dossier;
    const fichiers = await construire();
    // Revérifié juste avant d'écrire (le dossier a pu devenir un lien pendant la lecture des dépôts).
    const re = verifier();
    if (!re.pret || re.dossier !== cible) throw erreur(`inactif : ${re.raison || 'dossier changé pendant l\'export'}`, 409);
    const registre = lireRegistre();
    const cle = cleDossier(cible);
    const entree = registre.dossiers[cle] || { fichiers: [], maj: 0 };
    const connus = new Set(Array.isArray(entree.fichiers) ? entree.fichiers.filter((f) => typeof f === 'string') : []);
    // Un diff écrit avant, dont le dépôt n'a plus de modification : remplacé par une note (jamais laissé périmé).
    for (const rel of connus) {
      if (/^diffs\/[a-z0-9][a-z0-9-]{1,40}\.diff$/.test(rel) && !fichiers.has(rel)) {
        fichiers.set(rel, `# Diff de <${rel.slice(6, -5)}> : aucune modification de texte citée au ${new Date(horloge()).toISOString()}.\n`);
      }
    }
    // Le marqueur d'abord : un marqueur tiers (dossier d'un autre outil) arrête tout.
    const marqueur = ecrireAtomique(cible, MARQUEUR, `${JSON.stringify({ v: 1, outil: 'Kaona Orchestrateur, miroir de contexte (Bêta)', sensUnique: true, ecrit: new Date(horloge()).toISOString(), note: 'Dossier écrit par le cockpit, jamais relu par lui. Ne rien y déposer pour lui.' }, null, 2)}\n`, connus);
    if (!marqueur.ecrit) {
      throw erreur(`${MARQUEUR} : ${marqueur.raison} (dossier d'un autre outil, ou registre du cockpit perdu : choisis un autre dossier, ou retire ce fichier si ce dossier est bien celui du miroir)`, 409);
    }
    connus.add(MARQUEUR);
    const resultats = [marqueur];
    for (const [rel, contenu] of fichiers) {
      const r = ecrireAtomique(cible, rel, contenu, connus);
      if (r.ecrit) {
        // En fin de liste : le plafond garde les reçus les plus récemment écrits.
        connus.delete(rel);
        connus.add(rel);
      }
      resultats.push(r);
    }
    registre.dossiers[cle] = { fichiers: plafonnerConnus(connus), maj: horloge() };
    ecrireRegistre(registre);
    dernier = {
      quand: horloge(),
      fichiers: resultats.filter((r) => r.ecrit).map((r) => r.rel),
      ignores: resultats.filter((r) => !r.ecrit).map((r) => ({ fichier: r.rel, raison: r.raison })),
      erreur: null,
    };
    return dernier;
  }

  function exporter() {
    if (enCours) return enCours;
    enCours = exporterMaintenant()
      .catch((e) => {
        dernier = { quand: horloge(), fichiers: [], ignores: [], erreur: e.message };
        throw e;
      })
      .finally(() => { enCours = null; });
    return enCours;
  }

  function arreterMinuterie() {
    clearTimeout(minuterie);
    minuterie = null;
  }

  // Minuterie seulement quand le miroir est prêt et pas en pause ; sinon aucune.
  function replanifier(delaiMs) {
    arreterMinuterie();
    if (arrete) return;
    const p = prefs();
    if (p.miroirBetaPause || !verifier(p).pret) return;
    const attente = delaiMs === undefined ? p.miroirBetaIntervalleSec * 1000 : delaiMs;
    minuterie = setTimeout(() => {
      minuterie = null;
      exporter()
        .catch((e) => journal(`[miroir] export refusé : ${e.message}`))
        .finally(() => replanifier());
    }, attente);
    if (minuterie.unref) minuterie.unref();
  }

  return {
    // Ce que la page affiche : réglages, prêt ou pourquoi, dernier export (heure et fichiers écrits).
    etat() {
      const p = prefs();
      const v = verifier(p);
      return {
        actif: p.miroirBetaActif,
        dossier: p.miroirBetaDossier,
        intervalleSec: p.miroirBetaIntervalleSec,
        pause: p.miroirBetaPause,
        pret: v.pret,
        raison: v.raison,
        planifie: minuterie !== null,
        enCours: enCours !== null,
        dernier,
      };
    },
    validerDossier: (brut) => validerDossierMiroir(brut, { profils: chargerProfils(), ...optionsValidation }),
    exporter,
    // À appeler au démarrage et après chaque changement de réglage : premier export peu après, puis à l'intervalle.
    demarrer: () => replanifier(premierDelaiMs),
    replanifier: () => replanifier(premierDelaiMs),
    planifie: () => minuterie !== null,
    arreter() {
      arrete = true;
      arreterMinuterie();
    },
  };
}

module.exports = {
  creerMiroir,
  creerPreferencesMiroir,
  validerDossierMiroir,
  validerPrefsMiroir,
  dossiersSystemeParDefaut,
  cheminInterdit,
  fichierTexteAutorise,
  expurgerDiff,
  masqueDepots,
  objectifDuPrompt,
  lireStatutCourt,
  PREFS_DEFAUT,
  CLES_PREFS,
  INTERVALLE_MIN,
  INTERVALLE_MAX,
  MARQUEUR,
  FICHIER_ETAT_GLOBAL,
  ETAT_GLOBAL_MAX,
  SESSION_MAX,
  DIFF_MAX,
  NOM_PREFS,
  NOM_REGISTRE,
};
