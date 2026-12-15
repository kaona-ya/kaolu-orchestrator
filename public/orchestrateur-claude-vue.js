'use strict';
// Panneau « Orchestrateur Claude » de l'onglet Accueil, à côté de Gemini Web (qui reste tel quel) :
// - un clic ouvre une session Claude Code INTERACTIVE EN LECTURE SEULE (mode plan, outils Read, Grep et Glob : ni shell,
//   ni écriture, ni réseau), dans un terminal intégré ou une console externe, avec le compte, le modèle et l'effort choisis
//   ici (listes fermées du serveur, revérifiées par lui puis par le relais), dans le dépôt choisi dans Paramètres ;
// - son contexte est assemblé par le serveur, sans copier-coller : résumé du document de coordination (module allumé),
//   bilans des terminaux du cockpit,
//   et les captures collées dans ce panneau (Ctrl+V, ou « Joindre une image ») ;
// - « Charger son lot » relit sa dernière réponse dans le journal de sa session (lecture seule) et crée les cartes dans
//   « Cartes à lancer », chacune à valider : rien ne part sans un clic.
// La page n'envoie que des choix en liste fermée, une demande (texte) et des ids d'images. Tout texte affiché passe par
// textContent, jamais par innerHTML.

// Bascule Français / English : l'interface passe par tx() (i18n.js) ; le contexte envoyé à Claude Code reste en
// français.

(function () {
  const $ = (id) => document.getElementById(id);
  const tx = (texte, vars) => (window.KaonaLangue ? window.KaonaLangue.t(texte, vars)
    : texte.replace(/\{(\w+)(?:\|([^|{}]*)\|([^{}]*))?\}/g, (tout, k, un, plus) => (vars && k in vars ? (un === undefined ? String(vars[k]) : Number(vars[k]) > 1 ? plus : un) : tout)));
  const TYPES_IMAGE = ['image/png', 'image/jpeg', 'image/webp'];
  const IMAGE_MAX = 5 * 1024 * 1024;
  const CLE_OUVERT = 'orchestrateur-claude-ouvert';
  // Fournis par app.js : listes fermées, pilules, notes de modèle, ajout des cartes.
  let o = null;
  const choix = { compte: null, modele: 'opus', effort: 'high' };
  // Images collées : { id, nom, apercu, taille } ; l'id vient du serveur (captures-locales.js), jamais un chemin.
  let images = [];
  // Session du dernier orchestrateur lancé depuis cette fenêtre (sinon, le serveur prend le dernier lancé).
  let dernier = null;
  let enVol = false;
  // Dernier aperçu dessiné (pour le redessiner au changement de langue).
  let dernierAffiche = null;

  function message(texte, ko = false) {
    const m = $('oc-message');
    m.textContent = texte;
    m.classList.toggle('ko', ko);
  }

  const imagesMax = () => ((o && o.reglages().orchestrateur) || {}).imagesMax || 8;

  // Le corps envoyé au serveur : seulement les choix, la demande si elle n'est pas vide, et les ids des images.
  function corps(cible) {
    const d = { compte: choix.compte, modele: choix.modele, effort: choix.effort };
    const demande = $('oc-demande').value;
    if (demande.trim()) d.demande = demande;
    if (images.length) d.captures = images.map((i) => i.id);
    if (cible) d.cible = cible;
    return d;
  }

  // Note éventuelle sur le modèle choisi (rien n'est imposé).
  function majNote() {
    const n = o.noteModele(choix.modele, choix.compte);
    const el = $('oc-note');
    el.textContent = n.texte
      ? tx('Modèle {modele} : {note}{avertir}.', { modele: choix.modele, note: n.texte, avertir: n.avertir ? tx(' ; compte choisi : {compte}', { compte: o.libelleCompte(choix.compte) }) : '' })
      : '';
    el.classList.toggle('avertir', n.avertir);
  }

  function remplir() {
    const r = o.reglages();
    if (!r.comptes || !r.comptes.length) return;
    if (!r.comptes.some((c) => c.id === choix.compte)) choix.compte = r.compteDefaut;
    if (!r.modeles.includes(choix.modele)) choix.modele = r.modeles[0];
    if (!r.efforts.includes(choix.effort)) choix.effort = r.efforts.includes('high') ? 'high' : r.efforts[0];
    const brancher = (id, cle, options) => {
      o.remplirSeg($(id), options, choix[cle], (v) => {
        choix[cle] = v;
        o.marquerSeg($(id), v);
        majNote();
      });
    };
    brancher('oc-compte', 'compte', r.comptes.map((c) => ({ valeur: c.id, libelle: o.libelleCompte(c.id), classe: c.id !== r.compteDefaut ? 'secondaire' : null })));
    brancher('oc-modele', 'modele', r.modeles.map((m) => ({ valeur: m, libelle: m })));
    brancher('oc-effort', 'effort', r.efforts.map((e) => ({ valeur: e, libelle: e })));
    majNote();
  }

  function basculer(ouvrir = $('orch-claude').hidden) {
    $('orch-claude').hidden = !ouvrir;
    $('orch-claude-ouvrir').setAttribute('aria-expanded', String(ouvrir));
    $('orch-claude-ouvrir').classList.toggle('k-liquid--actif', ouvrir);
    try { sessionStorage.setItem(CLE_OUVERT, ouvrir ? '1' : '0'); } catch { /* stockage refusé */ }
    if (ouvrir) remplir();
  }

  // ---------------------------------------------------------------------------
  // Images collées (mêmes règles que « Nouvelle carte » : PNG, JPEG, WebP, 5 Mo au plus, gardées sur ce poste)

  const tailleLisible = (n) => (n >= 1024 * 1024 ? tx('{n} Mo', { n: (n / 1024 / 1024).toFixed(1) }) : tx('{n} Ko', { n: Math.max(1, Math.round(n / 1024)) }));

  function afficherImages() {
    const zone = $('oc-captures');
    zone.replaceChildren();
    for (const j of images) {
      const f = document.createElement('figure');
      f.className = 'capture';
      const img = document.createElement('img');
      img.src = j.apercu;
      img.alt = j.nom;
      const legende = document.createElement('figcaption');
      legende.textContent = `${j.nom} · ${tailleLisible(j.taille)}`;
      const retirer = document.createElement('button');
      retirer.type = 'button';
      retirer.className = 'capture__retirer';
      { const x = document.createElement('span'); x.className = 'k-ico k-ico--x'; x.setAttribute('aria-hidden', 'true'); retirer.append(x); }
      retirer.title = tx('Retirer cette image (effacée de ce poste)');
      retirer.setAttribute('aria-label', tx('Retirer {nom}', { nom: j.nom }));
      retirer.addEventListener('click', () => retirerImage(j));
      f.append(img, legende, retirer);
      zone.append(f);
    }
  }

  async function retirerImage(j) {
    images = images.filter((x) => x !== j);
    afficherImages();
    try {
      await window.KaonaApi('/api/captures/supprimer', { id: j.id });
    } catch (e) {
      message(tx('Image retirée du panneau, mais pas effacée : {raison}', { raison: e.message }), true);
    }
  }

  async function joindre(fichiers) {
    const liste = [...fichiers].filter((f) => f && /^image\//.test(f.type || ''));
    if (!liste.length) return false;
    for (const f of liste) {
      const nom = f.name || 'capture';
      if (!TYPES_IMAGE.includes(f.type)) { message(tx('{nom} : PNG, JPEG ou WebP seulement.', { nom }), true); continue; }
      if (f.size > IMAGE_MAX) { message(tx('{nom} : {taille}, 5 Mo au plus.', { nom, taille: tailleLisible(f.size) }), true); continue; }
      if (images.length >= imagesMax()) { message(tx("{n} images au plus pour l'orchestrateur.", { n: imagesMax() }), true); break; }
      try {
        const dataUrl = await o.lireEnDataUrl(f);
        const r = await window.KaonaApi('/api/captures/ajouter', { type: f.type, donnees: dataUrl.slice(dataUrl.indexOf(',') + 1) });
        images.push({ id: r.id, nom: f.name && f.name !== 'image.png' ? f.name : r.id, apercu: dataUrl, taille: r.taille });
        message(tx("Image jointe ({taille}) : l'orchestrateur la lira.", { taille: tailleLisible(r.taille) }));
      } catch (e) {
        message(tx('Image refusée : {raison}', { raison: e.message }), true);
      }
      afficherImages();
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Aperçu, lancement, lot

  function afficher(r) {
    dernierAffiche = r;
    $('oc-details').hidden = false;
    // Le dernier argument est le contexte, affiché en entier juste en dessous.
    const montre = r.args.slice(0, -1).map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a));
    const variables = Object.entries(r.env || {});
    // claude.exe sous Windows, claude ailleurs.
    const NOM_CLAUDE = (typeof navigator !== 'undefined' && /Win/i.test(navigator.platform || navigator.userAgent || '') ? 'claude.exe' : 'claude');
    const env = variables.length
      ? variables.map(([k, v]) => `env ${k}=${v}${tx('   (pour claude seulement)')}`).join('\n')
      : tx("env (rien d'ajouté : config par défaut ~/.claude)");
    $('oc-args').textContent = `${env}\n${NOM_CLAUDE} ${montre.join(' ')} "${tx('<le contexte ci-dessous>')}"`;
    $('oc-texte').textContent = r.prompt;
  }

  const resume = (r) => tx('{sessions} {sessions|bilan|bilans} de terminaux, {images} {images|capture|captures}, {etat} ; contexte de {n} caractères', {
    sessions: r.contexte.sessions,
    images: r.contexte.images,
    etat: r.contexte.etatTrouve ? tx('document de coordination') : tx('sans document de coordination'),
    n: r.contexte.longueur,
  });

  function verrouiller(oui) {
    enVol = oui;
    for (const id of ['oc-lancer', 'oc-console', 'oc-apercu', 'oc-charger']) $(id).disabled = oui;
  }

  async function apercu() {
    if (enVol) return;
    verrouiller(true);
    try {
      const r = await window.KaonaApi('/api/orchestrateur-claude/apercu', corps());
      afficher(r);
      $('oc-details').open = true;
      message(tx("Aperçu (rien n'est lancé) : {resume}.", { resume: resume(r) }));
    } catch (e) {
      message(tx('Aperçu refusé : {raison}', { raison: e.message }), true);
    } finally {
      verrouiller(false);
    }
  }

  // Un clic, un lancement : le serveur refuse un second départ identique dans les 5 secondes.
  async function lancer(cible) {
    if (enVol) return;
    verrouiller(true);
    try {
      const r = await window.KaonaApi('/api/orchestrateur-claude/lancer', corps(cible));
      afficher(r);
      if (r.essai) {
        message(tx("Mode essai : rien n'a été lancé ({resume}).", { resume: resume(r) }));
        return;
      }
      dernier = r.sessionId || null;
      // Les images restent sur ce poste (le contexte les cite) ; elles quittent seulement le panneau.
      images = [];
      afficherImages();
      message(r.terminal === 'cockpit'
        ? tx('Orchestrateur lancé dans le cockpit : {resume}. Quand il a répondu, « Charger son lot dans Cartes à lancer ».', { resume: resume(r) })
        : tx('Orchestrateur lancé en console ({console}) : {resume}. Quand il a répondu, « Charger son lot dans Cartes à lancer ».', { console: r.terminal, resume: resume(r) }));
      if (r.session && window.KaonaTerminaux) {
        window.KaonaTerminaux.montrer([r.session]);
        o.choisirOnglet('terminaux');
      }
    } catch (e) {
      message(tx('Lancement refusé : {raison}', { raison: e.message }), true);
    } finally {
      verrouiller(false);
    }
  }

  async function charger() {
    if (enVol) return;
    verrouiller(true);
    try {
      const r = await window.KaonaApi('/api/orchestrateur-claude/lot', dernier ? { sessionId: dernier } : {});
      o.ajouterLot(r.lot, 'Orchestrateur Claude');
      message(tx('{n} {n|carte ajoutée|cartes ajoutées} dans « Cartes à lancer », à vérifier puis lancer.', { n: r.lot.length }));
    } catch (e) {
      message(tx('Lot non chargé : {raison}', { raison: e.message }), true);
    } finally {
      verrouiller(false);
    }
  }

  window.KaonaOrchestrateurClaude = {
    initialiser(options) {
      o = options;
      $('orch-claude-ouvrir').addEventListener('click', () => basculer());
      $('oc-lancer').addEventListener('click', () => lancer('cockpit'));
      $('oc-console').addEventListener('click', () => lancer('console'));
      $('oc-apercu').addEventListener('click', apercu);
      $('oc-charger').addEventListener('click', charger);
      $('oc-demande').addEventListener('paste', (ev) => {
        const donnees = ev.clipboardData;
        if (!donnees) return;
        const fichiers = [...donnees.items].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
        if (!fichiers.some((f) => /^image\//.test(f.type))) return;
        // Une capture seule : rien à coller en texte. Une image avec du texte : le texte se colle, l'image est jointe.
        if (!donnees.getData('text/plain')) ev.preventDefault();
        joindre(fichiers);
      });
      $('oc-fichier').addEventListener('change', () => {
        const fichiers = [...$('oc-fichier').files];
        $('oc-fichier').value = '';
        joindre(fichiers);
      });
      verrouiller(false);
      // Changement de langue : note du modèle, images jointes et dernier aperçu se redessinent.
      if (window.KaonaLangue) {
        window.KaonaLangue.surChangement(() => {
          if (!$('orch-claude').hidden) remplir();
          afficherImages();
          if (dernierAffiche) afficher(dernierAffiche);
        });
      }
      let ouvert = false;
      try { ouvert = sessionStorage.getItem(CLE_OUVERT) === '1'; } catch { /* stockage refusé */ }
      basculer(ouvert);
    },
    // Après « Actualiser » : les listes fermées ont pu changer.
    remplir: () => { if (o) remplir(); },
    // Exposé pour les tests.
    corps: (cible) => corps(cible),
  };
})();
