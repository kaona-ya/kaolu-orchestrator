'use strict';
// Application de bureau « Kaolu Orchestrator » (Electron, Windows et macOS) : une fenêtre à elle, son icône, ni barre
// de navigateur ni console.
// - Le serveur local du cockpit (serveur.js) tourne à part, sous le Node du système : `node serveur.js --coquille`, sur
//   127.0.0.1 et port éphémère, avec tous ses garde-fous (jeton, Host, Origin, listes fermées). La fenêtre charge sa page,
//   et rien d'autre : ni page tierce. Seul préchargement : preload-cockpit.js (boutons de la fenêtre et poignées de redimensionnement).
// - Fermer la fenêtre (ou Cmd+Q) avec des terminaux intégrés qui tournent : confirmation native, puis arrêt propre de
//   chaque session et du serveur, sans orphelin (voir serveur-local.js).
// - Gemini Web n'est plus intégré (07/12) : Google refuse la connexion dans une vue embarquée. « Ouvrir Gemini Web ↗ »
//   demande au serveur d'ouvrir l'adresse choisie dans le navigateur par défaut, comme en mode navigateur.
// - Une seule instance : un second lancement ramène la fenêtre ouverte.
// Arguments (liste fermée) : --essai (le cockpit ne lance rien), --creer-raccourci (Windows : écrit
// « Kaolu Orchestrator.lnk » dans le dossier de l'application, avec l'AppUserModelID de l'application, puis quitte).
// Le mode navigateur reste le repli : `start-windows.vbs --navigateur` (ou lancer.cmd --console).
// Barre de titre intégrée (le header de la page la remplace) et bascule Français / English : la langue est gardée par le
// serveur dans config.json ; la coquille la lit au démarrage (dialogues, titre, menu du Mac), puis la suit par le titre
// de la page, en liste fermée.

const fs = require('fs');
const path = require('path');
const { app, dialog, Menu, shell, nativeImage } = require('electron');
const politique = require('./politique');
const noyau = require('../noyau');
const coquille = require('./coquille');
const { demarrerServeur, fermerProprement } = require('./serveur-local');

const ICI = path.join(__dirname, '..');
const ICONE_WINDOWS = path.join(ICI, 'icone.ico');
const ICONE_MAC = path.join(__dirname, 'icone-mac.png');
const RACCOURCI = path.join(ICI, 'Kaolu Orchestrator.lnk');
// (Audit P1-2) Journaux dans le dossier des tâches (%LOCALAPPDATA%\KaonaOrchestrator\taches, ACL de l'utilisateur
// seul), jamais dans %TEMP%.
const JOURNAL = path.join(noyau.DOSSIER_TACHES, 'bureau.log');
const JOURNAL_SERVEUR = path.join(noyau.DOSSIER_TACHES, 'lanceur.log');

const essai = process.argv.includes('--essai');
const creerRaccourci = process.argv.includes('--creer-raccourci');

// Données Chromium de l'application (session du cockpit) : hors du dépôt, dans le dossier de données de l'application.
function dossierDonnees() {
  return path.join(noyau.DOSSIER_DONNEES, 'electron');
}

// Langue du dernier lancement, lue (jamais écrite) dans config.json : 'fr' ou 'en', celle du système à défaut.
function langueEnregistree() {
  try {
    const l = noyau.lireConfig().langue;
    return politique.LANGUES.includes(l) ? l : noyau.langueSysteme();
  } catch {
    return noyau.langueSysteme();
  }
}
let langue = langueEnregistree();

// (09/12) Thème du dernier lancement, lu (jamais écrit) dans config.json : 'sombre' ou 'clair', Sombre à défaut.
function themeEnregistre() {
  try {
    const t = noyau.lireConfig().theme;
    return politique.THEMES.includes(t) ? t : 'sombre';
  } catch {
    return 'sombre';
  }
}

function journal(ligne) {
  try {
    noyau.preparerDossier(path.dirname(JOURNAL));
    try { if (fs.statSync(JOURNAL).size > 512 * 1024) fs.renameSync(JOURNAL, `${JOURNAL}.1`); } catch { /* pas encore de journal */ }
    fs.appendFileSync(JOURNAL, `${new Date().toISOString()} ${ligne}\n`);
  } catch { /* disque plein : tant pis */ }
}

app.setName(politique.TITRE);
app.setPath('userData', dossierDonnees());

// Windows : le raccourci porte l'AppUserModelID de l'application, pour que la fenêtre et l'icône épinglée ne fassent
// qu'un dans la barre des tâches.
if (creerRaccourci) {
  app.whenReady().then(() => {
    let ok = false;
    if (process.platform === 'win32') {
      ok = shell.writeShortcutLink(RACCOURCI, fs.existsSync(RACCOURCI) ? 'replace' : 'create', {
        target: process.execPath,
        args: `"${ICI}"`,
        cwd: ICI,
        icon: ICONE_WINDOWS,
        iconIndex: 0,
        appUserModelId: politique.ID_APPLICATION,
        description: 'Kaolu Orchestrator : sessions Claude Code, cartes et chantiers (127.0.0.1)',
      });
    }
    journal(`[bureau] raccourci ${ok ? 'écrit' : 'non écrit'} : ${RACCOURCI}`);
    app.exit(ok ? 0 : 1);
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let serveur = null;
  let fenetre = null;
  let enFermeture = false;
  let sortieAutorisee = false;

  const quitterVraiment = () => {
    sortieAutorisee = true;
    app.quit();
  };

  async function confirmer(n) {
    const t = politique.texteConfirmation(n, langue);
    const options = { type: 'warning', title: politique.titreDe(langue), message: t.message, detail: t.detail, buttons: t.boutons, defaultId: 0, cancelId: 0, noLink: true };
    const { response } = fenetre && !fenetre.isDestroyed() ? await dialog.showMessageBox(fenetre, options) : await dialog.showMessageBox(options);
    return response === 1;
  }

  // Garde-fou de fermeture natif (croix de la fenêtre, Alt+F4, Cmd+Q, fin de session) : voir fermerProprement.
  async function demanderFermeture() {
    if (enFermeture || sortieAutorisee) return;
    enFermeture = true;
    try {
      if (serveur && !serveur.estSorti()) {
        if (fenetre && !fenetre.isDestroyed()) fenetre.setTitle(politique.textesNatifs(langue).fermeture);
        const r = await fermerProprement(serveur, { confirmer });
        if (!r.ferme) {
          enFermeture = false;
          if (fenetre && !fenetre.isDestroyed()) fenetre.setTitle(politique.titreDe(langue));
          return;
        }
        journal(`[bureau] fermeture : ${r.terminaux} terminal(aux) arrêté(s)${r.force ? ', serveur arrêté de force' : ''}`);
      }
    } catch (e) {
      journal(`[bureau] fermeture : ${e.message}`);
      if (serveur) await serveur.arreter({ arreterTerminaux: true }).catch(() => {});
    }
    quitterVraiment();
  }

  app.on('second-instance', () => {
    if (!fenetre || fenetre.isDestroyed()) return;
    if (fenetre.isMinimized()) fenetre.restore();
    fenetre.show();
    fenetre.focus();
  });
  // Aucune page de l'application ne peut ouvrir de <webview>.
  app.on('web-contents-created', (_e, wc) => wc.on('will-attach-webview', (ev) => ev.preventDefault()));
  app.on('before-quit', (e) => {
    if (sortieAutorisee) return;
    e.preventDefault();
    demanderFermeture();
  });
  app.on('window-all-closed', () => quitterVraiment());

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(coquille.menuApplication(process.platform, langue));
    if (process.platform === 'win32') app.setAppUserModelId(politique.ID_APPLICATION);
    if (process.platform === 'darwin' && app.dock && fs.existsSync(ICONE_MAC)) app.dock.setIcon(nativeImage.createFromPath(ICONE_MAC));

    let node;
    try {
      node = politique.trouverNode();
      const version = require('child_process').execFileSync(node, ['-p', 'process.versions.node'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
      if (!politique.versionNodeSuffisante(version)) throw new Error(`Node.js ${version} trouvé (${node}) : il faut la version 22.12 ou plus (site nodejs.org)`);
    } catch (e) {
      dialog.showErrorBox(politique.titreDe(langue), e.message);
      app.exit(1);
      return;
    }
    journal(`[bureau] démarrage (Electron ${process.versions.electron}, ${process.platform}, Node du serveur : ${node}${essai ? ', mode essai' : ''})`);
    serveur = demarrerServeur({ node, essai, journal, env: politique.envServeur(process.env, node) });
    serveur.fini.then(({ code, signal }) => {
      if (sortieAutorisee || enFermeture) return;
      // « Quitter » de la page (code 0) : l'application suit. Sinon, le serveur est tombé : on le dit.
      journal(`[bureau] le serveur s'est arrêté (code ${code}${signal ? `, ${signal}` : ''})`);
      if (code !== 0) dialog.showErrorBox(politique.titreDe(langue), politique.textesNatifs(langue).serveurArrete(code, JOURNAL_SERVEUR));
      quitterVraiment();
    });

    let info;
    try {
      info = await serveur.pret;
    } catch (e) {
      journal(`[bureau] ${e.message}`);
      dialog.showErrorBox(politique.titreDe(langue), politique.textesNatifs(langue).pasDemarre(e.message, JOURNAL_SERVEUR));
      sortieAutorisee = true;
      await serveur.arreter({ arreterTerminaux: true }).catch(() => {});
      app.exit(1);
      return;
    }

    fenetre = coquille.creerFenetreCockpit({
      origine: info.origine,
      jeton: info.jeton,
      icone: process.platform === 'win32' ? ICONE_WINDOWS : undefined,
      journal,
      langue,
      theme: themeEnregistre(),
      // La page est passée à l'autre langue : dialogues et menu du Mac suivent.
      surLangue: (l) => {
        langue = l;
        Menu.setApplicationMenu(coquille.menuApplication(process.platform, langue));
        journal(`[bureau] langue : ${l}`);
      },
    });
    fenetre.on('close', (e) => {
      if (sortieAutorisee) return;
      e.preventDefault();
      demanderFermeture();
    });
    await fenetre.loadURL(`${info.origine}/`).catch((e) => journal(`[bureau] page du cockpit : ${e.message}`));
    journal(`[bureau] fenêtre ouverte sur ${info.origine}/ (serveur pid ${info.pid})`);
  });
}
