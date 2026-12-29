'use strict';
// Briques Electron de l'application de bureau « Kaolu Orchestrator » : la fenêtre du cockpit et l'application des règles
// de politique.js. Utilisées par main.js et par l'essai de sécurité (essai-bureau.js), pour que les tests vérifient le
// vrai câblage.
// Fenêtre sans cadre : la page dessine elle-même la barre de titre et les boutons de la fenêtre (preload-cockpit.js
// n'expose que réduire, agrandir, fermer et le redimensionnement). La langue (Français / English) se lit dans le titre de
// la page, en liste fermée (politique.langueDuTitre). « Ouvrir Gemini Web ↗ » passe par le serveur (POST /api/gemini), qui
// ouvre l'adresse choisie dans le navigateur par défaut. La fenêtre part sur le fond du thème gardé dans config.json.

const { BrowserWindow, Menu, shell, ipcMain, globalShortcut, session: sessions } = require('electron');
const regles = require('../public/raccourcis-regles.js');
const politique = require('./politique');

// Langue de chaque fenêtre du cockpit, lue dans le titre de sa page.
const langues = new WeakMap();
function langueFenetre(fenetre) {
  return (fenetre && langues.get(fenetre)) || 'fr';
}

// Menu contextuel minimal (couper, copier, coller, tout sélectionner) : sans lui, Electron n'en affiche aucun.
function menuContextuel(wc, langue) {
  wc.on('context-menu', (_e, p) => {
    const t = politique.textesNatifs(langue());
    const modele = [];
    if (p.isEditable) modele.push({ role: 'cut', label: t.couper, enabled: p.editFlags.canCut }, { role: 'paste', label: t.coller, enabled: p.editFlags.canPaste });
    if (p.selectionText || p.isEditable) modele.splice(p.isEditable ? 1 : 0, 0, { role: 'copy', label: t.copier, enabled: p.editFlags.canCopy });
    if (p.isEditable) modele.push({ type: 'separator' }, { role: 'selectAll', label: t.toutSelectionner });
    if (modele.length) Menu.buildFromTemplate(modele).popup();
  });
}

function ouvrirAilleurs(adresse, journal) {
  if (!politique.adresseExterneAutorisee(adresse)) {
    journal(`[bureau] lien refusé (${String(adresse).split(':')[0]})`);
    return;
  }
  shell.openExternal(adresse).catch(() => {});
}

// ---------------------------------------------------------------------------
// Session

// Session du cockpit : l'origine du serveur local et son WebSocket, rien d'autre ; presse-papiers seulement.
// (08/12, audit P1-1) La session pose elle-même le jeton (X-Lanceur-Jeton) sur les requêtes vers le serveur, page et
// WebSocket compris (politique.entetesCockpit) : la page ne le reçoit jamais.
function durcirSessionCockpit(ses, origine, jeton) {
  politique.validerOrigine(origine);
  politique.validerJeton(jeton);
  ses.webRequest.onBeforeRequest((details, rappel) => rappel({ cancel: !politique.requeteCockpitAutorisee(details.url, origine) }));
  ses.webRequest.onBeforeSendHeaders((details, rappel) => rappel({ requestHeaders: politique.entetesCockpit(details.url, details.requestHeaders, origine, jeton) }));
  ses.setPermissionRequestHandler((_wc, permission, rappel, details) => rappel(politique.permissionCockpit(permission, (details && (details.requestingUrl || details.securityOrigin)) || '', origine)));
  ses.setPermissionCheckHandler((_wc, permission, demandeur) => politique.permissionCockpit(permission, demandeur, origine));
  ses.setDevicePermissionHandler(() => false);
  return ses;
}

// ---------------------------------------------------------------------------
// Boutons de la fenêtre et poignées de redimensionnement dessinés par la page (preload-cockpit.js)

const CANAL = 'kaona-fenetre:';
const BORDS = /^(n|s|e|w|ne|nw|se|sw)$/;

// Les messages ne sont acceptés que de la page de cette fenêtre ; bords en liste fermée, nombres finis.
function brancherFenetre(fenetre) {
  const wc = fenetre.webContents;
  const ecoutes = [];
  const sur = (nom, f) => {
    const canal = CANAL + nom;
    const ecoute = (e, ...args) => { if (e.sender === wc && !fenetre.isDestroyed()) return f(e, ...args); return undefined; };
    ipcMain.on(canal, ecoute);
    ecoutes.push([canal, ecoute]);
  };
  const nombre = (n) => (Number.isFinite(n) ? n : 0);
  let tire = null;

  sur('reduire', () => fenetre.minimize());
  sur('agrandir', () => (fenetre.isMaximized() ? fenetre.unmaximize() : fenetre.maximize()));
  sur('fermer', () => fenetre.close());
  const canalEtat = CANAL + 'agrandie';
  const gererEtat = (e) => (e.sender === wc ? fenetre.isMaximized() : false);
  ipcMain.handle(canalEtat, gererEtat);
  // Redimensionnement : « début » garde la taille et la position du pointeur, « mouvement » applique son déplacement aux
  // bords tirés sans descendre sous la taille minimale.
  sur('redim-debut', (_e, bord, x, y) => {
    if (fenetre.isMaximized() || typeof bord !== 'string' || !BORDS.test(bord)) return;
    tire = { bord, x: nombre(x), y: nombre(y), cadre: fenetre.getBounds() };
  });
  sur('redim-mouvement', (_e, x, y) => {
    if (!tire) return;
    const { bord, cadre: b } = tire;
    const dx = nombre(x) - tire.x;
    const dy = nombre(y) - tire.y;
    const [minL, minH] = fenetre.getMinimumSize();
    let { x: gauche, y: haut, width: largeur, height: hauteur } = b;
    if (bord.includes('e')) largeur = Math.max(minL, b.width + dx);
    if (bord.includes('s')) hauteur = Math.max(minH, b.height + dy);
    if (bord.includes('w')) { largeur = Math.max(minL, b.width - dx); gauche = b.x + (b.width - largeur); }
    if (bord.includes('n')) { hauteur = Math.max(minH, b.height - dy); haut = b.y + (b.height - hauteur); }
    fenetre.setBounds({ x: gauche, y: haut, width: largeur, height: hauteur });
  });
  sur('redim-fin', () => { tire = null; });

  // Raccourcis « partout » : la page donne la liste complète ; elle remplace la précédente. Chaque combinaison est
  // revalidée ici, et le résultat par id dit si le système a accepté l'enregistrement.
  const canalRaccourcis = CANAL + 'raccourcis';
  const enregistres = new Set();
  const liberer = () => { for (const a of enregistres) globalShortcut.unregister(a); enregistres.clear(); };
  const gererRaccourcis = (e, liste) => {
    if (e.sender !== wc || fenetre.isDestroyed()) return [];
    liberer();
    const resultats = [];
    for (const r of Array.isArray(liste) ? liste.slice(0, 40) : []) {
      const id = r && typeof r.id === 'string' && /^[a-z0-9-]{1,40}$/.test(r.id) ? r.id : null;
      if (!id) continue;
      const verdict = regles.valider(r.combo, { plateforme: process.platform });
      const accelerateur = verdict.ok && !regles.conflitSuite(r.combo) ? regles.versElectron(r.combo) : null;
      if (!accelerateur) { resultats.push({ id, ok: false, raison: verdict.ok ? 'suite' : 'refuse' }); continue; }
      let ok = false;
      try {
        ok = globalShortcut.register(accelerateur, () => {
          if (fenetre.isDestroyed()) return;
          if (fenetre.isMinimized()) fenetre.restore();
          fenetre.show();
          fenetre.focus();
          if (!wc.isDestroyed()) wc.send(CANAL + 'raccourci', id);
        });
      } catch { ok = false; }
      if (ok) enregistres.add(accelerateur);
      resultats.push({ id, ok, raison: ok ? '' : 'pris' });
    }
    return resultats;
  };
  ipcMain.handle(canalRaccourcis, gererRaccourcis);

  const prevenir = () => { if (!wc.isDestroyed()) wc.send(CANAL + 'etat', fenetre.isMaximized()); };
  for (const ev of ['maximize', 'unmaximize']) fenetre.on(ev, prevenir);
  fenetre.once('closed', () => {
    for (const [canal, ecoute] of ecoutes) ipcMain.removeListener(canal, ecoute);
    ipcMain.removeHandler(canalEtat);
    ipcMain.removeHandler(canalRaccourcis);
    liberer();
  });
}

// ---------------------------------------------------------------------------
// Fenêtre du cockpit

// `langue` : celle du dernier lancement (config.json, lue par le serveur local), pour le titre avant que la page ne charge ;
// `surLangue(l)` : appelé quand la page passe à l'autre langue (main.js refait le menu du Mac) ; `theme` : celui du
// dernier lancement (config.json), pour le fond et les contrôles natifs avant que la page ne charge.
function creerFenetreCockpit({ origine, jeton, icone = undefined, journal = () => {}, montrer = true, langue = 'fr', theme = 'sombre', surLangue = () => {}, plateforme = process.platform }) {
  politique.validerOrigine(origine);
  durcirSessionCockpit(sessions.fromPartition(politique.PARTITION_COCKPIT), origine, jeton);
  const fenetre = new BrowserWindow({
    title: politique.titreDe(langue),
    ...politique.optionsBarre(plateforme),
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: politique.fondDuTheme(theme),
    // Windows 10 n'arrondit jamais une fenêtre sans cadre, et une fenêtre transparente perd son cadre de
    // redimensionnement : la page dessine la forme (coins de 20 px) et ses propres poignées.
    ...(politique.fenetreArrondie(plateforme) ? { transparent: true, backgroundColor: '#00000000', hasShadow: false } : {}),
    show: false,
    autoHideMenuBar: true,
    ...(icone ? { icon: icone } : {}),
    webPreferences: politique.preferencesCockpit(),
  });
  const wc = fenetre.webContents;
  langues.set(fenetre, politique.langueDuTitre(politique.titreDe(langue)));
  // Le titre de la fenêtre suit celui de la page seulement s'il est l'un des deux noms de l'application (« Kaolu
  // Orchestrateur », « Kaolu Orchestrator ») ; tout autre titre est refusé et la fenêtre garde le sien.
  fenetre.on('page-title-updated', (e, titre) => {
    const l = politique.langueDuTitre(titre);
    if (!l) {
      e.preventDefault();
      return;
    }
    if (l !== langues.get(fenetre)) {
      langues.set(fenetre, l);
      surLangue(l);
    }
  });
  // Thème choisi dans Paramètres : la page change sa couleur (theme-color) ; seules les deux couleurs des thèmes sont
  // reprises (fond de la fenêtre), toute autre est ignorée.
  wc.on('did-change-theme-color', (_e, couleur) => {
    const t = politique.themeDeCouleur(couleur);
    if (!t || fenetre.isDestroyed()) return;
    if (!politique.fenetreArrondie(plateforme)) fenetre.setBackgroundColor(politique.fondDuTheme(t));
  });
  brancherFenetre(fenetre);
  wc.on('will-navigate', (e) => {
    if (!politique.navigationCockpitAutorisee(e.url, origine)) {
      e.preventDefault();
      ouvrirAilleurs(e.url, journal);
    }
  });
  wc.on('will-redirect', (e) => {
    if (e.isMainFrame && !politique.navigationCockpitAutorisee(e.url, origine)) e.preventDefault();
  });
  // Un lien qui ouvre une fenêtre : jamais dans l'application ; le navigateur par défaut s'il est http(s) public.
  wc.setWindowOpenHandler(({ url }) => {
    ouvrirAilleurs(url, journal);
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());
  // La page prévient d'une fermeture avec des terminaux (beforeunload) : la coquille a déjà posé la question, en natif.
  wc.on('will-prevent-unload', (e) => e.preventDefault());
  menuContextuel(wc, () => langueFenetre(fenetre));
  if (montrer) fenetre.once('ready-to-show', () => fenetre.show());
  return fenetre;
}

// Menu de l'application : aucun sous Windows ; sur le Mac, le minimum (Quitter, Édition, Fenêtre) pour que Cmd+Q, Cmd+C,
// Cmd+V… marchent.
function menuApplication(plateforme = process.platform, langue = 'fr') {
  if (plateforme !== 'darwin') return null;
  const t = politique.textesNatifs(langue);
  return Menu.buildFromTemplate([
    { label: politique.titreDe(langue), submenu: [{ role: 'hide', label: t.masquer }, { role: 'hideOthers', label: t.masquerAutres }, { type: 'separator' }, { role: 'quit', label: t.quitter }] },
    { label: t.edition, submenu: [{ role: 'undo', label: t.annuler }, { role: 'redo', label: t.retablir }, { type: 'separator' }, { role: 'cut', label: t.couper }, { role: 'copy', label: t.copier }, { role: 'paste', label: t.coller }, { role: 'selectAll', label: t.toutSelectionner }] },
    { label: t.fenetre, submenu: [{ role: 'minimize', label: t.reduire }, { role: 'zoom', label: t.zoom }, { role: 'front', label: t.premierPlan }] },
  ]);
}

module.exports = { durcirSessionCockpit, creerFenetreCockpit, menuApplication, langueFenetre };
