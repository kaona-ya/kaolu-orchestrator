'use strict';
// Onglet « Chantiers » de Kaona Orchestrator : ordres perso (ordres-locaux.js), dépôts de ce poste (statut Git des
// dossiers configurés dans Paramètres), document de coordination (module « Docs de coordination », éteint par défaut)
// et sessions Claude Code lancées par le cockpit.
// Rien ne sort de ce poste : aucun `git fetch`, aucune requête réseau. Les dossiers viennent seulement de config.json
// (liste fermée, déjà vérifiée), jamais d'une requête. `git` est lancé sans shell, caché, avec --no-optional-locks pour
// ne pas prendre le verrou de l'index d'une session Claude Code en cours.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const noyau = require('./noyau');

const ETAT_AFFICHE_MAX = 400 * 1024;
const GIT_DELAI_MS = 6000;

// (Audit P2-3) `git` est appelé par chemin absolu, comme claude et node : jamais par son seul nom, que Windows chercherait
// d'abord dans le dossier courant. Emplacements connus d'abord ; le PATH ne sert qu'à défaut, et seuls ses dossiers
// absolus comptent. Introuvable : les dépôts s'affichent sans statut Git (git() renvoie null).
function candidatsGit({ plateforme = process.platform, env = process.env, maison = os.homedir() } = {}) {
  const win = plateforme === 'win32';
  const p = win ? path.win32 : path.posix;
  const nom = win ? 'git.exe' : 'git';
  const fixes = win
    ? [env.ProgramFiles || 'C:\\Program Files', env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'].map((d) => p.join(d, 'Git', 'cmd', nom))
      .concat(p.join(env.LOCALAPPDATA || p.join(maison, 'AppData', 'Local'), 'Programs', 'Git', 'cmd', nom))
    : ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];
  const chemin = String(env.PATH || env.Path || '').split(win ? ';' : ':').filter((d) => d && p.isAbsolute(d)).map((d) => p.join(d, nom));
  return [...new Set([...fixes, ...chemin])];
}

function trouverGit(options = {}) {
  const { existe = fs.existsSync, ...reste } = options;
  return candidatsGit(reste).find((c) => existe(c)) || null;
}

let gitChemin; // trouvé au premier besoin ; null : introuvable (on réessaie au prochain appel)
function cheminGit() {
  if (!gitChemin) gitChemin = trouverGit();
  return gitChemin;
}

function git(dossier, args) {
  return new Promise((ok) => {
    const exe = cheminGit();
    if (!exe) return ok(null);
    execFile(exe, ['--no-optional-locks', '-C', dossier, ...args], {
      shell: false,
      windowsHide: true,
      timeout: GIT_DELAI_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }, (err, sortie) => ok(err ? null : sortie));
  });
}

// `git status --porcelain=v2 --branch` : branche, amont, avance/retard et fichiers en une seule lecture.
function lireStatut(texte) {
  const r = { branche: null, amont: null, avance: null, retard: null, modifies: 0, nonSuivis: 0, conflits: 0 };
  for (const ligne of texte.split('\n')) {
    if (ligne.startsWith('# branch.head ')) r.branche = ligne.slice(14).trim();
    else if (ligne.startsWith('# branch.upstream ')) r.amont = ligne.slice(18).trim();
    else if (ligne.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(ligne);
      if (m) { r.avance = Number(m[1]); r.retard = Number(m[2]); }
    } else if (ligne.startsWith('? ')) r.nonSuivis++;
    else if (ligne.startsWith('u ')) r.conflits++;
    else if (ligne.startsWith('1 ') || ligne.startsWith('2 ')) r.modifies++;
  }
  if (r.branche === '(detached)') r.branche = null;
  return r;
}

// `modifsLocales` : fichiers modifiés, en conflit ou non suivis. C'est ce qui fait passer Worktree à Oui
// quand on prépare un chantier sur ce dépôt.
async function etatDepot(profil) {
  const base = { id: profil.id, label: profil.label, dossier: profil.dossier };
  if (!fs.existsSync(path.join(profil.dossier, '.git'))) return { ...base, git: false, modifsLocales: 0 };
  const [statut, dernier] = await Promise.all([
    git(profil.dossier, ['status', '--porcelain=v2', '--branch']),
    git(profil.dossier, ['log', '-1', '--format=%h%x1f%cs%x1f%s']),
  ]);
  if (statut === null) return { ...base, git: true, erreur: 'git status a échoué', modifsLocales: 0 };
  const [hash, date, sujet] = (dernier || '').trim().split('\x1f');
  const s = lireStatut(statut);
  return {
    ...base,
    git: true,
    ...s,
    modifsLocales: s.modifies + s.conflits + s.nonSuivis,
    dernier: hash ? { hash, date, sujet: (sujet || '').slice(0, 160) } : null,
  };
}

function lireEtatMd(fichierEtat) {
  try {
    const st = fs.statSync(fichierEtat);
    let texte = fs.readFileSync(fichierEtat, 'utf8');
    const tronque = texte.length > ETAT_AFFICHE_MAX;
    if (tronque) texte = texte.slice(0, ETAT_AFFICHE_MAX);
    return { texte, modifie: st.mtime.toISOString(), tronque };
  } catch {
    return null;
  }
}

// Un dossier n'est lu qu'une fois, même si deux profils le partagent.
async function construireChantiers(profils = noyau.chargerProfils(), {
  fichierDocs = null,
  sessions = [],
  // Module « Docs de coordination » (Paramètres, éteint par défaut) : allumé, le document choisi est lu et affiché.
  docs = false,
} = {}) {
  const uniques = [];
  const vus = new Set();
  for (const p of profils) {
    const cle = p.dossier.toLowerCase();
    if (!vus.has(cle)) { vus.add(cle); uniques.push(p); }
  }
  const depots = await Promise.all(uniques.map(etatDepot));
  // Chaque profil retrouve l'état de son dossier (utile au bouton « Préparer un chantier »).
  const parDossier = new Map(depots.map((d) => [d.dossier.toLowerCase(), d]));
  const profilsDepots = profils.map((p) => ({ profil: p.id, depot: parDossier.get(p.dossier.toLowerCase()).id }));
  const lireDocs = docs === true && typeof fichierDocs === 'string';
  return {
    lu: new Date().toISOString(),
    docs: docs === true,
    fichierDocs: lireDocs ? fichierDocs : null,
    etat: lireDocs ? lireEtatMd(fichierDocs) : null,
    depots,
    profilsDepots,
    sessions: sessions.map((s) => ({ profil: s.profil, dossier: s.dossier, worktree: s.worktree, depuis: s.depuis || null, integre: s.integre === true })),
  };
}

module.exports = { construireChantiers, lireStatut, etatDepot, candidatsGit, trouverGit, git };
