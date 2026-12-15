'use strict';
// Pont minimal de la fenêtre du cockpit : les boutons de la fenêtre (réduire, agrandir, fermer) et les poignées de
// redimensionnement dessinés par la page. Rien d'autre n'est exposé : ni fichier, ni processus, ni réseau. Chaque message
// est vérifié côté processus principal (coquille.js : expéditeur, bord, nombres).
const { contextBridge, ipcRenderer } = require('electron');

const CANAL = 'kaona-fenetre:';
const envoyer = (nom, ...args) => ipcRenderer.send(CANAL + nom, ...args);

contextBridge.exposeInMainWorld('kaonaFenetre', Object.freeze({
  plateforme: process.platform,
  reduire: () => envoyer('reduire'),
  agrandir: () => envoyer('agrandir'),
  fermer: () => envoyer('fermer'),
  estAgrandie: () => ipcRenderer.invoke(CANAL + 'agrandie'),
  surAgrandie: (rappel) => {
    const ecoute = (_e, agrandie) => rappel(Boolean(agrandie));
    ipcRenderer.on(CANAL + 'etat', ecoute);
    return () => ipcRenderer.removeListener(CANAL + 'etat', ecoute);
  },
  redimDebut: (bord, x, y) => envoyer('redim-debut', bord, x, y),
  redimMouvement: (x, y) => envoyer('redim-mouvement', x, y),
  redimFin: () => envoyer('redim-fin'),
}));
