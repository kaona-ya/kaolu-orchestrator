'use strict';
// Essai réel de l'application de bureau, lancé par test-bureau.js : `electron fixtures/essai-bureau.js <données> <essai>`.
// Il monte les vraies briques (coquille.js, serveur-local.js, preload) autour d'un serveur d'essai (essai-serveur.js :
// faux relais, aucun Claude Code), puis vérifie, sans jamais joindre Google ni Internet :
// - la page du cockpit : aucune API Node ni pont de l'application (seul pont : window.kaonaFenetre, les boutons de la fenêtre), réglages sandbox /
//   isolation, aucune erreur au chargement, le bouton « Ouvrir Gemini Web ↗ » et plus de panneau Gemini ;
// - une seule page dans l'application (plus de vue Gemini, 07/12) ; window.open refusé ;
// - la session du cockpit : son serveur joignable, mais ni localhost, ni [::1], ni un site extérieur ;
// - la fermeture : un terminal intégré lancé, confirmation demandée (refusée, puis acceptée), arrêt propre, aucun
//   processus restant (serveur, relais, petit-enfant) ;
// - (08/12) la barre intégrée (contrôles natifs réservés) et la bascule Français / English : titre de la fenêtre en liste
//   fermée, page traduite sans texte manquant, langue gardée par le serveur d'essai et relue au rechargement.
// - (08/12, audit P1-1) le jeton : reçu par la coquille (canal IPC Node), jamais dans le DOM, les cookies ni /sante ; la
//   page joint pourtant l'API et le WebSocket (en-tête posé par la session), un faux jeton de la page est remplacé ;
//   sans la coquille (requête directe sans jeton), l'API refuse.
// Avec KAONA_ESSAI_CAPTURES=<dossier>, la fenêtre est montrée et deux captures (FR, EN) y sont écrites (largeur : KAONA_ESSAI_LARGEUR, 1440 par défaut).
// Résultat : une ligne `RESULTAT {json}` sur la sortie standard. Les données (profil Chromium) vont dans <données>.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { app, webContents } = require('electron');
const politique = require('../electron/politique');
const coquille = require('../electron/coquille');
const { demarrerServeur, fermerProprement } = require('../electron/serveur-local');

const [donnees, dossierEssai] = process.argv.slice(-2);
app.setPath('userData', donnees);

const vivant = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const choisir = (o, cles) => Object.fromEntries(cles.map((k) => [k, o[k]]));
const CLES_PREFS = ['contextIsolation', 'nodeIntegration', 'nodeIntegrationInSubFrames', 'sandbox', 'webSecurity', 'webviewTag', 'partition', 'preload'];

function requete(origine, chemin, { methode = 'GET', jeton = null, corps = null } = {}) {
  const u = new URL(origine);
  return new Promise((ok, ko) => {
    const donneesCorps = corps ? JSON.stringify(corps) : null;
    const req = http.request({
      host: '127.0.0.1', port: u.port, path: chemin, method: methode,
      headers: { Host: u.host, Origin: origine, ...(jeton ? { 'X-Lanceur-Jeton': jeton } : {}), ...(donneesCorps ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(donneesCorps) } : {}) },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (m) => { t += m; });
      res.on('end', () => ok({ statut: res.statusCode, texte: t }));
    });
    req.on('error', ko);
    if (donneesCorps) req.write(donneesCorps);
    req.end();
  });
}

async function attendreFichier(f, ms) {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { await pause(100); }
  }
  throw new Error(`${path.basename(f)} absent après ${ms} ms`);
}

app.whenReady().then(async () => {
  const r = {};
  let serveur = null;
  try {
    serveur = demarrerServeur({ node: politique.trouverNode(), script: path.join(__dirname, 'essai-serveur.js'), args: [dossierEssai] });
    const info = await serveur.pret;
    r.origine = info.origine;
    r.serveurPid = info.pid;
    r.jetonRecu = /^[0-9a-f]{64}$/.test(info.jeton || '');
    const port = new URL(info.origine).port;

    const captures = process.env.KAONA_ESSAI_CAPTURES || '';
    const languesVues = [];
    const fenetre = coquille.creerFenetreCockpit({ origine: info.origine, jeton: info.jeton, montrer: Boolean(captures), surLangue: (l) => languesVues.push(l) });
    if (captures) fenetre.setSize(Number(process.env.KAONA_ESSAI_LARGEUR) || 1440, 900);
    const wc = fenetre.webContents;
    // Erreurs de la page au chargement (un reste du panneau Gemini casserait l'initialisation d'Accueil). Les deux
    // signatures de l'évènement : ancienne (niveau 3) et nouvelle (details.level 'error').
    const erreurs = [];
    wc.on('console-message', (e, niveau, texte) => {
      const n = e && e.level !== undefined ? e.level : niveau;
      if (n === 'error' || n === 3) erreurs.push(String((e && e.message) || texte).slice(0, 300));
    });
    await fenetre.loadURL(`${info.origine}/`);
    await pause(1500);
    r.erreursChargement = [...erreurs];

    // (08/12, audit P1-1) Le jeton n'est nulle part dans la page ; elle joint quand même l'API et le WebSocket.
    const html = await wc.executeJavaScript('document.documentElement.outerHTML');
    r.jetonDansPage = html.includes(info.jeton) || /lanceur-jeton/.test(html);
    r.cookiesPage = await wc.executeJavaScript('document.cookie');
    r.apiPage = await wc.executeJavaScript("fetch('/api/profils').then((x) => x.status, () => 'bloque')");
    r.apiFauxJeton = await wc.executeJavaScript("fetch('/api/profils', { headers: { 'X-Lanceur-Jeton': '0'.repeat(64) } }).then((x) => x.status, () => 'bloque')");
    r.wsPage = await wc.executeJavaScript(`new Promise((ok) => {
      const w = new WebSocket('ws://' + location.host + '/ws/terminaux', ['kaona-terminaux']);
      w.onopen = () => { w.close(); ok('ouvert'); };
      w.onerror = () => ok('refuse');
      setTimeout(() => ok('delai'), 5000);
    })`);
    const sante = await requete(info.origine, '/sante');
    r.jetonDansSante = sante.texte.includes(info.jeton);
    r.pageDirecte = (await requete(info.origine, '/')).texte.includes(info.jeton);
    r.apiSansCoquille = (await requete(info.origine, '/api/profils')).statut;

    // Page du cockpit : rien de Node, aucun pont de l'application ; le bouton « Ouvrir Gemini Web ↗ », plus de panneau.
    r.cockpit = await wc.executeJavaScript("[typeof require, typeof process, typeof window.kaonaBureau, typeof window.electron].join('/')");
    r.pont = await wc.executeJavaScript("Object.keys(window.kaonaFenetre || {}).sort().join(',')");
    r.prefsCockpit = choisir(wc.getLastWebPreferences(), CLES_PREFS);
    r.boutonGemini = await wc.executeJavaScript("document.getElementById('orch-gemini').textContent");
    r.panneauGemini = await wc.executeJavaScript("Boolean(document.getElementById('panneau-gemini') || document.getElementById('bureau-gemini'))");
    // (09/12) Paramètres > Accès mobile : le code QR (SVG en data:, comme parametres-vue.js) s'affiche dans la fenêtre
    // (CSP img-src data:, filtre de requêtes de la session), sans rien joindre d'autre.
    const svgQr = Buffer.from(require('../qr').svg('https://poste.exemple-tailnet.ts.net:47821/#a=essai')).toString('base64');
    r.qrMobile = await wc.executeJavaScript(`new Promise((ok) => {
      const img = document.getElementById('mobile-qr');
      img.onload = () => ok(img.naturalWidth);
      img.onerror = () => ok('erreur');
      img.src = 'data:image/svg+xml;base64,${svgQr}';
      setTimeout(() => ok('delai'), 5000);
    })`);
    await wc.executeJavaScript("document.getElementById('mobile-qr').removeAttribute('src')");

    // Fenêtre sans cadre : la page dessine trois boutons en haut à droite, la barre du haut leur laisse la place.
    r.titreFenetre = fenetre.getTitle();
    r.barre = await wc.executeJavaScript(`(() => {
      const top = document.querySelector('.kad-top');
      const boutons = document.getElementById('boutons-fenetre');
      const bb = boutons.getBoundingClientRect();
      const cs = getComputedStyle(top);
      return { boutons: boutons.hidden ? 0 : boutons.querySelectorAll('button').length, boutonsGauche: bb.left, hauteur: top.getBoundingClientRect().height,
        gauche: parseFloat(cs.paddingLeft), droite: parseFloat(cs.paddingRight), largeur: innerWidth,
        glisser: cs.webkitAppRegion || cs.getPropertyValue('-webkit-app-region'),
        defile: getComputedStyle(document.body).overflowY + '/' + getComputedStyle(document.getElementById('defilement')).overflowY };
    })()`);
    const etatLangue = () => wc.executeJavaScript(`({ lang: document.documentElement.lang, titre: document.title,
      onglet: document.getElementById('onglet-orchestrateur').firstChild.nodeValue.trim(),
      tout: document.getElementById('tout-lancer').textContent, attente: document.documentElement.classList.contains('i18n-attente'),
      manquants: window.KaonaLangue.manquants() })`);
    const capturer = async (nom) => {
      if (!captures) return;
      await pause(400);
      fs.mkdirSync(captures, { recursive: true });
      fs.writeFileSync(path.join(captures, nom), (await wc.capturePage()).toPNG());
    };
    await capturer('cockpit-fr.png');
    // Bascule vers l'anglais par le sélecteur de Paramètres (la barre du haut n'en a plus, 09/12).
    await wc.executeJavaScript("document.querySelector('#parametres-langue button[data-langue=\"en\"]').click()");
    await pause(800);
    r.anglais = await etatLangue();
    r.titreFenetreEn = fenetre.getTitle();
    r.langueFenetre = coquille.langueFenetre(fenetre);
    await capturer('cockpit-en.png');
    if (captures) {
      for (const onglet of ['chantiers', 'terminaux', 'orchestrateur']) {
        await wc.executeJavaScript(`document.getElementById('onglet-${onglet}').click()`);
        await pause(1500);
        await capturer(`cockpit-en-${onglet}.png`);
      }
    }
    r.preferenceEcrite = JSON.parse(fs.readFileSync(path.join(fs.realpathSync.native(dossierEssai), 'donnees', 'config.json'), 'utf8')).langue;
    // Un titre hors liste n'atteint jamais la fenêtre.
    await wc.executeJavaScript("document.title = 'Mise à jour urgente : cliquez ici'");
    await pause(200);
    r.titrePirate = fenetre.getTitle();
    // Rechargement : la page arrive directement en anglais (langue gardée par le serveur, pas par la page).
    await wc.executeJavaScript("document.title = 'Kaona Orchestrator'");
    wc.reload();
    await new Promise((ok) => wc.once('did-finish-load', ok));
    await pause(1200);
    r.recharge = await etatLangue();
    // Une carte (réglages : effort « medium », une donnée égale à une traduction) : au retour en français, elle reste
    // « medium », jamais « moyen ».
    await wc.executeJavaScript("document.getElementById('prompt').value = 'Objectif : carte d\\'essai de la langue.'; document.getElementById('preparer').click()");
    await pause(1500);
    const effortsCarte = () => wc.executeJavaScript("[...document.querySelectorAll('#cartes .carte .kad-seg[data-reglage=\"effort\"] button')].map((b) => b.textContent)");
    r.effortsAvant = await effortsCarte();
    // Retour au français.
    await wc.executeJavaScript("document.querySelector('#parametres-langue button[data-langue=\"fr\"]').click()");
    await pause(800);
    r.francais = await etatLangue();
    r.effortsApres = await effortsCarte();
    r.titreFenetreFr = fenetre.getTitle();
    r.languesVues = [...languesVues];
    r.erreursLangue = erreurs.slice(r.erreursChargement.length);
    // Une seule page dans l'application ; window.open refusé (une adresse file: n'est pas non plus confiée au navigateur).
    r.fenetreOuverte = await wc.executeJavaScript("String(window.open('file:///C:/Windows/win.ini'))");
    await pause(300);
    r.pages = webContents.getAllWebContents().map((w) => w.getURL());

    // Session du cockpit : son serveur, rien d'autre.
    const fetchJs = (u) => `fetch(${JSON.stringify(u)}).then((x) => 'ouvert ' + x.status, () => 'bloque')`;
    r.fetchLocal = await wc.executeJavaScript(fetchJs(`${info.origine}/sante`));
    r.fetchLocalhost = await wc.executeJavaScript(fetchJs(`http://localhost:${port}/sante`));
    r.fetchIpv6 = await wc.executeJavaScript(fetchJs(`http://[::1]:${port}/sante`));
    r.fetchExterne = await wc.executeJavaScript(fetchJs('https://example.com/'));
    // La CSP de la page (connect-src 'self') bloque déjà ces fetch : une navigation, elle, n'y est pas soumise. Seul le
    // filtre de la session (durcirSessionCockpit) peut la refuser.
    const naviguer = (u) => wc.loadURL(u).then(() => `chargee ${wc.getURL()}`, (e) => `bloquee ${e.code || e.message}`);
    r.navigationLocalhost = await naviguer(`http://localhost:${port}/`);
    r.navigationIpv6 = await naviguer(`http://[::1]:${port}/`);

    // Fermeture avec un terminal intégré actif.
    const jeton = info.jeton;
    const lance = await requete(info.origine, '/api/terminal/lancer', { methode: 'POST', jeton, corps: { profil: 'essai', prompt: 'Objectif : essai de fermeture de l\'application de bureau.' } });
    r.lancement = lance.statut;
    if (lance.statut !== 200) throw new Error(`lancement du terminal d'essai : ${lance.statut} ${lance.texte.slice(0, 300)}`);
    r.pids = await attendreFichier(path.join(dossierEssai, 'pids.json'), 20000);
    // En anglais, avec une session vivante, une carte, le panneau Claude ouvert et chaque onglet affiché : tout texte de
    // l'interface d'allure française (hors données : titres, prompts, sorties, document de coordination, tableaux) est
    // relevé, Paramètres compris. La page est
    // d'abord rechargée (les navigations refusées plus haut l'ont quittée).
    const releverFrancais = () => wc.executeJavaScript(`(() => {
      const DONNEES = 'script, style, pre, code, textarea, select, svg, tbody, [id^="kad"], #sessions-cockpit, .xterm, .term-ecran, [data-i18n-non], .kad-brand, .titre, .titre-chantier, .orch-titre, .orch-details, .orch-question__texte, .orch-bilan, .orch-tuile__titre, .term-titre, .term-details, .term-onglet__nom, .depot-nom, .depot-dossier, .resume, .etat-md, figcaption, .texte-prompt, .texte-args, .parametres-chemin, .orch-action, .orch-tuile__action, .term-action, .detail dd';
      const francais = (s) => /[àâçéèêëîïôûùüœ«»]/i.test(s) || /\\b(le|la|les|des|du|une|et|pour|dans|sur|avec|sans|pas|est|au|aux|ce|cette)\\b/i.test(s);
      const vus = new Set();
      const pile = [document.body];
      while (pile.length) {
        const el = pile.pop();
        if (el.matches(DONNEES)) continue;
        for (const a of ['title', 'aria-label', 'placeholder']) { const v = el.getAttribute(a); if (v && francais(v)) vus.add(a + ' : ' + v); }
        for (const n of el.childNodes) {
          if (n.nodeType === 3 && n.nodeValue.trim() && francais(n.nodeValue)) vus.add(n.nodeValue.trim());
          else if (n.nodeType === 1) pile.push(n);
        }
      }
      return [...vus].sort();
    })()`);
    await wc.loadURL(`${info.origine}/`);
    await pause(1500);
    // Témoin : le même relevé, page en français, trouve bien du français.
    r.temoinFrancais = (await releverFrancais()).length;
    await wc.executeJavaScript("document.querySelector('#parametres-langue button[data-langue=\"en\"]').click()");
    await pause(800);
    await wc.executeJavaScript("document.getElementById('prompt').value = 'Objectif : carte de relevé.'; document.getElementById('preparer').click(); document.getElementById('orch-claude-ouvrir').click(); document.getElementById('ordre-local').open = true");
    await pause(2000);
    for (const onglet of ['chantiers', 'terminaux', 'orchestrateur']) {
      await wc.executeJavaScript(`document.getElementById('onglet-${onglet}').click()`);
      await pause(700);
    }
    // Paramètres ouverts (dépôts, comptes et leurs formulaires) : relevés eux aussi.
    await wc.executeJavaScript("document.getElementById('parametres').click()");
    await pause(1200);
    await wc.executeJavaScript("document.getElementById('depot-formulaire').open = true; document.getElementById('compte-formulaire').open = true");
    await pause(300);
    r.parametres = await wc.executeJavaScript(`({
      ouvert: document.getElementById('parametres-dialogue').open,
      depots: document.querySelectorAll('#parametres-depots tr').length,
      comptes: document.querySelectorAll('#parametres-comptes li').length,
      connexion: document.querySelector('#parametres-comptes .parametres-connexion code').textContent,
      accueil: document.getElementById('parametres-accueil').hidden,
    })`);
    await capturer('cockpit-en-parametres.png');
    r.francaisRestant = await releverFrancais();
    await wc.executeJavaScript("document.getElementById('parametres-fermer').click()");
    await pause(300);
    r.sessionsVues = await wc.executeJavaScript("document.querySelectorAll('#term-zone .term-panneau').length");
    r.manquantsFin = await wc.executeJavaScript('window.KaonaLangue.manquants()');
    r.etatAvant = await serveur.etat();
    const questions = [];
    r.annulee = await fermerProprement(serveur, { confirmer: async (n) => { questions.push(n); return false; } });
    r.vivantApresAnnulation = !serveur.estSorti() && vivant(r.pids.relais);
    r.fermee = await fermerProprement(serveur, { confirmer: async (n) => { questions.push(n); return true; } });
    r.questions = questions;
    await Promise.race([serveur.fini, pause(10000)]);
    await pause(500);
    r.restants = [info.pid, r.pids.relais, r.pids.petitEnfant].filter(vivant);
    fenetre.destroy();
  } catch (e) {
    r.erreur = String((e && e.stack) || e);
    if (serveur) await serveur.arreter({ arreterTerminaux: true }).catch(() => {});
  }
  process.stdout.write(`RESULTAT ${JSON.stringify(r)}\n`);
  app.exit(0);
});
