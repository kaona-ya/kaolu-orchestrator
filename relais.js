'use strict';
// Relais lancé par le serveur, dans une nouvelle console (`node relais.js <fichier de tâche>`) ou dans un terminal
// intégré au cockpit (`node relais.js <fichier de tâche> --integre`, pseudo-terminal ConPTY).
// Il relit la tâche (puis l'efface), revérifie le dépôt dans config.json (et son dossier sur le disque), les réglages de
// la carte contre leurs listes fermées et le compte dans config.json,
// puis démarre claude avec un tableau d'arguments, sans shell, dans le dossier du dépôt. Le compte
// ne change que l'environnement de claude.exe (CLAUDE_CONFIG_DIR, et pour un compte par clé API, ANTHROPIC_API_KEY lue
// ici dans son fichier local), jamais celui du système. La console est la sienne :
// Claude Code y tourne en mode interactif.
// En console, il attend Entrée à la fin ; intégré, il sort aussitôt avec le code de Claude Code (le cockpit l'affiche).
// (09/12) Une carte lancée dans le cockpit porte l'id de session tiré par le serveur (`--session-id`) : le cockpit relit
// le dernier message de Claude dans ce journal-là, et pas un autre.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const noyau = require('./noyau');

// Liste fermée : rien, ou seulement --integre, après le fichier de tâche.
const integre = process.argv[3] === noyau.ARG_INTEGRE;
const argumentsEnTrop = process.argv.length > 4 || (process.argv[3] !== undefined && !integre);

function terminer(message, code) {
  process.stdout.write(`\n${message}\n`);
  if (integre) {
    process.exit(code);
    return;
  }
  process.stdout.write('Appuie sur Entrée pour fermer.\n');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(0));
}

function principal() {
  // Ctrl+C appartient à Claude Code : le relais l'ignore pour ne pas mourir avant lui.
  process.on('SIGINT', () => {});
  process.title = 'Kaolu Orchestrator';
  if (argumentsEnTrop) throw new noyau.ErreurLanceur('arguments du relais hors liste');

  const tache = noyau.lireTache(process.argv[2]);
  const config = noyau.lireConfig();
  const modeles = noyau.modelesDisponibles(config);
  const base = noyau.trouverProfil(config.depots, tache.profil);
  // Le dossier du dépôt est revérifié sur le disque (dossier réel, pas une jonction, avec un .git).
  noyau.verifierDossier(base.dossier, `dépôt ${base.id}`);
  // Les réglages de la carte (modèle, effort, worktree) sont revérifiés contre leurs listes fermées.
  const profil = noyau.appliquerReglages(base, tache.reglages, modeles);
  const compte = noyau.trouverCompte(noyau.chargerComptes(), tache.compte);
  // Orchestrateur Claude : lecture seule (mode plan, outils Read, Grep, Glob), jamais de worktree, aucun marqueur.
  const orchestrateur = tache.orchestrateur !== undefined;
  const args = orchestrateur
    ? noyau.construireArgsOrchestrateur(profil, tache.prompt, tache.orchestrateur.sessionId, modeles)
    : noyau.construireArgs(profil, tache.prompt, new Date(tache.cree), tache.session, modeles);
  const claude = noyau.trouverClaude();
  const dossierConfig = noyau.assurerDossierConfig(compte);
  const env = noyau.construireEnv(compte);
  // Compte par clé API : le SEUL endroit où la clé est lue (fichier local, hors du dépôt) et posée, dans l'environnement
  // de claude uniquement. Elle n'est jamais écrite à l'écran, dans un journal ni dans la tâche. construireEnv a déjà
  // retiré toute clé héritée : un compte abonnement n'en reçoit donc aucune.
  const api = compte.cleApi === noyau.CLE_API_FICHIER;
  if (api) env[noyau.VARIABLE_CLE_API] = noyau.lireCleApi(compte);

  process.title = `Claude - ${profil.label} - ${compte.id}`;
  process.stdout.write(
    `Kaolu Orchestrator : ${orchestrateur ? noyau.ORCH_NOM : profil.label}${integre ? ' (terminal intégré au cockpit)' : ''}\n` +
    `  dossier  ${profil.dossier}\n` +
    `  worktree ${profil.worktree && !orchestrateur ? 'oui' : 'non'}\n` +
    (orchestrateur ? `  droits   lecture seule (mode plan, outils ${noyau.ORCH_OUTILS})\n` : '') +
    `  modèle   ${profil.modele}\n` +
    `  effort   ${profil.effort}\n` +
    `  compte   ${compte.label}\n` +
    `  config   ${dossierConfig ? `${noyau.VARIABLE_CONFIG}=${dossierConfig}` : 'par défaut (~/.claude)'}\n` +
    (api ? `  clé API  ${noyau.VARIABLE_CLE_API} posée depuis le fichier local (jamais affichée)\n` : '') +
    `  prompt   ${tache.prompt.length} caractères\n\n`,
  );

  // Marqueur de session : tant qu'il existe et que ce relais vit, le cockpit sait qu'une session occupe ce dossier
  // (« Tout lancer » et les lancements suivants exigent alors Worktree = Oui). Effacé dès la fin de Claude Code ;
  // une console fermée brutalement laisse un marqueur que le cockpit efface (relais mort).
  // L'orchestrateur, en lecture seule, n'occupe pas le dossier : pas de marqueur.
  const marqueur = orchestrateur ? null : noyau.ecrireMarqueur({ profil: profil.id, dossier: profil.dossier, worktree: profil.worktree, tache: path.basename(process.argv[2]) });
  const effacerMarqueur = () => { if (!marqueur) return; try { fs.unlinkSync(marqueur); } catch { /* déjà effacé */ } };
  process.on('exit', effacerMarqueur);

  const enfant = spawn(claude, args, { cwd: profil.dossier, env, stdio: 'inherit', shell: false, windowsHide: false });
  enfant.on('error', (e) => { effacerMarqueur(); terminer(`Claude Code n'a pas démarré : ${e.message}`, 1); });
  enfant.on('exit', (code) => { effacerMarqueur(); terminer(`Session Claude Code terminée (code ${code}).`, Number.isInteger(code) ? code : 1); });
}

try {
  principal();
} catch (e) {
  terminer(`Lancement refusé : ${e.message}`, 1);
}
