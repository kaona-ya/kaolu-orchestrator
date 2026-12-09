'use strict';
// `npm install` ou `npm ci` (postinstall) : télécharge le binaire d'Electron s'il manque. Depuis Electron 45, le paquet npm ne le fait plus
// de lui-même ; son install.js vérifie l'archive contre les empreintes publiées (checksums.json) avant de la déballer.
// Sans le paquet electron (npm ci --omit=dev), rien à faire : le cockpit garde son mode navigateur.

const fs = require('fs');
const path = require('path');

let dossier;
try {
  dossier = path.dirname(require.resolve('electron/package.json'));
} catch {
  console.log('[kaona] electron absent : application de bureau non installée (le mode navigateur reste disponible).');
  process.exit(0);
}
const chemin = path.join(dossier, 'path.txt');
const binaire = fs.existsSync(chemin) ? path.join(dossier, 'dist', fs.readFileSync(chemin, 'utf8').trim()) : null;
if (binaire && fs.existsSync(binaire)) {
  console.log(`[kaona] Electron déjà installé : ${binaire}`);
  process.exit(0);
}
console.log('[kaona] téléchargement du binaire d\'Electron (empreintes vérifiées)…');
require(path.join(dossier, 'install.js'));
