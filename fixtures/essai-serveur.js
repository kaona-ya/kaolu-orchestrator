'use strict';
// Serveur d'essai de test-bureau.js (jamais utilisé par l'application) : le vrai serveur du cockpit (serveur.demarrer),
// branché sur le canal IPC comme en mode --coquille (brancherCoquille), mais avec un faux relais à la place de
// relais.js (aucun Claude Code ne démarre) et des dossiers temporaires.
// `node essai-serveur.js --coquille <dossier d'essai>` : le faux relais écrit ses pid (et celui de son petit-enfant) dans
// <dossier>/pids.json ; il ignore Ctrl+C, pour que l'arrêt aille jusqu'à l'arbre de processus tué.
// Les données de l'application (config.json, tâches) vont dans <dossier>/donnees : jamais dans le vrai dossier de
// données de ce poste. config.json d'essai : un seul dépôt, « essai », un faux dépôt Git dans <dossier>/depot.

const fs = require('fs');
const path = require('path');

const brut = process.argv[process.argv.length - 1];
if (!process.argv.includes('--coquille') || typeof process.send !== 'function' || !path.isAbsolute(brut) || !fs.existsSync(brut)) {
  console.error('usage : node essai-serveur.js --coquille <dossier d\'essai existant>, avec un canal IPC');
  process.exit(2);
}
// Le chemin réel (noms courts de Windows, /private du Mac) : le dossier d'un dépôt est comparé à son realpath.
const dossier = fs.realpathSync.native(brut);
const donnees = path.join(dossier, 'donnees');
process.env.KAONA_ORCHESTRATOR_DATA_DIR = donnees;
const serveur = require('../serveur');

const depot = path.join(dossier, 'depot');
fs.mkdirSync(path.join(depot, '.git'), { recursive: true });
fs.mkdirSync(donnees, { recursive: true });
const fichierConfig = path.join(donnees, 'config.json');
if (!fs.existsSync(fichierConfig)) {
  fs.writeFileSync(fichierConfig, `${JSON.stringify({
    version: 1,
    langue: 'fr',
    depots: [{ id: 'essai', label: 'Essai', dossier: depot, worktree: false, modele: 'sonnet', effort: 'medium' }],
  }, null, 2)}\n`);
}

const fauxRelais = path.join(dossier, 'faux-relais.js');
fs.writeFileSync(fauxRelais, [
  "'use strict';",
  "const fs = require('fs');",
  "const { spawn } = require('child_process');",
  'try { fs.unlinkSync(process.argv[2]); } catch { /* tâche déjà effacée */ }',
  "process.on('SIGINT', () => {});",
  "const enfant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
  `fs.writeFileSync(${JSON.stringify(path.join(dossier, 'pids.json'))}, JSON.stringify({ relais: process.pid, petitEnfant: enfant.pid }));`,
  "process.stdout.write('faux relais prêt\\n');",
  'setInterval(() => {}, 1000);',
].join('\n'));

serveur.demarrer({
  ouvrirNavigateur: false,
  journal: () => {},
  dossierActifs: path.join(donnees, 'taches'),
  fichierOrdresLocaux: path.join(donnees, 'ordres.json'),
  fichierConfig,
  dossierCaptures: path.join(donnees, 'captures'),
  relaisPty: fauxRelais,
}).then((s) => {
  process.on('exit', () => s.terminaux.fermerToutSync());
  serveur.brancherCoquille(s, process);
}, (e) => {
  process.send({ t: 'erreur', message: e.message });
  process.exit(1);
});
