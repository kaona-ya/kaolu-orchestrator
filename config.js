'use strict';
// Paramètres de Kaona Orchestrator : config.json, dans le dossier de données de l'application (hors du dépôt Git) :
// %LOCALAPPDATA%\KaonaOrchestrator\config.json (Windows), ~/Library/Application Support/KaonaOrchestrator/config.json
// (macOS). Le dossier est protégé (ACL de l'utilisateur et de SYSTEM sous Windows, 0700 sur le Mac), le fichier écrit en
// 0600. Rien n'est à écrire à la main : chaque changement passe par une route du serveur (onglet Paramètres).
// - Liste fermée de clés (noyau.validerConfig) ; chaque changement relit le fichier, applique UNE modification, revalide
//   la configuration entière, puis l'écrit d'un coup (fichier temporaire puis renommage).
// - Un fichier illisible ou hors règle n'est jamais écrasé en silence : la lecture le dit, chaque changement est refusé,
//   et « Mettre de côté » le renomme (config.json.<date>.bak) pour repartir de la configuration de départ.
// - Dépôts : le dossier tapé (absolu, ou ~/…) est vérifié sur le disque à l'enregistrement (dossier réel, pas une jonction
//   vers ailleurs, avec un .git), puis encore à chaque lancement.
// - Comptes Claude Code : le compte par défaut (~/.claude) est toujours là ; un compte de plus n'est qu'un nom de dossier
//   .claude-<nom> (CLAUDE_CONFIG_DIR). Aucune clé d'API, aucun mot de passe : la connexion se fait dans la CLI (`claude`,
//   puis /login), par une commande que Paramètres copie au clic et que le cockpit n'exécute jamais.
//   Un compte par clé API (`cleApi: "fichier"`, choisi à la création, id en -api) ne garde ici que ce choix : la clé vit
//   dans un fichier local (<dossier de données>/cles/<id>.txt) que l'utilisateur crée lui-même ; Paramètres n'en montre
//   que le chemin et refuse toute clé collée dans un champ.
// - Modèles : opus, sonnet et haiku, plus des alias personnalisés (forme stricte, jamais un flag).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const noyau = require('./noyau');

const FICHIER = noyau.FICHIER_CONFIG;
const NOM_COMPTE = /^[a-z0-9][a-z0-9-]{0,29}$/;

function erreur(texte, statut = 400) {
  return new noyau.ErreurLanceur(texte, statut);
}

// Un chemin montré à l'écran : ~/… sous le dossier de l'utilisateur.
function cheminAffiche(chemin, maison = os.homedir()) {
  const rel = path.relative(maison, chemin);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~${path.sep}${rel}` : chemin;
}

function creerConfig({
  fichier = FICHIER,
  plateforme = process.platform,
  maison = os.homedir(),
  // Pour les tests seulement (jamais depuis une requête) : le disque et la recherche de claude.
  realpath = fs.realpathSync.native,
  existe = fs.existsSync,
  trouverClaude = () => noyau.trouverClaude(),
} = {}) {
  const p = plateforme === 'win32' ? path.win32 : path.posix;

  // { config, erreur } : `erreur` dit pourquoi le fichier est refusé (la configuration de départ sert alors à l'affichage).
  function lire() {
    try {
      return { config: noyau.lireConfig(fichier, { plateforme }), erreur: null };
    } catch (e) {
      return { config: noyau.configParDefaut(), erreur: e.message };
    }
  }

  // La configuration à modifier : refus tant que le fichier est hors règle (jamais réécrit par-dessus).
  function lirePourChanger() {
    const { config, erreur: raison } = lire();
    if (raison) throw erreur(`${raison} : rien n'est enregistré (corrige le fichier, ou « Mettre de côté » dans Paramètres)`, 409);
    return config;
  }

  function ecrire(config) {
    const net = noyau.validerConfig(JSON.parse(JSON.stringify(config)), { plateforme });
    const dossier = path.dirname(fichier);
    noyau.preparerDossier(dossier);
    const temp = `${fichier}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    // (09/12) Thème par défaut (Sombre) : la clé n'est pas écrite, pour qu'une version d'avant le choix du thème relise
    // toujours ce fichier. Seul le thème Clair l'ajoute.
    const { theme, accent, raccourcis, largeurs, ...reste } = net;
    const aEcrire = { ...reste };
    if (theme !== noyau.THEME_DEFAUT) aEcrire.theme = theme;
    if (accent !== noyau.ACCENT_DEFAUT) aEcrire.accent = accent;
    if (Object.keys(raccourcis).length) aEcrire.raccourcis = raccourcis;
    if (Object.keys(largeurs).length) aEcrire.largeurs = largeurs;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(aEcrire, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, fichier);
    } catch (e) {
      try { fs.unlinkSync(temp); } catch { /* déjà parti */ }
      throw erreur(`écriture de config.json impossible : ${e.message}`, 500);
    }
    return net;
  }

  function changer(modifier) {
    const config = lirePourChanger();
    modifier(config);
    ecrire(config);
    return vue();
  }

  // Le dossier réel d'un dépôt, tapé dans Paramètres (absolu ou ~/…) : vérifié sur le disque. Une différence de casse
  // seule (Windows, macOS) prend la forme réelle ; une jonction ou un lien qui mène ailleurs est refusé.
  function dossierDepot(brut) {
    const chemin = noyau.cheminLocal(brut, 'dossier', { plateforme, maison });
    noyau.verifierFormeDossier(chemin, 'dossier', { plateforme });
    let reel;
    try {
      reel = realpath(chemin);
    } catch {
      throw erreur(`dossier introuvable : ${chemin}`);
    }
    const dossier = reel.toLowerCase() === chemin.toLowerCase() ? reel : chemin;
    noyau.verifierDossier(dossier, 'dossier', { plateforme, realpath, existe });
    return dossier;
  }

  // Le document de coordination : un fichier .md / .markdown / .txt existant, 2 Mo au plus, pas un lien.
  function fichierDocs(brut) {
    const chemin = noyau.cheminLocal(brut, 'document de coordination', { plateforme, maison });
    noyau.verifierFormeFichierDocs(chemin, 'document de coordination', { plateforme });
    let st;
    try {
      st = fs.lstatSync(chemin);
    } catch {
      throw erreur(`document de coordination introuvable : ${chemin}`);
    }
    if (!st.isFile()) throw erreur('document de coordination : ce n\'est pas un vrai fichier');
    if (st.size > 2 * 1024 * 1024) throw erreur('document de coordination : 2 Mo au plus');
    return chemin;
  }

  // État d'un dépôt pour Paramètres : son dossier est-il encore là (dossier, .git, pas une jonction) ?
  function etatDepot(depot) {
    try {
      noyau.verifierDossier(depot.dossier, depot.id, { plateforme, realpath, existe });
      return { ok: true };
    } catch (e) {
      return { ok: false, erreur: e.message };
    }
  }

  function vueCompte(c, config) {
    const dossier = noyau.dossierConfigCompte(c, maison);
    return {
      id: c.id,
      label: c.label,
      dossierConfig: c.dossierConfig,
      chemin: cheminAffiche(dossier || p.join(maison, '.claude'), maison),
      principal: c.dossierConfig === null,
      defaut: c.id === config.compteDefaut,
      // Le dossier de config existe-t-il déjà (le compte a servi au moins une fois) ? Rien d'autre n'est lu.
      present: existe(dossier || p.join(maison, '.claude')),
      // Compte par clé API : pas de commande de connexion (/login brancherait un abonnement sur ce dossier) ; seulement
      // le chemin du fichier de clé et s'il existe (jamais lu ici).
      ...(c.cleApi === noyau.CLE_API_FICHIER
        ? { connexion: null, cleApi: { source: noyau.CLE_API_FICHIER, fichier: noyau.fichierCleApi(c, { plateforme, maison }), present: existe(noyau.fichierCleApi(c, { plateforme, maison })) } }
        : { connexion: noyau.commandeConnexion(c, plateforme) }),
    };
  }

  function claude() {
    try {
      return { trouve: true, chemin: trouverClaude() };
    } catch (e) {
      return { trouve: false, erreur: e.message };
    }
  }

  // Vue complète pour Paramètres (GET /api/config). Rien de secret : ni jeton, ni contenu des dossiers des comptes.
  function vue() {
    const { config, erreur: raison } = lire();
    return {
      fichier: cheminAffiche(fichier, maison),
      erreur: raison,
      plateforme,
      langue: config.langue,
      theme: config.theme,
      accent: config.accent,
      raccourcis: config.raccourcis,
      largeurs: config.largeurs,
      urlOrchestrateur: config.urlOrchestrateur,
      urlDefaut: noyau.URL_ORCHESTRATEUR_DEFAUT,
      urlPersonnalisee: config.urlOrchestrateur !== noyau.URL_ORCHESTRATEUR_DEFAUT,
      modules: config.modules,
      mobile: config.mobile,
      fichierDocs: config.fichierDocs,
      modelesStandard: noyau.MODELES_STANDARD,
      modelesPerso: config.modelesPerso,
      modeles: noyau.modelesDisponibles(config),
      efforts: noyau.EFFORTS,
      depots: config.depots.map((d) => ({ ...d, etat: etatDepot(d) })),
      depotsMax: noyau.DEPOTS_MAX,
      comptes: config.comptes.map((c) => vueCompte(c, config)),
      comptesMax: noyau.COMPTES_MAX,
      compteDefaut: config.compteDefaut,
      depotOrchestrateur: noyau.depotOrchestrateur(config),
      depotOrchestrateurChoisi: config.depotOrchestrateur,
      premierLancement: !raison && config.depots.length === 0,
      claude: claude(),
    };
  }

  return {
    FICHIER: fichier,
    lire,
    vue,
    // La configuration en vigueur (lève l'erreur si le fichier est hors règle).
    config() {
      return noyau.lireConfig(fichier, { plateforme });
    },
    langue() {
      return lire().config.langue;
    },
    theme() {
      return lire().config.theme;
    },
    accent() {
      return lire().config.accent;
    },
    largeurs() {
      return lire().config.largeurs;
    },
    modules() {
      return lire().config.modules;
    },
    // (09/12) Accès mobile : { actif, port }. Un fichier hors règle se lit comme la configuration de départ (éteint).
    mobile() {
      return { ...lire().config.mobile };
    },
    // { actif?, port?, repondre?, lancer? } : au moins une clé, les autres gardent leur valeur (booléens, port de 1024 à
    // 65535). Le serveur n'allume l'écoute qu'avec une adresse Tailscale et un certificat HTTPS (acces-mobile.js) ; ce
    // réglage ne dit que l'intention. repondre et lancer : les droits du téléphone, éteints par défaut.
    changerMobile(donnees) {
      noyau.clesAutorisees(donnees, [], ['actif', 'port', 'repondre', 'lancer'], 'requête');
      if (!Object.keys(donnees).length) throw new noyau.ErreurLanceur('requête : au moins une clé attendue');
      const suivant = { ...lire().config.mobile };
      for (const k of Object.keys(donnees)) suivant[k] = donnees[k];
      noyau.validerMobile(suivant);
      return changer((c) => { c.mobile = suivant; });
    },
    // L'adresse à ouvrir, revérifiée juste avant (le fichier a pu changer depuis la lecture de la page).
    urlOrchestrateur() {
      try {
        return noyau.validerUrlOrchestrateur(lire().config.urlOrchestrateur);
      } catch {
        return noyau.URL_ORCHESTRATEUR_DEFAUT;
      }
    },
    // { url } : une adresse https publique, ou "" pour revenir à l'adresse par défaut (Gemini Web).
    changerUrl(donnees) {
      noyau.clesExactes(donnees, ['url'], 'requête');
      if (typeof donnees.url !== 'string') throw erreur('url : texte attendu');
      const url = donnees.url.replace(/^[ \t]+|[ \t]+$/g, '') === '' ? noyau.URL_ORCHESTRATEUR_DEFAUT : noyau.validerUrlOrchestrateur(donnees.url);
      return changer((c) => { c.urlOrchestrateur = url; });
    },
    // { langue } : 'fr' ou 'en'.
    changerLangue(donnees) {
      noyau.clesExactes(donnees, ['langue'], 'requête');
      if (!noyau.LANGUES.includes(donnees.langue)) throw erreur(`langue : ${noyau.LANGUES.join(' ou ')} attendue`);
      return changer((c) => { c.langue = donnees.langue; });
    },
    // { theme } : 'sombre' ou 'clair'.
    changerTheme(donnees) {
      noyau.clesExactes(donnees, ['theme'], 'requête');
      if (!noyau.THEMES.includes(donnees.theme)) throw erreur(`thème : ${noyau.THEMES.join(' ou ')} attendu`);
      return changer((c) => { c.theme = donnees.theme; });
    },
    // { accent } : une couleur de la liste fermée.
    changerAccent(donnees) {
      noyau.clesExactes(donnees, ['accent'], 'requête');
      if (!noyau.ACCENTS.includes(donnees.accent)) throw erreur('accent : couleur de la liste attendue');
      return changer((c) => { c.accent = donnees.accent; });
    },
    // { largeurs } : largeurs réglées à la main ({} pour revenir aux largeurs d'origine).
    changerLargeurs(donnees) {
      noyau.clesExactes(donnees, ['largeurs'], 'requête');
      try { noyau.validerLargeurs(donnees.largeurs); } catch (e) { throw erreur(e.message); }
      return changer((c) => { c.largeurs = donnees.largeurs; });
    },
    // { raccourcis } : les raccourcis clavier de l'interface.
    changerRaccourcis(donnees) {
      noyau.clesExactes(donnees, ['raccourcis'], 'requête');
      try { noyau.validerRaccourcis(donnees.raccourcis); } catch (e) { throw erreur(e.message); }
      return changer((c) => { c.raccourcis = donnees.raccourcis; });
    },
    // { docs } : booléen (au moins une clé de la liste fermée).
    changerModules(donnees) {
      if (!donnees || typeof donnees !== 'object' || Array.isArray(donnees) || !Object.keys(donnees).length) throw erreur('modules : objet non vide attendu');
      noyau.clesAutorisees(donnees, [], noyau.MODULES, 'requête');
      noyau.validerModules(donnees);
      return changer((c) => { c.modules = { ...c.modules, ...donnees }; });
    },
    // { fichier } : le document de coordination (absolu ou ~/…), ou "" pour n'en plus lire aucun.
    changerFichierDocs(donnees) {
      noyau.clesExactes(donnees, ['fichier'], 'requête');
      if (typeof donnees.fichier !== 'string') throw erreur('fichier : texte attendu');
      const vide = donnees.fichier.replace(/^[ \t]+|[ \t]+$/g, '') === '';
      const chemin = vide ? null : fichierDocs(donnees.fichier);
      return changer((c) => { c.fichierDocs = chemin; });
    },
    // { nouveau, id, label, dossier, modele, effort, worktree } : ajoute (nouveau: true, id libre) ou modifie (nouveau:
    // false, id existant, jamais renommé) un dépôt.
    enregistrerDepot(donnees) {
      noyau.clesExactes(donnees, ['nouveau', ...noyau.CLES_PROFIL], 'requête');
      if (typeof donnees.nouveau !== 'boolean') throw erreur('nouveau : true ou false');
      const dossier = dossierDepot(donnees.dossier);
      return changer((c) => {
        const i = c.depots.findIndex((d) => d.id === donnees.id);
        if (donnees.nouveau && i >= 0) throw erreur(`un dépôt porte déjà l'id ${donnees.id}`);
        if (!donnees.nouveau && i < 0) throw erreur(`dépôt inconnu : ${String(donnees.id).slice(0, 60)}`);
        if (donnees.nouveau && c.depots.length >= noyau.DEPOTS_MAX) throw erreur(`${noyau.DEPOTS_MAX} dépôts au plus`);
        const depot = { id: donnees.id, label: typeof donnees.label === 'string' ? donnees.label.trim() : donnees.label, dossier, modele: donnees.modele, effort: donnees.effort, worktree: donnees.worktree };
        noyau.validerProfil(depot, noyau.modelesDisponibles(c), { plateforme });
        if (i >= 0) c.depots[i] = depot; else c.depots.push(depot);
      });
    },
    // { id } : retire un dépôt de la liste (rien n'est touché sur le disque).
    supprimerDepot(donnees) {
      noyau.clesExactes(donnees, ['id'], 'requête');
      return changer((c) => {
        const avant = c.depots.length;
        c.depots = c.depots.filter((d) => d.id !== donnees.id);
        if (c.depots.length === avant) throw erreur(`dépôt inconnu : ${String(donnees.id).slice(0, 60)}`);
        if (c.depotOrchestrateur === donnees.id) c.depotOrchestrateur = null;
      });
    },
    // { nouveau, id, label, nom, cleApi? } : un compte de plus (nom : le suffixe du dossier .claude-<nom>), ou un nouveau
    // nom affiché (nouveau: false ; le dossier d'un compte existant ne change jamais, son mode non plus).
    // cleApi: "fichier" (création seulement) : un compte par clé API, dont l'id (= nom) se termine par -api.
    enregistrerCompte(donnees) {
      // Une clé collée n'est jamais recopiée dans un message : d'abord dans le nom d'un champ (le refus de clés hors liste
      // citerait ce nom), puis la liste fermée des champs, puis dans leurs valeurs (avant tout message qui citerait l'id).
      const refusCle = () => erreur('clé API en clair refusée : elle va dans un fichier local, jamais dans Paramètres (voir README, « API-key accounts »)');
      if (donnees && typeof donnees === 'object' && noyau.contientCleEnClair(Object.keys(donnees))) throw refusCle();
      noyau.clesAutorisees(donnees, ['nouveau', 'id', 'label', 'nom'], ['cleApi'], 'requête');
      if (noyau.contientCleEnClair(donnees)) throw refusCle();
      if (typeof donnees.nouveau !== 'boolean') throw erreur('nouveau : true ou false');
      if (donnees.cleApi !== undefined && donnees.cleApi !== noyau.CLE_API_FICHIER) throw erreur(`cleApi : seule la valeur "${noyau.CLE_API_FICHIER}" est admise`);
      if (donnees.cleApi !== undefined && !donnees.nouveau) throw erreur('cleApi : se choisit à la création du compte seulement');
      const label = typeof donnees.label === 'string' ? donnees.label.trim() : donnees.label;
      return changer((c) => {
        const i = c.comptes.findIndex((x) => x.id === donnees.id);
        if (!donnees.nouveau) {
          if (i < 0) throw erreur(`compte inconnu : ${String(donnees.id).slice(0, 60)}`);
          if (donnees.nom !== null) throw erreur('nom : le dossier d\'un compte existant ne change pas (null attendu)');
          c.comptes[i] = { ...c.comptes[i], label };
          return;
        }
        if (i >= 0) throw erreur(`un compte porte déjà l'id ${donnees.id}`);
        if (typeof donnees.nom !== 'string' || !NOM_COMPTE.test(donnees.nom)) throw erreur('nom du dossier : minuscules, chiffres et tirets (30 au plus), il devient .claude-<nom>');
        if (c.comptes.length >= noyau.COMPTES_MAX) throw erreur(`${noyau.COMPTES_MAX} comptes au plus`);
        if (donnees.cleApi !== undefined && !donnees.nom.endsWith('-api')) throw erreur('compte par clé API : le nom du dossier se termine par -api (par exemple mon-compte-api)');
        c.comptes.push({ id: donnees.id, label, dossierConfig: `.claude-${donnees.nom}`, ...(donnees.cleApi !== undefined ? { cleApi: noyau.CLE_API_FICHIER } : {}) });
      });
    },
    // { id } : retire un compte de la liste (son dossier .claude-<nom> reste sur le disque). Jamais le compte principal.
    supprimerCompte(donnees) {
      noyau.clesExactes(donnees, ['id'], 'requête');
      return changer((c) => {
        const compte = c.comptes.find((x) => x.id === donnees.id);
        if (!compte) throw erreur(`compte inconnu : ${String(donnees.id).slice(0, 60)}`);
        if (compte.dossierConfig === null) throw erreur('le compte par défaut (~/.claude) reste toujours dans la liste');
        c.comptes = c.comptes.filter((x) => x.id !== donnees.id);
        if (c.compteDefaut === donnees.id) c.compteDefaut = c.comptes.find((x) => x.dossierConfig === null).id;
      });
    },
    // { id } : le compte choisi quand une carte n'en dit rien.
    choisirCompteDefaut(donnees) {
      noyau.clesExactes(donnees, ['id'], 'requête');
      return changer((c) => {
        const compte = c.comptes.find((x) => x.id === donnees.id);
        if (!compte) throw erreur(`compte inconnu : ${String(donnees.id).slice(0, 60)}`);
        if (compte.cleApi !== undefined) throw erreur('un compte par clé API ne peut pas être le compte par défaut');
        c.compteDefaut = donnees.id;
      });
    },
    // { perso } : la liste des alias de modèles en plus d'opus, sonnet et haiku. Un alias encore utilisé par un dépôt ne
    // peut pas partir (la validation le dit).
    changerModeles(donnees) {
      noyau.clesExactes(donnees, ['perso'], 'requête');
      noyau.validerModelesPerso(donnees.perso);
      return changer((c) => {
        const retires = c.modelesPerso.filter((m) => !donnees.perso.includes(m));
        const utilises = c.depots.filter((d) => retires.includes(d.modele));
        if (utilises.length) throw erreur(`modèle encore utilisé par ${utilises.map((d) => d.id).join(', ')} : change d'abord leur modèle`);
        c.modelesPerso = [...donnees.perso];
      });
    },
    // { id } : le dépôt où tourne l'Orchestrateur Claude (lecture seule), ou null pour le premier dépôt.
    choisirDepotOrchestrateur(donnees) {
      noyau.clesExactes(donnees, ['id'], 'requête');
      return changer((c) => {
        if (donnees.id !== null && !c.depots.some((d) => d.id === donnees.id)) throw erreur(`dépôt inconnu : ${String(donnees.id).slice(0, 60)}`);
        c.depotOrchestrateur = donnees.id;
      });
    },
    // { confirmer: true } : un config.json hors règle est renommé (config.json.<date>.bak, gardé à côté) ; la
    // configuration de départ reprend. Refusé si le fichier est valide (rien à réparer).
    mettreDeCote(donnees) {
      noyau.clesExactes(donnees, ['confirmer'], 'requête');
      if (donnees.confirmer !== true) throw erreur('confirmer : true attendu');
      if (!lire().erreur) throw erreur('config.json est valide : rien à mettre de côté', 409);
      const z = (n) => String(n).padStart(2, '0');
      const d = new Date();
      const cible = `${fichier}.${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.bak`;
      try {
        fs.renameSync(fichier, cible);
      } catch (e) {
        throw erreur(`config.json n'a pas pu être mis de côté : ${e.message}`, 500);
      }
      return vue();
    },
  };
}

module.exports = { creerConfig, cheminAffiche, FICHIER };
