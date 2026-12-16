'use strict';
// Paramètres de Kaona Orchestrator, partie configuration (config.json, dans le dossier de données de l'application) :
// dépôts, comptes Claude Code, modèles en plus, dépôt de l'Orchestrateur Claude et document de coordination. La langue,
// l'adresse de l'orchestrateur Web, les modules et le guide restent branchés par app.js, dans la même fenêtre.
// - Tout passe par le serveur local (routes POST /api/config/…, clés exactes, fichier entier revalidé) : la page ne
//   garde rien, ne lit aucun fichier et n'écrit jamais de chemin ailleurs que dans ces requêtes.
// - Comptes : seulement le dossier de configuration de Claude Code (CLAUDE_CONFIG_DIR), jamais de clé API ni de mot de
//   passe. La connexion se fait dans la CLI officielle (`claude`, puis /login), avec la commande affichée ici.
//   Un compte par clé API se coche à la création : la page n'envoie que `cleApi: "fichier"` et montre le chemin du
//   fichier local où poser la clé ; une clé collée dans un champ est refusée avant tout envoi.
// - Tout texte venu de la configuration passe par textContent, jamais par innerHTML.

(function () {
  const $ = (id) => document.getElementById(id);
  const tx = (texte, vars) => window.KaonaLangue.t(texte, vars);
  let vue = null;
  let rappels = { apresChangement: () => {} };
  // Dépôt ou compte en cours de modification (null : formulaire d'ajout).
  let depotEnEdition = null;
  let compteEnEdition = null;

  function message(texte, ko = false) {
    const m = $('parametres-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  function el(tag, classe, texte) {
    const e = document.createElement(tag);
    if (classe) e.className = classe;
    if (texte !== undefined) e.textContent = texte;
    return e;
  }

  function bouton(texte, surClic, classe = 'k-aura k-aura--sm k-aura--ghost') {
    const b = el('button', classe, texte);
    b.type = 'button';
    b.addEventListener('click', surClic);
    return b;
  }

  // Un id lisible tiré d'un nom (minuscules, chiffres, tirets), proposé tant que l'utilisateur ne l'a pas changé.
  function idDe(texte) {
    const s = String(texte || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return s.length >= 2 ? s : '';
  }

  async function envoyer(route, corps, reussite) {
    try {
      vue = await window.KaonaApi(route, corps);
      rendre();
      message(reussite);
      await rappels.apresChangement(vue);
      return true;
    } catch (e) {
      message(tx('Refusé : {raison}', { raison: e.message }), true);
      return false;
    }
  }

  async function lire() {
    try {
      vue = await window.KaonaApi('/api/config');
    } catch (e) {
      message(tx('Configuration illisible : {raison}', { raison: e.message }), true);
      return null;
    }
    rendre();
    await lireMobile();
    await lireMiroir();
    suivreMiroir();
    return vue;
  }

  // ---------------------------------------------------------------------------
  // Accès mobile (09/12) : interrupteur, adresse Tailscale écoutée (HTTPS), droits du téléphone (lecture seule par
  // défaut), code d'appairage (QR, code court, lien : 2 minutes, une seule fois), appareils appairés (avec leur adresse
  // Tailscale) et leur activité. Le serveur ne renvoie jamais de jeton ; le code n'est montré qu'ici.

  let mobile = null;
  let appairage = null;
  let minuterieAppairage = null;

  async function lireMobile() {
    try {
      mobile = await window.KaonaApi('/api/mobile');
    } catch (e) {
      mobile = null;
      message(tx('Accès mobile illisible : {raison}', { raison: e.message }), true);
    }
    rendreMobile();
  }

  function heureDe(t) {
    return new Date(t).toLocaleTimeString(window.KaonaLangue.locale(), { hour: '2-digit', minute: '2-digit' });
  }

  function rendreMobile() {
    if (!mobile) return;
    $('mobile-actif').checked = mobile.actif;
    const statut = $('mobile-statut');
    statut.textContent = mobile.ecoute ? tx('à l\'écoute') : mobile.actif ? tx('en attente de Tailscale') : tx('éteint');
    statut.className = `kad-chip ${mobile.ecoute ? 'kad-chip--accent' : mobile.actif ? 'kad-chip--alert' : 'kad-chip--subtle'}`;
    $('mobile-adresse-ligne').hidden = !mobile.ecoute;
    $('mobile-adresse').textContent = mobile.adresse || '';
    const raison = mobile.actif && !mobile.ecoute && mobile.raison ? mobile.raison : '';
    $('mobile-raison').hidden = !raison;
    $('mobile-raison').textContent = raison ? tx('Écoute arrêtée : {raison}', { raison }) : '';
    $('mobile-droit-repondre').checked = mobile.droits.repondre;
    $('mobile-droit-lancer').checked = mobile.droits.lancer;
    $('mobile-appairer').disabled = !mobile.ecoute;
    $('mobile-revoquer').disabled = !mobile.appareils.length && !mobile.appairage;
    if (!mobile.ecoute || !mobile.appairage) fermerAppairage();
    const liste = $('mobile-appareils');
    liste.replaceChildren(...mobile.appareils.map((a) => {
      const li = el('li', 'parametres-compte');
      li.append(
        el('strong', null, tx('Appareil {id}', { id: a.id })),
        ' ',
        el('span', 'kad-muted', tx('appairé à {cree}, vu à {vu}, valable jusqu\'à {expire}', { cree: heureDe(a.cree), vu: heureDe(a.vu), expire: heureDe(a.expire) })),
      );
      // (Audit P2-2) L'adresse Tailscale à laquelle le jeton est lié, et le nom du nœud quand Tailscale le donne.
      li.append(el('div', null, a.noeud ? tx('Adresse Tailscale {ip} ({noeud})', { ip: a.ip, noeud: a.noeud }) : tx('Adresse Tailscale {ip}', { ip: a.ip })));
      if (a.agent) li.append(el('div', 'kad-muted', a.agent));
      return li;
    }));
    // (Audit P2-1) Ce que les téléphones ont fait : chaque réponse, fermeture et lancement est signalé ici.
    const evenements = mobile.evenements || [];
    $('mobile-activite').hidden = !evenements.length;
    $('mobile-evenements').replaceChildren(...evenements.map((e) => {
      const quoi = {
        appairage: tx('appareil appairé'),
        reponse: tx('option {n} choisie', { n: e.detail }),
        fermeture: tx('session fermée'),
        lancement: tx('carte {profil} lancée', { profil: e.detail }),
        deconnexion: tx('appareil déconnecté'),
        'jeton-ailleurs': tx('jeton présenté depuis {ip} : appareil révoqué', { ip: e.detail }),
      }[e.type] || e.type;
      return el('li', 'parametres-compte', tx('{heure} : appareil {id} ({ip}), {quoi}', { heure: heureDe(e.t), id: e.appareil, ip: e.ip, quoi }));
    }));
  }

  async function changerDroitsMobile() {
    const d = { repondre: $('mobile-droit-repondre').checked, lancer: $('mobile-droit-lancer').checked };
    for (const id of ['mobile-droit-repondre', 'mobile-droit-lancer']) $(id).disabled = true;
    try {
      mobile = await window.KaonaApi('/api/mobile/droits', d);
      message(d.repondre || d.lancer ? tx('Droits du téléphone enregistrés.') : tx('Téléphone en lecture seule.'));
    } catch (e) {
      message(tx('Refusé : {raison}', { raison: e.message }), true);
      await lireMobile();
    } finally {
      for (const id of ['mobile-droit-repondre', 'mobile-droit-lancer']) $(id).disabled = false;
    }
    rendreMobile();
  }

  function fermerAppairage() {
    appairage = null;
    clearInterval(minuterieAppairage);
    minuterieAppairage = null;
    $('mobile-appairage').hidden = true;
    $('mobile-qr').removeAttribute('src');
    $('mobile-code').textContent = '';
    $('mobile-lien').textContent = '';
  }

  function compterAppairage() {
    if (!appairage) return;
    const reste = Math.max(0, Math.round((appairage.expire - Date.now()) / 1000));
    if (!reste) {
      fermerAppairage();
      message(tx('Code d\'appairage périmé : génère-en un autre.'));
      return;
    }
    $('mobile-expire').textContent = tx('Valable encore {s} s, une seule fois.', { s: reste });
    // Toutes les 3 secondes : le code a-t-il servi ? Alors l'appareil apparaît dans la liste et le code disparaît.
    if (reste % 3 === 0) {
      const avant = mobile ? mobile.appareils.length : 0;
      window.KaonaApi('/api/mobile').then((m) => {
        if (!appairage) return;
        mobile = m;
        // Un appareil de plus : le code a servi. Code disparu sans appareil de plus : annulé (trop d'essais faux).
        if (!m.appairage) message(m.appareils.length > avant ? tx('Appareil appairé.') : tx('Code d\'appairage annulé : génère-en un autre.'), m.appareils.length <= avant);
        rendreMobile();
      }).catch(() => {});
    }
  }

  async function activerMobile() {
    const actif = $('mobile-actif').checked;
    $('mobile-actif').disabled = true;
    try {
      mobile = await window.KaonaApi('/api/mobile/activer', { actif });
      message(actif ? tx('Accès mobile allumé sur {adresse}', { adresse: mobile.adresse }) : tx('Accès mobile éteint : le cockpit n\'écoute plus que sur 127.0.0.1.'));
    } catch (e) {
      message(tx('Refusé : {raison}', { raison: e.message }), true);
      await lireMobile();
    } finally {
      $('mobile-actif').disabled = false;
    }
    rendreMobile();
  }

  async function appairerMobile() {
    let r;
    try {
      r = await window.KaonaApi('/api/mobile/appairer', {});
    } catch (e) {
      message(tx('Refusé : {raison}', { raison: e.message }), true);
      return;
    }
    try { mobile = await window.KaonaApi('/api/mobile'); } catch { /* l'état suivra */ }
    rendreMobile();
    appairage = { expire: Date.now() + r.dureeMs };
    $('mobile-qr').src = `data:image/svg+xml;base64,${btoa(r.qr)}`;
    $('mobile-code').textContent = r.code;
    $('mobile-lien').textContent = r.lien;
    $('mobile-appairage').hidden = false;
    clearInterval(minuterieAppairage);
    minuterieAppairage = setInterval(compterAppairage, 1000);
    compterAppairage();
    message(tx('Code d\'appairage prêt : 2 minutes, une seule fois.'));
  }

  async function revoquerMobile() {
    if (!window.confirm(tx('Révoquer tous les appareils appairés ? Chacun devra être appairé de nouveau.'))) return;
    try {
      mobile = await window.KaonaApi('/api/mobile/revoquer', {});
      fermerAppairage();
      message(tx('Tous les appareils sont révoqués.'));
    } catch (e) {
      message(tx('Refusé : {raison}', { raison: e.message }), true);
    }
    rendreMobile();
  }

  // ---------------------------------------------------------------------------
  // Bandeaux : premier lancement, fichier hors règle, claude introuvable

  function rendreEtat() {
    const accueil = $('parametres-accueil');
    accueil.hidden = !vue.premierLancement;
    $('parametres-fichier').textContent = vue.fichier;
    const panne = $('parametres-panne');
    panne.hidden = !vue.erreur;
    $('parametres-panne-texte').textContent = vue.erreur || '';
    const c = $('parametres-claude');
    c.replaceChildren();
    if (vue.claude.trouve) {
      c.append(el('span', 'kad-pill kad-pill--ok', tx('trouvé')), ' ', el('code', null, vue.claude.chemin));
    } else {
      c.append(el('span', 'kad-pill kad-pill--alert', tx('introuvable')), ' ', el('span', 'kad-muted', vue.claude.erreur));
    }
  }

  // ---------------------------------------------------------------------------
  // Dépôts

  function remplirSelect(select, valeurs, choisie) {
    select.replaceChildren();
    for (const v of valeurs) {
      const o = el('option', null, v);
      o.value = v;
      select.append(o);
    }
    if (valeurs.includes(choisie)) select.value = choisie;
  }

  function rendreDepots() {
    const corps = $('parametres-depots');
    corps.replaceChildren();
    if (!vue.depots.length) {
      const tr = el('tr');
      const td = el('td', 'kad-muted', tx('Aucun dépôt pour l\'instant : ajoute le premier ci-dessous.'));
      td.colSpan = 4;
      tr.append(td);
      corps.append(tr);
    }
    for (const d of vue.depots) {
      const tr = el('tr');
      const nom = el('td');
      nom.append(el('span', 'depot-nom', d.label), el('span', 'depot-dossier', d.id));
      const dossier = el('td');
      dossier.append(el('code', 'parametres-chemin', d.dossier));
      if (!d.etat.ok) dossier.append(el('span', 'kad-error parametres-etat', d.etat.erreur));
      tr.append(nom, dossier, el('td', null, `${d.modele} · ${d.effort} · ${d.worktree ? tx('worktree') : tx('sans worktree')}`));
      const actions = el('td', 'parametres-actions');
      actions.append(
        bouton(tx('Modifier'), () => editerDepot(d)),
        bouton(tx('Retirer'), () => retirerDepot(d), 'k-aura k-aura--sm k-aura--ghost k-aura--danger'),
      );
      tr.append(actions);
      corps.append(tr);
    }
    $('parametres-depots-nb').textContent = `${vue.depots.length} / ${vue.depotsMax}`;
    remplirSelect($('depot-modele'), vue.modeles, $('depot-modele').value || 'sonnet');
    remplirSelect($('depot-effort'), vue.efforts, $('depot-effort').value || 'high');
    // Dépôt de l'Orchestrateur Claude : le premier dépôt à défaut.
    const orch = $('parametres-orchestrateur');
    orch.replaceChildren();
    const premier = el('option', null, vue.depots.length ? tx('Le premier dépôt ({id})', { id: vue.depots[0].id }) : tx('Aucun dépôt'));
    premier.value = '';
    orch.append(premier);
    for (const d of vue.depots) {
      const o = el('option', null, `${d.label} (${d.id})`);
      o.value = d.id;
      orch.append(o);
    }
    orch.value = vue.depotOrchestrateurChoisi || '';
    orch.disabled = !vue.depots.length;
  }

  function editerDepot(d) {
    depotEnEdition = d ? d.id : null;
    $('depot-formulaire').open = true;
    $('depot-formulaire-titre').textContent = d ? tx('Modifier le dépôt « {label} »', { label: d.label }) : tx('Ajouter un dépôt');
    $('depot-label').value = d ? d.label : '';
    $('depot-id').value = d ? d.id : '';
    $('depot-id').disabled = Boolean(d);
    $('depot-id').dataset.auto = d ? '' : '1';
    $('depot-dossier').value = d ? d.dossier : '';
    remplirSelect($('depot-modele'), vue.modeles, d ? d.modele : 'sonnet');
    remplirSelect($('depot-effort'), vue.efforts, d ? d.effort : 'high');
    $('depot-worktree').checked = d ? d.worktree : true;
    $('depot-enregistrer').textContent = d ? tx('Enregistrer') : tx('Ajouter le dépôt');
    $('depot-annuler').hidden = !d;
    $('depot-label').focus();
  }

  async function enregistrerDepot() {
    const corps = {
      nouveau: !depotEnEdition,
      id: depotEnEdition || $('depot-id').value.trim(),
      label: $('depot-label').value,
      dossier: $('depot-dossier').value,
      modele: $('depot-modele').value,
      effort: $('depot-effort').value,
      worktree: $('depot-worktree').checked,
    };
    const ok = await envoyer('/api/config/depot', corps, corps.nouveau
      ? tx('Dépôt « {id} » ajouté.', { id: corps.id })
      : tx('Dépôt « {id} » enregistré.', { id: corps.id }));
    if (ok) {
      editerDepot(null);
      $('depot-formulaire').open = false;
    }
  }

  async function retirerDepot(d) {
    if (!window.confirm(tx('Retirer le dépôt « {label} » de la liste ? Rien n\'est effacé sur le disque.', { label: d.label }))) return;
    if (depotEnEdition === d.id) editerDepot(null);
    await envoyer('/api/config/depot/supprimer', { id: d.id }, tx('Dépôt « {id} » retiré de la liste (son dossier reste intact).', { id: d.id }));
  }

  // ---------------------------------------------------------------------------
  // Comptes Claude Code (dossier de configuration seulement)

  async function copier(texte, quoi) {
    try {
      await navigator.clipboard.writeText(texte);
      message(tx('{quoi} copiée.', { quoi }));
    } catch (e) {
      message(tx('Copie refusée par le navigateur ({raison}) : sélectionne le texte affiché et copie-le à la main.', { raison: e.message }), true);
    }
  }

  function rendreComptes() {
    const liste = $('parametres-comptes');
    liste.replaceChildren();
    for (const c of vue.comptes) {
      const li = el('li', 'parametres-compte');
      const tete = el('div', 'parametres-compte__tete');
      const nom = el('span', 'depot-nom', c.label);
      tete.append(nom);
      if (c.defaut) tete.append(el('span', 'kad-pill kad-pill--ok', tx('par défaut')));
      tete.append(el('code', 'parametres-chemin', c.chemin));
      tete.append(el('span', c.present ? 'kad-muted' : 'kad-pill kad-pill--warn', c.present ? tx('dossier présent') : tx('jamais connecté')));
      const actions = el('div', 'parametres-actions');
      if (!c.defaut && !c.cleApi) actions.append(bouton(tx('Choisir par défaut'), () => envoyer('/api/config/compte/defaut', { id: c.id }, tx('Compte par défaut : {label}.', { label: c.label }))));
      actions.append(bouton(tx('Renommer'), () => editerCompte(c)));
      if (!c.principal) actions.append(bouton(tx('Retirer'), () => retirerCompte(c), 'k-aura k-aura--sm k-aura--ghost k-aura--danger'));
      const connexion = el('div', 'parametres-connexion');
      if (c.cleApi) {
        // Compte par clé API : où poser le fichier de clé, jamais la clé (le serveur ne la lit pas).
        tete.append(el('span', 'kad-muted', tx('clé API')));
        connexion.append(el('span', 'kad-muted', tx('Clé API : fichier local, une ligne, la clé seule (lu au lancement, jamais affiché) :')), el('code', null, c.cleApi.fichier));
        connexion.append(el('span', c.cleApi.present ? 'kad-muted' : 'kad-pill kad-pill--warn', c.cleApi.present ? tx('fichier présent') : tx('fichier absent')));
        connexion.append(bouton(tx('Copier'), () => copier(c.cleApi.fichier, tx('Chemin du fichier de clé'))));
      } else {
        connexion.append(el('span', 'kad-muted', tx('Connexion (dans un terminal, puis /login si demandé) :')), el('code', null, c.connexion));
        connexion.append(bouton(tx('Copier'), () => copier(c.connexion, tx('Commande de connexion'))));
      }
      li.append(tete, connexion, actions);
      liste.append(li);
    }
    $('parametres-comptes-nb').textContent = `${vue.comptes.length} / ${vue.comptesMax}`;
  }

  function editerCompte(c) {
    compteEnEdition = c ? c.id : null;
    $('compte-formulaire').open = true;
    $('compte-formulaire-titre').textContent = c ? tx('Renommer le compte « {label} »', { label: c.label }) : tx('Ajouter un compte');
    $('compte-label').value = c ? c.label : '';
    $('compte-nom').value = c && c.dossierConfig ? c.dossierConfig.replace(/^\.claude-/, '') : '';
    $('compte-nom').disabled = Boolean(c);
    // Le mode (abonnement ou clé API) se choisit à la création seulement.
    $('compte-fichier-cle').checked = Boolean(c && c.cleApi);
    $('compte-fichier-cle').disabled = Boolean(c);
    $('compte-fichier-cle-aide').hidden = !$('compte-fichier-cle').checked;
    $('compte-enregistrer').textContent = c ? tx('Enregistrer') : tx('Ajouter le compte');
    $('compte-annuler').hidden = !c;
    $('compte-label').focus();
  }

  // Préfixe des clés Anthropic, en morceaux (la chaîne entière n'est jamais écrite dans le code).
  const CLE_EN_CLAIR = new RegExp(['sk', 'ant', ''].join('-'), 'i');

  async function enregistrerCompte() {
    const nom = $('compte-nom').value.trim();
    const api = !compteEnEdition && $('compte-fichier-cle').checked;
    // Une clé collée dans un champ ne part jamais vers le serveur : les champs sont vidés, rien n'est recopié.
    if (CLE_EN_CLAIR.test($('compte-label').value) || CLE_EN_CLAIR.test($('compte-nom').value)) {
      $('compte-label').value = '';
      if (!compteEnEdition) $('compte-nom').value = '';
      message(tx('Clé API refusée : elle ne se tape jamais ici. Pose-la dans le fichier local affiché sous le compte.'), true);
      return;
    }
    const corps = compteEnEdition
      ? { nouveau: false, id: compteEnEdition, label: $('compte-label').value, nom: null }
      : { nouveau: true, id: nom, label: $('compte-label').value, nom, ...(api ? { cleApi: 'fichier' } : {}) };
    const ok = await envoyer('/api/config/compte', corps, compteEnEdition
      ? tx('Compte renommé.')
      : api
        ? tx('Compte par clé API ajouté : pose la clé dans le fichier affiché sous le compte (une ligne, la clé seule).')
        : tx('Compte ajouté : connecte-le une fois avec la commande affichée (dossier ~/.claude-{nom}).', { nom }));
    if (ok) {
      editerCompte(null);
      $('compte-formulaire').open = false;
    }
  }

  async function retirerCompte(c) {
    if (!window.confirm(tx('Retirer le compte « {label} » de la liste ? Son dossier {chemin} reste sur le disque.', { label: c.label, chemin: c.chemin }))) return;
    await envoyer('/api/config/compte/supprimer', { id: c.id }, tx('Compte retiré de la liste (son dossier reste intact).'));
  }

  // ---------------------------------------------------------------------------
  // Modèles, Orchestrateur Claude, document de coordination

  function rendreModeles() {
    $('parametres-modeles-standard').textContent = vue.modelesStandard.join(', ');
    if (document.activeElement !== $('parametres-modeles')) $('parametres-modeles').value = vue.modelesPerso.join(', ');
    if (document.activeElement !== $('parametres-docs-fichier')) $('parametres-docs-fichier').value = vue.fichierDocs || '';
  }

  function enregistrerModeles() {
    const perso = $('parametres-modeles').value.split(/[\s,;]+/).map((m) => m.trim()).filter(Boolean);
    return envoyer('/api/config/modeles', { perso }, perso.length
      ? tx('Modèles en plus : {liste}.', { liste: perso.join(', ') })
      : tx('Plus aucun modèle en plus : opus, sonnet et haiku seulement.'));
  }

  function rendre() {
    if (!vue) return;
    rendreEtat();
    rendreDepots();
    rendreComptes();
    rendreModeles();
  }

  // ---------------------------------------------------------------------------
  // (Bêta) Miroir de contexte sanitisé : éteint par défaut. Le serveur vérifie le dossier (chemin réel : ni racine, ni
  // dossier système, ni lien, ni dépôt Git) et n'y fait qu'écrire ; la page montre l'état, l'heure du dernier instantané
  // et les fichiers écrits. Relu toutes les 5 s tant que Paramètres est ouvert.

  let miroir = null;
  let minuterieMiroir = null;

  const heureMiroir = (t) => new Date(t).toLocaleTimeString(window.KaonaLangue.locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  function rendreMiroir() {
    const m = miroir;
    if (!m) return;
    $('miroir-actif').checked = Boolean(m.actif);
    $('miroir-pause').checked = Boolean(m.pause);
    // Un champ en cours de saisie, ou modifié et pas encore enregistré, n'est pas écrasé par la relecture.
    for (const [id, valeur] of [['miroir-dossier', m.dossier || ''], ['miroir-intervalle', String(m.intervalleSec)]]) {
      const champ = $(id);
      if (document.activeElement !== champ && champ.dataset.modifie !== '1') champ.value = valeur;
    }
    $('miroir-exporter').disabled = !m.pret || m.enCours;
    let etat;
    if (!m.actif) etat = tx('Inactif : rien n\'est écrit.');
    else if (!m.dossier) etat = tx('Inactif : choisis un dossier cible.');
    else if (!m.pret) etat = tx('Inactif : {raison}', { raison: m.raison || '?' });
    else if (m.pause) etat = tx('En pause : aucun export automatique (« Exporter maintenant » reste possible).');
    else etat = tx('Actif : un instantané toutes les {n} s.', { n: m.intervalleSec });
    const d = m.dernier;
    if (d && d.erreur) etat = `${etat} ${tx('Dernier export refusé ({heure}) : {raison}', { heure: heureMiroir(d.quand), raison: d.erreur })}`;
    else if (d) etat = `${etat} ${tx('Dernier instantané : {heure}, {n} {n|fichier écrit|fichiers écrits}.', { heure: heureMiroir(d.quand), n: d.fichiers.length })}`;
    else etat = `${etat} ${tx('Aucun instantané pour l\'instant.')}`;
    $('miroir-etat').textContent = etat;
    $('miroir-etat').classList.toggle('ko', Boolean(d && d.erreur));
    const lignes = d && !d.erreur ? [...d.fichiers] : [];
    if (d && Array.isArray(d.ignores)) lignes.push(...d.ignores.map((i) => `${i.fichier} : ${i.raison}`));
    $('miroir-fichiers').textContent = lignes.join(' · ');
    $('miroir-fichiers').hidden = !lignes.length;
  }

  async function lireMiroir() {
    try {
      miroir = await window.KaonaApi('/api/miroir');
      rendreMiroir();
    } catch (e) {
      $('miroir-etat').textContent = tx('Miroir illisible : {raison}', { raison: e.message });
    }
  }

  function suivreMiroir() {
    clearInterval(minuterieMiroir);
    minuterieMiroir = setInterval(() => {
      if ($('parametres-dialogue').open) lireMiroir();
      else clearInterval(minuterieMiroir);
    }, 5000);
  }

  async function changerMiroir(corps, succes) {
    try {
      miroir = await window.KaonaApi('/api/preferences/miroir', corps);
      if ('miroirBetaDossier' in corps) for (const id of ['miroir-dossier', 'miroir-intervalle']) delete $(id).dataset.modifie;
      rendreMiroir();
      message(succes);
    } catch (e) {
      message(tx('Miroir non enregistré : {raison}', { raison: e.message }), true);
      lireMiroir();
    }
  }

  async function exporterMiroir() {
    $('miroir-exporter').disabled = true;
    try {
      miroir = await window.KaonaApi('/api/miroir/exporter', {});
      rendreMiroir();
      message(tx('Instantané écrit.'));
    } catch (e) {
      message(tx('Export refusé : {raison}', { raison: e.message }), true);
      lireMiroir();
    }
  }

  function brancherMiroir() {
    $('miroir-actif').addEventListener('change', () => {
      const allume = $('miroir-actif').checked;
      changerMiroir({ miroirBetaActif: allume }, allume ? tx('Miroir allumé (Bêta).') : tx('Miroir éteint : plus rien n\'est écrit.'));
    });
    $('miroir-pause').addEventListener('change', () => {
      const pause = $('miroir-pause').checked;
      changerMiroir({ miroirBetaPause: pause }, pause ? tx('Export automatique en pause.') : tx('Export automatique repris.'));
    });
    for (const id of ['miroir-dossier', 'miroir-intervalle']) $(id).addEventListener('input', () => { $(id).dataset.modifie = '1'; });
    $('miroir-enregistrer').addEventListener('click', () => {
      changerMiroir({ miroirBetaDossier: $('miroir-dossier').value, miroirBetaIntervalleSec: Number($('miroir-intervalle').value) }, tx('Réglages du miroir enregistrés.'));
    });
    $('miroir-exporter').addEventListener('click', exporterMiroir);
  }

  function initialiser(r) {
    rappels = { ...rappels, ...r };
    $('depot-label').addEventListener('input', () => {
      if ($('depot-id').dataset.auto === '1') $('depot-id').value = idDe($('depot-label').value);
    });
    $('depot-id').addEventListener('input', () => { $('depot-id').dataset.auto = ''; });
    $('depot-id').dataset.auto = '1';
    $('depot-enregistrer').addEventListener('click', enregistrerDepot);
    $('depot-annuler').addEventListener('click', () => { editerDepot(null); message(''); });
    $('compte-enregistrer').addEventListener('click', enregistrerCompte);
    $('compte-fichier-cle').addEventListener('change', () => { $('compte-fichier-cle-aide').hidden = !$('compte-fichier-cle').checked; });
    $('compte-annuler').addEventListener('click', () => { editerCompte(null); message(''); });
    $('parametres-modeles-enregistrer').addEventListener('click', enregistrerModeles);
    $('parametres-orchestrateur').addEventListener('change', () => {
      const id = $('parametres-orchestrateur').value || null;
      envoyer('/api/config/orchestrateur', { id }, id
        ? tx('Orchestrateur Claude : dépôt {id}.', { id })
        : tx('Orchestrateur Claude : le premier dépôt de la liste.'));
    });
    $('parametres-docs-enregistrer').addEventListener('click', () => {
      const fichier = $('parametres-docs-fichier').value;
      envoyer('/api/config/docs', { fichier }, fichier.trim()
        ? tx('Document de coordination enregistré.')
        : tx('Plus aucun document de coordination.'));
    });
    $('parametres-mettre-de-cote').addEventListener('click', () => {
      if (!window.confirm(tx('Mettre ce config.json de côté (renommé en .bak, à côté) et repartir d\'une configuration vide ?'))) return;
      envoyer('/api/config/mettre-de-cote', { confirmer: true }, tx('config.json mis de côté : la configuration repart de zéro.'));
    });
    $('mobile-actif').addEventListener('change', activerMobile);
    $('mobile-droit-repondre').addEventListener('change', changerDroitsMobile);
    $('mobile-droit-lancer').addEventListener('change', changerDroitsMobile);
    $('mobile-appairer').addEventListener('click', appairerMobile);
    $('mobile-revoquer').addEventListener('click', revoquerMobile);
    brancherMiroir();
    window.KaonaLangue.surChangement(() => {
      rendre();
      rendreMobile();
      rendreMiroir();
      compterAppairage();
      $('depot-formulaire-titre').textContent = depotEnEdition ? tx('Modifier le dépôt « {label} »', { label: $('depot-label').value }) : tx('Ajouter un dépôt');
      $('depot-enregistrer').textContent = depotEnEdition ? tx('Enregistrer') : tx('Ajouter le dépôt');
      $('compte-formulaire-titre').textContent = compteEnEdition ? tx('Renommer le compte « {label} »', { label: $('compte-label').value }) : tx('Ajouter un compte');
      $('compte-enregistrer').textContent = compteEnEdition ? tx('Enregistrer') : tx('Ajouter le compte');
    });
  }

  window.KaonaParametres = {
    initialiser,
    lire,
    vue: () => vue,
    // Ouvre le formulaire d'ajout de dépôt (premier lancement).
    ajouterDepot: () => editerDepot(null),
  };
})();
