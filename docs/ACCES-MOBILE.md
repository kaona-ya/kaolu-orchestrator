# Accès mobile distant (Tailscale) : conception et points d'audit

Branche `feat/mobile-tailscale`. Pas fusionnée : à contre-auditer avant toute fusion sur `main`.

## En bref

L'accès mobile permet de suivre le cockpit depuis un téléphone de son propre réseau Tailscale. On y voit les sessions et
leurs dernières lignes (secrets masqués), on peut répondre à un terminal, fermer une session, et importer puis lancer un
lot JSON.

- **Éteint par défaut.** `config.json` contient `"mobile": { "actif": false, "port": 47821 }`. Tant que l'accès n'est
  pas allumé dans Paramètres, le second serveur n'existe pas et le cockpit n'écoute que sur `127.0.0.1`, comme avant.
- **Tailscale seulement.** Une fois allumé, un **second** serveur HTTP (`acces-mobile.js`) écoute sur l'adresse IPv4
  Tailscale du poste (100.64.0.0/10), et sur elle seule. Il n'écoute jamais sur `0.0.0.0`, ni sur l'adresse du réseau
  local, ni sur `127.0.0.1`. Sans adresse Tailscale, il refuse de démarrer.
- **Cockpit inchangé.** Le serveur du cockpit (`serveur.js`, `traiter`) ne bouge pas : mêmes contrôles, même
  `adresseLocale`, même WebSocket. Le seul ajout côté cockpit, ce sont trois routes POST de Paramètres (voir plus bas),
  qui passent les mêmes contrôles que toutes les autres.

## Démarrage et écoute (`acces-mobile.js`)

1. `detecterTailscale(os.networkInterfaces())` cherche les adresses IPv4, non internes, dans 100.64.0.0/10.
   - Une interface dont le nom contient « tailscale » passe d'abord (Windows « Tailscale », Linux « tailscale0 »).
   - Sinon (macOS : `utunN`), une seule candidate est acceptée.
   - S'il y a plusieurs candidates sans interface Tailscale nommée, c'est un refus : un autre VPN ou l'opérateur
     peuvent eux aussi utiliser cette plage CGNAT.
2. Le serveur appelle `listen({ host: <adresse détectée>, port, exclusive: true })`, puis vérifie que
   `server.address().address` est bien cette adresse. Un garde-fou refuse toute adresse hors 100.64.0.0/10.
3. Toutes les 15 secondes, `verifier()` relit les interfaces.
   - Si l'adresse a disparu ou changé, l'écoute est fermée et tous les appareils sont révoqués.
   - Si elle revient alors que l'accès est toujours allumé dans `config.json`, l'écoute redémarre. Les appareils
     devront être appairés à nouveau.
4. L'interrupteur `POST /api/mobile/activer { actif: true }` démarre d'abord l'écoute. Il n'écrit `actif: true` qu'une
   fois l'écoute démarrée : sans adresse Tailscale, il répond 409 et rien n'est enregistré.
   Pour éteindre, l'ordre est inverse : l'écoute est fermée et les appareils révoqués **d'abord**, puis `config.json`
   est écrit. Si le fichier est hors règle, l'écriture est refusée (409) mais l'écoute est déjà fermée. Un fichier hors
   règle se lit comme le défaut, c'est-à-dire éteint.
5. Quitter le cockpit, sous toutes ses formes, ferme aussi l'écoute mobile (`mobile.fermer()` dans `arreter`).
6. Un arrêt pendant un démarrage l'emporte. Chaque arrêt change de génération ; un démarrage lancé avant cet arrêt
   referme son écoute au lieu de l'ouvrir.

Les options `interfaces`, `hoteEcoute`, `portEcoute`, `pairAutorise` et `horloge` ne servent qu'aux tests. Elles sont
passées par `demarrer({ accesMobile })` et ne viennent jamais d'une requête, de `config.json` ni de l'environnement.
`hoteEcoute` (l'adresse d'essai) n'accepte que `127.0.0.1` : toute autre valeur, `0.0.0.0` compris, lève une erreur.

## Contrôles de chaque requête (serveur mobile)

Les contrôles s'appliquent dans cet ordre, avant toute lecture du corps.

| Contrôle | Refus |
| --- | --- |
| `socket.localAddress` = l'adresse Tailscale écoutée | 403 |
| `socket.remoteAddress` dans 100.64.0.0/10 (forme `::ffff:` acceptée) | 403 |
| Appelant bloqué par le limiteur | 429 + `Retry-After: 900` |
| `Host` exact `<ip>:<port>` (contre le DNS rebinding) | 403 |

Ensuite :

- Seule la page est servie sans appareil appairé : `GET /`, `/mobile.js`, `/mobile.css`, `/icone.png`, sans paramètre.
  Elle ne contient aucune donnée.
- `POST /m/api/appairer` est la seule route d'API sans appareil. Elle exige l'en-tête `X-Kaona-Mobile: 1`, l'`Origin`
  exact (sinon 403) et du JSON (sinon 415). Un code faux renvoie 401 et compte comme un échec.
- Tout le reste exige un appareil appairé (cookie) **et** l'en-tête `X-Kaona-Mobile: 1`, sinon 401.
  - Cela vaut aussi pour les routes du cockpit, qui n'existent pas ici : `/api/*`, `/sante`, `/reprise`,
    `/?ouverture=`, `/ws/terminaux`, `/app.js`…
  - Un cookie présenté mais inconnu ou périmé compte comme un échec, et la réponse l'efface (`Max-Age=0`).
- Pour un appareil appairé, chaque POST exige l'`Origin` exact (sinon 403), du JSON (sinon 415) et des clés exactes
  (sinon 400). Une route inconnue répond 404.
- Il n'y a aucun WebSocket : une poignée de main reçoit 401 sans appareil, 403 avec.

`X-Kaona-Mobile` remplace `Sec-Fetch-Site`. Les navigateurs n'envoient pas les en-têtes `Sec-Fetch-*` à une origine
http qui n'est pas `localhost`. Or une page d'une autre origine ne peut poser cet en-tête qu'après une requête CORS
préalable, à laquelle ce serveur ne répond jamais (pas d'en-tête `Access-Control-*`, `OPTIONS` répond 401).

## Appairage, jetons, révocation

- **Code d'appairage.** Il est émis seulement depuis Paramètres, c'est-à-dire par `127.0.0.1` avec le jeton du bureau
  (`POST /api/mobile/appairer`). Un seul code est en cours à la fois ; il vaut 2 minutes et ne sert qu'une fois. Il a
  deux formes, et l'une ou l'autre le consomme :
  - un lien `http://<ip>:<port>/#a=<43 caractères base64url>` (256 bits), dans le code QR. Le secret est dans le
    fragment : le navigateur ne l'envoie jamais, ne le met pas dans `Referer`, et la page le retire de la barre
    d'adresse avant tout appel ;
  - un code court `XXXX-XXXX` (alphabet Crockford, 40 bits) à taper. Le serveur accepte la casse, les espaces, le
    tiret, et lit I/L comme 1, O comme 0, U comme V.
- **Échange.** Il se fait par `POST` seulement, jamais sur un GET : un aperçu de lien ou un préchargement ne peuvent
  donc pas consommer le code. La comparaison est en temps constant (`noyau.egaliteConstante`). Après 5 essais faux,
  le code en cours est annulé.
- **Jeton d'appareil.** C'est un nombre aléatoire de 256 bits (`crypto.randomBytes(32)`), envoyé une seule fois dans
  `Set-Cookie: kaona_mobile_<port>=…; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`. Le serveur ne garde que son
  empreinte SHA-256, en mémoire. Le jeton n'apparaît jamais dans `config.json`, le journal, `etat()` ni la page.
- **Limites.** Il y a 4 appareils au plus, chacun valable 24 heures. Un redémarrage du cockpit révoque tout.
- **Révocation.**
  - « Révoquer tous les appareils » (`POST /api/mobile/revoquer`) vide la liste, annule le code en cours et coupe les
    connexions ouvertes (`closeAllConnections`).
  - « Déconnecter », sur le téléphone, ne retire que cet appareil.
  - Éteindre l'accès révoque tout et ferme l'écoute.
- **Cloisonnement.** Le serveur mobile n'accepte ni `X-Lanceur-Jeton` ni le cookie du bureau. Le cockpit n'accepte pas
  le cookie mobile, qui porte un autre nom et dont la valeur n'est connue de personne d'autre. Les tests vérifient les
  deux sens.

## Limiteur d'échecs

| Seuil | Effet |
| --- | --- |
| 5 échecs d'un même appelant en 10 minutes | Cet appelant reçoit 429 sur tout pendant 15 minutes |
| 20 échecs en 10 minutes, tous appelants confondus | Appairage fermé 15 minutes pour tous, code en cours annulé |

Les appelants suivis tiennent dans une `Map` bornée à 256 entrées ; au-delà, les plus anciens partent.

Comptent comme des échecs : un code d'appairage faux, et un cookie présenté mais inconnu ou périmé. Une requête sans
cookie ne compte pas, car elle ne peut rien deviner ; elle reçoit seulement 401.

## Routes du téléphone (liste fermée)

| Route | Corps / paramètres | Effet |
| --- | --- | --- |
| `GET /m/api/sessions` | aucun paramètre | Vue réduite des sessions (`vueSession`) |
| `GET /m/api/lignes?id=<16 hex>&n=<5..120>` | `id` une fois, `n` facultatif | Dernières lignes du terminal, nettoyées et masquées |
| `POST /m/api/repondre` | `{ id, texte, entree? }` | `terminaux.repondre` (comme la réponse rapide du bureau) |
| `POST /m/api/fermer` | `{ id }` | `terminaux.arreterEtRetirer` (comme « FERMER ») |
| `POST /m/api/extraire` | `{ texte }` | `noyau.extraireLot` : le lot validé, rien n'est lancé |
| `POST /m/api/lancer` | `{ profil, prompt, compte?, modele?, effort?, worktree?, titre? }` | `preparerDonnees` puis `lancer(…, 'cockpit')` : terminal intégré seulement |
| `POST /m/api/deconnecter` | `{}` | Retire cet appareil |

Rien d'autre du cockpit n'est joignable depuis le téléphone : Paramètres, `config.json`, mises à jour, Quitter,
consoles externes, Orchestrateur Claude, Gemini, WebSocket des terminaux (sortie brute et frappes clavier), ordres
perso, images.

Routes ajoutées au cockpit (`127.0.0.1`, jeton du bureau, `Host`, `Origin`, JSON, clés exactes, comme les autres) :

- `GET /api/mobile`
- `POST /api/mobile/activer { actif }`
- `POST /api/mobile/appairer {}`
- `POST /api/mobile/revoquer {}`

## Ce qui part vers le téléphone

- **Vue des sessions en liste fermée** (`vueSession`) : id, titre, profil, statut, étape, action, attente (type, texte,
  options), fond, bilan, résumé, PR, dépôt (branche, PR, CI), modèle, effort, orchestrateur, début, fin, code.
  - Jamais : dossier, pid, compte, tâche, id de session Claude, nom de worktree, taille du terminal.
- **Textes masqués côté serveur.** Chaque texte lu dans la sortie d'un terminal passe par `masquerSecrets` avant de
  partir. Ce filtre a les mêmes motifs que la page (`terminaux-vue.js`) et que le bilan pour Gemini
  (`bilan-session.js`) : jetons, clés, mots de passe, lignes de `.env`, `Bearer`, blocs de clé privée, identifiants
  dans une adresse, adresses IP privées. Un test vérifie que les deux implémentations donnent le même résultat.
- **Dernières lignes.**
  1. Le serveur prend la fin du tampon (96 Ko).
  2. `suivi.nettoyer` retire les séquences d'échappement, ce qui recolle un secret coupé par un code de couleur.
  3. Les lignes vides, le bruit des redessins et les répétitions de suite sont retirés. Le bruit, ce sont les images du
     spinner, les compteurs (« thinking », « ↓ 985 tokens »), le pied de page, l'invite vide et les astuces. Restent
     les messages (●), les résultats d'outils (⎿), les options de menu et les fins de tour. Un test le vérifie sur les
     deux vraies sorties de Claude Code capturées (`fixtures/claude-2.1-*.json`). Une ligne de moins de deux lettres
     (un nombre seul, par exemple) est retirée, sauf une option de menu ou un résultat d'outil.
  4. Le serveur masque tout le texte lu, **puis** garde les `n` dernières lignes. Ainsi, un bloc de clé privée dont la
     ligne `BEGIN` est au-dessus de la coupe reste masqué jusqu'à sa dernière ligne, même courte. Une ligne `END … PRIVATE
     KEY` sans son `BEGIN` (perdu au-delà des 96 Ko lus) masque tout ce qui la précède. Les deux cas sont testés.

  Le rendu reste une lecture du flux, pas un écran émulé : un redessin partiel peut laisser une ligne tronquée. Pour
  tout voir, il faut le terminal du bureau. Le filtre du pied de page ne retient que les formes complètes de Claude
  Code (« · /advisor » en fin de ligne, « ? for shortcuts »…). Un message qui cite `src/advisor.js` reste donc, mais
  un message qui reproduirait exactement un pied de page serait retiré.

## Modèle de menace

| Attaquant | Défense |
| --- | --- |
| Appareil du réseau local (Wi-Fi, LAN) | Rien n'écoute sur l'adresse LAN : la connexion est refusée par le système. Testé sur ce poste avec la vraie adresse Tailscale. |
| Autre appareil du tailnet, non appairé | 401 partout sauf la page vide ; appairage par code à usage unique de 2 minutes, affiché seulement sur le poste ; limiteur. |
| Page web malveillante ouverte sur le téléphone (CSRF, DNS rebinding) | `Host` exact, `SameSite=Strict`, en-tête `X-Kaona-Mobile` (exige CORS, jamais accordé), `Origin` exact sur les POST, CSP stricte, `X-Frame-Options: DENY`. |
| Vol du téléphone | « Révoquer tous les appareils », expiration après 24 heures, redémarrage du cockpit. |
| Regard par-dessus l'épaule sur le code | 2 minutes, une seule fois, et l'appareil qui l'utilise apparaît dans Paramètres. |
| Programme local sur le poste | Inchangé : il pouvait déjà joindre `127.0.0.1`. Il doit lui aussi s'appairer. |

## Limites connues et points à auditer

1. **HTTP en clair dans le tunnel.** Le chiffrement est assuré par WireGuard (Tailscale) ; il n'y a pas de TLS
   applicatif. Le cookie n'a donc pas l'attribut `Secure`, que les navigateurs refusent sur `http://` hors `localhost`.
   Une suite possible : HTTPS par `tailscale cert` ou `tailscale serve`.
2. **Portée dans le tailnet.** Tout appareil du tailnet, y compris un nœud partagé, peut joindre le port et recevoir la
   page vide. Il est recommandé de restreindre ce port au téléphone par une ACL Tailscale.
3. **Plage CGNAT et nom d'interface.** La détection reste heuristique ; un poste avec deux VPN CGNAT sans interface
   nommée Tailscale est refusé.
   - **Modèle d'hôte faible (macOS, Linux).** Ces systèmes peuvent accepter, sur une autre interface, un paquet
     adressé à l'adresse 100.x. Un appareil du réseau local qui route 100.x vers ce poste peut donc atteindre le port.
     Plusieurs barrières s'y opposent :
     - le contrôle de `remoteAddress` (100.64.0.0/10), qui refuse une source LAN ;
     - avec une source 100.x usurpée, les réponses partent dans le tunnel, si bien que la poignée de main TCP échoue ;
     - sous Linux, Tailscale ajoute en principe une règle de pare-feu (`ts-input`) contre ce cas.

     Windows utilise le modèle d'hôte fort. **À évaluer par l'auditeur**, surtout pour le Mac. Il n'a pas été testé
     ici, faute de Mac.
   - **Noms MagicDNS refusés.** Le `Host` doit être exactement `<ip>:<port>`. Ouvrir
     `http://<nom-du-poste>:47821/` donne 403 ; il faut l'adresse affichée (ou le code QR).
4. **Lancement depuis le téléphone.** C'est la capacité la plus sensible : un appareil appairé peut démarrer une
   session Claude Code, sur un dépôt de la liste fermée, avec un prompt libre.
   - Ce lancement passe par le même chemin que le bouton du bureau (`preparerDonnees`, listes fermées, anti-doublon,
     collisions, tâche à usage unique, relais), en terminal intégré seulement, et un appui par carte.
   - L'auditeur peut demander une option séparée pour l'éteindre.
5. **Réponse au terminal.** Une réponse envoyée du téléphone est tapée dans une session et peut donc accepter une
   demande de permission de Claude Code. Le pouvoir est le même que la réponse rapide du bureau.
6. **Masquage heuristique.** Des faux négatifs restent possibles, comme pour les copies vers Gemini.
7. **État en mémoire.** Le limiteur et les appareils disparaissent au redémarrage du cockpit, ce qui est voulu.
8. **Pare-feu Windows.** Au premier démarrage, Windows peut demander d'autoriser Node.js. N'autoriser que les réseaux
   privés. Sur le poste de développement, `Get-NetConnectionProfile` classe l'interface Tailscale en « Private » ; ce
   classement dépend du poste, il faut le vérifier. Le cockpit n'ajoute aucune règle lui-même.
9. **Code QR.** L'encodeur `qr.js` est écrit ici, sans dépendance.
   - Il a été vérifié par OpenCV sur 99 échantillons (versions 1 à 10, chacune avec les 8 masques, plus le masque
     choisi automatiquement).
   - Le détecteur Aruco d'OpenCV décode les 99. Le détecteur classique en manque un seul (version 5, masque 6), que
     Aruco décode.
   - Sur la capture du bureau, seul Aruco a lu le code QR affiché, et il donne exactement le lien attendu.
   - L'exemple Reed-Solomon de la norme fait partie des tests.

## Tests (`npm test` : `test-mobile.js`, plus un test dans `test.js` et un dans `test-bureau.js`)

| Exigence | Tests |
| --- | --- |
| 1. `127.0.0.1` par défaut | `cockpit : par défaut, 127.0.0.1 seulement, aucun serveur mobile…` ; `config.json : mobile en clés exactes…` ; `test.js` (clés de `config.json`, `mobile` éteint) |
| 2. Tailscale seulement | `100.64.0.0/10 seulement…` ; `détection de Tailscale…` ; `sans adresse Tailscale, refus de démarrer…` ; `appelant hors 100.64.0.0/10…` ; `arrêt… l'adresse Tailscale qui disparaît` ; `adresse d'essai 127.0.0.1 seulement… un arrêt pendant le démarrage l'emporte` ; `vraie adresse Tailscale de ce poste` (sauté sans Tailscale) |
| 3. Authentification | `sans appareil appairé, tout est refusé en 401…` (dont l'absence de CORS) ; `appairage par lien…` ; `appairage par code court…` ; `rate-limit…` ; `révocation…` ; `cockpit : allumé, appairé, cloisonné…` ; `cockpit : éteindre ferme l'écoute même quand config.json est hors règle` |
| 4. Interface | `vue d'une session en liste fermée…` ; `dernières lignes…` ; `dernières lignes d'une vraie sortie de Claude Code (fixtures)…` ; `masquerSecrets du serveur identique…` ; `un appareil appairé suit les sessions…` ; `test.js` : `Accès mobile : lancer, suivre, lire, répondre et fermer un vrai terminal intégré depuis le téléphone, sans orphelin` (faux relais dans un vrai pseudo-terminal) |
| Bureau Electron | `test-bureau.js`, essai réel : le code QR (SVG en `data:`) s'affiche dans la fenêtre Electron (`naturalWidth > 0`) |
| QR | `code QR (Reed-Solomon de référence…)` |

## Vérification visuelle (390 x 844, Chrome headless)

Elle a été faite le 9 décembre 2026, de bout en bout sur la vraie adresse Tailscale du poste, avec des sessions
simulées, sur l'état du commit `8c46217`.

Les commits suivants ne touchent ni `mobile.html`, ni `mobile.js`, ni `mobile.css`. Ils changent :
- le message de Paramètres après l'appairage ;
- le filtre des dernières lignes, couvert par les tests sur les sorties réelles ;
- l'ordre d'arrêt.

1. Page d'appairage.
2. Ouverture du lien du code QR : appairé, le fragment est retiré de l'adresse, `document.cookie` est vide (cookie
   HttpOnly).
3. Trois sessions : menu à choix, en cours, terminée. Aucun débordement horizontal (`scrollWidth` = 390).
4. Dernières lignes : la ligne `SMTP_PASSWORD` est masquée.
5. Import d'un lot de deux cartes.
6. Vue bureau (1280 x 860) :
   - l'Accueil est inchangé ;
   - dans Paramètres > Accès mobile, une fois allumé : adresse affichée, code QR, code court, lien et compte à rebours ;
   - éteint : l'état redevient « éteint ».
   - Le code QR affiché a été décodé par OpenCV (détecteur Aruco) : il donne exactement le lien affiché.
7. Aucune erreur de console ni de CSP, à part le 401 attendu de la page non appairée.

Captures : `docs/screenshots/mobile-sessions.png` et `docs/screenshots/mobile-import.png` (sans adresse réelle).
