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
      // Fenêtre arrondie par la page : Windows, hors fenêtre agrandie.
      if (!mac && !agrandie) racine.dataset.round = '1'; else delete racine.dataset.round;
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
    if (!mac) racine.dataset.round = '1';
    pont.estAgrandie().then(maj).catch(() => {});
    pont.surAgrandie(maj);
  }

  // Barre de gauche et panneau de droite : largeur réglable par leur bord, gardée sur ce poste, double-clic pour revenir à
  // la largeur d'origine ; en lecture de droite à gauche, le sens du glissement est inversé.
  // Gardées par le serveur (config.json) : le port change à chaque lancement, le stockage de la page ne survit pas.
  const largeursGardees = {};
  const metaLargeurs = document.querySelector('meta[name="largeurs"]');
  for (const part of ((metaLargeurs && metaLargeurs.content) || '').split(';')) {
    const [k, v] = part.split('=');
    if (k && Number.isFinite(Number(v))) largeursGardees[k] = Number(v);
  }
  function garderLargeur(cle, largeur) {
    if (largeur === null) delete largeursGardees[cle]; else largeursGardees[cle] = largeur;
    if (window.KaonaApi) window.KaonaApi('/api/preferences/largeurs', { largeurs: { ...largeursGardees } }).catch(() => { /* signalé par KaonaApi */ });
  }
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
      if (garder) garderLargeur(cle, largeur);
    };
    const garde = Number(largeursGardees[cle]);
    if (Number.isFinite(garde) && garde >= min && garde <= max) racine.style.setProperty(variable, `${garde}px`);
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
      garderLargeur(cle, null);
    });
  }

  function panneauxRedimensionnables() {
    const barre = document.getElementById('barre-laterale');
    const details = document.getElementById('panneau-details');
    if (barre) poignee(barre, { cle: 'largeur-barre', variable: '--side-w', min: 248, max: 360, defaut: 264, cote: 'droite' });
    if (details) poignee(details, { cle: 'largeur-details', variable: '--kg-details-w', min: 240, max: 480, defaut: 300, cote: 'gauche' });
  }

  // Infobulle de verre des entrées de la barre repliée en rail : le libellé, à droite de l'icône. Le verre floute ce
  // qu'il recouvre ; aucun parent n'a de backdrop-filter. L'infobulle native est mise de côté le temps du survol.
  function infobulleRail() {
    const barre = document.getElementById('barre-laterale');
    if (!barre) return;
    const bulle = document.createElement('div');
    bulle.className = 'kg-tip';
    bulle.setAttribute('role', 'tooltip');
    bulle.hidden = true;
    document.body.append(bulle);
    const repliee = () => getComputedStyle(barre).width === getComputedStyle(racine).getPropertyValue('--kg-rail-w').trim();
    let actif = null;
    const cacher = () => {
      bulle.hidden = true;
      if (actif && actif.dataset.titre !== undefined) { actif.title = actif.dataset.titre; delete actif.dataset.titre; }
      actif = null;
    };
    const montrer = (el) => {
      if (!repliee()) return;
      const texte = (el.dataset.titre !== undefined ? '' : (el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild.nodeValue : el.textContent)).trim() || el.getAttribute('aria-label') || '';
      if (!texte) return;
      if (el.title) { el.dataset.titre = el.title; el.removeAttribute('title'); }
      actif = el;
      bulle.textContent = texte;
      bulle.hidden = false;
      const r = el.getBoundingClientRect();
      const rtl = document.documentElement.dir === 'rtl';
      bulle.style.top = `${Math.round(r.top + r.height / 2 - bulle.offsetHeight / 2)}px`;
      if (rtl) { bulle.style.right = `${Math.round(window.innerWidth - r.left + 10)}px`; bulle.style.left = 'auto'; } else { bulle.style.left = `${Math.round(r.right + 10)}px`; bulle.style.right = 'auto'; }
    };
    barre.addEventListener('pointerover', (e) => { const el = e.target.closest('.kad-nav__item'); if (el && el !== actif) { cacher(); montrer(el); } });
    barre.addEventListener('pointerout', (e) => { if (!barre.contains(e.relatedTarget) || !e.relatedTarget.closest('.kad-nav__item')) cacher(); });
    barre.addEventListener('focusin', (e) => { const el = e.target.closest('.kad-nav__item'); if (el && e.target.matches(':focus-visible')) montrer(el); });
    barre.addEventListener('focusout', cacher);
    barre.addEventListener('click', cacher);
  }

  // Poignées de redimensionnement (fenêtre transparente de Windows : plus de cadre natif).
  function poignees() {
    if (!pont || pont.plateforme === 'darwin') return;
    for (const bord of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
      const p = document.createElement('div');
      p.className = `kg-rz kg-rz--${bord}`;
      p.setAttribute('aria-hidden', 'true');
      p.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        p.setPointerCapture(ev.pointerId);
        pont.redimDebut(bord, ev.screenX, ev.screenY);
        const bouge = (e) => pont.redimMouvement(e.screenX, e.screenY);
        const fin = () => {
          p.removeEventListener('pointermove', bouge);
          p.removeEventListener('pointerup', fin);
          p.removeEventListener('pointercancel', fin);
          pont.redimFin();
        };
        p.addEventListener('pointermove', bouge);
        p.addEventListener('pointerup', fin);
        p.addEventListener('pointercancel', fin);
      });
      document.body.append(p);
    }
  }

  // Raccourcis : chaque touche dans sa petite touche (« Ctrl », « Maj », « I »), fond discret, sans cadre épais.
  function touches() {
    const maj = tr('Maj');
    for (const zone of document.querySelectorAll('[data-touches]')) {
      zone.replaceChildren(...zone.dataset.touches.split('+').map((t) => {
        const k = document.createElement('kbd');
        k.textContent = t === 'Maj' ? maj : t;
        return k;
      }));
    }
  }

  // Barres de défilement intelligentes : jamais visibles en permanence, seulement pendant que la zone défile (et sous
  // le pointeur). L'événement scroll ne remonte pas : on l'écoute en phase de capture.
  const MINUTEURS = new WeakMap();
  document.addEventListener('scroll', (ev) => {
    const el = ev.target === document ? document.documentElement : ev.target;
    if (!el || !el.classList) return;
    el.classList.add('kg-defile');
    clearTimeout(MINUTEURS.get(el));
    MINUTEURS.set(el, setTimeout(() => el.classList.remove('kg-defile'), 900));
  }, true);


  // Boutons Aura : le libellé vit dans un <span class="k-lab">. Les boutons dont le texte est réécrit par les vues
  // (textContent) ou créés par elles retrouvent leur enveloppe ici.
  function envelopper(b) {
    for (const n of Array.from(b.childNodes)) {
      if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
      const lab = document.createElement("span");
      lab.className = "k-lab";
      b.replaceChild(lab, n);
      lab.append(n);
    }
  }
  function etiquettes() {
    const tout = (racine) => {
      if (racine.nodeType !== 1) return;
      if (racine.matches(".k-aura, .k-liquid")) envelopper(racine);
      for (const b of racine.querySelectorAll(".k-aura, .k-liquid")) envelopper(b);
    };
    tout(document.body);
    new MutationObserver((lots) => {
      for (const lot of lots) {
        if (lot.type === "childList" && lot.target.nodeType === 1) {
          const cible = lot.target.closest(".k-aura, .k-liquid");
          if (cible) envelopper(cible);
          for (const n of lot.addedNodes) tout(n);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  // Sélecteurs à bulle : chaque groupe porte sa bulle (.k-seg__th) et ses libellés (.k-lab),
  // y compris quand l'appli le reconstruit (replaceChildren).
  function segments() {
    const ajuster = (seg) => {
      if (!seg.querySelector(":scope > .k-seg__th")) {
        const th = document.createElement("span");
        th.className = "k-seg__th";
        seg.prepend(th);
      }
      for (const b of seg.querySelectorAll(":scope > button")) envelopper(b);
    };
    const tout = (racine) => {
      if (racine.nodeType !== 1) return;
      if (racine.matches(".k-seg")) ajuster(racine);
      for (const s of racine.querySelectorAll(".k-seg")) ajuster(s);
    };
    tout(document.body);
    new MutationObserver((lots) => {
      for (const lot of lots) {
        if (lot.type !== "childList" || lot.target.nodeType !== 1) continue;
        const seg = lot.target.closest(".k-seg");
        if (seg) ajuster(seg);
        for (const n of lot.addedNodes) tout(n);
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  // Couleur d'accent : indépendante du thème, gardée sur ce poste. Elle pilote --kg-tint partout.
  const TEINTES = [
    ["#a99bff", "Violet"], ["#7db4ff", "Bleu"], ["#5fd0c4", "Turquoise"], ["#7fd88f", "Vert"],
    ["#f0c76c", "Ambre"], ["#ff9f70", "Orange"], ["#ff7f9f", "Rose"], ["#c9ccd8", "Gris"],
  ];
  function poserTeinte(hex) {
    const racine = document.documentElement.style;
    if (!hex || hex === TEINTES[0][0]) {
      for (const k of ["--kg-tint", "--kad-accent", "--kad-accent-soft"]) racine.removeProperty(k);
      return;
    }
    racine.setProperty("--kg-tint", hex);
    racine.setProperty("--kad-accent", hex);
    racine.setProperty("--kad-accent-soft", "color-mix(in srgb, " + hex + " 16%, transparent)");
  }
  function teintes() {
    // Posée par le serveur dans <meta name="accent"> (config.json) : le port change à chaque lancement, le stockage de la page ne survit pas.
    let courante = TEINTES[0][0];
    const meta = document.querySelector('meta[name="accent"]');
    const posee = meta && meta.content;
    if (TEINTES.some((t) => t[0] === posee)) courante = posee;
    poserTeinte(courante);
    const groupe = document.getElementById("parametres-accent");
    if (!groupe) return;
    const boutons = TEINTES.map(([hex, nom]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "k-teinte";
      b.setAttribute("role", "radio");
      b.dataset.teinte = hex;
      b.style.setProperty("--pastille", hex);
      b.addEventListener("click", () => {
        const avant = courante;
        courante = hex;
        poserTeinte(hex);
        marquer();
        if (window.KaonaApi) window.KaonaApi("/api/preferences/accent", { accent: hex }).catch(() => { courante = avant; poserTeinte(avant); marquer(); });
      });
      groupe.append(b);
      return [b, nom];
    });
    function marquer() {
      for (const [b, nom] of boutons) {
        const actif = b.dataset.teinte === courante;
        b.setAttribute("aria-checked", actif ? "true" : "false");
        b.tabIndex = actif ? 0 : -1;
        b.setAttribute("aria-label", tr(nom));
        b.title = tr(nom);
      }
    }
    marquer();
    if (window.KaonaLangue) window.KaonaLangue.surChangement(marquer);
  }

  // Groupe trop large : il défile au lieu d'être coupé, avec un fondu sur le bord qui cache du contenu.
  function segmentsLarges() {
    const maj = (seg) => {
      seg.classList.remove("k-seg--pile");
      if (seg.scrollWidth > seg.clientWidth + 1) seg.classList.add("k-seg--pile");
    };
    const vus = new WeakSet();
    const obs = new ResizeObserver((es) => es.forEach((e) => e.target.querySelectorAll(":scope .k-seg").forEach(maj)));
    let attente = 0;
    const tout = () => {
      cancelAnimationFrame(attente);
      attente = requestAnimationFrame(() => document.querySelectorAll(".k-seg").forEach((seg) => {
        maj(seg);
        const parent = seg.parentElement;
        if (parent && !vus.has(parent)) { vus.add(parent); obs.observe(parent); }
      }));
    };
    window.addEventListener("resize", tout);
    new MutationObserver(tout).observe(document.body, { childList: true, subtree: true });
    tout();
  }

  window.KaonaCoque = { };
  etiquettes();
  teintes();
  segmentsLarges();
  segments();
  touches();
  if (window.KaonaLangue) window.KaonaLangue.surChangement(touches);
  poignees();
  infobulleRail();
  boutonsFenetre();
  panneauxRedimensionnables();
})();
