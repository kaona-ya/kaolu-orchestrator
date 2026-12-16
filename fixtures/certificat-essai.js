'use strict';
// Certificat d'essai pour l'accès mobile (HTTPS) : auto-signé, ECDSA P-256, fabriqué en mémoire à chaque lancement des
// tests (aucune clé dans le dépôt, rien sur le disque), pour un nom *.ts.net d'exemple. Les tests le présentent comme
// le ferait `tailscale cert`, et le client d'essai le reçoit comme seule autorité (`ca`) : la poignée de main TLS, le
// nom (SNI) et l'échéance sont donc vraiment vérifiés.

const crypto = require('crypto');

// DER : longueur, élément, séquence, ensemble, OID, entier, texte, date.
function longueur(n) {
  if (n < 128) return Buffer.from([n]);
  const octets = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) octets.unshift(x & 255);
  return Buffer.from([0x80 | octets.length, ...octets]);
}
const element = (balise, ...parties) => {
  const contenu = Buffer.concat(parties);
  return Buffer.concat([Buffer.from([balise]), longueur(contenu.length), contenu]);
};
const sequence = (...p) => element(0x30, ...p);
const ensemble = (...p) => element(0x31, ...p);
function oid(texte) {
  const n = texte.split('.').map(Number);
  const octets = [40 * n[0] + n[1]];
  for (const v of n.slice(2)) {
    const b = [v & 127];
    for (let x = v >> 7; x > 0; x >>= 7) b.unshift((x & 127) | 128);
    octets.push(...b);
  }
  return element(0x06, Buffer.from(octets));
}
const entier = (octets) => element(0x02, octets[0] & 0x80 ? Buffer.concat([Buffer.from([0]), octets]) : octets);
const utf8 = (s) => element(0x0c, Buffer.from(s, 'utf8'));
// UTCTime AAMMJJHHMMSSZ
const date = (d) => element(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`, 'ascii'));
const pem = (type, der) => `-----BEGIN ${type}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${type}-----\n`;

// { cert, key } en PEM, comme `tailscale cert`. `debut` et `fin` : la validité (par défaut, d'hier à dans 90 jours).
function certificatEssai(nom, { debut = new Date(Date.now() - 24 * 3600 * 1000), fin = new Date(Date.now() + 90 * 24 * 3600 * 1000) } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithme = sequence(oid('1.2.840.10045.4.3.2'));
  const sujet = sequence(ensemble(sequence(oid('2.5.4.3'), utf8(nom))));
  const serie = crypto.randomBytes(12);
  // Premier octet entre 0x40 et 0x7f : entier DER positif et sans octet nul en tête (encodage minimal exigé).
  serie[0] = (serie[0] & 0x3f) | 0x40;
  const extensions = element(0xa3, sequence(
    // Noms : le nom DNS seul.
    sequence(oid('2.5.29.17'), element(0x04, sequence(element(0x82, Buffer.from(nom, 'ascii'))))),
    // Autorité : ce certificat se signe lui-même.
    sequence(oid('2.5.29.19'), element(0x01, Buffer.from([0xff])), element(0x04, sequence(element(0x01, Buffer.from([0xff]))))),
  ));
  const aSigner = sequence(
    element(0xa0, entier(Buffer.from([2]))),
    entier(serie),
    algorithme,
    sujet,
    sequence(date(debut), date(fin)),
    sujet,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = crypto.sign('sha256', aSigner, privateKey);
  const der = sequence(aSigner, algorithme, element(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return { cert: pem('CERTIFICATE', der), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

// Le nom MagicDNS d'exemple des tests (jamais un vrai tailnet), et un certificat fabriqué une fois par processus.
const NOM_ESSAI = 'poste.exemple-tailnet.ts.net';
let certificatCommun = null;
const certificatDuNom = () => (certificatCommun = certificatCommun || certificatEssai(NOM_ESSAI));

// Une requête HTTPS vers l'accès mobile d'essai : connexion à `hote` (127.0.0.1), nom TLS `nomTls`, ce certificat comme
// seule autorité. Renvoie { statut, entetes, texte, json }.
function requeteHttps(port, { methode = 'GET', chemin = '/', entetes = {}, corps, hote = '127.0.0.1', nomTls = NOM_ESSAI, ca = certificatDuNom().cert, verifier = true } = {}) {
  const https = require('https');
  return new Promise((ok, ko) => {
    const headers = Object.fromEntries(Object.entries(entetes).filter(([, v]) => v !== undefined));
    const req = https.request({ host: hote, port, method: methode, path: chemin, headers, agent: false, servername: nomTls, ca, rejectUnauthorized: verifier }, (res) => {
      let texte = '';
      res.setEncoding('utf8');
      res.on('data', (m) => { texte += m; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(texte); } catch { json = null; }
        ok({ statut: res.statusCode, entetes: res.headers, texte, json });
      });
    });
    req.on('error', ko);
    if (corps !== undefined) req.write(typeof corps === 'string' ? corps : JSON.stringify(corps));
    req.end();
  });
}

module.exports = { certificatEssai, certificatDuNom, requeteHttps, NOM_ESSAI };
