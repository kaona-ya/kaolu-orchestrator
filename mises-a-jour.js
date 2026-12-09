'use strict';
// Mises à jour de Kaona Orchestrator (Paramètres > Mises à jour), Windows et macOS : le dossier de l'application est un
// clone Git ; se mettre à jour, c'est avancer sa branche sur celle du dépôt « origin », en avance rapide seulement.
// - Tout se passe ici, dans le serveur Node local, par `git` (chemin absolu, sans shell, caché, sans invite de mot de
//   passe). La fenêtre Electron ne fait aucune requête : elle demande au serveur, comme pour le reste (politique.js).
// - Réseau : seulement sur un clic, et seulement vers le dépôt nommé « origin » (`git fetch origin <branche>`,
//   `git pull --ff-only origin <branche>`). Jamais à l'ouverture de Paramètres, jamais en mode essai.
// - Refus propre, sans rien toucher : dossier sans Git, tête détachée, branche qui ne suit pas origin/<branche>,
//   fichiers suivis modifiés, commits locaux en avance (l'avance rapide est alors impossible).
// - Après l'installation, rien ne change sous les pieds de l'application qui tourne : la relance (relance.js, après la
//   sortie de l'application) refait `npm ci` seulement si package-lock.json a changé, et le raccourci (Windows) ou
//   l'application du Mac seulement si l'icône a changé.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const noyau = require('./noyau');
const { trouverGit } = require('./chantiers');

const ICI = __dirname;
const DISTANT = 'origin';
const DELAI_LOCAL_MS = 15000;
const DELAI_RESEAU_MS = 120000;
const SORTIE_MAX = 4 * 1024 * 1024;
// Nom de branche lu dans le dépôt : prudent, jamais une option (pas de tiret en tête).
const BRANCHE = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const NOUVEAUTES_MAX = 12;
// Fichiers dont le changement demande de refaire le raccourci Windows ou l'application du Mac.
const FICHIERS_ICONE = ['icone.ico', 'electron/icone-mac.png', 'creer-raccourci.vbs', 'creer-app-macos.sh'];

// `git` sans shell, caché, sans invite (ni mot de passe, ni éditeur), en anglais (messages stables) ; jamais d'erreur
// levée : { code, sortie, erreur }.
function executerGit(exe, dossier, args, delai) {
  return new Promise((ok) => {
    execFile(exe, ['--no-optional-locks', '-C', dossier, ...args], {
      shell: false,
      windowsHide: true,
      timeout: delai,
      maxBuffer: SORTIE_MAX,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', LC_ALL: 'C', LANG: 'C' },
    }, (err, sortie, erreur) => ok({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, sortie: String(sortie || ''), erreur: String(erreur || (err && !erreur ? err.message : '')) }));
  });
}

const premiereLigne = (t) => String(t || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';

function lireVersion(texte) {
  try {
    const v = JSON.parse(texte).version;
    return typeof v === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

// `git` et le dossier ne changent que dans les tests (un dépôt d'essai), jamais depuis une requête.
function creerMisesAJour({ dossier = ICI, essai = false, journal = () => {}, git = null, trouver = trouverGit } = {}) {
  let enCours = false;
  // Ce que la relance devra faire après la dernière installation (null : rien d'installé depuis le démarrage).
  let installee = null;

  async function g(args, delai = DELAI_LOCAL_MS) {
    if (git) return git(args, delai);
    const exe = trouver();
    if (!exe) throw new noyau.ErreurLanceur('git introuvable sur ce poste : installe Git, puis réessaie', 409);
    return executerGit(exe, dossier, args, delai);
  }
  async function lire(args, delai) {
    const r = await g(args, delai);
    return r.code === 0 ? r.sortie.trim() : null;
  }

  function versionLocale() {
    try {
      return lireVersion(fs.readFileSync(path.join(dossier, 'package.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  // État local, sans réseau : version, commit, branche, amont, fichiers suivis modifiés.
  async function etat() {
    const vue = { version: versionLocale(), depot: false, commit: null, date: null, branche: null, amont: null, propre: null, modifies: 0, essai, installee };
    if (!fs.existsSync(path.join(dossier, '.git'))) return vue;
    const tete = await lire(['rev-parse', 'HEAD']);
    if (!tete || !COMMIT.test(tete)) return vue;
    vue.depot = true;
    vue.commit = tete.slice(0, 7);
    vue.date = (await lire(['log', '-1', '--format=%cs', 'HEAD'])) || null;
    const branche = await lire(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    vue.branche = branche && BRANCHE.test(branche) ? branche : null;
    if (vue.branche) {
      const amont = await lire(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      vue.amont = amont && amont.length <= 120 ? amont : null;
    }
    const statut = await g(['status', '--porcelain=v1', '--untracked-files=no']);
    if (statut.code === 0) {
      vue.modifies = statut.sortie.split(/\r?\n/).filter(Boolean).length;
      vue.propre = vue.modifies === 0;
    }
    return vue;
  }

  // Ce qui empêche une mise à jour, en une phrase (null : rien).
  function obstacle(v) {
    if (!v.depot) return 'ce dossier n\'est pas un clone Git : mets-le à jour en le téléchargeant à nouveau';
    if (!v.branche) return 'la tête du dépôt est détachée : reviens sur une branche (git switch main)';
    if (v.amont !== `${DISTANT}/${v.branche}`) return `la branche ${v.branche} ne suit pas ${DISTANT}/${v.branche}`;
    if (v.propre === false) return `${v.modifies} fichier${v.modifies > 1 ? 's' : ''} suivi${v.modifies > 1 ? 's' : ''} modifié${v.modifies > 1 ? 's' : ''} dans le dossier de l'application : enregistre-les ailleurs ou annule-les (git status)`;
    if (v.propre === null) return 'état Git illisible';
    return null;
  }

  async function exclusif(f) {
    if (enCours) throw new noyau.ErreurLanceur('une vérification ou une installation est déjà en cours', 409);
    enCours = true;
    try {
      return await f();
    } finally {
      enCours = false;
    }
  }

  // Comparaison avec origin/<branche> déjà récupéré : retard, avance, version et nouveautés (sujets des commits).
  async function comparer(v) {
    const ref = `refs/remotes/${DISTANT}/${v.branche}`;
    const distant = await lire(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!distant || !COMMIT.test(distant)) throw new noyau.ErreurLanceur(`${DISTANT}/${v.branche} introuvable`, 409);
    const compte = await lire(['rev-list', '--left-right', '--count', `HEAD...${ref}`]);
    const [avance, retard] = String(compte || '').split(/\s+/).map(Number);
    const sujets = retard ? await lire(['log', `--max-count=${NOUVEAUTES_MAX}`, '--format=%s', `HEAD..${ref}`]) : '';
    const paquet = await lire(['show', `${ref}:package.json`]);
    return {
      distant: { commit: distant.slice(0, 7), version: paquet ? lireVersion(paquet) : null },
      avance: Number.isInteger(avance) ? avance : null,
      retard: Number.isInteger(retard) ? retard : null,
      nouveautes: String(sujets || '').split(/\r?\n/).map((s) => s.trim().slice(0, 160)).filter(Boolean),
    };
  }

  async function recuperer(v) {
    const r = await g(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', DISTANT, v.branche], DELAI_RESEAU_MS);
    if (r.code !== 0) throw new noyau.ErreurLanceur(`récupération depuis ${DISTANT} impossible : ${premiereLigne(r.erreur) || `code ${r.code}`}`, 502);
  }

  // « Vérifier les mises à jour » : git fetch origin <branche>, puis comparaison. Rien ne change dans le dossier.
  function verifier() {
    return exclusif(async () => {
      const v = await etat();
      if (essai) return { ...v, verifie: false, raison: 'mode essai : aucune vérification' };
      const o = obstacle(v);
      if (o && v.propre !== false) throw new noyau.ErreurLanceur(o, 409);
      await recuperer(v);
      const c = await comparer(v);
      journal(`[mises-a-jour] vérifié : ${c.retard} commit(s) de retard, ${c.avance} d'avance sur ${DISTANT}/${v.branche}`);
      // Fichiers modifiés : la vérification se fait, l'installation sera refusée (obstacle).
      return { ...v, ...c, verifie: true, disponible: c.retard > 0, installable: c.retard > 0 && c.avance === 0 && !o, obstacle: o };
    });
  }

  // « Installer la mise à jour » : mêmes contrôles, git pull --ff-only origin <branche>, puis ce que la relance devra
  // faire (npm ci si package-lock.json a changé, raccourci ou application du Mac si l'icône a changé).
  function installer() {
    return exclusif(async () => {
      if (essai) return { installe: false, raison: 'mode essai : rien n\'est installé' };
      const v = await etat();
      const o = obstacle(v);
      if (o) throw new noyau.ErreurLanceur(o, 409);
      const avant = await lire(['rev-parse', 'HEAD']);
      await recuperer(v);
      const c = await comparer(v);
      if (c.avance) throw new noyau.ErreurLanceur(`${c.avance} commit${c.avance > 1 ? 's' : ''} local${c.avance > 1 ? 'aux' : ''} en avance sur ${DISTANT}/${v.branche} : avance rapide impossible, rien n'est changé`, 409);
      if (!c.retard) return { ...v, ...c, installe: false, raison: 'déjà à jour' };
      const r = await g(['-c', 'pull.rebase=false', 'pull', '--ff-only', '--no-edit', '--no-tags', '--no-recurse-submodules', DISTANT, v.branche], DELAI_RESEAU_MS);
      if (r.code !== 0) throw new noyau.ErreurLanceur(`installation refusée par git : ${premiereLigne(r.erreur) || `code ${r.code}`}`, 409);
      const apres = await lire(['rev-parse', 'HEAD']);
      const changes = (await lire(['diff', '--name-only', avant, apres])) || '';
      const fichiers = new Set(changes.split(/\r?\n/).map((f) => f.trim()).filter(Boolean));
      installee = {
        de: avant.slice(0, 7),
        vers: apres.slice(0, 7),
        npmCi: fichiers.has('package-lock.json'),
        raccourci: FICHIERS_ICONE.some((f) => fichiers.has(f)),
      };
      journal(`[mises-a-jour] installé : ${installee.de} -> ${installee.vers}${installee.npmCi ? ', npm ci à la relance' : ''}${installee.raccourci ? ', icône à refaire' : ''}`);
      return { ...(await etat()), installe: true, fichiers: fichiers.size };
    });
  }

  return { etat, verifier, installer, installee: () => installee, dossier };
}

module.exports = { creerMisesAJour, lireVersion, FICHIERS_ICONE, DISTANT };
