'use strict';
// Accès mobile de Kaona Orchestrator (servi par acces-mobile.js, sur l'adresse Tailscale du poste seulement).
// - Appairage : le lien du code QR porte un secret dans le fragment (#a=…, jamais envoyé par le navigateur, retiré de la
//   barre d'adresse aussitôt), échangé par POST /m/api/appairer ; ou le code court tapé à la main. Le serveur répond par
//   un cookie HttpOnly : cette page ne voit jamais le jeton et ne garde rien (ni localStorage, ni sessionStorage).
// - Chaque appel porte l'en-tête X-Kaona-Mobile (exigé par le serveur). Un 401 arrête le suivi et rouvre l'appairage.
// - Sessions : relues toutes les 3 secondes quand la page est visible ; dernières lignes (déjà masquées par le serveur),
//   réponse au terminal (texte puis Entrée, ou une option de menu par son chiffre), « Fermer » (arrêt puis retrait, sur
//   deux appuis). Import : le lot JSON est validé par le serveur, chaque carte part sur un appui, dans un terminal intégré.
// - Tout texte venu du serveur passe par textContent, jamais par innerHTML. La page est en contexte non sécurisé
//   (http sur l'adresse Tailscale) : pas de presse-papiers, le lot se colle dans la zone de texte.

(function () {
  const $ = (id) => document.getElementById(id);
  const ANGLAIS = document.documentElement.lang === 'en';
  const EN = {
    'Appairer ce téléphone': 'Pair this phone',
    'Sur le poste : Paramètres > Accès mobile > Appairer un appareil. Scanne le code QR, ou tape le code affiché (2 minutes, une seule fois).': 'On the computer: Settings > Mobile access > Pair a device. Scan the QR code, or type the code shown (2 minutes, single use).',
    "Code d'appairage": 'Pairing code',
    'Appairer': 'Pair',
    'Déconnecter': 'Sign out',
    'Sessions': 'Sessions',
    'Importer un lot': 'Import a batch',
    "Aucune session dans le cockpit pour l'instant.": 'No session in the cockpit yet.',
    'Lot JSON (réponse de Gemini)': 'JSON batch (Gemini reply)',
    'Valider le lot': 'Validate batch',
    'Le cockpit vérifie le lot (dépôts, comptes, modèles). Chaque carte part dans un terminal intégré, sur un appui.': 'The cockpit checks the batch (repositories, accounts, models). Each card starts in a built-in terminal, on a tap.',
    'en cours': 'running',
    'en attente': 'waiting',
    'terminée': 'finished',
    'arrêtée': 'stopped',
    'erreur': 'error',
    'Dernières lignes': 'Last lines',
    'Masquer les lignes': 'Hide lines',
    'Réponse au terminal': 'Reply to the terminal',
    'Envoyer': 'Send',
    'Fermer': 'Close',
    'Confirmer : fermer': 'Confirm: close',
    'Fermer la session « {titre} » ? Appuie encore pour confirmer.': 'Close session “{titre}”? Tap again to confirm.',
    'Session « {titre} » fermée.': 'Session “{titre}” closed.',
    'Réponse envoyée à « {titre} ».': 'Reply sent to “{titre}”.',
    'Option {n} envoyée à « {titre} ».': 'Option {n} sent to “{titre}”.',
    'Écris une réponse d\'abord.': 'Type a reply first.',
    'Refusé : {raison}': 'Refused: {raison}',
    'Connexion perdue : {raison}': 'Connection lost: {raison}',
    'Ce téléphone est appairé.': 'This phone is paired.',
    'Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.': 'This phone is no longer paired: create a new code in Settings.',
    'Déconnecté.': 'Signed out.',
    'Appairage…': 'Pairing…',
    '{n} {n|session|sessions}, mis à jour à {heure}': '{n} {n|session|sessions}, updated at {heure}',
    'non appairé': 'not paired',
    '{n} {n|carte valide|cartes valides} : chacune part sur un appui.': '{n} valid {n|card|cards}: each one starts on a tap.',
    'Colle un lot JSON d\'abord.': 'Paste a JSON batch first.',
    'Lancer dans le cockpit': 'Launch in the cockpit',
    'Lancée': 'Launched',
    'Carte « {titre} » lancée dans le cockpit.': 'Card “{titre}” launched in the cockpit.',
    'Mode essai : rien n\'est lancé.': 'Test mode: nothing is launched.',
    'question posée': 'question asked',
    'menu à choix': 'menu choice',
    'tour fini': 'turn finished',
    'silencieuse': 'silent',
    'agents de fond': 'background agents',
    'Orchestrateur Claude': 'Claude Orchestrator',
    'worktree': 'worktree',
    'compte {compte}': 'account {compte}',
    'Analyse': 'Analysis',
    'Code': 'Code',
    'Tests / Build': 'Tests / Build',
    'PR / Merge': 'PR / Merge',
    'Terminé': 'Done',
  };
  // Variables « {nom} » et pluriels « {n|un|plusieurs} » (pluriel français pour n > 1, anglais pour n !== 1).
  function t(texte, vars) {
    const modele = ANGLAIS && Object.prototype.hasOwnProperty.call(EN, texte) ? EN[texte] : texte;
    return modele.replace(/\{(\w+)(?:\|([^|{}]*)\|([^{}]*))?\}/g, (tout, k, un, plus) => {
      if (!vars || !(k in vars)) return tout;
      if (un === undefined) return String(vars[k]);
      const n = Number(vars[k]);
      return (ANGLAIS ? n !== 1 : n > 1) ? plus : un;
    });
  }

  const STATUTS = { 'en-cours': 'en cours', attente: 'en attente', terminee: 'terminée', arretee: 'arrêtée', erreur: 'erreur' };
  const ATTENTES = { question: 'question posée', choix: 'menu à choix', fini: 'tour fini', silence: 'silencieuse', fond: 'agents de fond' };
  const ORDRE = { attente: 0, 'en-cours': 1, erreur: 2, terminee: 3, arretee: 4 };
  const RAFRAICHIR_MS = 3000;
  const CLES_CARTE = ['profil', 'prompt', 'compte', 'modele', 'effort', 'worktree', 'titre'];

  let suivi = null;
  let appaire = false;
  const cartes = new Map();
  const ouvertes = new Set();

  function el(tag, classe, texte) {
    const e = document.createElement(tag);
    if (classe) e.className = classe;
    if (texte !== undefined && texte !== null) e.textContent = texte;
    return e;
  }

  function bouton(texte, classe, surClic) {
    const b = el('button', `m-btn ${classe || ''}`.trim(), texte);
    b.type = 'button';
    b.addEventListener('click', surClic);
    return b;
  }

  let minuterieMessage = null;
  function message(texte, ko = false) {
    const m = $('m-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
    m.hidden = !texte;
    clearTimeout(minuterieMessage);
    if (texte) minuterieMessage = setTimeout(() => { m.hidden = true; }, ko ? 7000 : 3500);
  }

  async function api(chemin, corps) {
    const options = {
      method: corps === undefined ? 'GET' : 'POST',
      headers: { 'X-Kaona-Mobile': '1', ...(corps === undefined ? {} : { 'Content-Type': 'application/json' }) },
      credentials: 'same-origin',
      cache: 'no-store',
      ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
    };
    const r = await fetch(chemin, options);
    let d = {};
    try { d = await r.json(); } catch { d = {}; }
    if (!r.ok) {
      const e = new Error(d.erreur || `HTTP ${r.status}`);
      e.statut = r.status;
      throw e;
    }
    return d;
  }

  // ---------------------------------------------------------------------------
  // Appairage

  function montrerAppairage(texte) {
    appaire = false;
    clearInterval(suivi);
    suivi = null;
    $('m-principal').hidden = true;
    $('m-deconnecter').hidden = true;
    $('m-appairage').hidden = false;
    $('m-etat').textContent = t('non appairé');
    if (texte) message(texte, true);
  }

  function montrerPrincipal() {
    appaire = true;
    $('m-appairage').hidden = true;
    $('m-principal').hidden = false;
    $('m-deconnecter').hidden = false;
    if (!suivi) suivi = setInterval(() => { if (document.visibilityState === 'visible') rafraichir(); }, RAFRAICHIR_MS);
  }

  async function appairer(code) {
    const b = $('m-appairer');
    b.disabled = true;
    message(t('Appairage…'));
    try {
      await api('/m/api/appairer', { code });
      $('m-code').value = '';
      message(t('Ce téléphone est appairé.'));
      montrerPrincipal();
      await rafraichir();
    } catch (e) {
      montrerAppairage(t('Refusé : {raison}', { raison: e.message }));
    } finally {
      b.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Sessions

  function chrono(v, maintenant) {
    const s = Math.max(0, Math.round(((v.fin || maintenant) - v.debut) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min ${String(s % 60).padStart(2, '0')}`;
  }

  function texteSession(v) {
    if (v.attente && v.attente.texte) return { texte: v.attente.texte, attente: v.statut === 'attente' };
    if (v.fond) return { texte: v.fond, attente: false };
    if (v.bilan) return { texte: v.bilan, attente: false };
    if (v.resume) return { texte: v.resume, attente: false };
    return { texte: v.action || '', attente: false };
  }

  // Une carte par session, gardée d'un rafraîchissement à l'autre (texte tapé, lignes ouvertes).
  function carteSession(id) {
    if (cartes.has(id)) return cartes.get(id);
    const c = { racine: el('li', 'm-session') };
    c.tete = el('div', 'm-session__tete');
    const bloc = el('div', 'm-session__titre');
    c.titre = el('div');
    c.meta = el('div', 'm-session__meta');
    bloc.append(c.titre, c.meta);
    c.pastille = el('span', 'm-pastille');
    c.tete.append(bloc, c.pastille);
    c.texte = el('p', 'm-session__texte');
    c.options = el('div', 'm-options');
    c.reponse = el('div', 'm-reponse');
    c.champ = el('input', 'm-champ');
    c.champ.type = 'text';
    c.champ.maxLength = 4000;
    c.champ.autocomplete = 'off';
    c.champ.enterKeyHint = 'send';
    c.champ.setAttribute('aria-label', t('Réponse au terminal'));
    c.champ.placeholder = t('Réponse au terminal');
    c.champ.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); envoyerReponse(id); } });
    c.envoyer = bouton(t('Envoyer'), 'm-btn--petit', () => envoyerReponse(id));
    c.reponse.append(c.champ, c.envoyer);
    c.actions = el('div', 'm-actions');
    c.lignesBouton = bouton(t('Dernières lignes'), 'm-btn--petit', () => basculerLignes(id));
    c.fermer = bouton(t('Fermer'), 'm-btn--petit m-btn--danger', () => fermer(id));
    c.actions.append(c.lignesBouton, c.fermer);
    c.lignes = el('pre', 'm-lignes');
    c.lignes.hidden = true;
    c.racine.append(c.tete, c.texte, c.options, c.reponse, c.actions, c.lignes);
    cartes.set(id, c);
    return c;
  }

  function rendreSession(v, maintenant) {
    const c = carteSession(v.id);
    c.vue = v;
    c.racine.dataset.statut = v.statut;
    c.titre.textContent = v.titre;
    const meta = [v.orchestrateur ? t('Orchestrateur Claude') : v.profil, `${v.modele}/${v.effort}`, chrono(v, maintenant)];
    if (v.etapeNom && v.fin === null) meta.push(t(v.etapeNom));
    if (v.depot && v.depot.branche) meta.push(v.depot.branche);
    if (v.pr || (v.depot && v.depot.pr)) meta.push(`PR #${v.pr || v.depot.pr}`);
    c.meta.textContent = meta.join(' · ');
    c.pastille.dataset.statut = v.statut;
    c.pastille.textContent = v.statut === 'attente' && v.attente && ATTENTES[v.attente.type] ? t(ATTENTES[v.attente.type]) : t(STATUTS[v.statut] || v.statut);
    const { texte, attente } = texteSession(v);
    c.texte.textContent = texte;
    c.texte.hidden = !texte;
    c.texte.classList.toggle('m-session__texte--attente', attente);
    // Menu à choix : une option part par son seul chiffre (sans Entrée), comme dans le cockpit.
    const options = v.statut === 'attente' && v.attente && v.attente.type === 'choix' ? v.attente.options : [];
    const cle = JSON.stringify(options);
    if (c.options.dataset.cle !== cle) {
      c.options.dataset.cle = cle;
      c.options.replaceChildren(...options.map((o) => bouton(`${o.n}. ${o.texte}`, 'm-btn--petit m-btn--option', () => envoyerOption(v.id, o.n))));
    }
    c.options.hidden = !options.length;
    const vivante = v.fin === null;
    c.reponse.hidden = !vivante;
    c.fermer.hidden = false;
    return c.racine;
  }

  async function rafraichir() {
    if (!appaire) return;
    let d;
    try {
      d = await api('/m/api/sessions');
    } catch (e) {
      if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
      $('m-etat').textContent = t('Connexion perdue : {raison}', { raison: e.message });
      return;
    }
    const sessions = d.sessions.slice().sort((a, b) => (ORDRE[a.statut] ?? 9) - (ORDRE[b.statut] ?? 9) || b.debut - a.debut);
    const ids = new Set(sessions.map((s) => s.id));
    for (const id of [...cartes.keys()]) {
      if (!ids.has(id)) { cartes.get(id).racine.remove(); cartes.delete(id); ouvertes.delete(id); }
    }
    const liste = $('m-sessions');
    const elements = sessions.map((v) => rendreSession(v, d.maintenant));
    // Réordonne sans recréer (le champ en cours de saisie garde le focus).
    elements.forEach((e, i) => { if (liste.children[i] !== e) liste.insertBefore(e, liste.children[i] || null); });
    $('m-vide').hidden = sessions.length > 0;
    $('m-nb').textContent = sessions.length ? String(sessions.length) : '';
    const heure = new Date(d.maintenant).toLocaleTimeString(ANGLAIS ? 'en-GB' : 'fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    $('m-etat').textContent = t('{n} {n|session|sessions}, mis à jour à {heure}', { n: sessions.length, heure });
    await Promise.all([...ouvertes].filter((id) => cartes.has(id)).map(lireLignes));
  }

  async function lireLignes(id) {
    const c = cartes.get(id);
    try {
      const d = await api(`/m/api/lignes?id=${encodeURIComponent(id)}&n=40`);
      const bas = c.lignes.scrollHeight - c.lignes.scrollTop - c.lignes.clientHeight < 24;
      c.lignes.textContent = d.lignes;
      if (bas) c.lignes.scrollTop = c.lignes.scrollHeight;
    } catch (e) {
      if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
      c.lignes.textContent = t('Refusé : {raison}', { raison: e.message });
    }
    return undefined;
  }

  async function basculerLignes(id) {
    const c = cartes.get(id);
    const ouvrir = c.lignes.hidden;
    c.lignes.hidden = !ouvrir;
    c.lignesBouton.textContent = ouvrir ? t('Masquer les lignes') : t('Dernières lignes');
    if (ouvrir) {
      ouvertes.add(id);
      await lireLignes(id);
      c.lignes.scrollTop = c.lignes.scrollHeight;
    } else {
      ouvertes.delete(id);
    }
  }

  async function envoyerReponse(id) {
    const c = cartes.get(id);
    const texte = c.champ.value;
    if (!texte.trim()) return message(t('Écris une réponse d\'abord.'), true);
    c.envoyer.disabled = true;
    try {
      await api('/m/api/repondre', { id, texte });
      c.champ.value = '';
      message(t('Réponse envoyée à « {titre} ».', { titre: c.vue.titre }));
      await rafraichir();
    } catch (e) {
      if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
      message(t('Refusé : {raison}', { raison: e.message }), true);
    } finally {
      c.envoyer.disabled = false;
    }
    return undefined;
  }

  async function envoyerOption(id, n) {
    const c = cartes.get(id);
    try {
      await api('/m/api/repondre', { id, texte: n, entree: false });
      message(t('Option {n} envoyée à « {titre} ».', { n, titre: c.vue.titre }));
      await rafraichir();
    } catch (e) {
      if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
      message(t('Refusé : {raison}', { raison: e.message }), true);
    }
    return undefined;
  }

  // « Fermer » : deux appuis (le premier arme le bouton 4 secondes), puis arrêt et retrait de la session.
  async function fermer(id) {
    const c = cartes.get(id);
    if (!c.fermer.classList.contains('m-confirmer')) {
      c.fermer.classList.add('m-confirmer');
      c.fermer.textContent = t('Confirmer : fermer');
      message(t('Fermer la session « {titre} » ? Appuie encore pour confirmer.', { titre: c.vue.titre }));
      setTimeout(() => { c.fermer.classList.remove('m-confirmer'); c.fermer.textContent = t('Fermer'); }, 4000);
      return undefined;
    }
    c.fermer.disabled = true;
    try {
      await api('/m/api/fermer', { id });
      message(t('Session « {titre} » fermée.', { titre: c.vue.titre }));
      await rafraichir();
    } catch (e) {
      if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
      message(t('Refusé : {raison}', { raison: e.message }), true);
    } finally {
      c.fermer.disabled = false;
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Import d'un lot

  async function validerLot() {
    const texte = $('m-lot').value;
    if (!texte.trim()) return message(t('Colle un lot JSON d\'abord.'), true);
    let lot;
    try {
      ({ lot } = await api('/m/api/extraire', { texte }));
    } catch (e) {
      if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
      return message(t('Refusé : {raison}', { raison: e.message }), true);
    }
    $('m-cartes').replaceChildren(...lot.map(carteLot));
    message(t('{n} {n|carte valide|cartes valides} : chacune part sur un appui.', { n: lot.length }));
    return undefined;
  }

  function carteLot(entree) {
    const li = el('li', 'm-carte-lot');
    const titre = entree.titre || entree.profil;
    const meta = [entree.profil, entree.modele, entree.effort, entree.worktree ? t('worktree') : null, entree.compte ? t('compte {compte}', { compte: entree.compte }) : null].filter(Boolean);
    li.append(el('strong', null, titre), el('div', 'm-session__meta', meta.join(' · ')));
    const prompt = String(entree.prompt);
    li.append(el('p', 'm-carte-lot__prompt', prompt.length > 280 ? `${prompt.slice(0, 279)}…` : prompt));
    const b = bouton(t('Lancer dans le cockpit'), 'm-btn--primaire', async () => {
      b.disabled = true;
      const corps = {};
      for (const k of CLES_CARTE) if (entree[k] !== undefined) corps[k] = entree[k];
      try {
        const r = await api('/m/api/lancer', corps);
        b.textContent = t('Lancée');
        message(r.essai ? t('Mode essai : rien n\'est lancé.') : t('Carte « {titre} » lancée dans le cockpit.', { titre: r.titre }));
        await rafraichir();
      } catch (e) {
        b.disabled = false;
        if (e.statut === 401) return montrerAppairage(t('Ce téléphone n\'est plus appairé : génère un nouveau code dans Paramètres.'));
        message(t('Refusé : {raison}', { raison: e.message }), true);
      }
      return undefined;
    });
    li.append(b);
    return li;
  }

  function choisirOnglet(nom) {
    for (const b of document.querySelectorAll('.m-onglets [role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.onglet === nom));
    $('m-vue-sessions').hidden = nom !== 'sessions';
    $('m-vue-import').hidden = nom !== 'import';
  }

  // ---------------------------------------------------------------------------
  // Démarrage

  function traduirePage() {
    for (const e of document.querySelectorAll('[data-t]')) e.textContent = t(e.dataset.t);
  }

  async function demarrer() {
    traduirePage();
    for (const b of document.querySelectorAll('.m-onglets [role="tab"]')) b.addEventListener('click', () => choisirOnglet(b.dataset.onglet));
    $('m-appairer').addEventListener('click', () => appairer($('m-code').value));
    $('m-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') appairer($('m-code').value); });
    $('m-valider').addEventListener('click', validerLot);
    $('m-deconnecter').addEventListener('click', async () => {
      try { await api('/m/api/deconnecter', {}); } catch { /* déjà déconnecté */ }
      cartes.clear();
      $('m-sessions').replaceChildren();
      montrerAppairage('');
      message(t('Déconnecté.'));
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') rafraichir(); });
    // Lien du code QR : le secret est dans le fragment, retiré de la barre d'adresse avant tout appel.
    const fragment = /^#a=([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
    if (window.location.hash) window.history.replaceState(null, '', '/');
    if (fragment) return appairer(fragment[1]);
    appaire = true;
    try {
      await api('/m/api/sessions');
      montrerPrincipal();
      await rafraichir();
    } catch (e) {
      montrerAppairage(e.statut === 401 ? '' : t('Connexion perdue : {raison}', { raison: e.message }));
    }
    return undefined;
  }

  demarrer();
})();
