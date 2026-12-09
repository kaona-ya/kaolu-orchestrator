'use strict';
// Suivi d'une session Claude Code à partir de la sortie de son pseudo-terminal : étape du chantier (Analyse -> Code ->
// Tests / Build -> PR / Merge -> Terminé), dernière action lisible, bilan (le dernier message de Claude), et ce que la
// session attend quand elle se tait : un choix dans un menu, une vraie question, ou rien (tour fini, travail rendu).
// - Lecture seule : rien ici n'écrit dans le terminal ni ne décide d'un lancement.
// - Motifs relevés sur de vraies sorties de Claude Code 2.1 dans ConPTY (04/12, fixtures/*.json) :
//   * les mots sont placés par des sauts de colonne (ESC [ n G), pas par des espaces ;
//   * le rendu ne réécrit que les cases qui changent : un texte redessiné perd des lettres (« git c mmit », « Esc to
//     ancel ») ; seule la première écriture d'une ligne est complète ;
//   * un outil d'écriture s'écrit « ● Write(note.txt) » (la puce peut arriver seule, avant) ; une commande ne s'écrit
//     plus « Bash(…) » mais « ● Running <description> » puis « ⎿ $ <commande> », et le groupe se résume en
//     « Ran 1 shell command » ou « Committed ea969c6, pushed to master, ran 1 shell command » ;
//   * une fin de tour s'écrit « ✻ Baked for 4s · done 9:14 PM » (« Worked for », « Churned for », « Cooked for »…),
//     précédée du dernier message de Claude, puis du spinner (« Grooving… running Stop hooks… ») ;
//   * un menu se termine par « Enter to select · ↑/↓ to navigate · Esc to cancel ».
// - Relevés dans le code de Claude Code 2.1.337 (05/12) :
//   * quand des agents de fond tournent encore, la ligne de fin de tour devient « ✻ Waiting for 2 background agents to
//     finish » (ou « … 1 dynamic workflow … », « … agents and 1 dynamic workflow … ») : le travail continue, la session
//     reste « en cours » même silencieuse ;
//   * quand Claude Code refuse d'ouvrir son panneau des modifications faute de largeur, il affiche « Resize your
//     terminal to at least 110 columns to show the diff panel » (vu en conditions réelles dans une tuile étroite ; le
//     flux exact n'a pas été capturé, les tests rejouent un flux reconstitué) : un décor, ni un message de Claude ni de
//     l'activité. Ses redessins (avec l'invite et le pied de page) ne relancent pas le compteur de silence.
// - L'étape ne recule jamais : une lecture de fichier après une modification reste à l'étape Code.
// - (09/12) Suggestion fantôme : après l'invite (« ❯ » ou « > » en début de ligne), Claude Code peut afficher une
//   suggestion d'autocomplétion grisée (SGR 2, gris 24 bits ou 256 couleurs, la case du curseur en vidéo inverse). Ce
//   n'est ni du texte tapé ni un message de Claude : sansSuggestion la retire avant le nettoyage (les couleurs, elles,
//   disparaissent au nettoyage). Le texte tapé (blanc) et un menu (« ❯ 1. Yes », en couleur) restent.
// - (09/12) Le numéro de la dernière PR vue dans la sortie (…/pull/<n>) est gardé pour le bilan (`pr`).

const ETAPES = ['Analyse', 'Code', 'Tests / Build', 'PR / Merge', 'Terminé'];
const QUEUE_MAX = 24000;
const CHEVAUCHEMENT = 400;
const RETENUE_MAX = 4096;
const ACTION_MAX = 90;
const QUESTION_MAX = 280;
const BILAN_MAX = 1500;

// ---------------------------------------------------------------------------
// Texte lisible : séquences d'échappement retirées, sauts de colonne rendus par une espace.

// Paramètres d'une séquence SGR : le texte qui suit est-il grisé (dim, gris 256 couleurs ou 24 bits) ? en inverse ?
function appliquerSgr(sgr, etat) {
  const p = sgr.slice(2, -1).split(';').map((x) => (x === '' ? 0 : Number(x)));
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) { etat.gris = false; etat.inverse = false; } else if (n === 2 || n === 90) etat.gris = true;
    else if (n === 22 || n === 39 || (n >= 30 && n <= 37) || (n >= 91 && n <= 97)) etat.gris = false;
    else if (n === 7) etat.inverse = true;
    else if (n === 27) etat.inverse = false;
    else if (n === 38 && p[i + 1] === 5) { const c = p[i + 2]; etat.gris = c === 8 || (c >= 240 && c <= 250); i += 2; } else if (n === 38 && p[i + 1] === 2) {
      const [r, g, b] = p.slice(i + 2, i + 5);
      etat.gris = r === g && g === b && r >= 90 && r <= 180;
      i += 4;
    } else if (n === 48) i += p[i + 1] === 5 ? 2 : 4;
  }
}

// Retire la suggestion fantôme affichée après l'invite (voir l'en-tête). Ne touche qu'aux lignes qui commencent par
// l'invite, et seulement à un texte grisé qui finit la ligne (et à la case du curseur en inverse juste avant lui). Une
// option de menu (« ❯ 1. Rouge », le chiffre en gris, l'option après un saut de colonne) n'est jamais touchée.
const INVITE_BRUTE = /((?:^|[\r\n]|\x1b\[[0-9;]*[A-HJKfGm])[  ]*[❯>][  ]?)((?:\x1b\[[0-9;]*m|[^\x1b\r\n])+)(?=[\r\n]|$|\x1b\[(?:[0-9;]*[HJKf]|\d*[ABE]))/g;
function sansSuggestion(brut) {
  return String(brut).replace(INVITE_BRUTE, (tout, invite, reste) => {
    const morceaux = reste.match(/\x1b\[[0-9;]*m|[^\x1b]+/g) || [];
    const etat = { gris: false, inverse: false };
    const garde = [];
    let fantome = false;
    for (let i = 0; i < morceaux.length; i++) {
      const m = morceaux[i];
      if (m.startsWith('\x1b')) { appliquerSgr(m, etat); garde.push(m); continue; }
      if (etat.gris) { fantome = true; continue; }
      // La case du curseur (un caractère en inverse) juste avant un texte grisé fait partie de la suggestion.
      if (etat.inverse && [...m].length === 1) {
        const apres = { ...etat };
        let j = i + 1;
        for (; j < morceaux.length && morceaux[j].startsWith('\x1b'); j++) appliquerSgr(morceaux[j], apres);
        if (apres.gris && j < morceaux.length) { fantome = true; continue; }
      }
      // Du texte normal après un texte grisé : ce n'était pas une suggestion (rien n'est retiré).
      if (fantome && m.trim()) return tout;
      garde.push(m);
    }
    const texte = morceaux.filter((m) => !m.startsWith('\x1b')).join('');
    return fantome && !/^\s*\d+\.\s/.test(texte) ? invite + garde.join('') : tout;
  });
}

function nettoyer(brut) {
  return sansSuggestion(brut)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[(\d*)C/g, (m, n) => ' '.repeat(Math.min(Number(n || 1), 8)))
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\[\d*(?:;\d*)?[HfAB]/g, '\n')
    .replace(/\x1b\[[0-9;?<>=!]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()*+][0-9A-Za-z]/g, '')
    .replace(/\x1b[0-9A-Za-z=>\\]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
    // Traits de cadre et de séparation : du décor, pas du texte.
    .replace(/[─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║]+/g, ' ')
    .replace(/[ \u00a0]{2,}/g, ' ')
    .replace(/\n[ \n]*\n/g, '\n');
}

// Avis du panneau des modifications (diff) de Claude Code : du décor, retiré du texte suivi. Un mot peut être séparé
// par des espaces en plus (sauts de colonne), jamais coupé.
const DECOR_DIFF = new RegExp([
  String.raw`Resize\s+your\s+terminal\s+to\s+at\s+least\s+\d+\s+columns\s+to\s+show\s+the\s+diff\s+panel`,
  String.raw`The\s+diff\s+panel\s+(?:shows\s+git\s+changes|isn['’]t\s+available\s+right\s+now|couldn['’]t\s+read\s+git\s+state)[^\n]*`,
  String.raw`Diff\s+(?:panel\s+(?:shown|hidden)|dialog\s+dismissed)`,
].join('|'), 'g');

function sansDecor(net) {
  return net.replace(DECOR_DIFF, ' ');
}

// Une ligne d'interface qui ne dit pas que Claude Code travaille : l'invite vide, le pied de page (mode, raccourcis,
// effort, avis de quota). Le pied de page d'un travail en cours (« esc to interrupt ») reste de l'activité.
const LIGNE_INTERFACE = /^\s*(?:[❯>]\s*|.*(?:shift\+tab to cycle|for shortcuts|← for agents|· \/effort|\/advisor|of your (?:weekly|daily|session|\d+-hour) limit).*)$/;

function activiteVisible(net) {
  return net.split('\n').some((l) => /\S/.test(l) && (/esc to interrupt/.test(l) || !LIGNE_INTERFACE.test(l)));
}

// Une séquence coupée en fin de morceau est gardée pour le morceau suivant.
function couperRetenue(brut) {
  const m = /\x1b(?:\[[0-9;?<>=!]*[ -/]*|\][^\x07\x1b]*\x1b?|[()*+])?$/.exec(brut);
  if (!m || m[0].length > RETENUE_MAX) return [brut, ''];
  return [brut.slice(0, m.index), m[0]];
}

function court(texte, max) {
  const t = String(texte).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

// ---------------------------------------------------------------------------
// Étapes et actions

const OUTILS_CODE = /^(Write|Edit|Update|MultiEdit|NotebookEdit|Create)$/;
const OUTILS_COMMANDE = /^(Bash|PowerShell|Shell)$/;
const PR_MERGE = /\bgh\s+pr\s+(?:create|merge)\b|\bgit\s+push\b|\bgit\s+merge\b/;
const MERGE = /\bgh\s+pr\s+merge\b/;
const TESTS_BUILD = new RegExp([
  String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|check|ci|verify)\b`,
  String.raw`\bnode\s+(?:--test|[\w./\\-]*test[\w.-]*\.(?:c|m)?js)\b`,
  String.raw`\bnpx\s+(?:vitest|jest|playwright|tsc|eslint)\b`,
  String.raw`\bcargo\s+(?:test|build|check|clippy|tauri)\b`,
  String.raw`\b(?:pytest|vitest|jest|tsc|gradlew?|xcodebuild|msbuild|electron-builder)\b`,
  String.raw`\bdotnet\s+(?:test|build)\b`,
  String.raw`\btauri\s+build\b`,
].join('|'));
// « ● Write(note.txt) », ou « Write(note.txt) » en tête de ligne quand la puce est arrivée seule juste avant.
const OUTIL = /[●⏺]\s?([A-Z][A-Za-z0-9_-]{1,40})\(([^\n]{0,240}?)\)/g;
const OUTIL_NU = /(?:^|\n)\s{0,3}(Write|Edit|Update|MultiEdit|NotebookEdit|Create|Read|Bash|PowerShell)\(([^\n]{0,240}?)\)/g;
const OUTIL_MCP = /[●⏺]\s?[a-z0-9_-]+ - ([A-Za-z0-9_-]{1,60}) \(MCP\)/g;
// La commande d'un appel Bash, sous sa description : « ⎿ $ node --test test.js ».
const COMMANDE = /⎿\s*(?:\$|PS>)\s+([^\n]{1,400})/g;
const RESULTAT_CODE = /⎿\s*(?:Updated|Wrote \d+ lines?|Added \d+ lines?|Removed \d+ lines?)/;
// Résumés de Claude Code 2.1 (« Committed ea969c6, pushed to master, ran 1 shell command ») et sorties de git, gh et
// des lanceurs de tests : ils restent lisibles même quand la ligne de commande a été redessinée en morceaux.
const RESUME_COMMIT = /\bCommitted [0-9a-f]{7,40}\b/;
const RESUME_PUSH = /\bpushed to [\w./-]+|\b[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}\s+\S+\s+->\s+\S+|\* \[new branch\]\s+\S+\s+->|github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|\b(?:Opened|Created) (?:PR|pull request)\b/;
const SORTIE_TESTS = /(?:^|\n)\s*(?:ℹ|#) (?:tests|pass) \d+|\bTest Files\s+\d+ passed|\btest result: (?:ok|FAILED)\b|\bTests:\s+\d+ (?:passed|failed)/;
const FUSIONNE = /\bMerged pull request\b|✓ Merged\b|\bwas already merged\b|\bMerged (?:PR|pull request) #?\d+/;
// Le bilan final de Claude dit souvent seul que la PR est fusionnée (la sortie de gh peut être repliée).
// Une adresse de PR GitHub (gh pr create, git push) : son numéro sert au bilan envoyé à Gemini.
const PR_ADRESSE = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,7})\b/g;
const BILAN_FUSIONNE = /\b(?:PR|pull request)\b[^.\n]{0,80}\b(?:fusionn\w*|mergée?s?|merged)\b|\b(?:fusionn\w*|mergée?s?|merged)\b[^.\n]{0,40}\b(?:PR|pull request|dans main|into main)\b/i;

function etapeCommande(cmd) {
  if (PR_MERGE.test(cmd)) return 3;
  if (TESTS_BUILD.test(cmd)) return 2;
  if (/\bgit\s+commit\b/.test(cmd)) return 1;
  return 0;
}

// « cd "E:/…/depot" && node --test test.js » se lit « node --test test.js ».
function commandeLisible(cmd) {
  return String(cmd).replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, '').trim();
}

// Fin d'un tour de Claude Code (« ✻ Baked for 4s · done 9:14 PM », « Worked for 2m 3s ») ; travail en cours
// (« esc to interrupt », un hook qui tourne). « (thought for 1s) », en minuscule, est du travail, pas une fin.
const FIN_TOUR = /\b[A-Z][a-z]+ for \d+(?:\.\d+)?[hms](?: \d+[ms])*(?: · done\b)?|· done \d{1,2}:\d{2}/g;
// La parenthèse de « (running PreToolUse hook » peut manquer (rendu partiel) : le nom du hook, lui, a une majuscule.
const TRAVAIL = /esc to interrupt|\(?running [A-Z][A-Za-z]+ hooks?\b/g;
// Une vraie question interactive : le pied d'un menu (« Enter to select · ↑/↓ to navigate · Esc to cancel », lettres
// parfois manquantes : « Esc to ancel »), ou (y/n). « Do you want to… » ne compte que suivi d'options numérotées.
const CHOIX = /Enter to (?:confirm|select)|Esc to\s+\S{0,2}ancel|↑\/↓ to|\(y\/n\)/g;
const PERMISSION = /Do you want to\b|Would you like to\b/g;
// Bannière facultative de Claude Code, affichée après la fin d'un tour (« Teach auto mode about your environment? »,
// avec un pied de menu « Enter to select »). Elle n'attend rien de l'utilisateur : sans cette règle, une session finie restait
// jaune « waiting · choice menu » et « Fermer les terminés » ne pouvait pas la fermer.
const BANNIERE_FACULTATIVE = /Teach\s+auto\s+mode\s+about\s+your\s+environment/g;
// Fin de tour avec des agents de fond encore au travail (les nombres sont écrits à part, en gras) : pas une fin.
const FOND = /Waiting\s+for\s+(?:\d+\s+background\s+agents?|\d+\s+dynamic\s+workflows?)(?:\s+and\s+\d+\s+dynamic\s+workflows?)?\s+to\s+finish/g;
// Ligne qui n'appartient plus au message de Claude : spinner, résultat d'outil, invite, pied de page.
const HORS_MESSAGE = /^\s*(?:[✻✶✽✢·*]\s*(?:$|\S*…|\d)|[⎿❯]|\S*…|.*(?:\brunning [A-Z][A-Za-z]+ hooks?\b|\b\d+(?:\.\d+)?k? tokens\b|\bthinking with \w+ effort\b|\bthought for \d|\besc to interrupt\b|\bWaiting\s+for\s+\d+\s+(?:background|dynamic)\b))/;
const RESUME_OUTIL = /^(?:Running|Ran|Reading|Read|Searching|Searched|Listing|Listed|Writing|Wrote|Updating|Updated|Fetching|Fetched|Calling|Called|Committed)\b.*(?:…|ctrl\+o|\b\d+ (?:shell )?(?:commands?|files?|patterns?|director(?:y|ies))\b)/;
const LIGNE_LISTE = /^\s*(?:\d+[.)]|[-•–]|[a-z]\))\s/;

function dernierIndex(texte, motif) {
  let i = -1;
  motif.lastIndex = 0;
  for (let m = motif.exec(texte); m; m = motif.exec(texte)) i = m.index;
  return i;
}

function indexChoix(texte) {
  let i = dernierIndex(texte, CHOIX);
  PERMISSION.lastIndex = 0;
  for (let m = PERMISSION.exec(texte); m; m = PERMISSION.exec(texte)) {
    if (/❯\s*1\.\s|\b1\. Yes\b/.test(texte.slice(m.index, m.index + 800))) i = Math.max(i, m.index);
  }
  return i;
}

function derniereQuestion(texte) {
  const phrases = texte.split(/(?<=[.!?:])\s+|\n|❯/).map((p) => p.trim()).filter(Boolean);
  for (let i = phrases.length - 1; i >= 0; i--) {
    if (/\?\s*$/.test(phrases[i]) && phrases[i].replace(/[^A-Za-zÀ-ÿ]/g, '').length >= 3) return court(phrases[i].replace(/^[●⏺❯>☐☒✔\s]+/, ''), QUESTION_MAX);
  }
  return null;
}

// Le dernier message de Claude avant `fin` : le dernier bloc à puce qui n'est pas un appel d'outil, coupé au spinner.
function dernierMessage(texte) {
  const blocs = texte.split(/[●⏺]/).slice(1);
  for (let i = blocs.length - 1; i >= 0; i--) {
    const lignes = blocs[i].split('\n');
    const garde = [];
    let k = 0;
    for (; k < lignes.length; k++) {
      if (k > 0 && HORS_MESSAGE.test(lignes[k])) break;
      garde.push(lignes[k].trim());
    }
    // Un bloc suivi d'un résultat d'outil (« ⎿ $ node … », « ⎿ Wrote 1 line ») est un appel d'outil.
    if (lignes.slice(k).some((l) => /^\s*⎿/.test(l))) continue;
    const message = garde.join('\n').trim();
    if (message.replace(/[^A-Za-zÀ-ÿ]/g, '').length < 3) continue;
    const une = message.replace(/\s+/g, ' ');
    if (/^[A-Z][A-Za-z0-9_-]{1,40}\(/.test(une) || /^[a-z0-9_-]+ - [A-Za-z0-9_-]+ \(MCP\)/.test(une) || RESUME_OUTIL.test(une)) continue;
    return message;
  }
  return null;
}

// Un message qui finit par une question : seule sa dernière phrase compte (une liste d'options peut la suivre).
// « Les tests passent ? Oui. PR fusionnée. » n'attend rien.
function questionFinale(message) {
  const lignes = message.split('\n').map((l) => l.trim()).filter(Boolean);
  while (lignes.length > 1 && LIGNE_LISTE.test(lignes[lignes.length - 1])) lignes.pop();
  const phrases = lignes.join(' ').split(/(?<=[.!?])\s+/).map((p) => p.trim()).filter(Boolean);
  const derniere = phrases[phrases.length - 1] || '';
  if (/\?\s*$/.test(derniere) && derniere.replace(/[^A-Za-zÀ-ÿ]/g, '').length >= 3) return court(derniere, QUESTION_MAX);
  return null;
}

// Ce qu'attend une session silencieuse, d'après la fin de sa sortie (déjà nettoyée).
// - choix : un menu ou une confirmation explicite, le pied de menu après la dernière fin de tour ;
// - question : le tour est fini et le dernier message de Claude se termine par une question ;
// - fini : le tour est fini sans question, Claude Code est revenu à son invite (travail rendu, rien de bloquant) ;
// - fond : le tour principal attend la fin d'agents de fond (« Waiting for 2 background agents to finish ») : du travail,
//   jamais une attente de réponse ;
// - silence : rien de tout cela (une commande longue, un rendu partiel).
function analyserAttente(queue) {
  const texte = queue.slice(-6000);
  const iFin = dernierIndex(texte, FIN_TOUR);
  const iTravail = dernierIndex(texte, TRAVAIL);
  let iChoix = indexChoix(texte);
  // Le pied de menu de la bannière facultative, venue après une fin de tour, n'est pas un choix à faire.
  if (iChoix !== -1 && iFin !== -1 && iChoix > iFin) {
    const iBanniere = dernierIndex(texte, BANNIERE_FACULTATIVE);
    // Écartée seulement si rien ne la suit que son propre menu : pas de nouveau message ni d'appel d'outil de Claude (puce).
    const apres = iBanniere > iFin && iBanniere < iChoix ? texte.slice(iBanniere, iChoix) : null;
    if (apres && apres.length < 800 && !/[●⏺]/.test(apres)) iChoix = -1;
  }
  const iFond = dernierIndex(texte, FOND);
  if (iChoix !== -1 && iChoix > iFin && iChoix > iTravail && iChoix > iFond) {
    const bloc = texte.slice(Math.max(0, iChoix - 1200), iChoix + 120);
    const options = [];
    for (const m of bloc.matchAll(/(?:^|[\s❯])(\d)\.\s([^\n❯]{1,70}?)(?=\s+\d\.\s|\s*❯|\n|$)/g)) {
      if (options.length < 6 && !options.some((o) => o.n === m[1])) options.push({ n: m[1], texte: court(m[2], 60) });
    }
    // L'option surlignée (après « ❯ ») : celle qu'Entrée valide. Le dialogue de confiance du dossier n'a pas de
    // numéros et commence par « No, exit » : y taper « 1 » ne choisit rien de sûr, seule Entrée (ou les flèches) compte.
    let surlignee = null;
    for (const m of bloc.matchAll(/❯\s*(?:\d\.\s*)?([^\n❯]{1,70})/g)) surlignee = court(m[1], 60);
    return { type: 'choix', texte: derniereQuestion(bloc) || 'Un menu attend ton choix (Entrée pour confirmer, Échap pour annuler).', options, surlignee };
  }
  if (iFond !== -1 && iFond > iFin) {
    FOND.lastIndex = iFond;
    return { type: 'fond', texte: court(FOND.exec(texte)[0], QUESTION_MAX), options: [] };
  }
  if (iFin !== -1 && iFin > iTravail) {
    const fin = queue.length - texte.length + iFin;
    const message = dernierMessage(queue.slice(Math.max(0, fin - 20000), fin));
    const question = message ? questionFinale(message) : null;
    if (question) return { type: 'question', texte: question, options: [] };
    return { type: 'fini', texte: message ? court(message, QUESTION_MAX) : 'Claude Code a fini son tour et est revenu à son invite.', options: [] };
  }
  return { type: 'silence', texte: 'Rien à l\'écran depuis quelques secondes.', options: [] };
}

// Le bilan d'une session : le dernier message de Claude avant la dernière fin de tour (pour la carte et Gemini).
function bilanFinal(queue) {
  const iFin = dernierIndex(queue, FIN_TOUR);
  if (iFin === -1) return null;
  const message = dernierMessage(queue.slice(Math.max(0, iFin - 20000), iFin));
  return message ? court(message, BILAN_MAX) : null;
}

function creerSuivi() {
  let retenue = '';
  let queue = '';
  let etape = 0;
  let action = null;
  let fusionne = false;
  let bilan = null;
  let pr = null;
  let version = 0;
  let cache = { version: -1, attente: null, bilan: false, fond: undefined };
  let activite = false;

  function examiner(texte) {
    let change = false;
    const monter = (n) => { if (n > etape) { etape = n; change = true; } };
    const agir = (lisible) => { if (lisible !== action) { action = lisible; change = true; } };
    for (const motif of [OUTIL, OUTIL_NU]) {
      for (const m of texte.matchAll(motif)) {
        const [, nom, args] = m;
        agir(court(`${nom} · ${args}`, ACTION_MAX));
        if (OUTILS_CODE.test(nom)) monter(1);
        else if (OUTILS_COMMANDE.test(nom)) {
          monter(etapeCommande(args));
          if (MERGE.test(args)) fusionne = true;
        }
      }
    }
    for (const m of texte.matchAll(OUTIL_MCP)) agir(court(`MCP · ${m[1]}`, ACTION_MAX));
    for (const m of texte.matchAll(COMMANDE)) {
      const cmd = commandeLisible(m[1]);
      agir(court(`Bash · ${cmd}`, ACTION_MAX));
      monter(etapeCommande(cmd));
      if (MERGE.test(cmd)) fusionne = true;
    }
    if (RESULTAT_CODE.test(texte) || RESUME_COMMIT.test(texte)) monter(1);
    if (SORTIE_TESTS.test(texte)) monter(2);
    if (RESUME_PUSH.test(texte)) monter(3);
    if (FUSIONNE.test(texte)) { fusionne = true; monter(3); }
    for (const m of texte.matchAll(PR_ADRESSE)) pr = Number(m[1]);
    return change;
  }

  return {
    // Renvoie true si l'étape ou la dernière action a changé.
    ajouter(brut) {
      const [complet, reste] = couperRetenue(retenue + brut);
      retenue = reste;
      const net = sansDecor(nettoyer(complet));
      // De l'activité : du texte qui n'est ni décor, ni invite, ni pied de page (un redessin à l'identique n'en est pas).
      activite = activiteVisible(net);
      if (!net) return false;
      const fenetre = queue.slice(-CHEVAUCHEMENT) + net;
      queue = (queue + net).slice(-QUEUE_MAX);
      version++;
      return examiner(fenetre);
    },
    // Le dernier morceau reçu montrait-il du travail (et pas seulement un redessin de l'invite, du pied de page ou d'un
    // avis) ? Le serveur ne relance le compteur de silence que dans ce cas.
    activite: () => activite,
    // Agents de fond au travail après la dernière fin de tour (et sans menu plus récent) : la session est « en cours ».
    // Renvoie la ligne lue (« Waiting for 2 background agents to finish »), sinon null.
    fond() {
      if (cache.version !== version) cache = { version, attente: null, bilan: false, fond: undefined };
      if (cache.fond === undefined) {
        const a = analyserAttente(queue);
        cache.fond = a.type === 'fond' ? a.texte : null;
      }
      return cache.fond;
    },
    enFond() { return this.fond() !== null; },
    // `session` : { vivante, inactive, code, arretDemande }.
    etat({ vivante = true, inactive = false, code = null, arretDemande = false } = {}) {
      if (cache.version !== version) cache = { version, attente: null, bilan: false, fond: undefined };
      let attente = null;
      // Silencieuse (ou finie) : on relit la fin de sa sortie, une fois par nouvelle sortie.
      if ((vivante && inactive) || !vivante) {
        if (!cache.attente) cache.attente = analyserAttente(queue);
        if (vivante) attente = cache.attente;
        if (!cache.bilan) {
          cache.bilan = true;
          const b = bilanFinal(queue);
          if (b) {
            bilan = b;
            if (BILAN_FUSIONNE.test(b)) { fusionne = true; if (etape < 3) etape = 3; }
          }
        }
      }
      let n = etape;
      // Terminé : le tour est fini sans question ni menu, et le chantier est allé jusqu'à la PR (ou au push) ; ou
      // Claude Code est sorti de lui-même avec le code 0.
      const tourFini = cache.attente && cache.attente.type === 'fini';
      if (vivante && inactive && tourFini && (fusionne || etape >= 3)) n = 4;
      if (!vivante && !arretDemande && code === 0) n = 4;
      if (!vivante && arretDemande && tourFini && (fusionne || etape >= 3)) n = 4;
      return { etape: n, etapeNom: ETAPES[n], action, attente, bilan, pr };
    },
    texte: () => queue,
  };
}

module.exports = { ETAPES, sansSuggestion, nettoyer, sansDecor, activiteVisible, couperRetenue, court, etapeCommande, commandeLisible, analyserAttente, bilanFinal, dernierMessage, questionFinale, creerSuivi };
