'use strict';
// Raccourcis clavier : clic droit « Ajouter un raccourci… » sur les onglets et les boutons de la barre, fenêtre
// d'enregistrement, liste dans Paramètres → Raccourcis. Aucun raccourci par défaut ; un raccourci vaut dans
// l'application, ou partout (raccourci global, enregistré par la fenêtre native) quand « Partout » est coché.
// Les combinaisons sont validées par raccourcis-regles.js, le même fichier que le processus principal.

(function () {
  const R = window.KaonaRaccourcisRegles;
  const tx = (t, v) => window.KaonaLangue.t(t, v);
  const $ = (id) => document.getElementById(id);
  const pont = window.kaonaFenetre && typeof window.kaonaFenetre.raccourcisGlobaux === 'function' ? window.kaonaFenetre : null;
  const plateforme = (pont && pont.plateforme) || (/Mac/i.test(navigator.platform || '') ? 'darwin' : 'win32');

  // Les fonctions qu'un raccourci peut lancer : un bouton de la page, cliqué comme le ferait l'utilisateur.
  const ACTIONS = [
    { id: 'accueil', libelle: 'Aller à l’Accueil', bouton: 'onglet-orchestrateur' },
    { id: 'chantiers', libelle: 'Aller aux Chantiers', bouton: 'onglet-chantiers' },
    { id: 'terminaux', libelle: 'Aller aux Terminaux', bouton: 'onglet-terminaux' },
    { id: 'parametres', libelle: 'Ouvrir les Paramètres', bouton: 'parametres' },
    { id: 'guide', libelle: 'Ouvrir le guide Gemini Web', bouton: 'barre-guide' },
    { id: 'actualiser', libelle: 'Actualiser', bouton: 'actualiser' },
    { id: 'replier-barre', libelle: 'Replier ou déplier la barre', bouton: 'barre-replier' },
    { id: 'tout-lancer', libelle: 'Tout lancer', bouton: 'tout-lancer' },
    { id: 'vider-lancees', libelle: 'Retirer les cartes lancées', bouton: 'vider-lancees' },
    { id: 'copier-contexte', libelle: 'Copier le bilan complet', bouton: 'copier-contexte' },
    { id: 'importer-lot', libelle: 'Importer le lot (presse-papiers)', bouton: 'importer-presse-papiers' },
  ];
  const parId = new Map(ACTIONS.map((a) => [a.id, a]));
  const parBouton = new Map(ACTIONS.map((a) => [a.bouton, a]));
  // Raccourcis déjà tenus par la page elle-même (app.js) : ils ne se modifient pas ici, mais ils comptent comme conflits.
  const INTEGRES = [
    { combo: plateforme === 'darwin' ? 'Meta+B' : 'Ctrl+B', libelle: 'Replier ou déplier la barre' },
    { combo: 'Ctrl+Maj+I', libelle: 'Importer le lot (presse-papiers)' },
  ];

  let liaisons = {};
  const etatGlobal = new Map(); // id → { ok, raison }

  // Les raccourcis sont gardés par le serveur (config.json) : le port change à chaque lancement, le stockage de la page
  // ne survit pas à un redémarrage.
  function filtrer(brut) {
    const sortie = {};
    for (const [id, v] of Object.entries(brut || {})) {
      const combo = v && R.normaliser(v.combo);
      if (parId.has(id) && combo && R.valider(combo, { plateforme }).ok) sortie[id] = { combo, partout: v.partout === true && Boolean(pont) };
    }
    return sortie;
  }
  async function charger() {
    try {
      const vue = await window.KaonaApi('/api/config');
      liaisons = filtrer(vue.raccourcis);
      afficherListe();
      synchroniserGlobaux();
    } catch { /* serveur injoignable : aucun raccourci */ }
  }
  function ecrire() {
    const pose = {};
    for (const [id, l] of Object.entries(liaisons)) pose[id] = { combo: l.combo, partout: l.partout === true };
    window.KaonaApi('/api/preferences/raccourcis', { raccourcis: pose }).catch(() => { /* signalé par KaonaApi */ });
  }

  // ---------------------------------------------------------------------------
  // Affichage d'une combinaison

  function nomTouche(t) {
    if (t === 'Maj') return tx('Maj');
    if (t === 'Meta') return plateforme === 'darwin' ? '⌘' : plateforme === 'win32' ? 'Win' : 'Meta';
    if (t === 'Alt' && plateforme === 'darwin') return '⌥';
    return { Espace: tx('Espace'), Entrée: tx('Entrée'), ImprÉcran: tx('Impr. écran') }[t] || t;
  }
  function touchesDe(combo) {
    const d = R.decouper(combo);
    return d ? [...d.mods, d.touche].map(nomTouche) : [];
  }
  function remplirTouches(zone, noms) {
    zone.replaceChildren(...noms.map((n) => { const k = document.createElement('kbd'); k.textContent = n; return k; }));
  }

  // ---------------------------------------------------------------------------
  // Exécution

  function lancer(id) {
    const action = parId.get(id);
    const bouton = action && $(action.bouton);
    if (!bouton || bouton.disabled || bouton.hidden || bouton.offsetParent === null) return;
    bouton.click();
  }

  // Raccourci tapé dans la page : seules les liaisons « dans l'application » (ou « partout » que le système a refusées).
  function surTouche(ev) {
    if (ev.defaultPrevented || ev.repeat || document.querySelector('dialog[open]')) return;
    if (ev.target instanceof Element && ev.target.closest('.term-ecran')) return; // Dans un terminal, les touches appartiennent à Claude Code.
    const { mods, combo } = R.depuisEvenement(ev);
    if (!combo) return;
    const editable = ev.target instanceof Element && ev.target.closest('input, textarea, select, [contenteditable="true"]');
    if (editable && !mods.some((m) => m !== 'Maj')) return;
    for (const [id, l] of Object.entries(liaisons)) {
      if (l.combo !== combo) continue;
      if (l.partout && (etatGlobal.get(id) || {}).ok !== false && pont) continue; // La fenêtre native s'en charge.
      ev.preventDefault();
      ev.stopPropagation();
      lancer(id);
      return;
    }
  }
  document.addEventListener('keydown', surTouche, true);

  // ---------------------------------------------------------------------------
  // Raccourcis « partout » : la liste complète est envoyée à la fenêtre native, qui répond par id.

  async function synchroniserGlobaux() {
    if (!pont) return;
    const liste = Object.entries(liaisons).filter(([, l]) => l.partout).map(([id, l]) => ({ id, combo: l.combo }));
    let reponse = [];
    try { reponse = await pont.raccourcisGlobaux(liste); } catch { reponse = liste.map((l) => ({ id: l.id, ok: false, raison: 'pris' })); }
    etatGlobal.clear();
    for (const r of Array.isArray(reponse) ? reponse : []) etatGlobal.set(r.id, { ok: r.ok === true, raison: r.raison || '' });
    afficherListe();
  }
  if (pont && typeof pont.surRaccourci === 'function') pont.surRaccourci((id) => { if (liaisons[id]) lancer(id); });

  // ---------------------------------------------------------------------------
  // Conflits

  // Texte du conflit, déjà traduit, ou null.
  function conflit(id, combo, partout) {
    const v = R.valider(combo, { plateforme });
    if (!v.ok) return tx(v.raison);
    const integre = INTEGRES.find((i) => i.combo === combo);
    if (integre) return tx('Déjà utilisé dans l’application par « {nom} ».', { nom: tx(integre.libelle) });
    for (const [autre, l] of Object.entries(liaisons)) {
      if (autre !== id && l.combo === combo) return tx('Déjà utilisé par « {nom} ».', { nom: tx(parId.get(autre).libelle) });
    }
    const suite = partout ? R.conflitSuite(combo) : null;
    if (suite) return tx('Réservé par défaut dans une autre application Kaona ({nom}).', { nom: suite });
    return null;
  }

  // ---------------------------------------------------------------------------
  // Fenêtre d'enregistrement

  const dialogue = $('raccourci-dialogue');
  const zone = $('raccourci-zone');
  let courante = null; // { id, combo }
  let enCours = false;

  function messageDialogue(texte, ko) {
    const m = $('raccourci-message');
    m.textContent = texte || '';
    m.classList.toggle('ko', Boolean(ko));
  }
  function majDialogue() {
    const combo = courante && courante.combo;
    remplirTouches($('raccourci-touches'), combo ? touchesDe(combo) : []);
    $('raccourci-vide').hidden = Boolean(combo);
    const partout = $('raccourci-partout').checked;
    const probleme = combo ? conflit(courante.id, combo, partout) : null;
    messageDialogue(probleme || '', Boolean(probleme));
    $('raccourci-enregistrer').disabled = !combo || Boolean(probleme) || enCours;
  }

  function ouvrir(id) {
    const action = parId.get(id);
    if (!action) return;
    const actuelle = liaisons[id];
    courante = { id, combo: actuelle ? actuelle.combo : null };
    $('raccourci-titre').textContent = actuelle ? tx('Modifier le raccourci') : tx('Ajouter un raccourci');
    $('raccourci-action').textContent = tx(action.libelle);
    const partout = $('raccourci-partout');
    partout.checked = Boolean(actuelle && actuelle.partout);
    partout.disabled = !pont;
    $('raccourci-partout-aide').textContent = pont ? tx('Marche même quand une autre fenêtre est active.') : tx('Disponible dans l’application de bureau seulement.');
    $('raccourci-retirer').hidden = !actuelle;
    enCours = false;
    majDialogue();
    if (!dialogue.open) dialogue.showModal();
    zone.focus();
  }
  function fermerDialogue() { if (dialogue.open) dialogue.close(); }

  zone.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') return; // Ferme la fenêtre.
    const { mods, combo } = R.depuisEvenement(ev);
    if (ev.key === 'Tab' && !mods.some((m) => m !== 'Maj')) return; // Laisse le clavier atteindre le reste de la fenêtre.
    ev.preventDefault();
    ev.stopPropagation();
    if (!combo) return; // Il ne manque que la touche principale.
    courante.combo = combo;
    majDialogue();
  });
  $('raccourci-partout').addEventListener('change', majDialogue);
  $('raccourci-fermer').addEventListener('click', fermerDialogue);
  $('raccourci-annuler').addEventListener('click', fermerDialogue);
  $('raccourci-retirer').addEventListener('click', async () => {
    delete liaisons[courante.id];
    ecrire();
    fermerDialogue();
    await synchroniserGlobaux();
    afficherListe();
  });
  $('raccourci-enregistrer').addEventListener('click', async () => {
    const { id, combo } = courante;
    const partout = $('raccourci-partout').checked && Boolean(pont);
    if (!combo || conflit(id, combo, partout)) return;
    const avant = liaisons[id];
    liaisons[id] = { combo, partout };
    if (partout) {
      enCours = true;
      majDialogue();
      await synchroniserGlobaux();
      enCours = false;
      const etat = etatGlobal.get(id);
      if (!etat || !etat.ok) {
        // Le système a refusé : on annule et on le dit dans la fenêtre.
        if (avant) liaisons[id] = avant; else delete liaisons[id];
        await synchroniserGlobaux();
        messageDialogue(tx('Le système n’a pas pu enregistrer ce raccourci global : il est déjà pris par une autre application.'), true);
        $('raccourci-enregistrer').disabled = false;
        return;
      }
    } else if (pont) {
      ecrire();
      await synchroniserGlobaux();
    }
    ecrire();
    fermerDialogue();
    afficherListe();
  });

  // ---------------------------------------------------------------------------
  // Menu du clic droit

  let menu = null;
  function fermerMenu() {
    if (menu) { menu.remove(); menu = null; }
  }
  function entreeMenu(libelle, surClic) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.className = 'raccourci-menu__item';
    b.textContent = libelle;
    b.addEventListener('click', () => { fermerMenu(); surClic(); });
    return b;
  }
  function ouvrirMenu(ev, action) {
    fermerMenu();
    const l = liaisons[action.id];
    menu = document.createElement('div');
    menu.className = 'raccourci-menu';
    menu.setAttribute('role', 'menu');
    menu.append(entreeMenu(l ? tx('Modifier le raccourci…') : tx('Ajouter un raccourci…'), () => ouvrir(action.id)));
    if (l) {
      menu.append(entreeMenu(tx('Retirer le raccourci'), async () => { delete liaisons[action.id]; ecrire(); await synchroniserGlobaux(); afficherListe(); }));
    }
    document.body.append(menu);
    const r = menu.getBoundingClientRect();
    const x = Math.max(4, Math.min(ev.clientX, window.innerWidth - r.width - 4));
    const y = Math.max(4, Math.min(ev.clientY, window.innerHeight - r.height - 4));
    menu.style.setProperty('--menu-x', x + 'px');
    menu.style.setProperty('--menu-y', y + 'px');
    menu.firstElementChild.focus();
  }
  document.addEventListener('contextmenu', (ev) => {
    const cible = ev.target instanceof Element ? ev.target.closest('button[id]') : null;
    const action = cible && parBouton.get(cible.id);
    if (!action) { fermerMenu(); return; }
    ev.preventDefault();
    ouvrirMenu(ev, action);
  });
  document.addEventListener('pointerdown', (ev) => { if (menu && !menu.contains(ev.target)) fermerMenu(); }, true);
  document.addEventListener('keydown', (ev) => {
    if (!menu) return;
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); fermerMenu(); return; }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const items = [...menu.querySelectorAll('button')];
      const i = items.indexOf(document.activeElement);
      items[(i + (ev.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
    }
  }, true);
  window.addEventListener('blur', fermerMenu);
  window.addEventListener('resize', fermerMenu);

  // ---------------------------------------------------------------------------
  // Paramètres → Raccourcis

  function afficherListe() {
    const ul = $('parametres-raccourcis');
    if (!ul) return;
    const lignes = [];
    for (const action of ACTIONS) {
      const l = liaisons[action.id];
      const li = document.createElement('li');
      li.className = 'raccourci-ligne';
      const nom = document.createElement('span');
      nom.className = 'raccourci-ligne__nom';
      nom.textContent = tx(action.libelle);
      const touches = document.createElement('span');
      touches.className = 'kg-touches raccourci-ligne__touches';
      if (l) remplirTouches(touches, touchesDe(l.combo));
      else { touches.textContent = tx('Non défini'); touches.classList.add('raccourci-ligne__aucun'); }
      const portee = document.createElement('span');
      portee.className = 'raccourci-ligne__portee';
      if (l) {
        const etat = etatGlobal.get(action.id);
        if (l.partout && etat && etat.ok === false) { portee.textContent = tx('Partout : refusé par le système'); portee.classList.add('ko'); } else portee.textContent = l.partout ? tx('Partout') : tx('Dans l’application');
      }
      const modifier = document.createElement('button');
      modifier.type = 'button';
      modifier.className = 'k-aura k-aura--sm k-aura--ghost';
      const lab = document.createElement('span');
      lab.className = 'k-lab';
      lab.textContent = l ? tx('Modifier') : tx('Ajouter');
      modifier.append(lab);
      modifier.addEventListener('click', () => ouvrir(action.id));
      const raz = document.createElement('button');
      raz.type = 'button';
      raz.className = 'k-aura k-aura--sm k-aura--ghost';
      const labRaz = document.createElement('span');
      labRaz.className = 'k-lab';
      labRaz.textContent = tx('Réinitialiser');
      raz.append(labRaz);
      raz.disabled = !l;
      raz.addEventListener('click', async () => { delete liaisons[action.id]; ecrire(); await synchroniserGlobaux(); afficherListe(); });
      li.append(nom, touches, portee, modifier, raz);
      lignes.push(li);
    }
    for (const i of INTEGRES) {
      const li = document.createElement('li');
      li.className = 'raccourci-ligne raccourci-ligne--integre';
      const nom = document.createElement('span');
      nom.className = 'raccourci-ligne__nom';
      nom.textContent = tx(i.libelle);
      const touches = document.createElement('span');
      touches.className = 'kg-touches raccourci-ligne__touches';
      remplirTouches(touches, touchesDe(i.combo));
      const portee = document.createElement('span');
      portee.className = 'raccourci-ligne__portee';
      portee.textContent = tx('Intégré à l’application');
      li.append(nom, touches, portee);
      lignes.push(li);
    }
    ul.replaceChildren(...lignes);
  }
  window.KaonaLangue.surChangement(afficherListe);
  afficherListe();
  // app.js (qui pose window.KaonaApi) se charge après ce fichier : on attend la fin de l'analyse de la page.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', charger); else charger();
})();
