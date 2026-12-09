'use strict';
// Code QR de l'appairage mobile (Paramètres > Accès mobile) : un encodeur écrit ici, sans dépendance ni code tiers.
// - Mode octets, correction d'erreur M (15 %), versions 1 à 10 (213 octets au plus : le lien d'appairage en fait moins
//   de 100). Suit la norme ISO/IEC 18004 : motifs de repérage, d'alignement et de synchronisation, informations de
//   format et de version (BCH), Reed-Solomon sur GF(256) (polynôme 0x11D), entrelacement des blocs, huit masques et
//   choix du masque par les quatre pénalités.
// - Rendu en SVG (un seul chemin, zone calme de 4 modules), montré par la page dans un <img> en data: (la CSP du cockpit
//   permet img-src data:). Le lien est aussi affiché en texte : le code QR n'est qu'un raccourci.

const OCTETS_MAX = 213;
// Version -> [codes de correction par bloc, [blocs du groupe 1, octets de données par bloc], [groupe 2…]] (niveau M).
const BLOCS_M = [
  null,
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
];
const ALIGNEMENTS = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
// Bits du niveau de correction dans l'information de format : L = 01, M = 00, Q = 11, H = 10.
const NIVEAU_M = 0;

// Multiplication dans GF(256), polynôme 0x11D.
function multiplier(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

// Polynôme générateur de degré `degre` (coefficients sans le terme dominant).
function diviseur(degre) {
  const r = new Array(degre).fill(0);
  r[degre - 1] = 1;
  let racine = 1;
  for (let i = 0; i < degre; i++) {
    for (let j = 0; j < r.length; j++) {
      r[j] = multiplier(r[j], racine);
      if (j + 1 < r.length) r[j] ^= r[j + 1];
    }
    racine = multiplier(racine, 0x02);
  }
  return r;
}

// Codes de correction Reed-Solomon d'un bloc de données.
function correction(donnees, degre) {
  const div = diviseur(degre);
  const r = new Array(degre).fill(0);
  for (const octet of donnees) {
    const facteur = octet ^ r.shift();
    r.push(0);
    for (let i = 0; i < div.length; i++) r[i] ^= multiplier(div[i], facteur);
  }
  return r;
}

const octetsDonnees = (v) => BLOCS_M[v].slice(1).reduce((t, [n, k]) => t + n * k, 0);
const bitsCompte = (v) => (v <= 9 ? 8 : 16);

function choisirVersion(n) {
  for (let v = 1; v <= 10; v++) {
    if (4 + bitsCompte(v) + 8 * n <= 8 * octetsDonnees(v)) return v;
  }
  return 0;
}

// Les octets de données (mode, compte, octets, terminateur, bourrage), puis découpés en blocs, corrigés et entrelacés.
function codewords(octets, v) {
  const bits = [];
  const ajouter = (valeur, n) => { for (let i = n - 1; i >= 0; i--) bits.push((valeur >>> i) & 1); };
  ajouter(0b0100, 4);
  ajouter(octets.length, bitsCompte(v));
  for (const o of octets) ajouter(o, 8);
  const capacite = 8 * octetsDonnees(v);
  ajouter(0, Math.min(4, capacite - bits.length));
  ajouter(0, (8 - (bits.length % 8)) % 8);
  const donnees = [];
  for (let i = 0; i < bits.length; i += 8) donnees.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let p = 0; donnees.length < capacite / 8; p++) donnees.push(p % 2 ? 0x11 : 0xec);

  const [degre, ...groupes] = BLOCS_M[v];
  const blocs = [];
  let pos = 0;
  for (const [n, k] of groupes) {
    for (let b = 0; b < n; b++) {
      const d = donnees.slice(pos, pos + k);
      pos += k;
      blocs.push({ d, c: correction(d, degre) });
    }
  }
  const sortie = [];
  const plusLong = Math.max(...blocs.map((b) => b.d.length));
  for (let i = 0; i < plusLong; i++) for (const b of blocs) if (i < b.d.length) sortie.push(b.d[i]);
  for (let i = 0; i < degre; i++) for (const b of blocs) sortie.push(b.c[i]);
  return sortie;
}

const MASQUES = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

// La matrice d'un message, masque choisi par les pénalités. `modules[y][x]` vaut true pour un module sombre.
function construire(octets, v, masqueImpose = null) {
  const taille = v * 4 + 17;
  const modules = Array.from({ length: taille }, () => new Array(taille).fill(false));
  const fonction = Array.from({ length: taille }, () => new Array(taille).fill(false));
  const poser = (x, y, sombre) => { modules[y][x] = sombre; fonction[y][x] = true; };

  // Synchronisation, repérage (avec séparateurs), alignement.
  for (let i = 0; i < taille; i++) { poser(6, i, i % 2 === 0); poser(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [taille - 4, 3], [3, taille - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= taille || y >= taille) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        poser(x, y, d !== 2 && d !== 4);
      }
    }
  }
  const pos = ALIGNEMENTS[v];
  const dernier = pos.length - 1;
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === dernier) || (i === dernier && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) poser(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }

  function format(masque) {
    const donnee = (NIVEAU_M << 3) | masque;
    let reste = donnee;
    for (let i = 0; i < 10; i++) reste = (reste << 1) ^ ((reste >>> 9) * 0x537);
    const bits = ((donnee << 10) | reste) ^ 0x5412;
    const bit = (i) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) poser(8, i, bit(i));
    poser(8, 7, bit(6));
    poser(8, 8, bit(7));
    poser(7, 8, bit(8));
    for (let i = 9; i < 15; i++) poser(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) poser(taille - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) poser(8, taille - 15 + i, bit(i));
    poser(8, taille - 8, true);
  }
  format(0);
  if (v >= 7) {
    let reste = v;
    for (let i = 0; i < 12; i++) reste = (reste << 1) ^ ((reste >>> 11) * 0x1f25);
    const bits = (v << 12) | reste;
    for (let i = 0; i < 18; i++) {
      const b = ((bits >>> i) & 1) === 1;
      const a = taille - 11 + (i % 3);
      const c = Math.floor(i / 3);
      poser(a, c, b);
      poser(c, a, b);
    }
  }

  // Données en zigzag, par paires de colonnes, de droite à gauche (la colonne 6 est sautée).
  const donnees = codewords(octets, v);
  let i = 0;
  for (let droite = taille - 1; droite >= 1; droite -= 2) {
    if (droite === 6) droite = 5;
    for (let vert = 0; vert < taille; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = droite - j;
        const montant = ((droite + 1) & 2) === 0;
        const y = montant ? taille - 1 - vert : vert;
        if (!fonction[y][x] && i < donnees.length * 8) {
          modules[y][x] = ((donnees[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
          i++;
        }
      }
    }
  }

  const appliquer = (m) => {
    for (let y = 0; y < taille; y++) for (let x = 0; x < taille; x++) if (!fonction[y][x] && MASQUES[m](x, y)) modules[y][x] = !modules[y][x];
  };
  let meilleur = masqueImpose;
  if (meilleur === null) {
    let min = Infinity;
    for (let m = 0; m < 8; m++) {
      appliquer(m);
      format(m);
      const p = penalite(modules);
      if (p < min) { min = p; meilleur = m; }
      appliquer(m);
    }
  }
  appliquer(meilleur);
  format(meilleur);
  return { modules, taille, version: v, masque: meilleur };
}

// Les quatre pénalités de la norme : suites de 5 modules ou plus, carrés 2x2, motif de repérage, équilibre sombre/clair.
function penalite(modules) {
  const n = modules.length;
  let p = 0;
  const ligne = (y) => modules[y];
  const colonne = (x) => modules.map((r) => r[x]);
  const MOTIF_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0].map(Boolean);
  const MOTIF_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1].map(Boolean);
  const suite = (t) => {
    let s = 0;
    let lg = 1;
    for (let i = 1; i <= t.length; i++) {
      if (i < t.length && t[i] === t[i - 1]) { lg++; continue; }
      if (lg >= 5) s += 3 + (lg - 5);
      lg = 1;
    }
    for (let i = 0; i + 11 <= t.length; i++) {
      if (MOTIF_A.every((b, k) => t[i + k] === b) || MOTIF_B.every((b, k) => t[i + k] === b)) s += 40;
    }
    return s;
  };
  for (let i = 0; i < n; i++) p += suite(ligne(i)) + suite(colonne(i));
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const c = modules[y][x];
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) p += 3;
    }
  }
  const sombres = modules.reduce((t, r) => t + r.filter(Boolean).length, 0);
  p += 10 * Math.floor(Math.abs((sombres * 100) / (n * n) - 50) / 5);
  return p;
}

// La matrice d'un texte (UTF-8). Lève une erreur au-delà de la version 10.
function matrice(texte, { masque = null } = {}) {
  const octets = [...Buffer.from(String(texte), 'utf8')];
  if (octets.length > OCTETS_MAX) throw new Error(`code QR : ${OCTETS_MAX} octets au plus`);
  const v = choisirVersion(octets.length);
  if (!v) throw new Error(`code QR : ${OCTETS_MAX} octets au plus`);
  return construire(octets, v, masque);
}

// Le SVG d'un texte : un chemin sombre sur fond blanc, zone calme de 4 modules.
function svg(texte) {
  const { modules, taille } = matrice(texte);
  const bord = 4;
  const cote = taille + 2 * bord;
  let d = '';
  for (let y = 0; y < taille; y++) for (let x = 0; x < taille; x++) if (modules[y][x]) d += `M${x + bord} ${y + bord}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${cote} ${cote}" shape-rendering="crispEdges"><rect width="${cote}" height="${cote}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

module.exports = { matrice, svg, correction, OCTETS_MAX };
