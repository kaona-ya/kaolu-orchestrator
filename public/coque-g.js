'use strict';
// Coque de la suite Kaona (direction G) : boutons de la fenêtre de bureau. Dans un navigateur, window.kaonaFenetre
// n'existe pas et rien n'est ajouté.
(() => {
  const pont = window.kaonaFenetre;
  const racine = document.documentElement;
  const SVG = 'http://www.w3.org/2000/svg';

  function icone(chemins, classe) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 10 10');
    svg.setAttribute('aria-hidden', 'true');
    if (classe) svg.setAttribute('class', classe);
    for (const d of chemins) {
      const p = document.createElementNS(SVG, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  function bouton(classe, libelle, svg, action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = classe;
    b.setAttribute('aria-label', libelle);
    b.title = libelle;
    b.append(svg);
    b.addEventListener('click', action);
    return b;
  }

  const tr = (t) => (window.KaonaLangue ? window.KaonaLangue.t(t) : t);

  function boutonsFenetre() {
    const zone = document.getElementById('boutons-fenetre');
    if (!pont || !zone) return;
    const mac = pont.plateforme === 'darwin';
    racine.dataset.os = mac ? 'mac' : 'win';
    zone.className = mac ? 'kg-wc kg-wc--mac' : 'kg-wc';
    const maj = (agrandie) => {
      racine.dataset.agrandie = agrandie ? '1' : '0';
      const max = zone.querySelector('[data-role="agrandir"]');
      if (max && !mac) max.replaceChildren(icone(agrandie ? ['M2.5 0.5h7v7', 'M0.5 2.5h7v7h-7z'] : ['M0.5 0.5h9v9h-9z']));
    };
    if (mac) {
      const sym = { fermer: ['M2 2l6 6', 'M8 2l-6 6'], reduire: ['M2 5h6'], agrandir: ['M2 8V2h6', 'M8 2v6H2'] };
      const defs = [['fermer', 'Fermer', pont.fermer], ['reduire', 'Réduire', pont.reduire], ['agrandir', 'Agrandir', pont.agrandir]];
      // Ordre vert, jaune, rouge : Fermer dans le coin, comme sous Windows.
      for (const [role, libelle, action] of [defs[2], defs[1], defs[0]]) {
        const b = bouton(`kg-mac kg-mac--${role}`, tr(libelle), icone(sym[role]), () => action());
        b.dataset.role = role;
        zone.append(b);
      }
    } else {
      const defs = [
        ['reduire', 'Réduire', ['M0.5 5h9'], pont.reduire],
        ['agrandir', 'Agrandir', ['M0.5 0.5h9v9h-9z'], pont.agrandir],
        ['fermer', 'Fermer', ['M0.5 0.5l9 9', 'M9.5 0.5l-9 9'], pont.fermer],
      ];
      for (const [role, libelle, chemins, action] of defs) {
        const b = bouton(`kg-wcb kg-wcb--${role}`, tr(libelle), icone(chemins), () => action());
        b.dataset.role = role;
        zone.append(b);
      }
    }
    zone.hidden = false;
    pont.estAgrandie().then(maj).catch(() => {});
    pont.surAgrandie(maj);
  }

  // Barre de gauche et panneau de droite : largeur réglable par leur bord, gardée sur ce poste, double-clic pour revenir à
  // la largeur d'origine ; en lecture de droite à gauche, le sens du glissement est inversé.
  function poignee(parent, { cle, variable, min, max, defaut, cote }) {
    const prise = document.createElement('div');
    prise.className = `kg-grip kg-grip--${cote}`;
    prise.setAttribute('role', 'separator');
    prise.setAttribute('aria-orientation', 'vertical');
    parent.append(prise);
    const mesure = () => Math.min(max, Math.max(min, Number.parseInt(racine.style.getPropertyValue(variable), 10) || defaut));
    const poser = (l, garder) => {
      const largeur = Math.round(Math.min(max, Math.max(min, l)));
      racine.style.setProperty(variable, `${largeur}px`);
      if (garder) { try { window.localStorage.setItem(cle, String(largeur)); } catch { /* stockage refusé */ } }
    };
    try {
      const garde = Number(window.localStorage.getItem(cle));
      if (Number.isFinite(garde) && garde >= min && garde <= max) racine.style.setProperty(variable, `${garde}px`);
    } catch { /* stockage refusé */ }
    prise.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const depart = ev.clientX;
      const base = prise.parentElement.getBoundingClientRect().width;
      const sens = (document.documentElement.dir === 'rtl' ? -1 : 1) * (cote === 'droite' ? 1 : -1);
      prise.setPointerCapture(ev.pointerId);
      racine.classList.add('kg-redim');
      const bouge = (e) => poser(base + sens * (e.clientX - depart), false);
      const fin = () => {
        prise.removeEventListener('pointermove', bouge);
        prise.removeEventListener('pointerup', fin);
        prise.removeEventListener('pointercancel', fin);
        racine.classList.remove('kg-redim');
        poser(mesure(), true);
      };
      prise.addEventListener('pointermove', bouge);
      prise.addEventListener('pointerup', fin);
      prise.addEventListener('pointercancel', fin);
    });
    prise.addEventListener('dblclick', () => {
      racine.style.removeProperty(variable);
      try { window.localStorage.removeItem(cle); } catch { /* stockage refusé */ }
    });
  }

  function panneauxRedimensionnables() {
    const barre = document.getElementById('barre-laterale');
    const details = document.getElementById('panneau-details');
    if (barre) poignee(barre, { cle: 'largeur-barre', variable: '--side-w', min: 200, max: 340, defaut: 232, cote: 'droite' });
    if (details) poignee(details, { cle: 'largeur-details', variable: '--kg-details-w', min: 240, max: 480, defaut: 300, cote: 'gauche' });
  }

  window.KaonaCoque = { };
  boutonsFenetre();
  panneauxRedimensionnables();
})();
