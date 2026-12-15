'use strict';
// Onglet « Accueil » de Kaona Orchestrator (id « orchestrateur ») (option A : abonnement Gemini Web, aucune clé API, rien ne part sans un clic) :
// toutes les sessions intégrées d'un coup d'œil, en trois groupes (en attente de réponse, actives, terminées). Le reste
// de l'onglet (import du lot, cartes à lancer, nouvelle carte) est rendu par app.js.
// - Une session silencieuse qui attend une vraie réponse (menu, question) passe en tête, en jaune-orange, avec l'extrait
//   de la question lu par le serveur dans sa sortie (suivi.js).
// - Une session qui a fini son tour sans question (revenue à son invite) va dans « Terminées », avec son bilan : le
//   dernier message de Claude.
// - Réponse rapide : le texte part au terminal puis Entrée, à part (POST /api/terminal/repondre) ; une option de menu part
//   par son seul chiffre. « FERMER » (la réponse de Gemini pour un chantier fini) n'est pas tapé : la session est fermée.
// - Gemini : « Copier la question », « Copier le bilan », « Copier le bilan complet » (presse-papiers), « Ouvrir Gemini
//   Web » (le serveur ouvre l'adresse de Paramètres dans le navigateur par défaut) et l'import du lot JSON copié.
// - « Mur compact » : une carte par session (titre, jauge, statut en couleur, dernière action), sur plusieurs colonnes,
//   pour suivre 8 à 12 chantiers d'un coup d'œil ; un clic ouvre son terminal. Les questions gardent leur bloc de
//   réponse au-dessus. Le choix reste sur ce poste (localStorage).
// Tout texte venu des sessions passe par textContent, jamais par innerHTML.
// (08/12) Bascule Français / English : l'interface passe par tx() (i18n.js) ; ce qui part vers Gemini (question, bilan,
// consigne « FERMER ») reste en français.
// Bilan enrichi pour Gemini Web : le dernier message de Claude lu dans le journal de la session (serveur,
// bilan-session.js), la branche, le worktree, la PR et « CI GitHub : aucune » ou « active » ; un pied qui n'autorise que
// trois formes de réponse (texte à taper, FERMER, FERMER + « Actions locales hors Claude ») et interdit de gaspiller du
// quota (relancer une session finie ou d'audit pour une copie, `gh pr checks` sans CI). Tout texte copié pour Gemini passe
// par masquerSecrets (mêmes motifs que le serveur). Guide Gemini Web : trois étapes et le prompt d'amorçage
// (GET /api/amorcage), copié en un clic, avec son aperçu.

(function () {
  const $ = (id) => document.getElementById(id);
  // Sans i18n.js (tests sans DOM), le texte français tel quel.
  const tx = (texte, vars) => (window.KaonaLangue ? window.KaonaLangue.t(texte, vars)
    : texte.replace(/\{(\w+)(?:\|([^|{}]*)\|([^{}]*))?\}/g, (tout, k, un, plus) => (vars && k in vars ? (un === undefined ? String(vars[k]) : Number(vars[k]) > 1 ? plus : un) : tout)));
  const siConnu = (texte) => (window.KaonaLangue ? window.KaonaLangue.siConnu(texte) : texte);
  const LIGNES_CONTEXTE = 25;
  const LIGNES_BILAN = 15;
  // La réponse que Gemini peut donner pour un chantier terminé sans action bloquante : la session est fermée.
  const FERMER = 'FERMER';
  const CONSIGNE_FERMER = `Si le chantier est terminé et qu'aucune action bloquante ne reste (rien à valider, rien à corriger, rien à fusionner), réponds exactement « ${FERMER} » : je fermerai la session au lieu de lui écrire.`;
  // Pied anti-gaspillage : les trois seules formes de réponse, et ce qui est interdit.
  const PIED_ANTI_GASPILLAGE = [
    'Formes de réponse permises, une ligne par session :',
    '1. « <titre> : <texte exact à taper dans son terminal> » ;',
    `2. « <titre> : ${FERMER} » (chantier terminé, rien de bloquant : je ferme la session sans rien y taper) ;`,
    `3. « <titre> : ${FERMER} », puis, à la fin de ta réponse, un bloc « Actions locales hors Claude » avec les commandes exactes (PowerShell, bash ou gh) que je lancerai moi-même.`,
    'Interdit (gaspillage de quota) : relancer une session terminée, ou écrire à une session opus/max (audit), pour copier un fichier déjà écrit, relire un résultat ou demander un statut (mets plutôt la commande dans « Actions locales hors Claude ») ; demander `gh pr checks` ou d\'attendre une CI pour une session marquée « CI GitHub : aucune ».',
  ];

  // Le filtre de secrets est celui de terminaux-vue.js (chargé avant cette vue) : le même pour les copies d'ici et pour
  // « Copier les dernières lignes » du terminal.
  const masquerSecrets = (texte) => window.KaonaTerminaux.masquerSecrets(texte);

  // Dépôt et CI d'une session (champ `depot` du serveur), en français pour Gemini.
  function lignesDepot(v) {
    const d = v.depot;
    if (!d) return [];
    const morceaux = [d.branche ? `branche ${d.branche}` : 'branche inconnue'];
    if (d.worktree) morceaux.push(`worktree ${d.worktree}`);
    morceaux.push(d.pr ? `PR #${d.pr}` : 'aucune PR détectée');
    return [`- Dépôt : ${morceaux.join(' · ')}`, `- CI GitHub : ${d.ci === 'active' || d.ci === 'aucune' ? d.ci : 'inconnue'}`];
  }

  // Le dernier message de Claude, lu dans le journal de la session (champ `resume` du serveur), en citation.
  function lignesResume(v) {
    if (!v.resume || !v.resume.texte) return [];
    return ['- Résumé (dernier message de Claude, lu dans le journal de la session) :', ...String(v.resume.texte).split('\n').map((l) => `  > ${l}`)];
  }
  let T = null;
  let rappels = { choisirOnglet: () => {}, importer: () => {} };
  // id -> { el, vue }
  const cartes = new Map();
  // Mur compact : id -> { el, vue }
  const tuilesMur = new Map();
  const CLE_AFFICHAGE = 'accueil-affichage';
  const AFFICHAGES = ['detaille', 'mur'];
  let affichage = 'detaille';

  function message(texte, ko = false) {
    const m = $('orch-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  // `quoi` : le début du message, déjà accordé (« Question copiée », « Bilan complet copié »). `ecrire` : où le dire
  // (la ligne d'état de l'Accueil, ou celle du guide).
  async function copier(texte, quoi, ecrire = message) {
    try {
      await navigator.clipboard.writeText(texte);
      ecrire(tx('{quoi} ({n} caractères) : colle-le dans Gemini.', { quoi: tx(quoi), n: texte.length }));
      return true;
    } catch (e) {
      ecrire(tx('Copie refusée par le navigateur ({raison}).', { raison: e.message }), true);
      return false;
    }
  }

  const statutLisible = (t, v) => (t.tourFini(v) ? 'tour fini' : t.statuts[v.statut] ? t.statuts[v.statut][0] : v.statut);
  // À l'écran : le même statut, dans la langue de l'interface (Gemini garde le français de statutLisible).
  const statutAffiche = (t, v) => tx(statutLisible(t, v));
  const attenteAffichee = (type) => (T.attentes[type] ? tx(T.attentes[type]) : type || '?');
  const details = (v) => `${v.label} · ${v.profil} · ${v.compte} · ${v.modele}/${v.effort}${v.worktree ? ' · worktree' : ''}`;
  const estTerminee = (t, v) => v.fin !== null || t.tourFini(v);

  // Ce qui part vers Gemini pour une session : le chantier, la question (ou le bilan d'un tour fini), les options, les
  // dernières lignes du terminal, et la consigne de réponse (avec « FERMER » pour un chantier fini).
  function texteQuestion(v, t = T) {
    const a = v.attente || {};
    const etape = `étape ${(v.etape || 0) + 1}/${t.etapes.length} ${t.etapes[v.etape] || t.etapes[0]}`;
    const lignes = `Dernières lignes du terminal :\n${t.dernieresLignes(v.id, LIGNES_CONTEXTE) || '(rien)'}`;
    const modele = `Modèle : ${v.modele}/${v.effort}${v.modele === 'opus' && v.effort === 'max' ? ' (session d\'audit : quota rare)' : ''}`;
    if (!t.attendReponse(v)) {
      return masquerSecrets([
        v.fin === null
          ? 'Une session Claude Code de mon cockpit a fini son tour et est revenue à son invite.'
          : `Une session Claude Code de mon cockpit est ${statutLisible(t, v)}${v.code !== null ? ` (code ${v.code})` : ''}.`,
        `Chantier : ${t.titreDe(v)} (profil ${v.profil}, ${etape})`,
        modele,
        `Bilan de Claude : ${v.bilan || a.texte || '(voir les dernières lignes)'}`,
        ...lignesResume(v),
        ...lignesDepot(v),
        '',
        lignes,
        '',
        'S\'il reste une action à lui demander, réponds seulement par le texte exact à taper dans le terminal, puis une ligne pour expliquer.',
        CONSIGNE_FERMER,
        ...PIED_ANTI_GASPILLAGE,
      ].join('\n'));
    }
    const options = (a.options || []).map((o) => `  ${o.n}. ${o.texte}`).join('\n');
    return masquerSecrets([
      'Une session Claude Code de mon cockpit attend une réponse.',
      `Chantier : ${t.titreDe(v)} (profil ${v.profil}, ${etape})`,
      modele,
      ...lignesResume(v),
      ...lignesDepot(v),
      `Attente : ${t.attentes[a.type] || a.type || '?'}`,
      `Question : ${a.texte || '(voir les dernières lignes)'}`,
      options ? `Options :\n${options}` : null,
      a.type === 'choix' && !options
        ? `Menu sans numéros : un chiffre n'y choisit rien. Dis-moi « Entrée » pour valider l'option surlignée${a.surlignee ? ` (❯ ${a.surlignee})` : ''}, ou quelle autre option choisir (je la prendrai aux flèches).`
        : null,
      '',
      lignes,
      '',
      'Réponds seulement par ce que je dois taper dans le terminal (par exemple « 1 », « oui » ou une phrase courte), puis une ligne pour expliquer ton choix.',
      CONSIGNE_FERMER,
      ...PIED_ANTI_GASPILLAGE,
    ].filter((l) => l !== null).join('\n'));
  }

  function bilanComplet(t = T, maintenant = new Date().toLocaleString('fr-FR')) {
    const vues = t.sessions();
    const blocs = vues.map((v) => [
      `## ${t.titreDe(v)}`,
      `- Profil : ${v.profil} (${v.label}), compte ${v.compte}, ${v.modele}/${v.effort}${v.worktree ? ', worktree' : ''}`,
      `- Statut : ${statutLisible(t, v)}${v.fin !== null && v.code !== null ? ` (code ${v.code})` : ''}, durée ${t.chrono(v)}`,
      `- Étape : ${(v.etape || 0) + 1}/${t.etapes.length} ${t.etapes[v.etape] || t.etapes[0]}`,
      v.action ? `- Dernière action : ${v.action}` : null,
      t.attendReponse(v) ? `- EN ATTENTE (${t.attentes[v.attente.type] || v.attente.type}) : ${v.attente.texte}` : null,
      // Le message lu dans le journal remplace le bilan lu à l'écran (complet, sans rendu partiel).
      estTerminee(t, v) && v.bilan && !(v.resume && v.resume.texte) ? `- Bilan de Claude : ${v.bilan}` : null,
      ...lignesResume(v),
      ...lignesDepot(v),
      '',
      'Dernières lignes :',
      '```',
      t.dernieresLignes(v.id, LIGNES_BILAN) || '(rien)',
      '```',
    ].filter((l) => l !== null).join('\n'));
    return masquerSecrets([
      `Bilan du cockpit Kaona Orchestrator, ${maintenant} : ${vues.length} session${vues.length > 1 ? 's' : ''}.`,
      '',
      ...blocs,
      '',
      'Pour chaque session, réponds par une ligne « <titre> : <texte exact à taper dans son terminal> », ou « <titre> : FERMER » si son chantier est terminé et qu\'aucune action bloquante ne reste.',
      ...PIED_ANTI_GASPILLAGE,
      'Dis-moi ensuite lesquelles demandent mon attention en priorité.',
    ].join('\n'));
  }

  async function envoyer(c, texte, entree = true) {
    const v = c.vue;
    try {
      await window.KaonaApi('/api/terminal/repondre', entree ? { id: v.id, texte } : { id: v.id, texte, entree: false });
      message(entree
        ? tx('Réponse envoyée à {titre} : « {texte} » puis Entrée.', { titre: T.titreDe(v), texte: texte || tx('(Entrée seule)') })
        : tx('Touche « {texte} » envoyée à {titre}.', { texte, titre: T.titreDe(v) }));
      return true;
    } catch (e) {
      message(tx('Réponse refusée : {raison}', { raison: e.message }), true);
      return false;
    }
  }

  // Ferme une session : retirée si elle est finie, sinon arrêt propre puis retrait (deux clics si elle travaille).
  function fermer(c, bouton) {
    if (c.vue.fin !== null) {
      return window.KaonaApi('/api/terminal/retirer', { id: c.vue.id }).catch((e) => message(tx('Fermeture refusée : {raison}', { raison: e.message }), true));
    }
    return T.arreterEtFermer(c.vue.id, bouton);
  }

  function creerCarte(v) {
    const el = $('modele-session').content.firstElementChild.cloneNode(true);
    el.dataset.id = v.id;
    const c = { el, vue: v };
    T.creerJauge(el.querySelector('.jauge'));
    const champ = el.querySelector('.orch-reponse__champ');
    const boutonEnvoyer = el.querySelector('.orch-envoyer');
    const arreterFermer = el.querySelector('.orch-arreter-fermer');
    const partir = async () => {
      // « FERMER » : la réponse de Gemini pour un chantier terminé. Rien n'est tapé dans le terminal.
      if (champ.value.trim().toUpperCase() === FERMER) {
        champ.value = '';
        message(tx("« {mot} » : {titre} est fermée (rien n'est tapé dans son terminal).", { mot: FERMER, titre: T.titreDe(c.vue) }));
        return fermer(c, arreterFermer);
      }
      boutonEnvoyer.disabled = true;
      if (await envoyer(c, champ.value)) champ.value = '';
      boutonEnvoyer.disabled = false;
      champ.focus();
    };
    boutonEnvoyer.addEventListener('click', partir);
    champ.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); partir(); }
    });
    el.querySelector('.orch-copier-question').addEventListener('click', () => {
      copier(texteQuestion(c.vue), T.attendReponse(c.vue) ? 'Question copiée' : 'Bilan copié');
    });
    el.querySelector('.orch-ouvrir').addEventListener('click', () => {
      rappels.choisirOnglet('terminaux');
      T.montrer([c.vue.id]);
    });
    arreterFermer.addEventListener('click', () => fermer(c, arreterFermer));
    cartes.set(v.id, c);
    return c;
  }

  function majCarte(c, v) {
    c.vue = v;
    const el = c.el;
    const [, classe] = T.statuts[v.statut] || [v.statut, 'na'];
    const question = T.attendReponse(v);
    const fini = T.tourFini(v);
    el.classList.toggle('orch-session--attente', question);
    el.classList.toggle('orch-session--finie', v.fin !== null || fini);
    el.querySelector('.orch-etat').className = `orch-etat kad-pill kad-pill--${question ? 'warn' : fini ? 'ok' : classe}`;
    el.querySelector('.orch-etat-texte').textContent = question
      ? tx('en attente · {attente}', { attente: attenteAffichee(v.attente.type) })
      : `${statutAffiche(T, v)}${v.fin !== null && v.code !== null ? ` · code ${v.code}` : ''}`;
    el.querySelector('.orch-titre').textContent = T.titreDe(v);
    el.querySelector('.orch-details').textContent = details(v);
    el.querySelector('.orch-details').title = v.dossier || '';
    T.majJauge(el.querySelector('.jauge'), v);
    el.querySelector('.orch-action').textContent = v.action ? tx('Dernière action : {action}', { action: v.action }) : (v.fin === null ? tx('Démarrage…') : '');

    // Bilan : le dernier message de Claude, pour une session terminée ou revenue à son invite (jamais une vieille
    // commande : suivi.js écarte les appels d'outils et le spinner).
    const bilan = el.querySelector('.orch-bilan');
    const texteBilan = (v.fin !== null || fini) ? (v.bilan || (fini ? siConnu(v.attente.texte) : '')) : '';
    bilan.hidden = !texteBilan;
    bilan.textContent = texteBilan ? tx('Bilan : {bilan}', { bilan: texteBilan }) : '';

    // Question et options : seulement pour une session qui attend une réponse.
    const bloc = el.querySelector('.orch-question');
    bloc.hidden = !question;
    if (!bloc.hidden) {
      el.querySelector('.orch-question__texte').textContent = siConnu(v.attente.texte);
      // Menu sans numéros (dialogue de confiance du dossier : « ❯ No, exit » en premier) : un chiffre ne choisit rien de
      // sûr. Entrée seule valide l'option surlignée ; pour une autre, les flèches dans le terminal.
      const note = el.querySelector('.orch-note');
      const sansNumeros = v.attente.type === 'choix' && !(v.attente.options || []).length;
      note.hidden = !sansNumeros;
      note.textContent = sansNumeros
        ? tx("Menu sans numéros : ne tape pas de chiffre. « Envoyer + Entrée » avec le champ vide valide l'option surlignée{surlignee} ; pour une autre option, « Ouvrir le terminal » puis les flèches.", { surlignee: v.attente.surlignee ? ` (❯ ${v.attente.surlignee})` : '' })
        : '';
      const options = el.querySelector('.orch-options');
      const cle = JSON.stringify(v.attente.options || []);
      if (options.dataset.cle !== cle) {
        options.dataset.cle = cle;
        options.replaceChildren();
        for (const o of v.attente.options || []) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'k-liquid k-liquid--sm orch-option';
          b.textContent = `${o.n}. ${o.texte}`;
          b.title = tx("Envoie la touche {n} (sans Entrée : le menu de Claude Code choisit l'option à ce chiffre)", { n: o.n });
          b.addEventListener('click', () => envoyer(c, o.n, false));
          options.append(b);
        }
      }
    }
    el.querySelector('.orch-reponse').hidden = v.fin !== null;
    // « Copier … pour Gemini » : la question d'une session en attente, ou le bilan d'une session terminée.
    const copie = el.querySelector('.orch-copier-question');
    copie.hidden = !(question || fini || (v.fin !== null && v.bilan));
    copie.textContent = question ? tx('Copier la question pour Gemini') : tx('Copier le bilan pour Gemini');
    const af = el.querySelector('.orch-arreter-fermer');
    if (!af.disabled && !af.dataset.confirmer) af.textContent = v.fin !== null ? tx('Fermer') : tx('Arrêter & fermer');
  }


  // ---------------------------------------------------------------------------
  // Panneau de détails (direction G) : la session choisie d'un clic sur sa carte, avec ce que le cockpit sait déjà
  // d'elle. Il n'existe que sur l'Accueil et seulement avec une session choisie ; Échap ou la croix le ferment.
  let choisie = null;

  function ligneDetail(liste, nom, valeur) {
    if (!valeur) return;
    const dt = document.createElement('dt');
    dt.textContent = nom;
    const dd = document.createElement('dd');
    dd.textContent = valeur;
    liste.append(dt, dd);
  }

  function majPanneau() {
    const panneau = $('panneau-details');
    if (!panneau) return;
    const v = choisie && T ? T.sessions().find((x) => x.id === choisie) : null;
    const visible = Boolean(v) && !$('vue-orchestrateur').hidden;
    panneau.hidden = !visible;
    document.documentElement.dataset.details = visible ? '1' : '0';
    for (const [id, c] of cartes) c.el.classList.toggle('orch-session--choisie', visible && id === choisie);
    if (!visible) {
      if (choisie && !v) choisie = null;
      return;
    }
    const question = T.attendReponse(v);
    const fini = T.tourFini(v);
    const [, classe] = T.statuts[v.statut] || [v.statut, 'na'];
    $('details-titre').textContent = T.titreDe(v);
    const corps = $('details-corps');
    const etat = document.createElement('div');
    etat.className = 'kg-d-etat';
    const point = document.createElement('span');
    point.className = `kg-point kg-point--${question ? 'warn' : fini ? 'ok' : classe}`;
    const texte = document.createElement('span');
    texte.textContent = question ? tx('en attente · {attente}', { attente: attenteAffichee(v.attente.type) }) : statutAffiche(T, v);
    etat.append(point, texte);
    const liste = document.createElement('dl');
    liste.className = 'kg-d-liste';
    ligneDetail(liste, tx('Dépôt'), v.profil);
    ligneDetail(liste, tx('Compte'), v.compte);
    ligneDetail(liste, tx('Modèle'), v.modele ? `${v.modele} · ${v.effort}` : '');
    ligneDetail(liste, tx('Branche'), v.depot && v.depot.branche);
    ligneDetail(liste, tx('Dossier'), v.dossier);
    ligneDetail(liste, tx('Durée'), T.chrono(v));
    const enfants = [etat, liste];
    const note = question ? siConnu(v.attente.texte) : (v.fin !== null || fini) ? (v.bilan || (fini ? siConnu(v.attente.texte) : '')) : (v.action ? tx('Dernière action : {action}', { action: v.action }) : '');
    if (note) {
      const p = document.createElement('p');
      p.className = 'kg-d-texte';
      p.textContent = note;
      enfants.push(p);
    }
    const actions = document.createElement('div');
    actions.className = 'kg-d-actions';
    const ouvrir = document.createElement('button');
    ouvrir.type = 'button';
    ouvrir.className = 'k-liquid k-liquid--sm';
    ouvrir.textContent = tx('Ouvrir le terminal');
    ouvrir.addEventListener('click', () => { rappels.choisirOnglet('terminaux'); T.montrer([v.id]); });
    actions.append(ouvrir);
    enfants.push(actions);
    corps.replaceChildren(...enfants);
  }

  function choisir(id) {
    choisie = id;
    majPanneau();
  }

  function brancherPanneau() {
    if (!$('panneau-details')) return;
    $('details-fermer').addEventListener('click', () => choisir(null));
    // Un clic sur le corps d'une carte (pas sur un bouton, un champ ou un lien) la choisit ; un second clic la lâche.
    for (const id of ['orch-attente', 'orch-actives', 'orch-terminees']) {
      $(id).addEventListener('click', (ev) => {
        if (ev.target.closest('button, input, textarea, select, a, summary, label')) return;
        const carte = ev.target.closest('.orch-session');
        if (carte) choisir(choisie === carte.dataset.id ? null : carte.dataset.id);
      });
    }
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && choisie && !document.querySelector('dialog[open]') && !ev.target.closest('input, textarea')) choisir(null);
    });
    // Le panneau suit l'onglet : il se masque hors de l'Accueil.
    new MutationObserver(majPanneau).observe($('vue-orchestrateur'), { attributes: true, attributeFilter: ['hidden'] });
  }

  function remplirGroupe(id, liste) {
    const conteneur = $(id);
    for (const v of liste) {
      const c = cartes.get(v.id) || creerCarte(v);
      majCarte(c, v);
      // appendChild déplace la carte sans la recréer : un champ de réponse en cours de saisie garde son texte et le focus.
      if (c.el.parentElement !== conteneur || c.el !== conteneur.children[liste.indexOf(v)]) conteneur.append(c.el);
    }
    $(`${id}-vide`).hidden = liste.length > 0;
  }

  function tuile(libelle, valeur, note, classe) {
    const d = document.createElement('div');
    d.className = `kad-pc-tile${classe ? ` kad-pc-tile--${classe}` : ''}`;
    const l = document.createElement('span'); l.className = 'kad-pc-tile__label'; l.textContent = libelle;
    const v = document.createElement('span'); v.className = 'kad-pc-tile__value'; v.textContent = String(valeur);
    const n = document.createElement('span'); n.className = 'kad-pc-tile__note'; n.textContent = note;
    d.append(l, v, n);
    return d;
  }

  // Les trois groupes : en attente (menu, question), actives (au travail ou silencieuses sans rien de lisible),
  // terminées (processus fini, ou tour fini sans question).
  function grouper(vues, t = T) {
    return {
      attente: vues.filter((v) => t.attendReponse(v)),
      actives: vues.filter((v) => v.fin === null && !t.attendReponse(v) && !t.tourFini(v)),
      finies: vues.filter((v) => estTerminee(t, v)),
    };
  }

  let confirmationFermer = null;
  function libelleFermer(finies) {
    const b = $('orch-fermer-termines');
    if (confirmationFermer) return;
    b.disabled = finies.length === 0;
    b.textContent = finies.length ? tx('Fermer les terminées ({n})', { n: finies.length }) : tx('Fermer les terminées');
  }

  // « Fermer les terminées » : les sessions finies sont retirées ; celles revenues à leur invite (tour fini) sont
  // arrêtées proprement puis retirées, après un second clic.
  async function fermerTerminees() {
    const { finies } = grouper(T.sessions());
    const vivantes = finies.filter((v) => v.fin === null);
    const b = $('orch-fermer-termines');
    if (vivantes.length && !confirmationFermer) {
      b.textContent = tx('Confirmer : arrêter {n} {n|session|sessions} au tour fini et fermer', { n: vivantes.length });
      confirmationFermer = setTimeout(() => { confirmationFermer = null; rendre(); }, 5000);
      return;
    }
    clearTimeout(confirmationFermer);
    confirmationFermer = null;
    b.disabled = true;
    const resultats = await Promise.allSettled([
      T.fermerTerminees(),
      ...vivantes.map((v) => window.KaonaApi('/api/terminal/arreter-fermer', { id: v.id })),
    ]);
    const refus = resultats.filter((r) => r.status === 'rejected');
    if (refus.length) message(tx('Fermeture refusée pour {n} {n|session|sessions} : {raison}', { n: refus.length, raison: refus[0].reason.message }), true);
    else message(tx('{n} {n|session terminée fermée|sessions terminées fermées}.', { n: finies.length }));
    rendre();
  }

  function rendre() {
    if (!T) return;
    const vues = T.sessions();
    const { attente, actives, finies } = grouper(vues);
    const vus = new Set(vues.map((v) => v.id));
    for (const [id, c] of cartes) if (!vus.has(id)) { c.el.remove(); cartes.delete(id); }
    remplirGroupe('orch-attente', attente);
    remplirGroupe('orch-actives', actives);
    remplirGroupe('orch-terminees', finies);
    if (affichage === 'mur') {
      rendreMur(vues);
      $('orch-terminees-vide').hidden = true;
    }
    libelleFermer(finies);
    majPanneau();
    $('orch-tuiles').replaceChildren(
      tuile(tx('En attente de réponse'), attente.length, tx('menus et questions à traiter'), attente.length ? 'warn' : 'ok'),
      tuile(tx('Actives'), actives.length, tx('au travail ou silencieuses sans question')),
      tuile(tx('Terminées'), finies.length, tx('travail rendu : lis le bilan, puis ferme'), finies.length ? 'ok' : ''),
    );
    // Notification de l'onglet : le nombre de sessions qui attendent une réponse, en jaune-orange.
    const pastille = $('nb-attente');
    pastille.hidden = attente.length === 0;
    pastille.textContent = String(attente.length);
    $('onglet-orchestrateur').classList.toggle('onglet--alerte', attente.length > 0);
    const moteur = T.diagnostic();
    $('orch-moteur').textContent = moteur && moteur.etat === 'indisponible'
      ? tx('Terminaux intégrés indisponibles : {raison}. Pour réparer : {correction}.', { raison: moteur.raison, correction: moteur.correction }) : '';
    $('orch-meta').textContent = vues.length
      ? tx('{n} {n|session lancée|sessions lancées} dans le cockpit, mises à jour en direct.', { n: vues.length })
      : tx('Aucune session intégrée : importe un lot ou crée une carte plus bas, puis « Lancer dans le cockpit ».');
  }

  function majChronos() {
    for (const c of cartes.values()) c.el.querySelector('.orch-chrono').textContent = T.chrono(c.vue);
    for (const c of tuilesMur.values()) c.el.querySelector('.orch-tuile__chrono').textContent = T.chrono(c.vue);
  }

  // ---------------------------------------------------------------------------
  // Mur compact

  // Couleur d'une carte du mur : jaune-orange pour une question, vert pour un travail rendu, sinon celle du statut.
  function classeMur(v, t = T) {
    if (t.attendReponse(v)) return 'warn';
    if (t.tourFini(v)) return 'ok';
    return (t.statuts[v.statut] || [v.statut, 'na'])[1];
  }

  // Les sessions du mur, dans l'ordre des groupes : en attente de réponse, actives, terminées.
  function ordreMur(vues, t = T) {
    const g = grouper(vues, t);
    return [...g.attente, ...g.actives, ...g.finies];
  }

  function creerTuileMur(v) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'orch-tuile';
    const tete = document.createElement('span'); tete.className = 'orch-tuile__tete';
    const point = document.createElement('span'); point.className = 'kad-dot';
    const titre = document.createElement('strong'); titre.className = 'orch-tuile__titre';
    const chrono = document.createElement('span'); chrono.className = 'orch-tuile__chrono';
    tete.append(point, titre, chrono);
    const statut = document.createElement('span'); statut.className = 'orch-tuile__statut';
    const jauge = document.createElement('span'); jauge.className = 'jauge';
    T.creerJauge(jauge);
    const action = document.createElement('span'); action.className = 'orch-tuile__action';
    el.append(tete, statut, jauge, action);
    const c = { el, vue: v };
    el.addEventListener('click', () => {
      rappels.choisirOnglet('terminaux');
      T.montrer([c.vue.id]);
    });
    tuilesMur.set(v.id, c);
    return c;
  }

  function majTuileMur(c, v) {
    c.vue = v;
    const el = c.el;
    const question = T.attendReponse(v);
    el.className = `orch-tuile orch-tuile--${classeMur(v)}`;
    el.querySelector('.orch-tuile__titre').textContent = T.titreDe(v);
    el.querySelector('.orch-tuile__chrono').textContent = T.chrono(v);
    el.querySelector('.orch-tuile__statut').textContent = question
      ? tx('en attente · {attente}', { attente: attenteAffichee(v.attente.type) })
      : `${statutAffiche(T, v)}${v.fin !== null && v.code !== null ? ` · code ${v.code}` : ''} · ${v.label}`;
    T.majJauge(el.querySelector('.jauge'), v);
    const suivi = T.texteSuivi(v);
    el.querySelector('.orch-tuile__action').textContent = suivi;
    el.title = tx('{titre} ({details}) : {suivi}. Clic : ouvrir son terminal.', { titre: T.titreDe(v), details: details(v), suivi: suivi || statutAffiche(T, v) });
  }

  function rendreMur(vues) {
    const conteneur = $('orch-mur');
    const liste = ordreMur(vues);
    const vus = new Set(liste.map((v) => v.id));
    for (const [id, c] of tuilesMur) if (!vus.has(id)) { c.el.remove(); tuilesMur.delete(id); }
    liste.forEach((v, i) => {
      const c = tuilesMur.get(v.id) || creerTuileMur(v);
      majTuileMur(c, v);
      if (conteneur.children[i] !== c.el) conteneur.insertBefore(c.el, conteneur.children[i] || null);
    });
    $('orch-mur-vide').hidden = liste.length > 0;
  }

  // Détaillé : les trois groupes ; Mur compact : le mur, le bloc des questions (pour y répondre) et l'en-tête des
  // terminées (« Fermer les terminées »).
  function appliquerAffichage() {
    const mur = affichage === 'mur';
    $('bloc-mur').hidden = !mur;
    $('bloc-actives').hidden = mur;
    $('orch-terminees').hidden = mur;
    $('bloc-terminees').classList.toggle('orch-bloc--replie', mur);
    for (const b of document.querySelectorAll('#orch-vue button')) {
      const oui = b.dataset.affichage === affichage;
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
    }
  }

  function choisirAffichage(a) {
    if (!AFFICHAGES.includes(a)) return;
    affichage = a;
    try { window.localStorage.setItem(CLE_AFFICHAGE, a); } catch { /* stockage refusé */ }
    appliquerAffichage();
    rendre();
  }

  // Adresse ouverte par « Ouvrir Gemini Web » : lue et changée par le serveur (config.json, hors du dépôt), qui la
  // vérifie (https, site public seulement) à l'écriture et avant chaque ouverture. La page n'a aucune adresse
  // écrite en dur : celle par défaut vient elle aussi du serveur.
  let preferences = null;

  function messageGemini(texte, ko = false) {
    const m = $('gemini-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  function majGemini() {
    if (!preferences) return;
    $('orch-gemini').title = preferences.urlPersonnalisee
      ? tx('Ouvre {adresse} dans ton navigateur par défaut (connecté à ton abonnement) · adresse choisie sur ce poste', { adresse: preferences.urlOrchestrateur })
      : tx('Ouvre {adresse} dans ton navigateur par défaut (connecté à ton abonnement)', { adresse: preferences.urlOrchestrateur });
    $('orch-gemini-modifier').classList.toggle('k-aura--actif', Boolean(preferences.urlPersonnalisee));
    $('gemini-url').placeholder = preferences.urlDefaut;
    if (preferences.erreur) messageGemini(preferences.erreur, true);
  }

  async function lirePreferences() {
    // La configuration a pu changer (dépôts, comptes) : le prompt d'amorçage sera redemandé.
    amorcage = null;
    try {
      preferences = await window.KaonaApi('/api/config');
      majGemini();
    } catch (e) {
      messageGemini(tx('Préférences illisibles : {raison}', { raison: e.message }), true);
    }
  }

  function editionGemini(ouvrir) {
    $('gemini-edition').hidden = !ouvrir;
    $('orch-gemini-modifier').setAttribute('aria-expanded', String(ouvrir));
    if (!ouvrir) return;
    $('gemini-url').value = preferences ? preferences.urlOrchestrateur : '';
    if (!preferences || !preferences.erreur) messageGemini('');
    $('gemini-url').focus();
    $('gemini-url').select();
  }

  // `url` : l'adresse tapée, ou "" pour revenir à celle par défaut. Le serveur refuse toute autre adresse.
  // `ecrire` : où dire le résultat (Accueil par défaut ; Paramètres passe le sien). Renvoie true si c'est enregistré.
  async function enregistrerGemini(url, ecrire = null) {
    try {
      preferences = { ...(preferences || {}), ...(await window.KaonaApi('/api/preferences/gemini', { url })) };
      majGemini();
      editionGemini(false);
      (ecrire || message)(preferences.urlPersonnalisee
        ? tx('Adresse de Gemini Web enregistrée sur ce poste : {adresse}', { adresse: preferences.urlOrchestrateur })
        : tx("Gemini Web : retour à l'adresse par défaut ({adresse}).", { adresse: preferences.urlOrchestrateur }));
      return true;
    } catch (e) {
      (ecrire || messageGemini)(tx('Adresse refusée : {raison}', { raison: e.message }), true);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Guide Gemini Web : trois étapes, et le prompt d'amorçage (serveur : listes fermées des dépôts, comptes et modèles de
  // Paramètres, dans la langue de l'interface), copié en un clic, avec son aperçu. Ouvert depuis le bloc Gemini de
  // l'Accueil ou depuis Paramètres.
  let amorcage = null;

  function messageGuide(texte, ko = false) {
    const m = $('guide-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  async function lireAmorcage() {
    const langue = window.KaonaLangue ? window.KaonaLangue.langue() : 'fr';
    if (amorcage && amorcage.langue === langue) return amorcage.texte;
    const r = await window.KaonaApi(`/api/amorcage?langue=${langue === 'en' ? 'en' : 'fr'}`);
    amorcage = { langue: r.langue, texte: r.texte };
    return r.texte;
  }

  async function majApercuAmorcage() {
    if (!$('guide-apercu-bloc').open) return;
    try {
      $('guide-apercu').textContent = await lireAmorcage();
    } catch (e) {
      $('guide-apercu').textContent = '';
      messageGuide(tx("Prompt d'amorçage indisponible : {raison}", { raison: e.message }), true);
    }
  }

  async function copierAmorcage() {
    try {
      await copier(await lireAmorcage(), "Prompt d'amorçage copié", messageGuide);
    } catch (e) {
      messageGuide(tx("Prompt d'amorçage indisponible : {raison}", { raison: e.message }), true);
    }
  }

  function ouvrirGuide() {
    const d = $('guide');
    messageGuide('');
    if (typeof d.showModal === 'function') { if (!d.open) d.showModal(); } else d.setAttribute('open', '');
    majApercuAmorcage();
    $('guide-copier-amorcage').focus();
  }

  function fermerGuide() {
    const d = $('guide');
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
  }

  // « Ouvrir Gemini Web ↗ », dans l'application de bureau comme dans le navigateur : le serveur ouvre l'adresse de ses
  // préférences (revérifiée) dans le navigateur par défaut. La requête ne porte aucune adresse. (07/12) Plus de panneau
  // Gemini intégré : Google refuse la connexion dans une vue embarquée.
  async function ouvrirGeminiNavigateur() {
    try {
      const r = await window.KaonaApi('/api/gemini', {});
      message(r.essai ? tx("Mode essai : Gemini Web n'est pas ouvert.") : tx('Gemini Web ouvert dans ton navigateur par défaut.'));
    } catch (e) {
      message(tx('Ouverture refusée : {raison}', { raison: e.message }), true);
    }
  }

  window.KaonaOrchestrateur = {
    // `options` : { choisirOnglet(nom), importer() } fournis par app.js.
    initialiser(options) {
      T = window.KaonaTerminaux;
      rappels = { ...rappels, ...options };
      T.surChangement(rendre);
      brancherPanneau();
      $('orch-bilan').addEventListener('click', () => {
        if (!T.sessions().length) return message(tx("Aucune session à résumer pour l'instant."), true);
        copier(bilanComplet(), 'Bilan complet copié');
      });
      // « Ouvrir Gemini Web ↗ » : navigateur par défaut, dans l'application de bureau comme dans le navigateur.
      $('orch-gemini').addEventListener('click', ouvrirGeminiNavigateur);
      $('orch-gemini-modifier').addEventListener('click', () => editionGemini($('gemini-edition').hidden));
      $('gemini-enregistrer').addEventListener('click', () => enregistrerGemini($('gemini-url').value));
      $('gemini-defaut').addEventListener('click', () => enregistrerGemini(''));
      $('gemini-annuler').addEventListener('click', () => editionGemini(false));
      $('gemini-url').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); enregistrerGemini($('gemini-url').value); }
        if (ev.key === 'Escape') { ev.preventDefault(); editionGemini(false); $('orch-gemini-modifier').focus(); }
      });
      lirePreferences();
      // Guide Gemini Web : bouton « ? » du bloc Gemini, et Paramètres (app.js appelle ouvrirGuide).
      $('orch-guide').addEventListener('click', ouvrirGuide);
      $('guide-fermer').addEventListener('click', fermerGuide);
      $('guide-copier-amorcage').addEventListener('click', copierAmorcage);
      $('guide-apercu-bloc').addEventListener('toggle', majApercuAmorcage);
      $('guide-ouvrir-gemini').addEventListener('click', async () => {
        await ouvrirGeminiNavigateur();
        messageGuide($('orch-message').textContent, $('orch-message').classList.contains('ko'));
      });
      $('guide-importer').addEventListener('click', () => { fermerGuide(); rappels.importer(); });
      $('guide-bilan').addEventListener('click', () => {
        if (!T.sessions().length) return messageGuide(tx("Aucune session à résumer pour l'instant."), true);
        return copier(bilanComplet(), 'Bilan complet copié', messageGuide);
      });
      $('orch-importer').addEventListener('click', () => rappels.importer());
      $('orch-fermer-termines').addEventListener('click', () => { fermerTerminees().catch((e) => message(tx('Fermeture refusée : {raison}', { raison: e.message }), true)); });
      try { affichage = AFFICHAGES.includes(window.localStorage.getItem(CLE_AFFICHAGE)) ? window.localStorage.getItem(CLE_AFFICHAGE) : 'detaille'; } catch { /* stockage refusé */ }
      for (const b of document.querySelectorAll('#orch-vue button')) b.addEventListener('click', () => choisirAffichage(b.dataset.affichage));
      $('orch-vue').addEventListener('keydown', (ev) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
        choisirAffichage(affichage === 'mur' ? 'detaille' : 'mur');
        document.querySelector(`#orch-vue button[data-affichage="${affichage}"]`).focus();
        ev.preventDefault();
      });
      appliquerAffichage();
      setInterval(majChronos, 1000);
      // Changement de langue : les cartes et le mur se redessinent (les options de menu aussi), avec l'infobulle de Gemini.
      if (window.KaonaLangue) {
        window.KaonaLangue.surChangement(() => {
          for (const c of cartes.values()) c.el.querySelector('.orch-options').dataset.cle = '';
          majGemini();
          // Le prompt d'amorçage suit la langue de l'interface : l'aperçu ouvert se relit.
          majApercuAmorcage();
          rendre();
        });
      }
      rendre();
    },
    rendre,
    message,
    // Pour Paramètres (app.js) : le guide, et l'adresse de Gemini Web (mêmes vérifications que le bouton ✎).
    ouvrirGuide,
    enregistrerGemini: (url, ecrire) => enregistrerGemini(url, ecrire),
    preferences: () => preferences,
    lirePreferences,
    // Exposés pour les tests (le `t` passé remplace KaonaTerminaux).
    texteQuestion: (v, t) => texteQuestion(v, t),
    bilanComplet: (t, maintenant) => bilanComplet(t, maintenant),
    grouper: (vues, t) => grouper(vues, t),
    ordreMur: (vues, t) => ordreMur(vues, t),
    classeMur: (v, t) => classeMur(v, t),
    masquerSecrets,
    PIED_ANTI_GASPILLAGE,
    FERMER,
  };
})();
