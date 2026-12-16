'use strict';
// (09/12) Bilan enrichi des sessions du cockpit, pour Gemini Web. Lecture seule : rien n'est écrit, rien ne part sur le
// réseau (ni `gh`, ni `git fetch`), aucun processus n'est lancé.
// - Résumé : le dernier vrai message texte de Claude, lu dans le journal (.jsonl) de la session. Le journal est retrouvé
//   par l'id de session tiré par le serveur (`--session-id`, voir noyau.construireArgs), jamais en devinant « le fichier
//   le plus récent ». Seuls les messages `assistant` du fil principal comptent (ni agents, ni messages synthétiques, ni
//   erreurs d'API), et seulement leurs blocs de texte. Seule la fin du fichier est lue (1 Mo au plus).
// - Chaque ligne qui ressemble à un secret est masquée (motifs de noyau.js, plus .env, Bearer, clé privée, identifiant
//   dans une adresse), puis le texte est coupé à 2 500 caractères. Le même filtre sert aux lignes de terminal copiées.
// - État du dépôt : branche (lue dans HEAD, sans lancer git), nom du worktree, numéro de PR vu dans la sortie de la
//   session ou dans son message, et « CI GitHub » : « active » si le dossier de travail a un
//   .github/workflows/*.yml|*.yaml, sinon « aucune ». Cache court (30 s) : la vue des sessions est redessinée souvent.
// - Tout échec (journal absent, trop gros, lien) donne un résumé vide : la vue de la session ne casse jamais.

const fs = require('fs');
const path = require('path');
const os = require('os');
const noyau = require('./noyau');

const RESUME_MAX = 2500;
const FIN_JOURNAL_MAX = 1024 * 1024;
const CACHE_DEPOT_MS = 30000;
const RECHERCHE_JOURNAL_MS = 5000;
const COMPTES_MS = 30000;
const MASQUE = '(ligne masquée)';

// Ce qui ressemble à un secret, en plus des motifs de noyau.js (longues suites hexadécimales, préfixes de jetons, IP
// privées, jetons base64).
const MOTIFS_EN_PLUS = [
  // Une ligne de .env : NOM_EN_MAJUSCULES=valeur (éventuellement après « export »).
  /^\s*(?:export\s{1,80})?[A-Z][A-Z0-9_]{1,80}\s{0,80}=\s{0,80}\S/,
  // Mot-clé, même collé à un autre mot (db_password, accessToken, smtp_pass), suivi de « : » ou « = ». JSON imbriqué : le
  // guillemet qui ferme la clé peut être échappé, d'où la suite bornée d'antislashs avant lui.
  /(?:api[_-]?key|secret|token|password|passwd|pwd|passphrase|mot de passe|client[_-]?secret|access[_-]?key|[_-]pass)[A-Za-z0-9_-]{0,40}\\{0,8}["']?\s{0,80}[:=]\s{0,80}\S/i,
  // Valeur après une option (--password hunter2) ou dans une phrase (« password is hunter2 », « le mot de passe est … »).
  /(?:^|\s)--?(?:password|passwd|pass|pwd|token|secret|api-?key)(?:=|\s{1,80})\S/i,
  /--(?:password|passwd|pass|token|secret|api-key)(?:\s{1,8}|=)\S/i,
  /(?<![A-Za-z0-9])(?:password|passwd|passphrase|mot de passe|token|secret)\s{1,80}(?:is|was|est|était)\s{1,80}\S/i,
  /\bBearer\s{1,80}[A-Za-z0-9._~+/=-]{8,}/i,
  // En-tête Authorization, quel que soit le schéma, clé JSON comprise.
  /\bauthorization\\{0,8}["']?\s{0,8}:/i,
  // JWT (même court), préfixes de jetons absents de noyau.js, codes à usage unique.
  /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\./,
  /(?<![A-Za-z0-9])(?:glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{30,}|whsec_[A-Za-z0-9+/=]{16,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{16,})/,
  /(?<![A-Za-z0-9])(?:otp|totp|2fa|mfa|pin|code de vérification|verification code)(?![A-Za-z0-9])[^\d\n]{0,12}\d{4,8}(?!\d)/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // Identifiant dans une adresse : https://nom:motdepasse@hote
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]+:[^\s/@]+@/i,
  // En-tête Cookie ou Set-Cookie (jetons de session).
  /\b(?:set-)?cookie\\{0,8}["']?\s{0,8}:/i,
  // curl -u / --user : identifiant et mot de passe sur la ligne de commande.
  /\bcurl\b[^\n]{0,500}?\s(?:-u|--user)(?:\s{1,8}|=)?\S/i,
  // -p <secret> : le mot de passe de mysql, mariadb, sshpass…, ou un -p suivi d'un mot qui ressemble à un secret (8 à
  // 128 caractères, lettres et chiffres mêlés, ni / ni \ ni point) : mkdir -p, ssh -p 22 et git add -p restent lisibles.
  /\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump|sshpass)\b[^\n]{0,500}?\s-p\s?[^\s-]/i,
  /(?:^|\s)-p\s?["']?(?=[^\s/\\.'"]{0,128}\d)(?=[^\s/\\.'"]{0,128}[A-Za-z])[^\s/\\.'"]{8,128}(?=[\s'"]|$)/,
  // Adresse ou nom d'un réseau privé (100.64.0.0/10, *.ts.net).
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
  /\b[\w-]{1,63}\.ts\.net\b/i,
];

// Chemins du dossier personnel, remplacés par « ~ » (la ligne reste lisible) : C:\Users\<nom>, C:\\Users\\<nom> (JSON),
// C:/Users/<nom>, /c/Users/<nom> (Git Bash), /mnt/c/Users/<nom> (WSL), /Users/<nom> (Mac), /home/<nom>. Sans lettre de
// lecteur, le chemin doit commencer là (début, espace, guillemet…) : src/users/x.js et /api/users/42 restent tels quels.
// Le nom d'un dossier de projet de Claude (C--Users-<nom>-…) devient « ~-… ».
const CHEMIN_PERSONNEL = /(?:\b[A-Za-z]:|(?<![\w.~-])\/mnt\/[A-Za-z]|(?<![\w.~-])\/[A-Za-z](?=\/(?:Users|home)\/)|(?<![\w.~:\\/-]))(?:\\{1,4}|\/)(?:Users|home)(?:\\{1,4}|\/)[^\\/\s"'`<>|:*?;,()[\]{}]{1,64}|(?<![A-Za-z])[A-Za-z]--Users-[^-\s\\/"'`<>|:*?;,()[\]{}]{1,64}/gi;

function anonymiserChemins(ligne) {
  return String(ligne).replace(CHEMIN_PERSONNEL, '~');
}

function ligneSecrete(ligne) {
  return noyau.MOTIFS_SECRETS.some((m) => m.test(ligne)) || noyau.ressembleAUnJeton(ligne) || MOTIFS_EN_PLUS.some((m) => m.test(ligne));
}

// Masque ligne par ligne ce qui ressemble à un secret (un bloc de clé privée entier), retire les caractères de contrôle,
// remplace les chemins du dossier personnel par « ~ », puis coupe à `max` caractères.
function expurger(texte, max = RESUME_MAX) {
  let dansCle = false;
  const lignes = String(texte || '').replace(/\r\n?/g, '\n').split('\n').map((brute) => {
    const l = anonymiserChemins(brute.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''));
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(l)) dansCle = true;
    if (dansCle) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(l)) dansCle = false;
      return MASQUE;
    }
    return ligneSecrete(l) ? MASQUE : l;
  });
  // Plusieurs lignes masquées de suite n'en font qu'une.
  const t = lignes.filter((l, i) => !(l === MASQUE && lignes[i - 1] === MASQUE)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

// Le dernier message texte de Claude dans un journal (texte du .jsonl, éventuellement sa fin seulement), avec le dossier
// de travail et la branche que Claude Code y a notés. null si aucun.
function dernierMessageJournal(texte) {
  const lignes = String(texte).split(/\r?\n/);
  let cwd = null;
  let branche = null;
  for (let i = lignes.length - 1; i >= 0; i--) {
    const ligne = lignes[i];
    if (!ligne.includes('"assistant"')) continue;
    let m;
    try { m = JSON.parse(ligne); } catch { continue; }
    if (!m || m.type !== 'assistant' || !m.message || !Array.isArray(m.message.content)) continue;
    if (m.isSidechain === true || m.isApiErrorMessage === true || m.message.model === '<synthetic>') continue;
    if (cwd === null && typeof m.cwd === 'string') cwd = m.cwd;
    if (branche === null && typeof m.gitBranch === 'string') branche = m.gitBranch;
    const t = m.message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
    if (t) return { texte: t, cwd, branche };
  }
  return null;
}

// La fin d'un fichier (au plus `max` octets), sans la première ligne coupée.
function lireFin(fichier, max = FIN_JOURNAL_MAX) {
  const fd = fs.openSync(fichier, 'r');
  try {
    const taille = fs.fstatSync(fd).size;
    const debut = Math.max(0, taille - max);
    const tampon = Buffer.alloc(taille - debut);
    let lus = 0;
    while (lus < tampon.length) {
      const n = fs.readSync(fd, tampon, lus, tampon.length - lus, debut + lus);
      if (n === 0) break;
      lus += n;
    }
    const texte = tampon.subarray(0, lus).toString('utf8');
    return debut > 0 ? texte.slice(texte.indexOf('\n') + 1) : texte;
  } finally {
    fs.closeSync(fd);
  }
}

// Le numéro de la dernière PR citée dans un texte : une adresse …/pull/<n>, sinon « PR #<n> » / « pull request #<n> ».
function chercherPr(texte) {
  const t = String(texte || '');
  let n = null;
  for (const m of t.matchAll(/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,7})\b/g)) n = Number(m[1]);
  if (n !== null) return n;
  for (const m of t.matchAll(/\b(?:PR|pull request)\s*#(\d{1,7})\b/gi)) n = Number(m[1]);
  return n;
}

// La branche d'un dossier Git, lue dans HEAD sans lancer git (un worktree a un fichier .git « gitdir: … »). null si
// illisible ; « détachée (<7 caractères>) » sur un commit.
function brancheGit(dossier) {
  try {
    const point = path.join(dossier, '.git');
    const st = fs.lstatSync(point);
    let gitdir = point;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(point, 'utf8').slice(0, 2048));
      if (!m) return null;
      gitdir = path.resolve(dossier, m[1]);
    } else if (!st.isDirectory()) {
      return null;
    }
    const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').slice(0, 512).trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (ref) return /^[\w./+-]{1,200}$/.test(ref[1]) ? ref[1] : null;
    return /^[0-9a-f]{40,64}$/.test(head) ? `détachée (${head.slice(0, 7)})` : null;
  } catch {
    return null;
  }
}

// « active » : au moins un .github/workflows/*.yml|*.yaml ; « aucune » : pas de dossier ou aucun fichier de ce type ;
// null : illisible (on ne dit rien plutôt que de se tromper).
function ciGithub(dossier) {
  try {
    const noms = fs.readdirSync(path.join(dossier, '.github', 'workflows'));
    return noms.some((n) => /\.ya?ml$/i.test(n)) ? 'active' : 'aucune';
  } catch (e) {
    return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'aucune' : null;
  }
}

// `enfant` est-il `parent` ou un dossier en dessous ? (comparaison sans casse sous Windows)
function sousDossier(enfant, parent) {
  if (typeof enfant !== 'string' || typeof parent !== 'string' || !path.isAbsolute(enfant)) return false;
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(parent), norm(enfant));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// `maison` : le dossier personnel où chercher les configurations de Claude Code (tests : un dossier d'essai).
function creerLecteurBilans({ maison = os.homedir(), horloge = Date.now, chargerComptes = () => noyau.chargerComptes() } = {}) {
  // sessionId -> { fichier, cherche, taille, mtime, resultat }
  const journaux = new Map();
  // dossier -> { lu, branche, ci }
  const depots = new Map();
  let comptes = null;
  let comptesLus = 0;

  function compteDe(id) {
    if (!comptes || horloge() - comptesLus > COMPTES_MS) {
      comptes = chargerComptes();
      comptesLus = horloge();
    }
    return noyau.trouverCompte(comptes, id);
  }

  // { texte, cwd, branche } ou null, relu seulement quand le journal a changé (taille, date).
  function lireJournal(v) {
    let j = journaux.get(v.sessionId);
    if (!j) { j = { fichier: null, cherche: -Infinity, taille: -1, mtime: -1, resultat: null }; journaux.set(v.sessionId, j); }
    if (!j.fichier) {
      if (horloge() - j.cherche < RECHERCHE_JOURNAL_MS) return j.resultat;
      j.cherche = horloge();
      j.fichier = noyau.journalSession(compteDe(v.compte), v.sessionId, v.dossier, { maison });
      if (!j.fichier) return null;
    }
    const st = fs.lstatSync(j.fichier);
    if (!st.isFile()) throw new noyau.ErreurLanceur('journal : pas un vrai fichier');
    if (st.size === j.taille && st.mtimeMs === j.mtime) return j.resultat;
    const lu = dernierMessageJournal(lireFin(j.fichier));
    j.taille = st.size;
    j.mtime = st.mtimeMs;
    j.resultat = lu ? { texte: expurger(lu.texte), cwd: lu.cwd, branche: lu.branche } : null;
    return j.resultat;
  }

  function etatDossier(dossier) {
    const d = depots.get(dossier);
    if (d && horloge() - d.lu < CACHE_DEPOT_MS) return d;
    const frais = { lu: horloge(), branche: brancheGit(dossier), ci: ciGithub(dossier) };
    depots.set(dossier, frais);
    return frais;
  }

  return {
    // Les champs ajoutés à la vue d'une session (terminaux.js) : `resume` (dernier message lu dans le journal, pour une
    // session en attente ou finie) et `depot` ({ branche, worktree, pr, ci }). Ne lève jamais.
    enrichir(v) {
      const extra = { resume: null, depot: null };
      if (!v || typeof v.dossier !== 'string') return extra;
      let journal = null;
      if (typeof v.sessionId === 'string' && noyau.UUID_SESSION.test(v.sessionId) && (v.fin !== null || v.statut === 'attente')) {
        try { journal = lireJournal(v); } catch { journal = null; }
        if (journal) extra.resume = { texte: journal.texte, source: 'journal' };
      } else if (typeof v.sessionId === 'string' && journaux.has(v.sessionId)) {
        // Au travail : le dernier résumé lu reste affiché, sans relire le fichier.
        const j = journaux.get(v.sessionId).resultat;
        if (j) extra.resume = { texte: j.texte, source: 'journal' };
      }
      // Dossier de travail : celui que Claude Code a noté (un worktree sous le dépôt du profil), sinon le worktree prévu,
      // sinon le dépôt du profil. Jamais un dossier hors du dépôt du profil.
      let travail = v.dossier;
      if (journal && sousDossier(journal.cwd, v.dossier)) travail = journal.cwd;
      else if (v.worktreeNom) {
        const prevu = path.join(v.dossier, '.claude', 'worktrees', v.worktreeNom);
        if (fs.existsSync(prevu)) travail = prevu;
      }
      const d = etatDossier(travail);
      const pr = v.pr || chercherPr(v.bilan) || (journal ? chercherPr(journal.texte) : null);
      extra.depot = {
        branche: d.branche || (journal && journal.branche) || null,
        worktree: v.worktreeNom || (travail !== v.dossier ? path.basename(travail) : null),
        pr: pr || null,
        ci: d.ci,
      };
      return extra;
    },
    // Oublie une session retirée.
    oublier(sessionId) { journaux.delete(sessionId); },
  };
}

module.exports = { creerLecteurBilans, expurger, ligneSecrete, anonymiserChemins, dernierMessageJournal, lireFin, chercherPr, brancheGit, ciGithub, sousDossier, RESUME_MAX, MASQUE };
