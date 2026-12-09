'use strict';
// Ordres personnels, gardés seulement sur ce poste : `ordres.json`, dans le dossier de données de l'application (hors
// du dépôt Git). Jamais dans le contexte copié pour Gemini, jamais envoyés ailleurs.
// - Liste fermée de champs : titre (une ligne, 80 caractères au plus), profil (un id de dépôt de config.json), note (le prompt
//   de départ, facultative), statut (ouvert ou clos), dates. Rien d'autre n'est lu ni écrit.
// - Écriture atomique (fichier temporaire puis renommage). Un fichier illisible n'est jamais écrasé : la lecture le dit,
//   et chaque écriture est refusée tant qu'il n'est pas corrigé ou retiré.
// - 200 ordres au plus : au-delà, les plus anciens ordres clos partent ; s'il n'y en a plus, la création est refusée.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const noyau = require('./noyau');

const FICHIER = path.join(noyau.DOSSIER_DONNEES, 'ordres.json');
const VERSION = 1;
const ORDRES_MAX = 200;
const NOTE_MAX = 8000;
const FICHIER_MAX = 4 * 1024 * 1024;
const ID = /^[0-9a-f]{16}$/;
const STATUTS = ['ouvert', 'clos'];
const CLES_ORDRE = ['id', 'titre', 'profil', 'note', 'statut', 'cree', 'modifie'];
const DATE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function erreur(texte, statut = 400) {
  return new noyau.ErreurLanceur(`ordre local : ${texte}`, statut);
}

function validerTitre(titre) {
  if (typeof titre !== 'string') throw erreur('titre : texte attendu');
  return noyau.validerTitre(titre, 'ordre local : titre');
}

function validerProfil(profil, profils) {
  if (typeof profil !== 'string' || !profils.some((p) => p.id === profil)) throw erreur('profil hors de la liste des dépôts (Paramètres)');
  return profil;
}

// La note devient le prompt d'une carte : plusieurs lignes permises, aucun autre caractère de contrôle.
function validerNote(note) {
  if (note === undefined) return '';
  if (typeof note !== 'string') throw erreur('note : texte attendu');
  const n = note.replace(/\r\n?/g, '\n').trim();
  if (n.length > NOTE_MAX) throw erreur(`note : ${NOTE_MAX} caractères au plus (${n.length} reçus)`);
  if (/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/.test(n)) throw erreur('note : caractère de contrôle interdit');
  return n;
}

function validerId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw erreur('id invalide');
  return id;
}

// Relit et revérifie tout le fichier : un ordre hors règle rend le fichier illisible (rien n'est deviné ni réparé).
function validerFichier(donnees) {
  if (!donnees || typeof donnees !== 'object' || Array.isArray(donnees)) throw erreur('fichier : objet attendu', 500);
  noyau.clesExactes(donnees, ['v', 'ordres'], 'ordres.json');
  if (donnees.v !== VERSION) throw erreur(`fichier : version ${VERSION} attendue`, 500);
  if (!Array.isArray(donnees.ordres) || donnees.ordres.length > ORDRES_MAX) throw erreur(`fichier : liste de ${ORDRES_MAX} ordres au plus attendue`, 500);
  const vus = new Set();
  for (const o of donnees.ordres) {
    noyau.clesExactes(o, CLES_ORDRE, 'ordres.json');
    validerId(o.id);
    if (vus.has(o.id)) throw erreur(`fichier : id ${o.id} en double`, 500);
    vus.add(o.id);
    if (validerTitre(o.titre) !== o.titre) throw erreur('fichier : titre non normalisé', 500);
    // Un dépôt retiré de Paramètres depuis : l'ordre reste lisible, son bouton « Préparer » sera grisé.
    if (typeof o.profil !== 'string' || !/^[a-z0-9-]{1,40}$/.test(o.profil)) throw erreur('fichier : profil invalide', 500);
    if (validerNote(o.note) !== o.note) throw erreur('fichier : note non normalisée', 500);
    if (!STATUTS.includes(o.statut)) throw erreur('fichier : statut ouvert ou clos attendu', 500);
    if (!DATE_ISO.test(o.cree) || !DATE_ISO.test(o.modifie)) throw erreur('fichier : dates ISO attendues', 500);
  }
  return donnees;
}

function creerStockage({ fichier = FICHIER, profils = () => noyau.chargerProfils(), maintenant = () => new Date() } = {}) {
  function lire() {
    let brut;
    try {
      const taille = fs.statSync(fichier).size;
      if (taille > FICHIER_MAX) throw erreur('fichier trop gros', 500);
      brut = fs.readFileSync(fichier, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return { v: VERSION, ordres: [] };
      if (e instanceof noyau.ErreurLanceur) throw e;
      throw erreur(`fichier illisible (${e.code || e.message})`, 500);
    }
    let donnees;
    try {
      donnees = JSON.parse(brut.replace(/^﻿/, ''));
    } catch {
      throw erreur(`${path.basename(fichier)} n'est pas du JSON valide : corrige-le ou retire-le (il n'est jamais écrasé)`, 500);
    }
    try {
      return validerFichier(donnees);
    } catch (e) {
      throw erreur(`${path.basename(fichier)} hors règle (${e.message}) : corrige-le ou retire-le (il n'est jamais écrasé)`, 500);
    }
  }

  function ecrire(donnees) {
    noyau.preparerDossier(path.dirname(fichier));
    const tmp = `${fichier}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(donnees, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, fichier);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw erreur(`écriture impossible (${e.code || e.message})`, 500);
    }
  }

  const iso = () => maintenant().toISOString();

  return {
    fichier,
    // Les ordres ouverts d'abord (du plus récent au plus ancien), puis les clos.
    liste() {
      const { ordres } = lire();
      const tri = (a, b) => (a.statut === b.statut ? b.modifie.localeCompare(a.modifie) : a.statut === 'ouvert' ? -1 : 1);
      return [...ordres].sort(tri);
    },
    creer(corps) {
      noyau.clesAutorisees(corps, ['titre', 'profil'], ['note'], 'ordre local');
      const ordre = {
        id: crypto.randomBytes(8).toString('hex'),
        titre: validerTitre(corps.titre),
        profil: validerProfil(corps.profil, profils()),
        note: validerNote(corps.note),
        statut: 'ouvert',
        cree: iso(),
        modifie: iso(),
      };
      const donnees = lire();
      donnees.ordres.push(ordre);
      if (donnees.ordres.length > ORDRES_MAX) {
        const clos = donnees.ordres.filter((o) => o.statut === 'clos').sort((a, b) => a.modifie.localeCompare(b.modifie));
        if (!clos.length) throw erreur(`${ORDRES_MAX} ordres ouverts au plus : clos-en avant d'en créer`, 409);
        donnees.ordres = donnees.ordres.filter((o) => o.id !== clos[0].id);
      }
      ecrire(donnees);
      return ordre;
    },
    modifier(corps) {
      noyau.clesAutorisees(corps, ['id', 'titre', 'profil'], ['note'], 'ordre local');
      const id = validerId(corps.id);
      const titre = validerTitre(corps.titre);
      const profil = validerProfil(corps.profil, profils());
      const note = validerNote(corps.note);
      const donnees = lire();
      const ordre = donnees.ordres.find((o) => o.id === id);
      if (!ordre) throw erreur('introuvable', 404);
      Object.assign(ordre, { titre, profil, note, modifie: iso() });
      ecrire(donnees);
      return ordre;
    },
    // Clore (ou rouvrir) : l'ordre quitte « Ordres en cours » mais reste dans le fichier.
    changerStatut(corps, statut) {
      noyau.clesExactes(corps, ['id'], 'ordre local');
      const id = validerId(corps.id);
      const donnees = lire();
      const ordre = donnees.ordres.find((o) => o.id === id);
      if (!ordre) throw erreur('introuvable', 404);
      Object.assign(ordre, { statut, modifie: iso() });
      ecrire(donnees);
      return ordre;
    },
  };
}

module.exports = { creerStockage, validerFichier, FICHIER, ORDRES_MAX, NOTE_MAX };
