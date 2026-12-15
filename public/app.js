'use strict';
// Interface de Kaona Orchestrator, en trois onglets : Accueil (id « orchestrateur » : les sessions, rendues par
// orchestrateur-vue.js, puis l'import du lot, les cartes à lancer et la nouvelle carte, rendus ici), Chantiers (dont les
// ordres perso d'ordres.json) et Terminaux (terminaux-vue.js), plus Paramètres (parametres-vue.js et ici).
// Tout texte venu de l'utilisateur, d'un lot, d'un ordre ou du document de coordination passe par textContent, jamais
// par innerHTML. Les réglages
// (compte, modèle, effort, worktree) ne proposent que les valeurs des listes fermées renvoyées par le serveur,
// qui les revérifie à chaque aperçu et à chaque lancement.
// (08/12) Bascule Français / English : chaque texte de l'interface passe par tx(texte en français, { variables })
// (i18n.js) ; un changement de langue redessine ce que ce fichier a écrit (cartes, chantiers, compteurs). Les prompts
// envoyés à Claude Code restent en français.
// Paramètres (barre du haut) : dépôts, comptes, modèles (parametres-vue.js), langue, adresse de Gemini Web, module
// « Document de coordination » et guide Gemini Web, gardés par le serveur dans config.json. Premier lancement (aucun
// dépôt) ou config.json hors règle : Paramètres s'ouvre tout seul.

(function () {
  // (08/12, audit P1-1) La page ne connaît plus le jeton de session : l'application de bureau le pose elle-même sur les
  // requêtes vers le serveur ; en mode navigateur, le cookie de session (HttpOnly) part tout seul.
  const $ = (id) => document.getElementById(id);
  const tx = (texte, vars) => window.KaonaLangue.t(texte, vars);
  const locale = () => window.KaonaLangue.locale();
  const IMPORT_MAX = 200 * 1024;
  let profils = [];
  let comptes = [];
  let compteDefaut = null;
  let modeles = [];
  let efforts = [];
  let promptMax = 24000;
  let toutLancerMax = 12;
  // Orchestrateur Claude (lecture seule) : nom, profil, outils et bornes, donnés par le serveur.
  let orchestrateur = null;
  let serveurArrete = false;
  const terminaux = window.KaonaTerminaux;
  // Où partent les cartes avec « Tout lancer » : le cockpit (terminaux intégrés) si le moteur est prêt, sinon les consoles.
  let destination = 'cockpit';
  // Cartes affichées : de quoi les lancer ensemble (« Tout lancer »).
  const cartes = new Set();
  // Formulaire « Nouveau chantier » : rempli par initialiser(), repris par « Préparer un chantier ».
  let formulaire = null;
  let choisirProfilFormulaire = () => {};

  // Id de cette fenêtre, gardé à l'actualisation (sessionStorage) : le serveur sait combien de fenêtres sont ouvertes.
  const idFenetre = (() => {
    let id = sessionStorage.getItem('lanceur-fenetre');
    if (!/^[0-9a-f]{32}$/.test(id || '')) {
      const octets = crypto.getRandomValues(new Uint8Array(16));
      id = Array.from(octets, (o) => o.toString(16).padStart(2, '0')).join('');
      sessionStorage.setItem('lanceur-fenetre', id);
    }
    return id;
  })();

  function signalerArret(texte) {
    serveurArrete = true;
    terminaux.arreter();
    const b = $('bandeau-arret');
    b.textContent = texte;
    b.hidden = false;
    document.querySelectorAll('button').forEach((x) => { x.disabled = true; });
  }

  async function api(chemin, corps) {
    const options = { headers: {}, cache: 'no-store' };
    if (corps !== undefined) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(corps);
    }
    let res;
    try {
      res = await fetch(chemin, options);
    } catch (e) {
      signalerArret(tx('Le cockpit est arrêté. Relance-le depuis son raccourci « Kaona Orchestrator », puis ferme cette fenêtre.'));
      throw new Error(tx('cockpit injoignable'));
    }
    const donnees = await res.json().catch(() => ({ erreur: tx('réponse illisible ({statut})', { statut: res.status }) }));
    // Session absente (adresse d'ouverture déjà servie, cookie perdu, page ouverte à la main) : le dire une fois.
    if (res.status === 403 && donnees.erreur === 'jeton refusé') {
      signalerArret(tx('Session du cockpit non ouverte dans cette fenêtre. Rouvre le cockpit depuis son raccourci « Kaona Orchestrator », puis ferme cette fenêtre.'));
    }
    if (!res.ok) {
      const e = new Error(donnees.erreur || tx('erreur {statut}', { statut: res.status }));
      e.statut = res.status;
      e.donnees = donnees;
      throw e;
    }
    return donnees;
  }
  // Pour terminaux-vue.js : même authentification, même gestion de l'arrêt.
  window.KaonaApi = api;

  function message(texte, ko = false, id = 'message') {
    const m = $(id);
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  // ---------------------------------------------------------------------------
  // Onglets

  // Trois onglets : Accueil d'abord (onglet par défaut, id « orchestrateur »), puis Chantiers et Terminaux.
  const ONGLETS = ['orchestrateur', 'chantiers', 'terminaux'];
  // Modules du cockpit (Paramètres), lus au démarrage : éteints tant que le serveur n'a rien dit.
  let modules = { docs: false };
  const ongletsActifs = () => ONGLETS;

  // Ouvre Accueil sur l'un de ses blocs (import, cartes, nouvelle carte).
  function allerA(idBloc) {
    choisirOnglet('orchestrateur');
    const bloc = $(idBloc);
    if (bloc && bloc.scrollIntoView) bloc.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  // (09/12) Nom de la vue, dans la barre de titre du contenu (la barre latérale garde la marque et les modes).
  const NOMS_VUES = { orchestrateur: 'Accueil', chantiers: 'Chantiers', terminaux: 'Terminaux' };
  let vueCourante = 'orchestrateur';
  const majTitreVue = () => { $('vue-titre').textContent = tx(NOMS_VUES[vueCourante]); };

  function choisirOnglet(nom) {
    if (!ongletsActifs().includes(nom)) nom = 'orchestrateur';
    for (const o of ONGLETS) {
      const actif = o === nom;
      $(`onglet-${o}`).setAttribute('aria-selected', String(actif));
      $(`onglet-${o}`).tabIndex = actif ? 0 : -1;
      $(`vue-${o}`).hidden = !actif;
    }
    vueCourante = nom;
    majTitreVue();
    history.replaceState(null, '', nom === 'orchestrateur' ? '#' : `#${nom}`);
    document.body.classList.toggle('vue-large', nom === 'terminaux');
    if (nom === 'chantiers' && !chantiersLus) chargerChantiers();
    if (nom === 'terminaux') terminaux.reafficher();
    if (nom === 'orchestrateur' && window.KaonaOrchestrateur) window.KaonaOrchestrateur.rendre();
  }

  // ---------------------------------------------------------------------------
  // Pilules : un groupe radio par réglage. `options` : [{ valeur, libelle, classe?, defaut? }].

  function remplirSeg(seg, options, valeur, surChoix) {
    seg.replaceChildren();
    for (const o of options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.valeur = JSON.stringify(o.valeur);
      b.textContent = o.libelle;
      if (o.classe) b.classList.add(o.classe);
      if (o.defaut) { b.classList.add('defaut'); b.title = tx('Valeur du profil'); }
      b.addEventListener('click', () => { if (!b.disabled) surChoix(o.valeur); });
      seg.append(b);
    }
    marquerSeg(seg, valeur);
    seg.onkeydown = (ev) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
      const boutons = [...seg.querySelectorAll('button')];
      const i = boutons.findIndex((b) => b.getAttribute('aria-checked') === 'true');
      const suivant = boutons[(i + (ev.key === 'ArrowRight' ? 1 : boutons.length - 1)) % boutons.length];
      if (suivant && !suivant.disabled) { suivant.click(); suivant.focus(); }
      ev.preventDefault();
    };
  }

  function marquerSeg(seg, valeur) {
    for (const b of seg.querySelectorAll('button')) {
      const oui = b.dataset.valeur === JSON.stringify(valeur);
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
    }
  }

  const libelleCompte = (id) => (comptes.find((c) => c.id === id) || { label: String(id) }).label.split(' — ')[0];

  // Ce qu'on dit d'un modèle (rien pour l'instant : chaque alias part tel quel vers `--model`, sans compte imposé).
  // Gardé pour l'Orchestrateur Claude, qui l'appelle aussi.
  function noteModele() {
    return { texte: '', avertir: false, conseille: null };
  }

  function optionsReglage(cle, profil) {
    if (cle === 'compte') {
      return comptes.map((c) => ({ valeur: c.id, libelle: libelleCompte(c.id), classe: c.id !== compteDefaut ? 'secondaire' : null }));
    }
    if (cle === 'worktree') {
      return [false, true].map((v) => ({ valeur: v, libelle: v ? tx('Oui') : tx('Non'), defaut: profil.worktree === v }));
    }
    const liste = cle === 'modele' ? [...modeles] : [...efforts];
    // La valeur du profil reste choisible même hors de la liste réglable (ex. effort xhigh) : la choisir
    // revient à ne rien changer, et rien n'est envoyé pour ce réglage.
    if (!liste.includes(profil[cle])) liste.push(profil[cle]);
    return liste.map((v) => ({ valeur: v, libelle: v, defaut: profil[cle] === v }));
  }

  // Seuls les réglages qui diffèrent du profil partent vers le serveur.
  function reglagesEnvoyes(etat, profil) {
    const r = {};
    for (const cle of ['modele', 'effort', 'worktree']) if (etat[cle] !== profil[cle]) r[cle] = etat[cle];
    return r;
  }

  function brancherReglages(conteneur, etat, profil, surChange) {
    for (const seg of conteneur.querySelectorAll('.k-seg')) {
      const cle = seg.dataset.reglage;
      remplirSeg(seg, optionsReglage(cle, profil), etat[cle], (v) => {
        etat[cle] = v;
        marquerSeg(seg, v);
        surChange(cle);
      });
    }
  }

  function texteConfig(c) {
    return c.dossierConfig ? `CLAUDE_CONFIG_DIR=${c.dossierConfig}` : tx('par défaut (~/.claude)');
  }

  // `defauts` : les valeurs du profil ; une valeur changée sur la carte est signalée.
  function remplirDetail(dl, p, c, defauts) {
    dl.replaceChildren();
    const change = (cle) => defauts && defauts[cle] !== p[cle];
    const lisible = (v) => (v === true ? tx('oui') : v === false ? tx('non') : String(v));
    const marque = (cle, texte) => (change(cle) ? tx('{texte}   (profil : {valeur})', { texte, valeur: lisible(defauts[cle]) }) : texte);
    const note = noteModele(p.modele, c.id);
    const modele = note.texte ? `${p.modele} (${note.texte}${note.avertir ? tx(' : autre compte choisi') : ''})` : p.modele;
    const lignes = [
      [tx('Profil'), p.id],
      [tx('Dossier'), p.dossier],
      ['Worktree', marque('worktree', p.worktree ? tx('oui (nouveau worktree créé au lancement)') : tx('non')), change('worktree')],
      [tx('Modèle'), marque('modele', modele), change('modele') || note.avertir],
      [tx('Effort'), marque('effort', p.effort), change('effort')],
      [tx('Compte'), c.label],
      ['Config', texteConfig(c)],
    ];
    // Compte par clé API : où vit la clé (fichier local), jamais la clé elle-même.
    if (c.cleApi) lignes.push([tx('Clé API'), tx('fichier local {fichier} (lu au lancement, jamais affiché)', { fichier: c.cleApi.fichier })]);
    for (const [cle, valeur, modifie] of lignes) {
      const dt = document.createElement('dt');
      dt.textContent = cle;
      const dd = document.createElement('dd');
      dd.textContent = valeur;
      if (modifie) dd.classList.add('change');
      dl.append(dt, dd);
    }
  }

  // Nom du programme montré dans l'aperçu : claude.exe sous Windows, claude ailleurs.
  const NOM_CLAUDE = (typeof navigator !== 'undefined' && /Win/i.test(navigator.platform || navigator.userAgent || '') ? 'claude.exe' : 'claude');
  // `env` : ce que le compte ajoute à l'environnement de claude ({} pour la config par défaut).
  function afficherArgs(args, env) {
    // Le dernier argument est le prompt, affiché en entier juste au-dessus.
    const montre = args.slice(0, -1).map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a));
    const variables = Object.entries(env || {});
    const ligneEnv = variables.length
      ? variables.map(([k, v]) => `env ${k}=${v}${tx('   (pour claude seulement)')}`).join('\n')
      : tx("env (rien d'ajouté : config par défaut ~/.claude)");
    return `${ligneEnv}\n${NOM_CLAUDE} ${montre.join(' ')} "${tx('<le prompt ci-dessus>')}"`;
  }

  function etatCarte(carte, classe, texte) {
    const pill = carte.querySelector('.etat');
    pill.className = `etat kad-pill kad-pill--${classe}`;
    carte.querySelector('.etat-texte').textContent = texte;
  }

  function compterCartes() {
    const n = $('cartes').children.length;
    $('vide').hidden = n > 0;
    $('nb-cartes').hidden = n === 0;
    $('nb-cartes').textContent = tx('{n} {n|carte|cartes}', { n });
    const pretes = [...cartes].filter((c) => c.prete()).length;
    $('tout-lancer').disabled = serveurArrete || pretes === 0;
    $('tout-lancer').textContent = pretes > 1 ? tx('Tout lancer ({n})', { n: pretes }) : tx('Tout lancer');
    const lancees = [...cartes].filter((c) => c.lancee()).length;
    $('vider-lancees').disabled = lancees === 0;
    $('vider-lancees').textContent = lancees ? tx('Vider les lancées ({n})', { n: lancees }) : tx('Vider les lancées');
    majCompteLot();
  }

  // (06/12) « Compte pour toutes les cartes prêtes » : un clic passe toutes les cartes pas encore lancées (et pas en vol)
  // sur un compte de Paramètres ; chacune repasse ensuite par /api/apercu, et rien ne part sans « Tout lancer ».
  // La pilule cochée est le compte commun des cartes, aucune si elles diffèrent.
  const cartesModifiables = () => [...cartes].filter((c) => c.modifiable());
  function majCompteLot() {
    const seg = $('compte-lot');
    const liste = cartesModifiables();
    $('ligne-compte-lot').hidden = serveurArrete || comptes.length < 2 || liste.length === 0;
    if (!seg.children.length) return;
    const communs = new Set(liste.map((c) => c.etat.compte));
    marquerSeg(seg, communs.size === 1 ? [...communs][0] : undefined);
    if (![...seg.querySelectorAll('button')].some((b) => b.tabIndex === 0)) seg.querySelector('button').tabIndex = 0;
  }
  function brancherCompteLot() {
    remplirSeg($('compte-lot'), optionsReglage('compte'), undefined, (id) => {
      const liste = cartesModifiables();
      let n = 0;
      for (const c of liste) if (c.changerCompte(id)) n++;
      const libelle = libelleCompte(id);
      message(tx('Compte {compte} sur {n} {n|carte|cartes} : vérification, puis « Tout lancer ».', { compte: libelle, n }), false, 'message-tout');
      majCompteLot();
    });
    majCompteLot();
  }

  // « Vider les lancées » : retire les cartes déjà parties ; celles à valider, refusées ou en échec restent.
  function viderLancees() {
    let n = 0;
    for (const c of [...cartes]) if (c.lancee()) { c.retirer(); n++; }
    compterCartes();
    return n;
  }
  // Choix « Vider auto au lancement », gardé sur ce poste (localStorage, rien d'autre que ce booléen).
  const CLE_VIDER_AUTO = 'lanceur-vider-auto';
  const viderAuto = () => localStorage.getItem(CLE_VIDER_AUTO) === '1';

  // Bouton « Lancer dans le cockpit » : grisé tant que le moteur des terminaux n'est pas prêt, avec la raison.
  function etatBoutonCockpit(bouton, bloque) {
    const pret = terminaux.disponible();
    const d = terminaux.diagnostic();
    bouton.disabled = bloque || !pret;
    bouton.title = pret
      ? tx('Claude Code dans un terminal intégré (onglet Terminaux)')
      : d && d.etat === 'indisponible' ? tx('Terminal intégré indisponible : {raison} ({correction})', { raison: d.raison, correction: d.correction }) : tx('Vérification du terminal intégré…');
  }

  function choisirDestination(cible) {
    destination = cible === 'cockpit' && terminaux.disponible() ? 'cockpit' : 'console';
    for (const b of document.querySelectorAll('#destination button')) {
      const oui = b.dataset.cible === destination;
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
      if (b.dataset.cible === 'cockpit') b.disabled = !terminaux.disponible();
    }
  }

  // `depart` : les réglages choisis dans le formulaire, ou ceux d'une entrée de lot.
  async function ajouterCarte(profilId, prompt, depart = {}) {
    const carte = $('modele-carte').content.firstElementChild.cloneNode(true);
    const profil = profils.find((p) => p.id === profilId);
    carte.querySelector('.titre').textContent = profil ? profil.label : String(profilId);
    carte.querySelector('.texte-prompt').textContent = prompt;
    const bouton = carte.querySelector('.lancer');
    const boutonCockpit = carte.querySelector('.lancer-cockpit');
    const erreur = carte.querySelector('.erreur');
    const reglagesCarte = carte.querySelector('.reglages');
    const blocAutorisation = carte.querySelector('.autorisation');
    const boutonAutorisation = carte.querySelector('.copier-autorisation');
    let commandeAutorisation = null;
    bouton.disabled = true;
    boutonCockpit.disabled = true;
    let prete = false;
    let lancee = false;
    let enVol = false;
    // Derniers textes dessinés, gardés pour les redessiner dans l'autre langue (relibeller).
    let dernierEtat = null;
    let dernierDetail = null;
    let derniersArgs = null;
    let derniereAutorisation = null;
    let derniereCible = null;
    const etat_ = (classe, cle, vars) => {
      dernierEtat = [classe, cle, vars];
      etatCarte(carte, classe, tx(cle, vars));
    };
    const detail = (profil_, compte, defauts) => {
      dernierDetail = [profil_, compte, defauts];
      remplirDetail(carte.querySelector('.detail'), profil_, compte, defauts);
    };
    const args_ = (args, env) => {
      derniersArgs = [args, env];
      carte.querySelector('.texte-args').textContent = afficherArgs(args, env);
    };

    if (!profil) {
      // Profil inconnu : le serveur le refusera de toute façon ; on montre sa réponse.
      reglagesCarte.hidden = true;
    }
    const etat = {
      compte: comptes.some((c) => c.id === depart.compte) ? depart.compte : compteDefaut,
      modele: depart.modele !== undefined ? depart.modele : profil && profil.modele,
      effort: depart.effort !== undefined ? depart.effort : profil && profil.effort,
      worktree: depart.worktree !== undefined ? depart.worktree : profil && profil.worktree,
    };
    // Le titre court du lot part tel quel (le serveur le revérifie) ; absent, le serveur prend « Objectif : … » du prompt.
    const titre = typeof depart.titre === 'string' ? depart.titre : undefined;
    const corps = () => ({ profil: profilId, compte: etat.compte, prompt, ...(titre !== undefined ? { titre } : {}), ...(profil ? reglagesEnvoyes(etat, profil) : {}) });
    const afficherTitre = (t) => {
      const el = carte.querySelector('.titre-chantier');
      el.textContent = t || '';
      el.hidden = !t;
    };
    afficherTitre(titre);

    // (06/12) Badge « dépôt à autoriser » : seulement une carte avec worktree dont le dépôt n'est pas encore autorisé
    // pour son compte (le serveur l'a lu dans le .claude.json du compte, en lecture seule). Il n'empêche rien.
    function afficherAutorisation(a) {
      derniereAutorisation = a;
      const montrer = Boolean(a && a.autorise === false && a.commande) && !lancee;
      blocAutorisation.hidden = !montrer;
      commandeAutorisation = montrer ? a.commande : null;
      if (!montrer) return;
      const libelle = libelleCompte(etat.compte);
      blocAutorisation.querySelector('.autorisation-texte').textContent = tx('Dépôt pas encore autorisé pour {compte}', { compte: libelle });
      blocAutorisation.querySelector('.autorisation-badge').title = tx("Absent de {fichier} : avec un worktree, Claude Code s'arrêtera sur sa question d'autorisation du dossier. La commande l'ouvre une fois dans le dépôt avec ce compte (répondre oui, puis /exit).", { fichier: a.fichier });
    }
    boutonAutorisation.addEventListener('click', async () => {
      if (!commandeAutorisation) return;
      try {
        await navigator.clipboard.writeText(commandeAutorisation);
        boutonAutorisation.textContent = tx('Commande copiée');
        setTimeout(() => { boutonAutorisation.textContent = tx("Copier la commande d'autorisation"); }, 2500);
      } catch (e) {
        erreur.textContent = tx('Copie refusée par le navigateur ({raison}). Commande : {commande}', { raison: e.message, commande: commandeAutorisation });
      }
    });

    function verrouiller(oui) {
      enVol = oui;
      bouton.disabled = oui || !prete || lancee;
      etatBoutonCockpit(boutonCockpit, oui || !prete || lancee);
      reglagesCarte.querySelectorAll('button').forEach((b) => { b.disabled = oui || lancee; });
      compterCartes();
    }

    // Réponse d'un lancement (seul ou avec « Tout lancer ») : arguments réellement passés et compte utilisé.
    function marquerLancee(r) {
      lancee = true;
      prete = false;
      carte.classList.add('lancee');
      afficherAutorisation(null);
      args_(r.args, r.env);
      detail(r.profil, r.compte, r.defauts);
      const heure = new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
      if (r.essai) etat_('warn', 'essai à {heure} : rien lancé', { heure });
      else if (r.terminal === 'cockpit') etat_('ok', 'lancée dans le cockpit à {heure}', { heure });
      else etat_('ok', 'lancée en console ({console}) à {heure}', { console: r.terminal, heure });
      derniereCible = r.terminal === 'cockpit' ? boutonCockpit : bouton;
      derniereCible.textContent = tx('Lancée');
      verrouiller(false);
      // « Vider auto au lancement » : une carte vraiment lancée (pas un essai) quitte la liste aussitôt.
      if (viderAuto() && !r.essai) retirer();
    }

    function retirer() {
      cartes.delete(controle);
      carte.remove();
      compterCartes();
    }

    function marquerEchec(texte) {
      erreur.textContent = texte;
      verrouiller(false);
    }

    const controle = {
      prete: () => prete && !lancee && !enVol,
      lancee: () => lancee,
      modifiable: () => Boolean(profil) && !lancee && !enVol,
      // Compte choisi d'un coup pour tout le lot : même chemin qu'un clic sur la pilule de la carte.
      changerCompte: (id) => {
        if (!profil || lancee || enVol || !comptes.some((c) => c.id === id)) return false;
        if (etat.compte === id) return true;
        etat.compte = id;
        marquerSeg(reglagesCarte.querySelector('.k-seg[data-reglage="compte"]'), id);
        verifier();
        return true;
      },
      majCockpit: () => etatBoutonCockpit(boutonCockpit, enVol || !prete || lancee),
      // Changement de langue : la carte redessine ses textes (état, détail, arguments, badge, boutons).
      relibeller: () => {
        if (dernierEtat) etatCarte(carte, dernierEtat[0], tx(dernierEtat[1], dernierEtat[2]));
        if (dernierDetail) remplirDetail(carte.querySelector('.detail'), ...dernierDetail);
        if (derniersArgs) carte.querySelector('.texte-args').textContent = afficherArgs(...derniersArgs);
        if (profil) brancherReglages(reglagesCarte, etat, profil, verifier);
        afficherAutorisation(derniereAutorisation);
        boutonAutorisation.textContent = tx("Copier la commande d'autorisation");
        if (derniereCible) derniereCible.textContent = tx('Lancée');
        verrouiller(enVol);
      },
      profilId,
      etat,
      corps,
      verrouiller,
      marquerLancee,
      marquerEchec,
      retirer,
    };
    cartes.add(controle);
    carte.querySelector('.retirer').addEventListener('click', retirer);
    $('cartes').append(carte);
    compterCartes();

    // Le serveur revérifie le profil, les réglages, le compte et le prompt, et renvoie les arguments exacts.
    // Le bouton reste grisé tant que l'aperçu des derniers réglages choisis n'est pas revenu.
    let numero = 0;
    async function verifier() {
      const n = ++numero;
      prete = false;
      bouton.disabled = true;
      compterCartes();
      erreur.textContent = '';
      carte.classList.remove('invalide');
      etat_('na', 'vérification…');
      try {
        const apercu = await api('/api/apercu', corps());
        if (n !== numero) return;
        detail(apercu.profil, apercu.compte, apercu.defauts);
        args_(apercu.args, apercu.env);
        afficherTitre(apercu.titre);
        afficherAutorisation(apercu.autorisation);
        etat_('accent', 'à valider');
        prete = true;
        bouton.disabled = false;
        etatBoutonCockpit(boutonCockpit, false);
      } catch (e) {
        if (n !== numero) return;
        afficherAutorisation(null);
        carte.classList.add('invalide');
        etat_('alert', 'refusée');
        erreur.textContent = e.message;
      } finally {
        if (n === numero) compterCartes();
      }
    }
    if (profil) brancherReglages(reglagesCarte, etat, profil, verifier);

    // Deux départs pour la même carte, mêmes vérifications côté serveur : le terminal intégré, ou la console externe
    // (roue de secours, toujours disponible).
    async function lancerCarte(cible) {
      verrouiller(true);
      erreur.textContent = '';
      try {
        const r = await api(cible === 'cockpit' ? '/api/terminal/lancer' : '/api/lancer', corps());
        marquerLancee(r);
        if (r.terminal === 'cockpit' && r.session) {
          terminaux.montrer([r.session]);
          choisirOnglet('terminaux');
        }
      } catch (e) {
        marquerEchec(e.statut === 503 ? `${e.message}` : e.message);
      }
    }
    bouton.addEventListener('click', () => lancerCarte('console'));
    boutonCockpit.addEventListener('click', () => lancerCarte('cockpit'));

    await verifier();
  }

  // « Tout lancer » : les cartes prêtes partent ensemble. Le serveur refuse tout le départ si un dépôt revient
  // plusieurs fois (ou a déjà une session en cours) sans Worktree = Oui ; on le signale avant d'envoyer.
  async function toutLancer() {
    const pretes = [...cartes].filter((c) => c.prete());
    if (!pretes.length) return message(tx('Aucune carte prête à lancer.'), true, 'message-tout');
    if (pretes.length > toutLancerMax) {
      return message(tx("{n} cartes prêtes : {max} au plus d'un coup. Lance-les en plusieurs fois.", { n: pretes.length, max: toutLancerMax }), true, 'message-tout');
    }
    const parDossier = new Map();
    for (const c of pretes) {
      const p = profils.find((x) => x.id === c.profilId);
      const cle = p ? p.dossier.toLowerCase() : c.profilId;
      parDossier.set(cle, [...(parDossier.get(cle) || []), c]);
    }
    const sansWorktree = [...parDossier.values()].filter((g) => g.length > 1 && g.some((c) => !c.etat.worktree));
    if (sansWorktree.length) {
      const noms = sansWorktree.map((g) => tx('{profil} ({n} cartes)', { profil: g[0].profilId, n: g.length })).join(', ');
      return message(tx('Même dépôt plusieurs fois sans worktree : {noms}. Passe Worktree à Oui sur ces cartes, puis relance.', { noms }), true, 'message-tout');
    }
    pretes.forEach((c) => c.verrouiller(true));
    const cockpit = destination === 'cockpit';
    message(cockpit
      ? tx('Départ de {n} {n|carte|cartes} dans le cockpit…', { n: pretes.length })
      : tx('Départ de {n} {n|carte|cartes} en consoles…', { n: pretes.length }), false, 'message-tout');
    try {
      const { resultats } = await api(cockpit ? '/api/terminal/lancer-tout' : '/api/lancer-tout', { cartes: pretes.map((c) => c.corps()) });
      let ok = 0;
      resultats.forEach((r, i) => {
        if (r.ok) { ok++; pretes[i].marquerLancee(r); } else pretes[i].marquerEchec(r.erreur);
      });
      const essai = resultats.some((r) => r.essai);
      const vars = { n: ok, total: pretes.length };
      message(essai
        ? tx("Mode essai : {n} {n|carte|cartes} sur {total} {n|acceptée|acceptées}, rien n'a été lancé.", vars)
        : cockpit
          ? tx('{n} {n|terminal intégré ouvert|terminaux intégrés ouverts} sur {total}.', vars)
          : tx('{n} {n|console ouverte|consoles ouvertes} sur {total}.', vars), ok !== pretes.length, 'message-tout');
      const ids = resultats.filter((r) => r.ok && r.session).map((r) => r.session);
      if (ids.length) {
        terminaux.montrer(ids);
        choisirOnglet('terminaux');
      }
      if (chantiersLus) chargerChantiers();
    } catch (e) {
      pretes.forEach((c) => c.verrouiller(false));
      message(tx('Tout lancer refusé : {raison}', { raison: e.message }), true, 'message-tout');
    }
  }

  // Le serveur extrait le tableau (même entouré de texte ou d'un bloc ```json) et le valide contre
  // les dépôts, les comptes et les listes de réglages de Paramètres, tout ou rien. Chaque carte repasse ensuite par /api/apercu.
  async function chargerLot(texte, origine = 'Lot') {
    try {
      if (texte.length > IMPORT_MAX) throw new Error(tx('texte trop long ({n} caractères, {max} au plus)', { n: texte.length, max: IMPORT_MAX }));
      const { lot } = await api('/api/extraire', { texte });
      ajouterLot(lot, origine);
    } catch (e) {
      message(tx('{origine} refusé : {raison}', { origine: tx(origine), raison: e.message }), true);
    }
  }

  // Un lot déjà validé par le serveur (import, ou réponse de l'Orchestrateur Claude) : une carte par entrée, chacune
  // repasse par /api/apercu ; rien ne part sans un clic.
  function ajouterLot(lot, origine) {
    lot.forEach((e) => ajouterCarte(e.profil, e.prompt, { compte: e.compte, modele: e.modele, effort: e.effort, worktree: e.worktree, titre: e.titre }));
    message(tx('{origine} : {n} {n|carte ajoutée|cartes ajoutées}, à régler et valider (une par une ou « Tout lancer »).', { origine: tx(origine), n: lot.length }));
  }

  async function copierContexte() {
    let contexte;
    try {
      contexte = await api('/api/contexte');
    } catch (e) {
      return message(tx('Contexte indisponible : {raison}', { raison: e.message }), true);
    }
    // Le texte exact est toujours affiché : on voit ce qui part, et on peut le copier à la main au besoin.
    $('texte-contexte').textContent = contexte.texte;
    $('apercu-contexte').hidden = false;
    const detail = contexte.etatTrouve ? tx('{n} ligne(s) du document de coordination masquée(s)', { n: contexte.masquees }) : tx('sans document de coordination');
    try {
      await navigator.clipboard.writeText(contexte.texte);
      message(tx('Contexte propre copié ({n} caractères, {detail}). Colle-le dans Gemini et ajoute ta demande.', { n: contexte.texte.length, detail }));
    } catch (e) {
      $('apercu-contexte').open = true;
      message(tx('Copie refusée par le navigateur ({raison}) : sélectionne le texte affiché et copie-le à la main.', { raison: e.message }), true);
    }
  }

  async function importerPressePapiers() {
    let texte;
    try {
      texte = await navigator.clipboard.readText();
    } catch (e) {
      allerA('bloc-import');
      $('lot').focus();
      return message(tx('Lecture du presse-papiers refusée ({raison}) : colle la réponse dans la zone « Importer un lot » puis « Charger le lot ».', { raison: e.message }), true);
    }
    allerA('bloc-import');
    await chargerLot(texte, 'Import du presse-papiers');
  }

  // ---------------------------------------------------------------------------
  // Chantiers : ordres perso, dépôts sur ce poste, sessions en cours, document de coordination

  let chantiersLus = false;
  // Dernière lecture : état du dépôt de chaque profil (pour « Préparer un chantier »).
  let depotDuProfil = new Map();

  function cellule(tr, texte, classe) {
    const td = document.createElement('td');
    if (classe) td.className = classe;
    if (texte instanceof Node) td.append(texte); else td.textContent = texte;
    tr.append(td);
    return td;
  }

  function nombre(n, alerte) {
    const s = document.createElement('span');
    if (n === null || n === undefined) { s.textContent = '—'; s.className = 'zero'; return s; }
    if (n === 0) { s.textContent = '0'; s.className = 'zero'; return s; }
    s.className = `kad-pill kad-pill--${alerte}`;
    s.textContent = String(n);
    return s;
  }

  function tuile(libelle, valeur, note, classe) {
    const d = document.createElement('div');
    d.className = `kad-pc-tile${classe ? ` kad-pc-tile--${classe}` : ''}`;
    const l = document.createElement('span'); l.className = 'kad-pc-tile__label'; l.textContent = libelle;
    const v = document.createElement('span'); v.className = 'kad-pc-tile__value'; v.textContent = String(valeur);
    d.append(l, v);
    if (note) { const n = document.createElement('span'); n.className = 'kad-pc-tile__note'; n.textContent = note; d.append(n); }
    return d;
  }

  function boutonPreparer(profilId, prompt) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'k-liquid k-liquid--sm preparer-chantier';
    b.textContent = tx('Préparer un chantier');
    if (!profilId || !profils.some((p) => p.id === profilId)) {
      b.disabled = true;
      b.title = tx('Aucun profil ne correspond à ce dépôt');
    } else {
      b.addEventListener('click', () => preparerChantier(profilId, prompt));
    }
    return b;
  }

  // ---------------------------------------------------------------------------
  // Ordres perso (ordres.json, sur ce poste seulement) : créer, modifier, clore, rouvrir, et « Préparer un chantier »
  // qui crée directement la carte dans l'Orchestrateur.

  let ordresLocaux = [];
  let ordreEnEdition = null;

  // Le prompt de la carte : la consigne de l'ordre, avec « Objectif : <titre> » en tête si elle n'en a pas.
  function promptOrdreLocal(o) {
    if (!o.note) return `Objectif : ${o.titre}.`;
    return /^\s*(?:\*\*)?objectifs?\b/i.test(o.note) ? o.note : `Objectif : ${o.titre}.\n\n${o.note}`;
  }

  function preparerOrdreLocal(o) {
    const depot = depotDuProfil.get(o.profil);
    const modifs = depot && depot.modifsLocales ? depot.modifsLocales : 0;
    const profil = profils.find((p) => p.id === o.profil);
    allerA('bloc-cartes');
    ajouterCarte(o.profil, promptOrdreLocal(o), { titre: o.titre, ...(modifs > 0 && profil && !profil.worktree ? { worktree: true } : {}) });
    message(modifs > 0
      ? tx('Carte « {titre} » prête (Worktree passé à Oui : le dépôt a {n} {n|modification locale|modifications locales}). Vérifie-la, puis lance-la.', { titre: o.titre, n: modifs })
      : tx('Carte « {titre} » prête : vérifie-la, puis lance-la.', { titre: o.titre }), false, 'message-tout');
  }

  function remplirFormulaireOrdre(o) {
    ordreEnEdition = o ? o.id : null;
    $('ordre-local-nom').value = o ? o.titre : '';
    $('ordre-local-note').value = o ? o.note : '';
    if (o && profils.some((p) => p.id === o.profil)) $('ordre-local-profil').value = o.profil;
    $('ordre-local-titre').textContent = o ? tx("Modifier l'ordre « {titre} »", { titre: o.titre }) : tx('Nouvel ordre perso');
    $('ordre-local-enregistrer').textContent = o ? tx('Enregistrer') : tx("Créer l'ordre");
    $('ordre-local-annuler').hidden = !o;
    if (o) { $('ordre-local').open = true; $('ordre-local-nom').focus(); }
  }

  async function enregistrerOrdreLocal() {
    const corps = { titre: $('ordre-local-nom').value, profil: $('ordre-local-profil').value, note: $('ordre-local-note').value };
    const bouton = $('ordre-local-enregistrer');
    bouton.disabled = true;
    try {
      const r = ordreEnEdition
        ? await api('/api/ordres-locaux/modifier', { id: ordreEnEdition, ...corps })
        : await api('/api/ordres-locaux/creer', corps);
      message(ordreEnEdition ? tx('Ordre « {titre} » modifié.', { titre: r.ordre.titre }) : tx('Ordre « {titre} » créé (sur ce poste seulement).', { titre: r.ordre.titre }), false, 'ordre-local-message');
      remplirFormulaireOrdre(null);
      await chargerOrdresLocaux();
    } catch (e) {
      message(tx('Ordre refusé : {raison}', { raison: e.message }), true, 'ordre-local-message');
    } finally {
      bouton.disabled = false;
    }
  }

  async function changerStatutOrdre(o, action) {
    try {
      await api(`/api/ordres-locaux/${action}`, { id: o.id });
      if (ordreEnEdition === o.id) remplirFormulaireOrdre(null);
      message(action === 'clore' ? tx('Ordre « {titre} » clos.', { titre: o.titre }) : tx('Ordre « {titre} » rouvert.', { titre: o.titre }), false, 'ordre-local-message');
      await chargerOrdresLocaux();
    } catch (e) {
      message(tx('Changement refusé : {raison}', { raison: e.message }), true, 'ordre-local-message');
    }
  }

  function boutonOrdre(texte, surClic, classe = 'k-aura k-aura--sm k-aura--ghost') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = classe;
    b.textContent = texte;
    b.addEventListener('click', surClic);
    return b;
  }

  function ligneOrdreLocal(o) {
    const tr = document.createElement('tr');
    tr.className = 'ordre-local-ligne';
    const pill = document.createElement('span');
    pill.className = 'kad-pill kad-pill--perso';
    pill.textContent = tx('Ordre perso');
    cellule(tr, pill);
    const titre = document.createElement('div');
    const t = document.createElement('span'); t.className = 'depot-nom'; t.textContent = o.titre;
    const s = document.createElement('span'); s.className = 'depot-dossier';
    s.textContent = `ordres.json · ${new Date(o.modifie).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}`;
    titre.append(t, s);
    if (o.note) { const res = document.createElement('span'); res.className = 'resume'; res.textContent = o.note.length > 200 ? `${o.note.slice(0, 199)}…` : o.note; titre.append(res); }
    cellule(tr, titre);
    cellule(tr, '—');
    cellule(tr, o.profil);
    const actions = document.createElement('div');
    actions.className = 'actions-ordre';
    const preparer = boutonOrdre(tx('Préparer un chantier'), () => preparerOrdreLocal(o), 'k-liquid k-liquid--sm preparer-chantier');
    if (!profils.some((p) => p.id === o.profil)) { preparer.disabled = true; preparer.title = tx("Ce dépôt n'est plus dans Paramètres"); }
    actions.append(preparer, boutonOrdre(tx('Modifier'), () => remplirFormulaireOrdre(o)), boutonOrdre(tx('Clore'), () => changerStatutOrdre(o, 'clore')));
    cellule(tr, actions);
    return tr;
  }

  function afficherOrdresClos() {
    const clos = ordresLocaux.filter((o) => o.statut === 'clos');
    $('ordres-clos').hidden = clos.length === 0;
    $('nb-ordres-clos').textContent = String(clos.length);
    const liste = $('liste-ordres-clos');
    liste.replaceChildren();
    for (const o of clos) {
      const li = document.createElement('li');
      li.append(document.createTextNode(`${o.titre} · ${o.profil} · ${tx('clos le {date}', { date: new Date(o.modifie).toLocaleDateString(locale()) })} `),
        boutonOrdre(tx('Rouvrir'), () => changerStatutOrdre(o, 'rouvrir')));
      liste.append(li);
    }
  }

  async function chargerOrdresLocaux() {
    try {
      ordresLocaux = (await api('/api/ordres-locaux')).ordres;
      $('ordres-locaux-erreur').textContent = '';
    } catch (e) {
      ordresLocaux = [];
      $('ordres-locaux-erreur').textContent = tx('Ordres perso illisibles : {raison}', { raison: e.message });
    }
    if (dernierChantiers) afficherOrdres(dernierChantiers);
    afficherOrdresClos();
    majTuilesChantiers();
  }

  function remplirSelectOrdre() {
    const select = $('ordre-local-profil');
    const avant = select.value;
    select.replaceChildren();
    for (const p of profils) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `${p.label} (${p.id})`;
      select.append(o);
    }
    if (profils.some((p) => p.id === avant)) select.value = avant;
  }

  let dernierChantiers = null;

  function afficherOrdres(r) {
    const corps = $('chantiers-ordres');
    corps.replaceChildren();
    const ouverts = ordresLocaux.filter((o) => o.statut === 'ouvert');
    for (const o of ouverts) corps.append(ligneOrdreLocal(o));
    if (!ouverts.length) {
      const tr = document.createElement('tr');
      cellule(tr, tx('Aucun ordre ouvert.'), 'kad-muted').colSpan = 5;
      corps.append(tr);
    }
  }

  function afficherDepots(depots) {
    const corps = $('chantiers-depots');
    corps.replaceChildren();
    for (const d of depots) {
      const tr = document.createElement('tr');
      const nom = document.createElement('div');
      const n = document.createElement('span'); n.className = 'depot-nom'; n.textContent = d.label;
      const dos = document.createElement('span'); dos.className = 'depot-dossier'; dos.textContent = d.dossier;
      nom.append(n, dos);
      cellule(tr, nom);
      if (!d.git || d.erreur) {
        const td = cellule(tr, d.erreur || tx('pas un dépôt git'));
        td.colSpan = 6;
        td.className = 'kad-muted';
        cellule(tr, boutonPreparer(d.id, ''));
        corps.append(tr);
        continue;
      }
      const branche = document.createElement('code');
      branche.textContent = d.branche || tx('(détachée)');
      cellule(tr, branche);
      cellule(tr, nombre(d.modifies + d.conflits, d.conflits ? 'alert' : 'warn'), 'kad-c');
      cellule(tr, nombre(d.nonSuivis, 'na'), 'kad-c');
      cellule(tr, d.amont ? nombre(d.avance, 'accent') : nombre(null), 'kad-c');
      cellule(tr, d.amont ? nombre(d.retard, 'warn') : nombre(null), 'kad-c');
      const c = document.createElement('div');
      c.className = 'commit';
      if (d.dernier) {
        const h = document.createElement('code'); h.textContent = d.dernier.hash;
        c.append(h, document.createTextNode(`${d.dernier.date} · ${d.dernier.sujet}`));
      } else c.textContent = '—';
      cellule(tr, c);
      cellule(tr, boutonPreparer(d.id, ''));
      corps.append(tr);
    }
  }

  function afficherSessions(sessions) {
    const liste = $('chantiers-sessions');
    liste.replaceChildren();
    if (!sessions.length) {
      const li = document.createElement('li'); li.className = 'kad-muted'; li.textContent = tx('Aucune session lancée par le cockpit en ce moment.');
      liste.append(li);
      return;
    }
    for (const s of sessions) {
      const li = document.createElement('li');
      const depuis = s.depuis ? ` · ${tx('depuis {heure}', { heure: new Date(s.depuis).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) })}` : '';
      li.textContent = `${s.profil} · ${s.dossier} · worktree ${s.worktree ? tx('oui') : tx('non')}${depuis}${s.integre ? ` · ${tx('terminal intégré')}` : ''}`;
      liste.append(li);
    }
  }

  // Rendu Markdown minimal du document de coordination : titres, tableaux, listes, citations, `code` et **gras**.
  function enLigne(parent, texte) {
    for (const morceau of texte.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)) {
      if (!morceau) continue;
      if (morceau.startsWith('`') && morceau.endsWith('`') && morceau.length > 1) {
        const c = document.createElement('code'); c.textContent = morceau.slice(1, -1); parent.append(c);
      } else if (morceau.startsWith('**') && morceau.endsWith('**') && morceau.length > 4) {
        parent.append(enLigne(document.createElement('strong'), morceau.slice(2, -2)));
      } else {
        parent.append(document.createTextNode(morceau));
      }
    }
    return parent;
  }

  function cellulesMd(ligne) {
    return ligne.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  }

  function afficherEtat(texte) {
    const racine = $('chantiers-etat');
    racine.replaceChildren();
    const lignes = texte.replace(/\r\n?/g, '\n').split('\n');
    let liste = null;
    let i = 0;
    const separateur = (l) => /^\s*\|[\s:|-]+\|?\s*$/.test(l || '');
    while (i < lignes.length) {
      const l = lignes[i];
      if (!/^\s*[-*] /.test(l)) liste = null;
      const titre = /^(#{1,6})\s+(.*)$/.exec(l);
      if (titre) {
        const niveau = Math.min(5, titre[1].length + 2);
        racine.append(enLigne(document.createElement(`h${niveau}`), titre[2]));
      } else if (/^\s*\|/.test(l)) {
        const wrap = document.createElement('div'); wrap.className = 'kad-table-wrap';
        const table = document.createElement('table'); table.className = 'kad-tbl';
        const tbody = document.createElement('tbody');
        if (separateur(lignes[i + 1])) {
          const thead = document.createElement('thead');
          const tr = document.createElement('tr');
          for (const c of cellulesMd(l)) tr.append(enLigne(document.createElement('th'), c));
          thead.append(tr);
          table.append(thead);
          i += 2;
        }
        while (i < lignes.length && /^\s*\|/.test(lignes[i])) {
          if (!separateur(lignes[i])) {
            const tr = document.createElement('tr');
            for (const c of cellulesMd(lignes[i])) tr.append(enLigne(document.createElement('td'), c));
            tbody.append(tr);
          }
          i++;
        }
        table.append(tbody);
        wrap.append(table);
        racine.append(wrap);
        continue;
      } else if (/^\s*[-*] /.test(l)) {
        if (!liste) { liste = document.createElement('ul'); racine.append(liste); }
        liste.append(enLigne(document.createElement('li'), l.replace(/^\s*[-*] /, '')));
      } else if (/^>\s?/.test(l)) {
        racine.append(enLigne(document.createElement('blockquote'), l.replace(/^>\s?/, '')));
      } else if (/^\s*(---|\*\*\*)\s*$/.test(l)) {
        racine.append(document.createElement('hr'));
      } else if (l.trim()) {
        racine.append(enLigne(document.createElement('p'), l));
      }
      i++;
    }
  }

  // Tuiles de l'onglet Chantiers : redessinées aussi quand un ordre perso change (sans relire les dépôts).
  function majTuilesChantiers() {
    const r = dernierChantiers;
    if (!r) return;
    const ok = r.depots.filter((d) => d.git && !d.erreur);
    const modifies = ok.filter((d) => d.modifsLocales > 0).length;
    const aPousser = ok.filter((d) => d.avance > 0).length;
    const perso = ordresLocaux.filter((o) => o.statut === 'ouvert').length;
    $('chantiers-tuiles').replaceChildren(
      tuile(tx('Ordres ouverts'), perso, tx('ordres perso, gardés sur ce poste'), perso ? 'warn' : 'ok'),
      tuile(tx('Dépôts modifiés'), modifies, tx('sur {n} lus : Worktree = Oui conseillé', { n: ok.length }), modifies ? 'warn' : 'ok'),
      tuile(tx('Commits à pousser'), aPousser, tx('dépôts en avance sur leur branche distante'), aPousser ? 'warn' : 'ok'),
      tuile(tx('Sessions en cours'), r.sessions.length, tx('lancées par ce cockpit')),
    );
  }

  // Textes de l'onglet Chantiers tirés de la dernière lecture (redessinés aussi au changement de langue).
  function afficherChantiers(r) {
    afficherOrdres(r);
    afficherDepots(r.depots);
    afficherSessions(r.sessions);
    $('bloc-etat').hidden = !r.docs;
    if (r.etat) {
      afficherEtat(r.etat.texte);
      $('etat-date').textContent = `${tx('modifié le {date}', { date: new Date(r.etat.modifie).toLocaleString(locale()) })}${r.etat.tronque ? ` · ${tx('tronqué')}` : ''}`;
    } else {
      $('chantiers-etat').textContent = r.fichierDocs ? tx('Document de coordination introuvable.') : tx('Aucun fichier choisi (Paramètres, Modules).');
      $('etat-date').textContent = '';
    }
    majTuilesChantiers();
    $('chantiers-meta').textContent = r.docs
      ? tx('Lu à {heure} sur ce poste : ordres perso, document de coordination et {n} {n|dépôt|dépôts}.', { heure: new Date(r.lu).toLocaleTimeString(locale()), n: r.depots.length })
      : tx('Lu à {heure} sur ce poste : ordres perso et {n} {n|dépôt|dépôts}.', { heure: new Date(r.lu).toLocaleTimeString(locale()), n: r.depots.length });
  }

  async function chargerChantiers() {
    $('chantiers-meta').textContent = tx('Lecture en cours…');
    try {
      // Les ordres perso et le reste des chantiers sont lus ensemble ; un ordres.json illisible ne bloque rien.
      const [r] = await Promise.all([api('/api/chantiers'), chargerOrdresLocaux()]);
      chantiersLus = true;
      dernierChantiers = r;
      const parId = new Map(r.depots.map((d) => [d.id, d]));
      depotDuProfil = new Map(r.profilsDepots.map((x) => [x.profil, parId.get(x.depot)]));
      afficherChantiers(r);
    } catch (e) {
      $('chantiers-meta').textContent = tx('Lecture impossible : {raison}', { raison: e.message });
    }
  }

  // Pont Chantiers -> Orchestrateur : remplit « Nouvelle carte » avec le bon profil ; Worktree passe à Oui dès que le
  // dépôt a des modifications locales (fichiers modifiés, en conflit ou non suivis).
  // `profilId` null (aucun dépôt reconnu) : le profil choisi reste, et le message le dit.
  function preparerChantier(profilId, prompt) {
    if (!formulaire) return;
    allerA('bloc-nouvelle-carte');
    if (!profilId) {
      $('prompt').value = prompt;
      $('prompt').dispatchEvent(new Event('input'));
      $('profil').focus();
      message(tx("Aucun profil reconnu dans ce titre : choisis le profil ({profil} pour l'instant), relis les consignes, puis « Préparer la carte ».", { profil: $('profil').value }), false, 'message-carte');
      return;
    }
    $('profil').value = profilId;
    choisirProfilFormulaire();
    const depot = depotDuProfil.get(profilId);
    const modifs = depot && depot.modifsLocales ? depot.modifsLocales : 0;
    if (modifs > 0) choisirProfilFormulaire({ worktree: true });
    if (prompt) {
      $('prompt').value = prompt;
      $('prompt').dispatchEvent(new Event('input'));
    }
    $('prompt').focus();
    message(modifs > 0
      ? tx('Profil {profil} choisi. Worktree passé à Oui : le dépôt a {n} {n|modification locale|modifications locales}. Relis le prompt, puis « Préparer la carte ».', { profil: profilId, n: modifs })
      : tx('Profil {profil} choisi (dépôt propre, Worktree selon le profil). Relis le prompt, puis « Préparer la carte ».', { profil: profilId }), false, 'message-carte');
  }

  // ---------------------------------------------------------------------------
  // Images jointes aux consignes (« Nouvelle carte ») : Ctrl+V d'une capture, glisser-déposer ou « Joindre une image ».
  // Le serveur local les vérifie (PNG, JPEG, WebP, 5 Mo au plus) et les garde dans captures/ (dossier de données de l'application, hors du dépôt) ;
  // « Préparer la carte » ajoute leurs chemins absolus à la fin des consignes, pour que Claude Code les lise. La vignette
  // est l'image lue ici (data:), jamais une adresse.

  const TYPES_IMAGE = ['image/png', 'image/jpeg', 'image/webp'];
  const IMAGE_MAX = 5 * 1024 * 1024;
  const IMAGES_PAR_CARTE = 8;
  let jointes = [];

  function lireEnDataUrl(fichier) {
    return new Promise((ok, ko) => {
      const r = new FileReader();
      r.onload = () => ok(String(r.result));
      r.onerror = () => ko(r.error || new Error(tx('lecture impossible')));
      r.readAsDataURL(fichier);
    });
  }

  const tailleLisible = (o) => (o >= 1024 * 1024 ? tx('{n} Mo', { n: (o / 1024 / 1024).toFixed(1) }) : tx('{n} Ko', { n: Math.max(1, Math.round(o / 1024)) }));

  function afficherJointes() {
    const zone = $('captures');
    zone.replaceChildren();
    for (const j of jointes) {
      const f = document.createElement('figure');
      f.className = 'capture';
      const img = document.createElement('img');
      img.src = j.apercu;
      img.alt = j.nom;
      const legende = document.createElement('figcaption');
      legende.textContent = `${j.nom} · ${tailleLisible(j.taille)}`;
      legende.title = j.chemin;
      const retirer = document.createElement('button');
      retirer.type = 'button';
      retirer.className = 'capture__retirer';
      { const x = document.createElement('span'); x.className = 'k-ico k-ico--x'; x.setAttribute('aria-hidden', 'true'); retirer.append(x); }
      retirer.title = tx('Retirer cette image (effacée de ce poste)');
      retirer.setAttribute('aria-label', tx('Retirer {nom}', { nom: j.nom }));
      retirer.addEventListener('click', () => retirerJointe(j));
      f.append(img, legende, retirer);
      zone.append(f);
    }
  }

  async function retirerJointe(j) {
    jointes = jointes.filter((x) => x !== j);
    afficherJointes();
    try {
      await api('/api/captures/supprimer', { id: j.id });
      message(tx('Image retirée : {nom}', { nom: j.nom }), false, 'message-captures');
    } catch (e) {
      message(tx('Image retirée des consignes, mais pas effacée : {raison}', { raison: e.message }), true, 'message-captures');
    }
  }

  // Renvoie true si au moins une image a été prise en charge (le collage du texte est alors laissé au navigateur).
  async function joindreImages(fichiers) {
    const images = [...fichiers].filter((f) => f && /^image\//.test(f.type || ''));
    if (!images.length) return false;
    for (const f of images) {
      const nom = f.name || 'capture';
      if (!TYPES_IMAGE.includes(f.type)) { message(tx('{nom} : PNG, JPEG ou WebP seulement.', { nom }), true, 'message-captures'); continue; }
      if (f.size > IMAGE_MAX) { message(tx('{nom} : {taille}, 5 Mo au plus.', { nom, taille: tailleLisible(f.size) }), true, 'message-captures'); continue; }
      if (jointes.length >= IMAGES_PAR_CARTE) { message(tx('{n} images au plus par carte.', { n: IMAGES_PAR_CARTE }), true, 'message-captures'); break; }
      try {
        const dataUrl = await lireEnDataUrl(f);
        const r = await api('/api/captures/ajouter', { type: f.type, donnees: dataUrl.slice(dataUrl.indexOf(',') + 1) });
        jointes.push({ id: r.id, chemin: r.chemin, nom: f.name && f.name !== 'image.png' ? f.name : r.id, apercu: dataUrl, taille: r.taille });
        message(tx('Image jointe ({taille}) : son chemin sera ajouté aux consignes.', { taille: tailleLisible(r.taille) }), false, 'message-captures');
      } catch (e) {
        message(tx('Image refusée : {raison}', { raison: e.message }), true, 'message-captures');
      }
      afficherJointes();
    }
    return true;
  }

  // Les consignes envoyées à la carte : le texte, puis la liste des images jointes (chemins absolus sur ce poste).
  function consignesAvecImages(texte) {
    if (!jointes.length) return texte;
    return `${texte.replace(/\s+$/, '')}\n\nImages jointes (captures gardées sur ce poste ; lis-les avec l'outil Read avant de commencer) :\n${jointes.map((j) => `- ${j.chemin}`).join('\n')}`;
  }

  function brancherCaptures() {
    const zone = $('consignes-zone');
    $('prompt').addEventListener('paste', (ev) => {
      const donnees = ev.clipboardData;
      if (!donnees) return;
      const fichiers = [...donnees.items].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
      if (!fichiers.some((f) => /^image\//.test(f.type))) return;
      // Une capture seule : rien à coller en texte. Une image avec du texte : le texte se colle, l'image est jointe.
      if (!donnees.getData('text/plain')) ev.preventDefault();
      joindreImages(fichiers);
    });
    const avecFichiers = (ev) => ev.dataTransfer && [...ev.dataTransfer.types].includes('Files');
    zone.addEventListener('dragover', (ev) => {
      if (!avecFichiers(ev)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'copy';
      zone.classList.add('consignes-zone--depot');
    });
    zone.addEventListener('dragleave', () => zone.classList.remove('consignes-zone--depot'));
    zone.addEventListener('drop', (ev) => {
      zone.classList.remove('consignes-zone--depot');
      if (!avecFichiers(ev)) return;
      ev.preventDefault();
      joindreImages(ev.dataTransfer.files).then((pris) => {
        if (!pris) message(tx('Seules les images (PNG, JPEG ou WebP) se déposent ici.'), true, 'message-captures');
      });
    });
    $('fichier-capture').addEventListener('change', () => {
      const fichiers = [...$('fichier-capture').files];
      $('fichier-capture').value = '';
      joindreImages(fichiers);
    });
  }

  // ---------------------------------------------------------------------------
  // Cycle de vie de la fenêtre et arrêt du cockpit

  function signalerFenetre(ouverte) {
    if (serveurArrete) return;
    // keepalive : la requête part même quand la fenêtre se ferme.
    fetch('/api/fenetre', {
      method: 'POST',
      keepalive: true,
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: idFenetre, ouverte }),
    }).catch(() => {});
  }

  // Garde-fou de fermeture : avec des terminaux intégrés actifs, le second clic dit combien seront arrêtés, et le
  // serveur refuse l'arrêt (409) sans la confirmation explicite { arreterTerminaux: true }.
  let confirmationQuitter = null;
  let actifsConfirmes = 0;
  async function quitter() {
    const bouton = $('quitter');
    if (!confirmationQuitter) {
      actifsConfirmes = terminaux.nbVivantes();
      bouton.textContent = actifsConfirmes
        ? tx('Arrêter {n} {n|terminal|terminaux} et quitter', { n: actifsConfirmes })
        : tx("Confirmer l'arrêt");
      confirmationQuitter = setTimeout(() => { bouton.textContent = tx('Quitter'); confirmationQuitter = null; }, actifsConfirmes ? 6000 : 4000);
      return;
    }
    clearTimeout(confirmationQuitter);
    confirmationQuitter = null;
    bouton.textContent = tx('Quitter');
    try {
      if (actifsConfirmes) {
        bouton.disabled = true;
        message(tx('Arrêt de {n} {n|terminal intégré|terminaux intégrés}…', { n: actifsConfirmes }), false, 'message-tout');
      }
      await api('/api/quitter', actifsConfirmes ? { arreterTerminaux: true } : {});
    } catch (e) {
      bouton.disabled = false;
      if (e.statut === 409) {
        // Un terminal a démarré entre les deux clics : on redemande.
        return message(tx('{raison}. Clique encore deux fois sur Quitter pour les arrêter.', { raison: e.message }), true, 'message-tout');
      }
      if (!serveurArrete) return message(tx('Arrêt refusé : {raison}', { raison: e.message }), true);
    }
    quitte = true;
    signalerArret(tx('Cockpit arrêté. Tu peux fermer cette fenêtre.'));
    setTimeout(() => window.close(), 400);
  }
  let quitte = false;

  async function lireProfils() {
    const r = await api('/api/profils');
    profils = r.profils;
    comptes = r.comptes;
    compteDefaut = r.compteDefaut;
    modeles = r.modeles;
    efforts = r.efforts;
    promptMax = r.promptMax;
    toutLancerMax = r.toutLancerMax || toutLancerMax;
    orchestrateur = r.orchestrateur || null;
    brancherCompteLot();
    if (r.essai) {
      $('mode').textContent = tx('mode essai : rien ne sera lancé');
      $('mode').hidden = false;
    }
    modeEssai = Boolean(r.essai);
  }

  function remplirSelectProfils() {
    const select = $('profil');
    const avant = select.value;
    select.replaceChildren();
    for (const p of profils) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `${p.label} (${p.id})`;
      select.append(o);
    }
    if (profils.some((p) => p.id === avant)) select.value = avant;
    return avant !== select.value;
  }

  // Le bouton unique « Actualiser » : relit la configuration (dépôts, comptes, modèles), les chantiers (ordres perso, état
  // Git local des dépôts, document de coordination, sessions) et redessine l'Accueil.
  async function actualiser() {
    const bouton = $('actualiser');
    bouton.disabled = true;
    try {
      await lireProfils();
      if (remplirSelectProfils()) choisirProfilFormulaire();
      remplirSelectOrdre();
      await chargerModules();
      chantiersLus = false;
      if (!$('vue-chantiers').hidden) await chargerChantiers();
      if (window.KaonaOrchestrateur) window.KaonaOrchestrateur.rendre();
      if (window.KaonaOrchestrateurClaude) window.KaonaOrchestrateurClaude.remplir();
    } catch (e) {
      const texte = tx('Actualisation impossible : {raison}', { raison: e.message });
      if (window.KaonaOrchestrateur) window.KaonaOrchestrateur.message(texte, true); else message(texte, true);
    } finally {
      if (!serveurArrete) bouton.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Paramètres : dépôts, comptes, modèles, Orchestrateur Claude et document de coordination (parametres-vue.js), puis
  // langue (branchée par i18n.js), adresse locale, adresse de Gemini Web (mêmes vérifications que le bouton ✎ de
  // l'Accueil), module « Document de coordination », guide Gemini Web et mises à jour (ici).

  // (09/12) Mises à jour : le serveur local fait tout (git fetch / git pull --ff-only vers origin, mises-a-jour.js) ; la
  // page ne fait que demander, sur un clic. Redémarrer : même garde-fou que « Quitter » (second clic, terminaux comptés).
  let maj = null;
  let majOccupe = false;
  let confirmationRedemarrer = null;
  let actifsRedemarrer = 0;

  function messageMaj(texte, ko = false) {
    message(texte, ko, 'maj-message');
  }

  function texteEtatMaj(v) {
    if (!v) return '';
    if (v.essai) return tx('Mode essai : ni vérification ni installation.');
    if (!v.depot) return tx("Ce dossier n'est pas un clone Git : pour mettre à jour, télécharge à nouveau l'application.");
    if (v.installee) {
      return v.installee.npmCi
        ? tx('Mise à jour installée ({de} → {vers}). Redémarre pour l\'appliquer : les dépendances seront réinstallées (npm ci).', { de: v.installee.de, vers: v.installee.vers })
        : tx('Mise à jour installée ({de} → {vers}). Redémarre pour l\'appliquer.', { de: v.installee.de, vers: v.installee.vers });
    }
    if (v.verifie && v.disponible) {
      const t = tx('Nouvelle version sur origin : {version} ({n} {n|commit|commits} de plus).', { version: v.distant.version || v.distant.commit, n: v.retard });
      return v.obstacle ? `${t} ${tx('Installation impossible : {raison}', { raison: v.obstacle })}` : t;
    }
    if (v.verifie) return v.avance ? tx('Rien de nouveau sur origin ({n} {n|commit local|commits locaux} en avance).', { n: v.avance }) : tx('À jour : rien de plus récent sur origin.');
    if (!v.branche) return tx('Tête détachée : reviens sur une branche pour mettre à jour.');
    return tx('Branche {branche} ({date}). Rien ne part sans ton clic sur « Vérifier ».', { branche: v.branche, date: v.date || '?' });
  }

  function afficherMisesAJour() {
    const v = maj;
    $('maj-version').textContent = v && v.version ? `v${v.version}${v.commit ? ` · ${v.commit}` : ''}` : '';
    $('maj-etat').textContent = texteEtatMaj(v);
    const bloque = majOccupe || !v || v.essai || !v.depot;
    $('maj-verifier').disabled = bloque;
    $('maj-installer').disabled = bloque || !v.installable || Boolean(v.installee);
    $('maj-redemarrer').hidden = !(v && v.installee);
    if (!confirmationRedemarrer) $('maj-redemarrer').textContent = tx('Redémarrer');
    const liste = $('maj-nouveautes');
    liste.replaceChildren();
    const nouveautes = v && v.verifie && v.disponible && !v.installee ? v.nouveautes || [] : [];
    for (const n of nouveautes) {
      const li = document.createElement('li');
      li.textContent = n;
      liste.append(li);
    }
    liste.hidden = !nouveautes.length;
  }

  async function lireMisesAJour() {
    try {
      const r = await api('/api/mises-a-jour');
      // Une vérification déjà faite sur le même commit reste affichée.
      maj = { ...(maj && maj.verifie && maj.commit === r.commit ? maj : {}), ...r };
    } catch (e) {
      messageMaj(tx('État des mises à jour illisible : {raison}', { raison: e.message }), true);
    }
    afficherMisesAJour();
  }

  async function demanderMaj(route, attente, reussite) {
    majOccupe = true;
    afficherMisesAJour();
    messageMaj(attente);
    try {
      maj = await api(route, {});
      messageMaj(reussite(maj));
    } catch (e) {
      messageMaj(tx('Refusé : {raison}', { raison: e.message }), true);
    } finally {
      majOccupe = false;
      afficherMisesAJour();
    }
  }

  async function redemarrer() {
    const bouton = $('maj-redemarrer');
    if (!maj || !maj.relance) return messageMaj(tx('Redémarrage automatique indisponible dans ce mode : quitte le cockpit, puis relance-le.'), true);
    if (!confirmationRedemarrer) {
      actifsRedemarrer = terminaux.nbVivantes();
      bouton.textContent = actifsRedemarrer
        ? tx('Arrêter {n} {n|terminal|terminaux} et redémarrer', { n: actifsRedemarrer })
        : tx('Confirmer le redémarrage');
      confirmationRedemarrer = setTimeout(() => { bouton.textContent = tx('Redémarrer'); confirmationRedemarrer = null; }, actifsRedemarrer ? 6000 : 4000);
      return;
    }
    clearTimeout(confirmationRedemarrer);
    confirmationRedemarrer = null;
    bouton.textContent = tx('Redémarrer');
    bouton.disabled = true;
    try {
      const r = await api('/api/mises-a-jour/redemarrer', actifsRedemarrer ? { arreterTerminaux: true } : {});
      if (!r.redemarrage) {
        bouton.disabled = false;
        return messageMaj(tx('Mode essai : pas de redémarrage.'));
      }
      quitte = true;
      fermerParametres();
      signalerArret(tx('Redémarrage de Kaona Orchestrator…'));
    } catch (e) {
      bouton.disabled = false;
      if (e.statut === 409 && e.donnees && e.donnees.terminauxActifs) {
        return messageMaj(tx('{raison}. Clique encore deux fois sur Redémarrer pour les arrêter.', { raison: e.message }), true);
      }
      messageMaj(tx('Redémarrage refusé : {raison}', { raison: e.message }), true);
    }
  }

  function brancherMisesAJour() {
    $('maj-verifier').addEventListener('click', () => demanderMaj('/api/mises-a-jour/verifier', tx('Vérification auprès de origin…'), (v) => {
      if (!v.verifie) return tx('Mode essai : aucune vérification.');
      return v.disponible ? tx('Mise à jour disponible.') : tx('Déjà à jour.');
    }));
    $('maj-installer').addEventListener('click', () => demanderMaj('/api/mises-a-jour/installer', tx('Installation (git pull --ff-only)…'), (v) => {
      if (!v.installe) return v.raison === 'déjà à jour' ? tx('Déjà à jour.') : tx('Mode essai : rien n\'est installé.');
      return tx('Mise à jour installée. Redémarre pour l\'appliquer.');
    }));
    $('maj-redemarrer').addEventListener('click', redemarrer);
  }

  function messageParametres(texte, ko = false) {
    message(texte, ko, 'parametres-message');
  }

  // Montre ou cache ce qui dépend d'un module : dans Chantiers, le document de coordination ([data-module="docs"]).
  function appliquerModules() {
    for (const el of document.querySelectorAll('[data-module]')) el.hidden = !modules[el.dataset.module];
    $('module-docs').checked = Boolean(modules.docs);
  }

  async function chargerModules() {
    try {
      const p = await api('/api/config');
      if (p.modules) modules = { ...modules, ...p.modules };
    } catch (e) {
      // Configuration illisible : le module reste éteint (Paramètres dit pourquoi).
    }
    appliquerModules();
  }

  // Un module allumé ou éteint : enregistré par le serveur, puis appliqué ; l'onglet Chantiers se relit.
  async function changerModule(cle, allume) {
    try {
      const r = await api('/api/preferences/modules', { [cle]: allume });
      modules = { ...modules, ...r.modules };
      appliquerModules();
      chantiersLus = false;
      if (!$('vue-chantiers').hidden) chargerChantiers();
      const nom = tx('Document de coordination');
      messageParametres(allume ? tx('Module « {nom} » allumé.', { nom }) : tx('Module « {nom} » éteint.', { nom }));
    } catch (e) {
      appliquerModules();
      messageParametres(tx('Module non enregistré : {raison}', { raison: e.message }), true);
    }
  }

  async function ouvrirParametres() {
    const d = $('parametres-dialogue');
    messageParametres('');
    $('parametres-adresse').textContent = location.host;
    lireMisesAJour();
    const v = window.KaonaParametres ? await window.KaonaParametres.lire() : null;
    if (v) {
      $('parametres-gemini-url').value = v.urlOrchestrateur;
      $('parametres-gemini-url').placeholder = v.urlDefaut;
      modules = { ...modules, ...v.modules };
    }
    appliquerModules();
    if (typeof d.showModal === 'function') { if (!d.open) d.showModal(); } else d.setAttribute('open', '');
    // Premier lancement : le formulaire d'ajout de dépôt est déjà ouvert.
    if (v && v.premierLancement) window.KaonaParametres.ajouterDepot();
  }

  function fermerParametres() {
    const d = $('parametres-dialogue');
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
    $('parametres').focus();
  }

  // ---------------------------------------------------------------------------
  // (09/12) Thème Sombre / Clair : posé par le serveur dans <html data-theme> avant le premier rendu (config.json, aucun
  // éclair au chargement) ; un clic dans Paramètres l'applique tout de suite (page, terminaux, couleur annoncée à la
  // fenêtre de bureau par theme-color), puis le serveur le garde. Liste fermée, comme la langue.
  const THEMES = ['sombre', 'clair'];
  const COULEURS_THEME = { sombre: '#0b0c10', clair: '#f3f4f8' };
  const themeCourant = () => (document.documentElement.dataset.theme === 'clair' ? 'clair' : 'sombre');

  function marquerTheme() {
    for (const b of document.querySelectorAll('#parametres-theme button')) {
      const oui = b.dataset.themeChoix === themeCourant();
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
    }
  }

  function appliquerTheme(t) {
    document.documentElement.dataset.theme = t;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', COULEURS_THEME[t]);
    terminaux.appliquerTheme(t);
    marquerTheme();
  }

  async function changerTheme(t) {
    if (!THEMES.includes(t) || t === themeCourant()) return;
    const avant = themeCourant();
    appliquerTheme(t);
    try {
      await api('/api/preferences/theme', { theme: t });
    } catch (e) {
      appliquerTheme(avant);
      messageParametres(tx('Thème non enregistré : {raison}', { raison: e.message }), true);
    }
  }

  function brancherTheme() {
    const choix = $('parametres-theme');
    for (const b of choix.querySelectorAll('button')) b.addEventListener('click', () => changerTheme(b.dataset.themeChoix));
    choix.addEventListener('keydown', async (ev) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
      ev.preventDefault();
      await changerTheme(themeCourant() === 'sombre' ? 'clair' : 'sombre');
      const b = choix.querySelector(`button[data-theme-choix="${themeCourant()}"]`);
      if (b) b.focus();
    });
    marquerTheme();
  }

  // (09/12) Barre latérale repliable : d'office en rail d'icônes sous 1100 px de large (style.css) ; ce bouton impose
  // l'autre état (data-barre sur <html>) jusqu'au prochain passage de ce seuil. Les terminaux se réajustent seuls
  // (ResizeObserver de terminaux-vue.js).
  const ETROITE = window.matchMedia('(max-width: 1100px)');
  function barreRepliee() {
    const choix = document.documentElement.dataset.barre;
    return choix === 'repliee' || (choix !== 'ouverte' && ETROITE.matches);
  }
  function majBoutonBarre() {
    const repliee = barreRepliee();
    $('barre-replier').textContent = repliee ? tx('Déplier la barre') : tx('Replier la barre');
    $('barre-replier').setAttribute('aria-expanded', String(!repliee));
  }
  // Le choix (repliée ou ouverte) est gardé d'une ouverture à l'autre, sur ce poste (localStorage) ; Ctrl B (Cmd B sur
  // le Mac) bascule. Une fenêtre étroite replie d'office tant qu'on n'a pas choisi.
  const CLE_BARRE = 'barre-laterale';
  function basculerBarre() {
    const etat = barreRepliee() ? 'ouverte' : 'repliee';
    document.documentElement.dataset.barre = etat;
    try { window.localStorage.setItem(CLE_BARRE, etat); } catch { /* stockage refusé */ }
    majBoutonBarre();
  }
  function brancherBarre() {
    try {
      const garde = window.localStorage.getItem(CLE_BARRE);
      if (garde === 'repliee' || garde === 'ouverte') document.documentElement.dataset.barre = garde;
    } catch { /* stockage refusé */ }
    $('barre-replier').addEventListener('click', basculerBarre);
    document.addEventListener('keydown', (ev) => {
      if (ev.defaultPrevented || ev.altKey || ev.shiftKey || ev.key.toLowerCase() !== 'b') return;
      if (!(ev.ctrlKey || ev.metaKey) || (ev.ctrlKey && ev.metaKey)) return;
      if (document.querySelector('dialog[open]')) return;
      ev.preventDefault();
      basculerBarre();
    });
    ETROITE.addEventListener('change', majBoutonBarre);
    majBoutonBarre();
  }

  function brancherParametres() {
    brancherTheme();
    brancherBarre();
    $('parametres').addEventListener('click', ouvrirParametres);
    $('parametres-fermer').addEventListener('click', fermerParametres);
    // Langue : branchée par i18n.js (#parametres-langue). Mises à jour : ci-dessous.
    brancherMisesAJour();
    const enregistrer = async (url) => {
      const o = window.KaonaOrchestrateur;
      if (!o) return;
      if (await o.enregistrerGemini(url, messageParametres)) $('parametres-gemini-url').value = o.preferences().urlOrchestrateur;
    };
    $('parametres-gemini-enregistrer').addEventListener('click', () => enregistrer($('parametres-gemini-url').value));
    $('parametres-gemini-defaut').addEventListener('click', () => enregistrer(''));
    $('parametres-gemini-url').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); enregistrer($('parametres-gemini-url').value); }
    });
    $('module-docs').addEventListener('change', () => changerModule('docs', $('module-docs').checked));
    $('parametres-guide').addEventListener('click', () => {
      fermerParametres();
      if (window.KaonaOrchestrateur) window.KaonaOrchestrateur.ouvrirGuide();
    });
    window.KaonaLangue.surChangement(() => afficherMisesAJour());
    // Un changement de configuration (dépôt, compte, modèle…) : tout ce qui en dépend est relu.
    if (window.KaonaParametres) {
      window.KaonaParametres.initialiser({
        apresChangement: async () => {
          if (window.KaonaOrchestrateur) window.KaonaOrchestrateur.lirePreferences();
          if (!profilsLus) return;
          await actualiser();
        },
      });
    }
  }

  // Profils lus au moins une fois (le reste de la page est branché) : sinon, seul Paramètres marche.
  let profilsLus = false;

  async function initialiser() {
    brancherParametres();
    try {
      await lireProfils();
    } catch (e) {
      // config.json hors règle : Paramètres s'ouvre, dit pourquoi et propose de le mettre de côté. Une fois réparé, la
      // page se recharge pour tout brancher.
      message(tx('Configuration indisponible : {raison}', { raison: e.message }), true);
      window.KaonaParametres.initialiser({ apresChangement: async (v) => { if (!v.erreur) location.reload(); } });
      ouvrirParametres();
      return;
    }
    profilsLus = true;
    window.KaonaLangue.surChangement(relibeller);

    signalerFenetre(true);
    window.addEventListener('pagehide', () => signalerFenetre(false));
    // Fermer la fenêtre avec des terminaux intégrés actifs : le navigateur demande confirmation. Confirmée, le cockpit
    // les arrête proprement peu après (sauf si une fenêtre se rouvre entre-temps).
    window.addEventListener('beforeunload', (ev) => {
      if (quitte || serveurArrete || !terminaux.nbVivantes()) return;
      ev.preventDefault();
      ev.returnValue = '';
    });
    window.addEventListener('pageshow', (ev) => { if (ev.persisted) signalerFenetre(true); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') signalerFenetre(true); });

    for (const o of ONGLETS) $(`onglet-${o}`).addEventListener('click', () => choisirOnglet(o));
    // Barre latérale : flèches haut / bas (et gauche / droite) d'un mode à l'autre.
    document.querySelector('.kad-tabs').addEventListener('keydown', (ev) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(ev.key)) return;
      ev.preventDefault();
      const actifs = ongletsActifs();
      const i = actifs.findIndex((o) => $(`onglet-${o}`).getAttribute('aria-selected') === 'true');
      const avant = ev.key === 'ArrowLeft' || ev.key === 'ArrowUp';
      const suivant = actifs[(i + (avant ? actifs.length - 1 : 1)) % actifs.length];
      choisirOnglet(suivant);
      $(`onglet-${suivant}`).focus();
    });
    $('barre-guide').addEventListener('click', () => { if (window.KaonaOrchestrateur) window.KaonaOrchestrateur.ouvrirGuide(); });
    $('actualiser').addEventListener('click', actualiser);
    $('quitter').addEventListener('click', quitter);
    $('tout-lancer').addEventListener('click', toutLancer);
    $('vider-lancees').addEventListener('click', () => {
      const n = viderLancees();
      message(n ? tx('{n} {n|carte lancée retirée|cartes lancées retirées}.', { n }) : tx('Aucune carte lancée à retirer.'), false, 'message-tout');
    });
    $('vider-auto').checked = viderAuto();
    $('vider-auto').addEventListener('change', () => {
      if ($('vider-auto').checked) localStorage.setItem(CLE_VIDER_AUTO, '1'); else localStorage.removeItem(CLE_VIDER_AUTO);
    });
    for (const b of document.querySelectorAll('#destination button')) b.addEventListener('click', () => choisirDestination(b.dataset.cible));
    choisirDestination('console');

    const select = $('profil');
    remplirSelectProfils();
    formulaire = { compte: compteDefaut };
    const profilChoisi = () => profils.find((p) => p.id === select.value);
    const majDetail = () => {
      const p = profilChoisi();
      const effectif = { ...p, modele: formulaire.modele, effort: formulaire.effort, worktree: formulaire.worktree };
      remplirDetail($('detail-profil'), effectif, comptes.find((c) => c.id === formulaire.compte) || comptes[0], p);
    };
    // Changer de profil remet modèle, effort et worktree aux valeurs de ce profil ; le compte reste.
    // `force` : réglages imposés par « Préparer un chantier » (Worktree = Oui sur un dépôt modifié).
    choisirProfilFormulaire = (force = {}) => {
      const p = profilChoisi();
      if (!p) return;
      if (!comptes.some((c) => c.id === formulaire.compte)) formulaire.compte = compteDefaut;
      Object.assign(formulaire, { modele: p.modele, effort: p.effort, worktree: p.worktree }, force);
      brancherReglages($('reglages-formulaire'), formulaire, p, majDetail);
      majDetail();
    };
    select.addEventListener('change', () => choisirProfilFormulaire());
    choisirProfilFormulaire();

    $('prompt').addEventListener('input', () => {
      const n = $('prompt').value.length;
      $('compte').textContent = n > promptMax ? tx('{n} (au-delà de {max})', { n, max: promptMax }) : String(n);
    });
    $('preparer').addEventListener('click', () => {
      const prompt = $('prompt').value;
      if (!profils.length) return message(tx('Aucun dépôt : ajoute-en un dans Paramètres.'), true, 'message-carte');
      if (!prompt.trim()) return message(tx('Les consignes sont vides.'), true, 'message-carte');
      const n = jointes.length;
      ajouterCarte(select.value, consignesAvecImages(prompt), { ...formulaire });
      $('prompt').value = '';
      $('compte').textContent = '0';
      // Les images restent sur ce poste (la carte les cite) ; elles quittent seulement le formulaire.
      jointes = [];
      afficherJointes();
      message('', false, 'message-captures');
      message(n
        ? tx('Carte ajoutée dans « Cartes à lancer » avec {n} {n|image jointe|images jointes} (chemins à la fin des consignes) : vérifie-la (réglages modifiables sur la carte), puis lance-la.', { n })
        : tx('Carte ajoutée dans « Cartes à lancer » : vérifie-la (réglages modifiables sur la carte), puis lance-la.'), false, 'message-carte');
    });
    brancherCaptures();

    // Ordres perso (onglet Chantiers).
    remplirSelectOrdre();
    $('ordre-local-enregistrer').addEventListener('click', enregistrerOrdreLocal);
    $('ordre-local-annuler').addEventListener('click', () => { remplirFormulaireOrdre(null); message('', false, 'ordre-local-message'); });
    $('charger-lot').addEventListener('click', () => chargerLot($('lot').value));
    $('copier-contexte').addEventListener('click', copierContexte);
    $('importer-presse-papiers').addEventListener('click', importerPressePapiers);
    // Ctrl+Maj+I : le navigateur l'utilise aussi pour ses outils de développement ; la page le garde
    // quand elle a le focus (sinon, le bouton fait la même chose).
    document.addEventListener('keydown', (ev) => {
      // Dans un terminal intégré, les touches appartiennent à Claude Code.
      if (ev.target instanceof Element && ev.target.closest('.term-ecran')) return;
      if (ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey && (ev.code === 'KeyI' || ev.key.toLowerCase() === 'i')) {
        ev.preventDefault();
        ev.stopPropagation();
        importerPressePapiers();
      }
    }, true);
    $('fichier-lot').addEventListener('change', () => {
      const f = $('fichier-lot').files[0];
      if (!f) return;
      if (f.size > 512 * 1024) return message(tx('Fichier trop gros (512 Ko au plus).'), true);
      f.text().then((t) => { $('lot').value = t; chargerLot(t); });
      $('fichier-lot').value = '';
    });
    compterCartes();
    await chargerModules();
    choisirOnglet(ongletsActifs().includes(location.hash.slice(1)) ? location.hash.slice(1) : 'orchestrateur');
    initialiserTerminaux();
    // Premier lancement (aucun dépôt) : Paramètres s'ouvre sur l'ajout d'un dépôt.
    if (!profils.length) ouvrirParametres();
  }

  // Terminaux intégrés : diagnostic du moteur (le serveur l'essaie au premier appel), puis le pont WebSocket.
  async function initialiserTerminaux() {
    const majCompteur = () => {
      const n = terminaux.nbVivantes();
      $('nb-terminaux').hidden = n === 0;
      $('nb-terminaux').textContent = String(n);
    };
    terminaux.surChangement(majCompteur);
    let moteur = null;
    try {
      moteur = (await api('/api/terminaux')).moteur;
    } catch (e) {
      moteur = { etat: 'indisponible', raison: e.message, correction: tx('relancer le cockpit'), node: '?', abi: '?', windows: '?' };
    }
    terminaux.initialiser({ moteur });
    // L'onglet Orchestrateur lit les mêmes sessions que Terminaux (même pont WebSocket, aucune connexion de plus).
    if (window.KaonaOrchestrateur) window.KaonaOrchestrateur.initialiser({ choisirOnglet, importer: importerPressePapiers });
    // Orchestrateur Claude (lecture seule) : mêmes listes fermées que les cartes, et son lot arrive dans « Cartes à lancer ».
    if (window.KaonaOrchestrateurClaude) {
      window.KaonaOrchestrateurClaude.initialiser({
        reglages: () => ({ comptes, compteDefaut, modeles, efforts, orchestrateur }),
        remplirSeg,
        marquerSeg,
        noteModele,
        libelleCompte,
        ajouterLot: (lot, origine) => { ajouterLot(lot, origine); allerA('bloc-cartes'); },
        choisirOnglet,
        lireEnDataUrl,
      });
    }
    choisirDestination(moteur.etat === 'pret' ? 'cockpit' : 'console');
    for (const c of cartes) c.majCockpit();
    terminaux.surChangement(() => { for (const c of cartes) c.majCockpit(); });
  }

  // ---------------------------------------------------------------------------
  // Changement de langue (i18n.js) : ce que ce fichier a dessiné est redessiné dans la nouvelle langue ; le HTML
  // statique, lui, est traduit par i18n.js. Les messages ponctuels (lignes d'état) gardent leur langue.

  let modeEssai = false;
  function relibeller() {
    compterCartes();
    for (const c of cartes) c.relibeller();
    if (comptes.length) brancherCompteLot();
    if (formulaire && profils.length) choisirProfilFormulaire({ modele: formulaire.modele, effort: formulaire.effort, worktree: formulaire.worktree });
    if (dernierChantiers) afficherChantiers(dernierChantiers);
    afficherOrdresClos();
    // Seuls les libellés du formulaire d'ordre changent : un texte en cours de saisie reste en place.
    const enEdition = ordresLocaux.find((o) => o.id === ordreEnEdition);
    $('ordre-local-titre').textContent = enEdition ? tx("Modifier l'ordre « {titre} »", { titre: enEdition.titre }) : tx('Nouvel ordre perso');
    $('ordre-local-enregistrer').textContent = enEdition ? tx('Enregistrer') : tx("Créer l'ordre");
    afficherJointes();
    if (modeEssai) $('mode').textContent = tx('mode essai : rien ne sera lancé');
    for (const c of cartes) c.majCockpit();
    if (!confirmationQuitter) $('quitter').textContent = tx('Quitter');
    majTitreVue();
    majBoutonBarre();
  }

  initialiser();
})();
