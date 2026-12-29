'use strict';
// Règles des raccourcis clavier, partagées par la page (raccourcis.js) et le processus principal (coquille.js).
// Une combinaison s'écrit « Ctrl+Maj+K » : modificateurs dans l'ordre Ctrl, Alt, Maj, Meta, puis une touche.

(function (racine, fabrique) {
  if (typeof module === 'object' && module.exports) module.exports = fabrique();
  else racine.KaonaRaccourcisRegles = fabrique();
})(typeof self !== 'undefined' ? self : this, function () {
  const MODIFICATEURS = ['Ctrl', 'Alt', 'Maj', 'Meta'];
  const TOUCHES_NOMMEES = ['Espace', 'Tab', 'Entrée', 'Haut', 'Bas', 'Gauche', 'Droite', 'Début', 'Fin', 'PageHaut', 'PageBas', 'Inser', 'Suppr', 'ImprÉcran'];
  const TOUCHE = new RegExp('^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|' + TOUCHES_NOMMEES.join('|') + ')$');

  // Valeurs par défaut des autres applications de la suite : un raccourci global ne peut pas les reprendre.
  const DEFAUTS_SUITE = [
    ['Ctrl+Meta+Espace', 'Kaolu Voice : mains libres'],
    ['ImprÉcran', 'Kaolu Capture : capturer une zone'],
    ['Maj+ImprÉcran', 'Kaolu Capture : enregistrer une zone en vidéo'],
    ['Ctrl+ImprÉcran', 'Kaolu Capture : sauver le replay'],
    ['Meta+Maj+2', 'Kaolu Capture : capturer une zone'],
    ['Meta+Maj+7', 'Kaolu Capture : enregistrer une zone en vidéo'],
    ['Meta+Maj+8', 'Kaolu Capture : sauver le replay'],
    ['Alt+Espace', 'Kaolu Ring : afficher la roue'],
  ];

  // Combinaisons que le système ou le navigateur gardent pour eux.
  const RESERVEES = ['Alt+F4', 'Ctrl+Alt+Suppr', 'Meta+L', 'Meta+D', 'Meta+Tab', 'Alt+Tab', 'Ctrl+W', 'Ctrl+Q', 'Ctrl+R', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+A'];

  function decouper(combo) {
    if (typeof combo !== 'string' || !combo || combo.length > 40) return null;
    const morceaux = combo.split('+');
    const touche = morceaux.pop();
    if (!TOUCHE.test(touche)) return null;
    const mods = morceaux;
    if (new Set(mods).size !== mods.length || !mods.every((m) => MODIFICATEURS.includes(m))) return null;
    const ordre = MODIFICATEURS.filter((m) => mods.includes(m));
    if (ordre.join('+') !== mods.join('+')) return null;
    return { mods: ordre, touche };
  }

  function normaliser(combo) {
    const d = decouper(combo);
    return d ? [...d.mods, d.touche].join('+') : null;
  }

  // Combinaison tapée → texte, ou null tant qu'il ne manque que la touche principale.
  // « Meta » désigne la touche Windows ou Commande selon le système.
  function depuisEvenement(ev) {
    const mods = [];
    if (ev.ctrlKey) mods.push('Ctrl');
    if (ev.altKey) mods.push('Alt');
    if (ev.shiftKey) mods.push('Maj');
    if (ev.metaKey) mods.push('Meta');
    const touche = nomTouche(ev);
    if (!touche) return { mods, touche: null, combo: null };
    return { mods, touche, combo: [...mods, touche].join('+') };
  }

  const PAR_CODE = {
    Space: 'Espace', Tab: 'Tab', Enter: 'Entrée', ArrowUp: 'Haut', ArrowDown: 'Bas', ArrowLeft: 'Gauche', ArrowRight: 'Droite',
    Home: 'Début', End: 'Fin', PageUp: 'PageHaut', PageDown: 'PageBas', Insert: 'Inser', Delete: 'Suppr', PrintScreen: 'ImprÉcran',
  };
  function nomTouche(ev) {
    const code = String(ev.code || '');
    if (PAR_CODE[code]) return PAR_CODE[code];
    const f = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
    if (f) return 'F' + f[1];
    const chiffre = /^(?:Digit|Numpad)([0-9])$/.exec(code);
    if (chiffre) return chiffre[1];
    // Lettres : la lettre affichée par la disposition (AZERTY, QWERTZ…), pas la position physique.
    if (typeof ev.key === 'string' && /^[a-zA-Z]$/.test(ev.key)) return ev.key.toUpperCase();
    return null;
  }

  // { ok: true } ou { ok: false, raison } (en français : l'interface la traduit).
  function valider(combo, { plateforme = 'win32' } = {}) {
    const d = decouper(combo);
    if (!d) return { ok: false, raison: 'Combinaison non reconnue.' };
    const { mods, touche } = d;
    const sansMod = mods.length === 0;
    const fonction = /^F\d+$/.test(touche) || touche === 'ImprÉcran';
    if (sansMod && !fonction) return { ok: false, raison: 'Ajoute au moins une touche Ctrl, Alt, Maj ou Meta : une lettre seule serait tapée dans les champs.' };
    if (mods.length === 1 && mods[0] === 'Maj' && !fonction) return { ok: false, raison: 'Maj seule avec une lettre sert à écrire en majuscules : ajoute Ctrl ou Alt.' };
    // Sur AZERTY, Ctrl+Alt est AltGr : il tape @, # ou €.
    if (mods.includes('Ctrl') && mods.includes('Alt') && !mods.includes('Meta') && /^[A-Z0-9]$/.test(touche)) return { ok: false, raison: 'Ctrl+Alt+lettre est AltGr sur un clavier AZERTY et tape des symboles (@, #, €) : choisis une autre combinaison.' };
    // Sur Mac, Option+lettre tape un caractère.
    if (plateforme === 'darwin' && mods.includes('Alt') && !mods.includes('Ctrl') && !mods.includes('Meta') && /^[A-Z0-9]$/.test(touche)) return { ok: false, raison: 'Option+lettre tape un caractère sur Mac : choisis une autre combinaison.' };
    const texte = [...mods, touche].join('+');
    if (RESERVEES.includes(texte)) return { ok: false, raison: 'Cette combinaison est gardée par le système ou le navigateur.' };
    return { ok: true };
  }

  // Autre application de la suite qui garde déjà cette combinaison par défaut, ou null.
  function conflitSuite(combo) {
    const norm = normaliser(combo);
    const hit = DEFAUTS_SUITE.find(([c]) => c === norm);
    return hit ? hit[1] : null;
  }

  // Forme attendue par globalShortcut d'Electron.
  function versElectron(combo) {
    const d = decouper(combo);
    if (!d) return null;
    const nom = { Ctrl: 'Ctrl', Alt: 'Alt', Maj: 'Shift', Meta: 'Super' };
    const touches = { Espace: 'Space', Entrée: 'Return', Haut: 'Up', Bas: 'Down', Gauche: 'Left', Droite: 'Right', Début: 'Home', Fin: 'End', PageHaut: 'PageUp', PageBas: 'PageDown', Inser: 'Insert', Suppr: 'Delete', ImprÉcran: 'PrintScreen' };
    return [...d.mods.map((m) => nom[m]), touches[d.touche] || d.touche].join('+');
  }

  return { MODIFICATEURS, decouper, normaliser, depuisEvenement, valider, conflitSuite, versElectron };
});
