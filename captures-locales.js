'use strict';
// Images jointes aux consignes d'une carte (Ctrl+V, glisser-déposer ou « Joindre une image » dans « Nouvelle carte ») :
// gardées seulement sur ce poste, dans `captures/` du dossier de données de l'application (hors du dépôt Git). Leur chemin absolu est
// ajouté au prompt de la carte, pour que Claude Code les lise (outil Read) ; rien d'autre ne les voit.
// - Liste fermée de types : PNG, JPEG, WebP, vérifiés sur les premiers octets (le type annoncé par la page ne suffit pas).
// - 5 Mo au plus par image, 200 images au plus dans le dossier ; la taille est jugée avant le décodage.
// - Le nom est tiré par le serveur (`capture-<date>-<aléatoire>.<ext>`), jamais venu de la page ; la suppression et la
//   purge ne touchent que les fichiers qui ont exactement cette forme, dans ce dossier. Le dossier ne doit pas être une
//   jonction (il mènerait ailleurs).
// - Purge au démarrage du cockpit : les images de plus de 7 jours partent (une carte lancée a eu le temps de les lire).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const noyau = require('./noyau');

const DOSSIER = path.join(noyau.DOSSIER_DONNEES, 'captures');
const TAILLE_MAX = 5 * 1024 * 1024;
// Une image de 5 Mo fait au plus 6 990 508 caractères en base64.
const BASE64_MAX = Math.ceil(TAILLE_MAX / 3) * 4;
const CAPTURES_MAX = 200;
const AGE_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const NOM = /^capture-\d{8}-\d{6}-[0-9a-f]{12}\.(png|jpg|webp)$/;
const TYPES = Object.freeze({
  'image/png': { ext: 'png', signature: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', signature: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: 'webp', signature: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
});

function erreur(texte, statut = 400) {
  return new noyau.ErreurLanceur(`image : ${texte}`, statut);
}

function horodatage(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function creerCaptures({ dossier = DOSSIER, maintenant = () => new Date() } = {}) {
  // Le dossier est créé au premier besoin ; une jonction ou un lien symbolique est refusé.
  function preparerDossier() {
    try {
      const st = fs.lstatSync(dossier);
      if (st.isSymbolicLink() || !st.isDirectory()) throw erreur('le dossier des captures n\'est pas un vrai dossier', 500);
    } catch (e) {
      if (e instanceof noyau.ErreurLanceur) throw e;
      if (e.code !== 'ENOENT') throw erreur(`dossier des captures illisible : ${e.message}`, 500);
      fs.mkdirSync(dossier, { recursive: true });
    }
  }

  function fichiers() {
    try {
      return fs.readdirSync(dossier).filter((n) => NOM.test(n));
    } catch {
      return [];
    }
  }

  return {
    dossier,
    // { type, donnees } : donnees est l'image en base64 (sans préfixe data:). Clés exactes.
    ajouter(d) {
      noyau.clesExactes(d, ['type', 'donnees'], 'requête');
      if (typeof d.type !== 'string' || !Object.prototype.hasOwnProperty.call(TYPES, d.type)) throw erreur('PNG, JPEG ou WebP seulement');
      if (typeof d.donnees !== 'string' || !d.donnees) throw erreur('données attendues (base64)');
      if (d.donnees.length > BASE64_MAX) throw erreur(`${TAILLE_MAX / 1024 / 1024} Mo au plus`, 413);
      if (d.donnees.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(d.donnees)) throw erreur('base64 invalide');
      const octets = Buffer.from(d.donnees, 'base64');
      if (!octets.length || octets.length > TAILLE_MAX) throw erreur(`${TAILLE_MAX / 1024 / 1024} Mo au plus`, 413);
      const t = TYPES[d.type];
      if (!t.signature(octets)) throw erreur(`le contenu n'est pas une image ${t.ext.toUpperCase()}`);
      preparerDossier();
      if (fichiers().length >= CAPTURES_MAX) throw erreur(`${CAPTURES_MAX} images au plus sur ce poste : retire des vignettes, ou attends la purge (7 jours)`, 409);
      const nom = `capture-${horodatage(maintenant())}-${crypto.randomBytes(6).toString('hex')}.${t.ext}`;
      const chemin = path.join(dossier, nom);
      // 'wx' : jamais d'écrasement, même si le nom revenait.
      fs.writeFileSync(chemin, octets, { flag: 'wx', mode: 0o600 });
      return { id: nom, chemin, taille: octets.length, type: d.type };
    },
    // { id } : le nom renvoyé par ajouter. Rien d'autre ne peut être effacé.
    supprimer(d) {
      noyau.clesExactes(d, ['id'], 'requête');
      if (typeof d.id !== 'string' || !NOM.test(d.id)) throw erreur('id invalide');
      try {
        fs.unlinkSync(path.join(dossier, d.id));
        return { supprime: true };
      } catch (e) {
        if (e.code === 'ENOENT') return { supprime: false };
        throw erreur(`suppression impossible : ${e.message}`, 500);
      }
    },
    // Chemin absolu d'une image encore présente, à partir de son id (Orchestrateur Claude) : seuls les noms tirés ici, dans
    // ce dossier, et de vrais fichiers.
    chemin(id) {
      if (typeof id !== 'string' || !NOM.test(id)) throw erreur('id invalide');
      preparerDossier();
      const chemin = path.join(dossier, id);
      let st;
      try {
        st = fs.lstatSync(chemin);
      } catch {
        throw erreur(`${id} introuvable (retirée ou purgée)`, 404);
      }
      if (!st.isFile()) throw erreur(`${id} n'est pas un vrai fichier`);
      return chemin;
    },
    // Les images de plus de `ageMs` partent ; le reste du dossier (tout autre nom) n'est jamais touché.
    purger(ageMs = AGE_MAX_MS) {
      let n = 0;
      const limite = maintenant().getTime() - ageMs;
      for (const nom of fichiers()) {
        const chemin = path.join(dossier, nom);
        try {
          const st = fs.lstatSync(chemin);
          if (st.isFile() && st.mtimeMs < limite) { fs.unlinkSync(chemin); n++; }
        } catch { /* déjà partie */ }
      }
      return n;
    },
    nombre: () => fichiers().length,
  };
}

module.exports = { creerCaptures, DOSSIER, TAILLE_MAX, BASE64_MAX, CAPTURES_MAX, AGE_MAX_MS, NOM, TYPES };
