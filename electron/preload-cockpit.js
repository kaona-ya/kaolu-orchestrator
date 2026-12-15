'use strict';
// Pont minimal de la fenêtre du cockpit : les boutons de la fenêtre (réduire, agrandir, fermer), les poignées de
// redimensionnement dessinées par la page et les raccourcis « partout ». Rien d'autre n'est exposé : ni fichier, ni processus, ni réseau. Chaque message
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
  // Raccourcis « partout » : la page envoie sa liste { id, combo } et reçoit, par id, si chacun a pu être enregistré.
  raccourcisGlobaux: (liste) => ipcRenderer.invoke(CANAL + 'raccourcis', liste),
  surRaccourci: (rappel) => {
    const ecoute = (_e, id) => { if (typeof id === 'string') rappel(id); };
    ipcRenderer.on(CANAL + 'raccourci', ecoute);
    return () => ipcRenderer.removeListener(CANAL + 'raccourci', ecoute);
  },
}));
