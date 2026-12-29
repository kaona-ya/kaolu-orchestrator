'use strict';
// Bascule Français / English de Kaolu Orchestrator (« Kaolu Orchestrateur » en français).
// - Le français reste la langue des sources : chaque texte français sert de clé, et le dictionnaire EN (i18n-en.js)
//   donne sa traduction. Les vues appellent tx('Texte français', { variables }) au moment de dessiner.
// - Variables : « {nom} ». Pluriels : « {n|carte|cartes} » (règle française n > 1, anglaise n !== 1).
// - Le HTML statique (et les <template>) est traduit nœud par nœud : textes, title, placeholder, aria-label. Une phrase
//   coupée par des éléments (<code>, compteurs…) se traduit d'un bloc, ses éléments gardés tels quels (« {0} », « {1} »).
//   Jamais d'innerHTML : seulement des nœuds texte et des éléments existants, réordonnés.
// - Les textes venus des données (titres de chantier, prompts, sorties des sessions, document de coordination…) ne sont
//   jamais traduits.
// - La langue est gardée par le serveur (config.json) : il l'écrit dans <html lang> avant le premier rendu,
//   et la reçoit sur un clic (POST /api/preferences/langue). Le titre de la page (l'un des deux noms de l'application)
//   donne aussi la langue à l'application de bureau, sans pont ni canal IPC.
// - Les textes copiés pour Gemini et les prompts envoyés à Claude Code restent en français (contenu, pas interface).

(function () {
  const LANGUES = ['fr', 'en'];
  const TITRES = { fr: 'Kaolu Orchestrateur', en: 'Kaolu Orchestrator' };
  const NOMS = { fr: 'Orchestrateur', en: 'Orchestrator' };
  let langue = document.documentElement.lang === 'en' ? 'en' : 'fr';
  // Rempli par i18n-en.js (chargé juste après) : { 'texte français': 'English text' }.
  const EN = {};
  let inverse = null;
  const ecouteurs = new Set();
  // Textes d'allure française demandés à tx() sans traduction (pour les tests : KaonaLangue.manquants()).
  const manquants = new Set();
  // Clés du HTML statique, relevées au premier passage sur la page servie (toujours en français) : les passages suivants
  // ne traduisent qu'elles. Sans cette liste, une donnée égale à une traduction anglaise (l'effort « medium ») serait
  // reprise pour sa clé française (« moyen ») au retour en français.
  const statiques = new Set();
  let premierPassage = true;

  const normaliser = (s) => String(s).replace(/\s+/g, ' ').trim();

  // Variables et pluriels d'un texte déjà choisi dans la bonne langue.
  function interpoler(texte, vars, l = langue) {
    if (!vars) return texte;
    return texte.replace(/\{(\w+)(?:\|([^|{}]*)\|([^{}]*))?\}/g, (tout, nom, un, plusieurs) => {
      if (!Object.prototype.hasOwnProperty.call(vars, nom)) return tout;
      if (un === undefined) return String(vars[nom]);
      const n = Number(vars[nom]);
      return (l === 'en' ? n !== 1 : n > 1) ? plusieurs : un;
    });
  }

  function t(fr, vars) {
    const connu = Object.prototype.hasOwnProperty.call(EN, fr);
    if (langue === 'en' && !connu && aSignaler(fr)) manquants.add(fr);
    return interpoler(langue === 'en' && connu ? EN[fr] : fr, vars);
  }

  // Un texte venu du serveur (repli fixe de suivi.js, nom du moteur…) : traduit s'il est au dictionnaire, sinon tel quel.
  function siConnu(texte) {
    if (typeof texte !== 'string') return texte;
    return langue === 'en' && Object.prototype.hasOwnProperty.call(EN, texte) ? EN[texte] : texte;
  }

  // Anglais -> clé française, pour repasser en français un texte déjà écrit en anglais.
  function inverser() {
    if (inverse) return inverse;
    inverse = new Map();
    for (const [fr, en] of Object.entries(EN)) if (!inverse.has(en)) inverse.set(en, fr);
    return inverse;
  }

  // La clé française d'un texte affiché (français ou anglais), ou null s'il n'est pas au dictionnaire.
  function cleDe(texte) {
    if (Object.prototype.hasOwnProperty.call(EN, texte)) return texte;
    return inverser().get(texte) || null;
  }

  // Un texte qui ressemble à du français (lettres, pas un nombre, une durée, un chemin seul) : signalé s'il manque.
  const aSignaler = (s) => /[A-Za-zÀ-ÿ]{2}/.test(s) && !/^[\w.-]+\.(?:json|md|js|png)$/i.test(s);

  // ---------------------------------------------------------------------------
  // Traduction du DOM

  // Éléments dont le texte vient des données (jamais traduit), et saisies (seuls leurs attributs le sont). Les corps de
  // tableau et les zones [id^="kad"] sont dessinés par les vues (tx) : le parcours n'y touche pas.
  const IGNORER = [
    'script', 'style', 'pre', 'code', 'svg', 'tbody', '[id^="kad"]', '#sessions-cockpit', '.xterm', '.term-ecran', '[data-i18n-non]', '.kad-brand',
    '.titre', '.titre-chantier', '.orch-titre', '.orch-details', '.orch-question__texte', '.orch-bilan', '.orch-tuile__titre',
    '.term-titre', '.term-details', '.term-onglet__nom', '.depot-nom', '.depot-dossier', '.resume', '.etat-md',
    'figcaption', '.texte-prompt', '.texte-args', '.parametres-chemin',
  ].join(', ');
  const SAISIES = 'input, textarea, select';
  const ATTRIBUTS = ['title', 'placeholder', 'aria-label'];

  // La clé française d'un texte du HTML statique, ou null. Au premier passage, seul un texte français exact est une clé.
  function cleStatique(texte) {
    if (premierPassage) {
      if (!Object.prototype.hasOwnProperty.call(EN, texte)) return null;
      statiques.add(texte);
      return texte;
    }
    const fr = cleDe(texte);
    return fr && statiques.has(fr) ? fr : null;
  }

  function traduireValeur(valeur, appliquer) {
    const brut = String(valeur);
    const cle = normaliser(brut);
    if (!cle) return;
    const fr = cleStatique(cle);
    // Absent du dictionnaire : une donnée, ou un texte déjà dessiné avec ses variables. La complétude du HTML statique
    // est vérifiée par test.js (même parcours, hors navigateur) ; celle des vues, par tx() ci-dessus.
    if (!fr) return;
    const cible = langue === 'en' ? EN[fr] : fr;
    if (cible === cle) return;
    // Les espaces du bord (mise en page du HTML) restent en place.
    appliquer(brut.match(/^\s*/)[0] + cible + brut.match(/\s*$/)[0]);
  }

  function traduireAttributs(el) {
    for (const a of ATTRIBUTS) {
      if (el.hasAttribute(a)) traduireValeur(el.getAttribute(a), (v) => el.setAttribute(a, v));
    }
  }

  // Une phrase coupée par des éléments : sa clé remplace chaque élément par « {i} ». Renvoie true si elle a été traitée.
  function traduirePhrase(el) {
    if (!el.children || !el.children.length) return false;
    const enfants = [];
    let brut = '';
    let texte = false;
    for (const n of el.childNodes) {
      if (n.nodeType === 3) { brut += n.nodeValue; if (n.nodeValue.trim()) texte = true; } else if (n.nodeType === 1) { brut += `{${enfants.length}}`; enfants.push(n); }
    }
    if (!texte) return false;
    const cle = normaliser(brut);
    const fr = cleStatique(cle);
    if (!fr) return false;
    const cible = langue === 'en' ? EN[fr] : fr;
    if (cible !== cle) {
      const morceaux = [];
      cible.split(/\{(\d+)\}/).forEach((m, i) => {
        if (i % 2) { if (enfants[Number(m)]) morceaux.push(enfants[Number(m)]); } else if (m) morceaux.push(document.createTextNode(m));
      });
      el.replaceChildren(...morceaux);
    }
    return true;
  }

  function traduireArbre(racine) {
    if (!racine) return;
    const pile = [racine];
    while (pile.length) {
      const el = pile.pop();
      if (el.nodeType === 1) {
        if (el.matches(SAISIES)) { traduireAttributs(el); continue; }
        if (el.matches(IGNORER)) continue;
        traduireAttributs(el);
        if (el.tagName === 'TEMPLATE') { pile.push(el.content); continue; }
      }
      if (!traduirePhrase(el)) {
        for (const n of el.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) traduireValeur(n.nodeValue, (v) => { n.nodeValue = v; });
      }
      for (const enfant of el.children) pile.push(enfant);
    }
  }

  // ---------------------------------------------------------------------------
  // Langue de la page

  // (09/12) Le choix de langue vit dans Paramètres (#parametres-langue) : la barre du haut n'a plus de FR / EN.
  function marquerChoix() {
    for (const b of document.querySelectorAll('#parametres-langue button')) {
      const oui = b.dataset.langue === langue;
      b.setAttribute('aria-checked', String(oui));
      b.tabIndex = oui ? 0 : -1;
    }
  }

  function appliquer() {
    document.documentElement.lang = langue;
    // Le titre de la page est aussi celui de la fenêtre de l'application de bureau (liste fermée côté coquille).
    document.title = TITRES[langue];
    const nom = document.querySelector('.kad-brand__leger');
    if (nom) nom.textContent = NOMS[langue];
    traduireArbre(document.body);
    marquerChoix();
  }

  async function changer(l, { enregistrer = true } = {}) {
    if (!LANGUES.includes(l) || l === langue) return;
    langue = l;
    appliquer();
    for (const f of ecouteurs) {
      try { f(langue); } catch (e) { console.error(e); }
    }
    // Les vues redessinées, un dernier passage traduit ce qu'elles ont gardé (textes statiques des modèles clonés).
    traduireArbre(document.body);
    if (enregistrer && window.KaonaApi) {
      try {
        await window.KaonaApi('/api/preferences/langue', { langue });
      } catch (e) {
        console.error(`langue non enregistrée : ${e.message}`);
      }
    }
  }

  function brancher() {
    const choix = document.getElementById('parametres-langue');
    if (!choix) return;
    for (const b of choix.querySelectorAll('button')) b.addEventListener('click', () => changer(b.dataset.langue));
    choix.addEventListener('keydown', (ev) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
      ev.preventDefault();
      changer(langue === 'fr' ? 'en' : 'fr');
      const b = choix.querySelector(`button[data-langue="${langue}"]`);
      if (b) b.focus();
    });
  }

  // Anglais : le corps reste caché jusqu'à la traduction du HTML statique (pas d'éclair de français au chargement).
  if (langue === 'en') document.documentElement.classList.add('i18n-attente');
  document.addEventListener('DOMContentLoaded', () => {
    try {
      brancher();
      appliquer();
    } finally {
      premierPassage = false;
      document.documentElement.classList.remove('i18n-attente');
    }
  });

  window.KaonaLangue = {
    t,
    siConnu,
    langue: () => langue,
    locale: () => (langue === 'en' ? 'en-GB' : 'fr-FR'),
    changer,
    surChangement: (f) => ecouteurs.add(f),
    traduire: traduireArbre,
    // Dictionnaire : complété par i18n-en.js ; exposé aux tests.
    ajouter(entrees) {
      Object.assign(EN, entrees);
      inverse = null;
    },
    dictionnaire: () => ({ ...EN }),
    manquants: () => [...manquants].sort(),
    interpoler,
    TITRES,
  };
})();
