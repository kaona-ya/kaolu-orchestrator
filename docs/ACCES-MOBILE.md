# Accès mobile distant (Tailscale) : conception et points d'audit

Branche `feat/mobile-tailscale`. Pas fusionnée : à contre-auditer avant toute fusion sur `main`.

## En bref

L'accès mobile permet de suivre le cockpit depuis un téléphone de son propre réseau Tailscale. On y voit les sessions et
leurs dernières lignes (secrets masqués). **Par défaut, le téléphone ne fait que lire.** Deux droits à part, accordés
dans Paramètres sur le poste, lui permettent de répondre à un menu (et de fermer une session), ou d'importer puis lancer
un lot JSON.

- **Éteint par défaut.** `config.json` contient `"mobile": { "actif": false, "port": 47821, "repondre": false,
  "lancer": false }`. Tant que l'accès n'est pas allumé dans Paramètres, le second serveur n'existe pas et le cockpit
  n'écoute que sur `127.0.0.1`, comme avant.
- **HTTPS et Tailscale seulement.** Une fois allumé, un **second** serveur, HTTPS (`acces-mobile.js`), écoute sur
  l'adresse IPv4 Tailscale du poste, et sur elle seule, avec le certificat que `tailscale cert` délivre pour le nom
  MagicDNS du poste (`<poste>.<tailnet>.ts.net`). Il n'écoute jamais sur `0.0.0.0`, ni sur l'adresse du réseau local,
  ni sur `127.0.0.1`, et jamais en HTTP clair. Sans adresse Tailscale confirmée ou sans certificat, il refuse de
  démarrer et Paramètres dit quoi faire.
- **Cockpit inchangé.** Le serveur du cockpit (`serveur.js`, `traiter`) ne bouge pas : mêmes contrôles, même
  `adresseLocale`, même WebSocket. Le seul ajout côté cockpit, ce sont quatre routes POST de Paramètres (voir plus bas),
  qui passent les mêmes contrôles que toutes les autres.

## Démarrage et écoute (`acces-mobile.js`)

1. **Interface (audit P1-2).** `detecterTailscale(os.networkInterfaces(), { plateforme, ipsConfirmees })` ne regarde que
   l'interface de Tailscale, par son nom exact :
   - Windows : `Tailscale` ; Linux : `tailscale0` ;
   - macOS : `utunN`, et seulement si Tailscale confirme l'adresse (les autres VPN utilisent aussi `utunN`).

   Seules les adresses IPv4 non internes de 100.64.0.0/10 comptent. Il n'y a plus de repli sur « une seule adresse
   CGNAT » : un modem d'opérateur (`Cellular`), Cloudflare WARP (`CloudflareWARP`) ou NetBird (`wt0`) en 100.x sont
   refusés, tout comme un nom qui contient seulement « tailscale ». Plusieurs candidates : refus.
2. **Confirmation par Tailscale.** `tailscale status --json` (binaire à un chemin fixe et absolu, `execFile` sans shell,
   délai de 10 secondes) doit répondre `BackendState: Running`, lister l'adresse de l'interface dans
   `Self.TailscaleIPs` et donner un nom MagicDNS `*.ts.net` (`Self.DNSName`). Sinon : 409.
3. **Certificat (audit P1-1).** `tailscale cert --cert-file - --key-file - <nom>` délivre le certificat et sa clé sur la
   sortie standard : la clé ne touche jamais le disque, et reste en mémoire. Le serveur vérifie avec
   `crypto.X509Certificate` que le certificat est bien pour ce nom, que la clé va avec, et qu'il n'est pas expiré.
   - En cas d'échec (HTTPS Certificates éteint dans la console Tailscale, MagicDNS absent, Tailscale introuvable…), la
     réponse est un 409 avec la consigne : activer MagicDNS et « HTTPS Certificates » (onglet DNS de la console
     d'administration), vérifier que `tailscale cert` marche sur le poste, réessayer. L'accès reste éteint.
   - Le certificat est redemandé 14 jours avant son échéance et posé à chaud (`setSecureContext`), sans couper
     l'écoute. Un échec de renouvellement est réessayé une heure plus tard.
4. Le serveur `https.createServer({ minVersion: 'TLSv1.2', … })` appelle `listen({ host: <adresse détectée>, port,
   exclusive: true })`, puis vérifie que `server.address().address` est bien cette adresse. Un garde-fou refuse toute
   adresse hors 100.64.0.0/10.
5. Toutes les 15 secondes, `verifier()` relit les interfaces.
   - Si l'adresse a disparu ou changé, l'écoute est fermée et tous les appareils sont révoqués.
   - Si elle revient alors que l'accès est toujours voulu, l'écoute redémarre (avec la même confirmation et le même
     certificat exigés). Les appareils devront être appairés à nouveau. Un échec de réouverture attend 5 minutes avant
     le prochain essai.
   - **(Audit P3-4)** La surveillance ne rouvre qu'une écoute qu'elle a elle-même fermée : jamais une écoute que ni le
     lancement du cockpit ni Paramètres n'ont demandée, ni une écoute éteinte dans Paramètres.
6. L'interrupteur `POST /api/mobile/activer { actif: true }` démarre d'abord l'écoute. Il n'écrit `actif: true` qu'une
   fois l'écoute démarrée : sans adresse Tailscale ou sans certificat, il répond 409 et rien n'est enregistré.
   Pour éteindre, l'ordre est inverse : l'écoute est fermée et les appareils révoqués **d'abord**, puis `config.json`
   est écrit. Si le fichier est hors règle, l'écriture est refusée (409) mais l'écoute est déjà fermée. Un fichier hors
   règle se lit comme le défaut, c'est-à-dire éteint.
7. Quitter le cockpit, sous toutes ses formes, ferme aussi l'écoute mobile (`mobile.fermer()` dans `arreter`).
8. Un arrêt pendant un démarrage l'emporte. Chaque arrêt change de génération ; un démarrage lancé avant cet arrêt
   referme son écoute au lieu de l'ouvrir.

Les options `plateforme`, `interfaces`, `etatTailscale`, `certificat`, `nomNoeud`, `hoteEcoute`, `portEcoute`,
`pairAutorise`, `appelant` et `horloge` ne servent qu'aux tests. Elles sont passées par `demarrer({ accesMobile })` et ne
viennent jamais d'une requête, de `config.json` ni de l'environnement. `hoteEcoute` (l'adresse d'essai) n'accepte que
`127.0.0.1` : toute autre valeur, `0.0.0.0` compris, lève une erreur. Les tests fabriquent en mémoire un certificat
autosigné pour un nom d'exemple (`fixtures/certificat-essai.js`) : ils n'appellent jamais `tailscale cert`, qui
publierait le nom du poste dans les journaux de transparence des certificats.

## Contrôles de chaque requête (serveur mobile)

Les contrôles s'appliquent dans cet ordre, avant toute lecture du corps.

| Contrôle | Refus |
| --- | --- |
| TLS 1.2 au moins ; du HTTP en clair n'obtient aucune réponse HTTP | connexion coupée |
| `socket.localAddress` = l'adresse Tailscale écoutée | 403 |
| `socket.remoteAddress` dans 100.64.0.0/10 (forme `::ffff:` acceptée) | 403 |
| Appelant bloqué par le limiteur | 429 + `Retry-After: 900` |
| Nom TLS (SNI) = le nom MagicDNS du poste | 403 |
| `Host` exact `<nom>.ts.net:<port>`, casse ignorée (contre le DNS rebinding) | 403 |
| Cible illisible | 400 |

Chaque réponse porte `Strict-Transport-Security: max-age=31536000`.

Ensuite :

- Seule la page est servie sans appareil appairé : `GET /`, `/mobile.js`, `/mobile.css`, `/icone.png`, les deux
  fichiers de la police Inter, sans paramètre. Elle ne contient aucune donnée.
- `POST /m/api/appairer` est la seule route d'API sans appareil. Elle exige l'en-tête `X-Kaona-Mobile: 1`, l'`Origin`
  exact `https://<nom>:<port>` (sinon 403) et du JSON (sinon 415). Un code faux renvoie 401 et compte comme un échec.
- Tout le reste exige un appareil appairé (cookie) **et** l'en-tête `X-Kaona-Mobile: 1`, sinon 401.
  - Cela vaut aussi pour les routes du cockpit, qui n'existent pas ici : `/api/*`, `/sante`, `/reprise`,
    `/?ouverture=`, `/ws/terminaux`, `/app.js`…
  - Un cookie de ce nom exact, présenté seul, mais inconnu ou périmé, compte comme un échec, et la réponse l'efface
    (`Max-Age=0`).
- Pour un appareil appairé, chaque POST exige l'`Origin` exact (sinon 403), du JSON (sinon 415) et des clés exactes
  (sinon 400). Une route inconnue répond 404.
- Il n'y a aucun WebSocket : une poignée de main reçoit 401 sans appareil, 403 avec.

`X-Kaona-Mobile` double `SameSite=Strict` : une page d'une autre origine ne peut poser cet en-tête qu'après une requête
CORS préalable, à laquelle ce serveur ne répond jamais (pas d'en-tête `Access-Control-*`, `OPTIONS` répond 401).

## Appairage, jetons, révocation

- **Code d'appairage.** Il est émis seulement depuis Paramètres, c'est-à-dire par `127.0.0.1` avec le jeton du bureau
  (`POST /api/mobile/appairer`). Un seul code est en cours à la fois ; il vaut 2 minutes et ne sert qu'une fois. Il a
  deux formes, et l'une ou l'autre le consomme :
  - un lien `https://<nom>.ts.net:<port>/#a=<43 caractères base64url>` (256 bits), dans le code QR. Le secret est dans
    le fragment : le navigateur ne l'envoie jamais, ne le met pas dans `Referer`, et la page le retire de la barre
    d'adresse avant tout appel ;
  - un code court `XXXX-XXXX` (alphabet Crockford, 40 bits) à taper. Le serveur accepte la casse, les espaces, le
    tiret, et lit I/L comme 1, O comme 0, U comme V.
- **Échange.** Il se fait par `POST` seulement, jamais sur un GET : un aperçu de lien ou un préchargement ne peuvent
  donc pas consommer le code. La comparaison est en temps constant (`noyau.egaliteConstante`). Après 5 essais faux,
  le code en cours est annulé.
- **Jeton d'appareil.** C'est un nombre aléatoire de 256 bits (`crypto.randomBytes(32)`), envoyé une seule fois dans
  `Set-Cookie: __Host-kaona_mobile_<port>=…; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400`. Le préfixe
  `__Host-` interdit au navigateur d'accepter ce cookie sans `Secure`, avec un `Domain` ou hors de `Path=/`. Le serveur
  ne garde que son empreinte SHA-256, en mémoire. Le jeton n'apparaît jamais dans `config.json`, le journal, `etat()`
  ni la page.
- **Jeton lié à l'adresse (audit P2-2).** Chaque appareil garde l'adresse Tailscale depuis laquelle il s'est appairé, et
  le nom de son nœud (`tailscale whois`, à titre d'information). Paramètres affiche les deux. Un jeton présenté depuis
  une autre adresse est refusé, **et l'appareil est révoqué** : un cookie volé ne sert ni au voleur ni, ensuite, au
  téléphone légitime, qui devra s'appairer à nouveau. L'événement apparaît dans Paramètres et au journal.
- **Nom du cookie par port (audit P3-2).** Les cookies ne sont pas isolés par port dans les navigateurs : le port fait
  partie du nom. Seul un cookie de ce nom exact compte ; un cookie d'un autre port, l'ancien nom sans `__Host-` ou un
  doublon n'est jamais compté comme un échec et ne bloque jamais l'appelant. Avec un doublon, le bon jeton passe.
- **Limites.** Il y a 4 appareils au plus, chacun valable 24 heures. Un redémarrage du cockpit révoque tout.
- **Révocation.**
  - « Révoquer tous les appareils » (`POST /api/mobile/revoquer`) vide la liste, annule le code en cours et coupe les
    connexions ouvertes (`closeAllConnections`).
  - « Déconnecter », sur le téléphone, ne retire que cet appareil.
  - Éteindre l'accès révoque tout et ferme l'écoute.
- **Cloisonnement.** Le serveur mobile n'accepte ni `X-Lanceur-Jeton` ni le cookie du bureau. Le cockpit n'accepte pas
  le cookie mobile, qui porte un autre nom et dont la valeur n'est connue de personne d'autre. Les tests vérifient les
  deux sens.

## Droits du téléphone (audit P2-1)

| Droit (`config.json`, Paramètres) | Défaut | Ce qu'il ouvre |
| --- | --- | --- |
| aucun | — | Lire : sessions, dernières lignes (masquées) |
| `repondre` | `false` | Choisir une option d'un menu affiché ; fermer une session |
| `lancer` | `false` | Importer un lot JSON et lancer ses cartes |

- Les droits se changent seulement dans Paramètres (`POST /api/mobile/droits { repondre, lancer }`, depuis le poste
  avec le jeton du bureau). Ils s'appliquent aussitôt aux appareils déjà appairés ; un droit retiré l'est avant même
  l'écriture de `config.json`. Sans droit, la route répond 403 « désactivé dans Paramètres (lecture seule) ».
- **Répondre, c'est choisir une option affichée.** Le corps est `{ id, option }` et rien d'autre : pas de texte libre,
  pas de touche Entrée. `option` est un nombre d'un ou deux chiffres ; la session doit attendre un menu à choix, et ce
  numéro doit figurer parmi les options affichées (sinon 409). Une réponse qui commence par `!` (commande shell de
  Claude Code) ou `/` (commande slash) est refusée (400) avant tout.
- **Lancer.** Un prompt qui commence par `!` ou `/` (après les blancs) est refusé.
- Paramètres affiche l'activité des téléphones : appairage, options choisies, sessions fermées, cartes lancées,
  déconnexion, jeton présenté depuis une autre adresse.

## Limiteur d'échecs

| Seuil | Effet |
| --- | --- |
| 5 échecs d'un même appelant en 10 minutes | Cet appelant reçoit 429 sur tout pendant 15 minutes |
| 20 échecs en 10 minutes, tous appelants confondus | Appairage fermé 15 minutes pour tous, code en cours annulé |

Les appelants suivis tiennent dans une `Map` bornée à 256 entrées ; au-delà, les plus anciens partent.

Comptent comme des échecs : un code d'appairage faux, et un cookie de ce nom exact présenté seul mais inconnu ou périmé.
Une requête sans cookie (ou avec un cookie d'un autre nom, ou en double) ne compte pas, car elle ne peut rien deviner ;
elle reçoit seulement 401.

## Routes du téléphone (liste fermée)

| Route | Droit | Corps / paramètres | Effet |
| --- | --- | --- | --- |
| `GET /m/api/sessions` | — | aucun paramètre | Vue réduite des sessions (`vueSession`) et droits |
| `GET /m/api/lignes?id=<16 hex>&n=<5..120>` | — | `id` une fois, `n` facultatif | Dernières lignes du terminal, nettoyées et masquées |
| `POST /m/api/repondre` | `repondre` | `{ id, option }` | `terminaux.repondre(id, option, { entree: false })` |
| `POST /m/api/fermer` | `repondre` | `{ id }` | `terminaux.arreterEtRetirer` (comme « FERMER ») |
| `POST /m/api/extraire` | `lancer` | `{ texte }` | `noyau.extraireLot` : le lot validé, rien n'est lancé |
| `POST /m/api/lancer` | `lancer` | `{ profil, prompt, compte?, modele?, effort?, worktree?, titre? }` | `preparerDonnees` puis `lancer(…, 'cockpit')` : terminal intégré seulement |
| `POST /m/api/deconnecter` | — | `{}` | Retire cet appareil |

Rien d'autre du cockpit n'est joignable depuis le téléphone : Paramètres, `config.json`, mises à jour, Quitter,
consoles externes, Orchestrateur Claude, Gemini, WebSocket des terminaux (sortie brute et frappes clavier), ordres
perso, images.

Routes ajoutées au cockpit (`127.0.0.1`, jeton du bureau, `Host`, `Origin`, JSON, clés exactes, comme les autres) :

- `GET /api/mobile`
- `POST /api/mobile/activer { actif }`
- `POST /api/mobile/droits { repondre, lancer }`
- `POST /api/mobile/appairer {}`
- `POST /api/mobile/revoquer {}`

## Ce qui part vers le téléphone

- **Vue des sessions en liste fermée** (`vueSession`) : id, titre, profil, statut, étape, action, attente (type, texte,
  options), fond, bilan, résumé, PR, dépôt (branche, PR, CI), modèle, effort, orchestrateur, début, fin, code.
  - Jamais : dossier, pid, compte, tâche, id de session Claude, nom de worktree, taille du terminal.
- **Textes masqués côté serveur.** Chaque texte lu dans la sortie d'un terminal passe par `masquerSecrets` avant de
  partir. Ce filtre a les mêmes motifs que la page (`terminaux-vue.js`) et que le bilan pour Gemini
  (`bilan-session.js`) : jetons, clés, mots de passe (`db_password=`, `--password x`, « password is x »), lignes de
  `.env`, en-têtes `Authorization` (Bearer, Basic…), JWT, jetons GitLab/Hugging Face/npm/PyPI/webhooks, codes à usage
  unique, blocs de clé privée, identifiants dans une adresse, adresses IP privées. Un test vérifie que les deux
  implémentations donnent le même résultat, et que les faux négatifs relevés par l'audit sont masqués.
- **Anonymisation (audit P3-5).** Ensuite, les chemins de dossier personnel deviennent `~`, les adresses e-mail
  `(e-mail)` et les adresses 100.x `100.x.x.x`. Les messages d'erreur envoyés au téléphone perdent leurs chemins et
  les listes de profils ou de comptes valides.
- **Dernières lignes.**
  1. Le serveur prend la fin du tampon (96 Ko).
  2. `suivi.nettoyer` retire les séquences d'échappement, ce qui recolle un secret coupé par un code de couleur.
  3. Chaque ligne est coupée à 2 000 caractères. **(Audit P3-1)** Toutes les expressions sont linéaires (pas de `\s*`
     voisins, pas de `/\s+$/`) : un test passe 96 Ko de blancs hostiles en moins d'une seconde.
  4. **(Audit P2-3) Le serveur masque d'abord**, sur tout le texte lu, **puis** filtre le bruit : une ligne de spinner
     qui porte un secret est masquée, jamais jetée avant le masquage. Une suite de lignes qui ressemblent à des
     morceaux de jeton est masquée en entier si un morceau ou une voisine l'est, ou si les morceaux recollés forment un
     secret (un jeton replié par le terminal, une clé coupée par un déplacement du curseur).
  5. Un bloc de clé privée dont la ligne `BEGIN` est au-dessus de la coupe reste masqué jusqu'à sa dernière ligne, même
     courte. Une ligne `END … PRIVATE KEY` sans son `BEGIN` (perdu au-delà des 96 Ko lus) masque tout ce qui la
     précède. Les lignes masquées de suite n'en font qu'une.
  6. Les lignes vides, le bruit des redessins et les répétitions de suite sont retirés. Le bruit, ce sont les images
     du spinner, les compteurs (« thinking », « ↓ 985 tokens »), le pied de page, l'invite vide et les astuces. Restent
     les messages (●), les résultats d'outils (⎿), les options de menu et les fins de tour. Un test le vérifie sur les
     deux vraies sorties de Claude Code capturées (`fixtures/claude-2.1-*.json`).
  7. Le serveur garde les `n` dernières lignes.

  Le rendu reste une lecture du flux, pas un écran émulé : un redessin partiel peut laisser une ligne tronquée. Pour
  tout voir, il faut le terminal du bureau. Le filtre du pied de page ne retient que les formes complètes de Claude
  Code (« · /advisor » en fin de ligne, « ? for shortcuts »…). Un message qui cite `src/advisor.js` reste donc, mais
  un message qui reproduirait exactement un pied de page serait retiré.

## Modèle de menace

| Attaquant | Défense |
| --- | --- |
| Appareil du réseau local (Wi-Fi, LAN) | Rien n'écoute sur l'adresse LAN : la connexion est refusée par le système. Testé sur ce poste avec la vraie adresse Tailscale. |
| Interface 100.x qui n'est pas Tailscale (opérateur, autre VPN) | Jamais retenue : nom d'interface exact, adresse confirmée par `tailscale status`. |
| Autre appareil du tailnet, non appairé | 401 partout sauf la page vide ; appairage par code à usage unique de 2 minutes, affiché seulement sur le poste ; limiteur. |
| Autre nœud du tailnet qui a volé le cookie | Jeton lié à l'adresse d'appairage : refusé, et l'appareil est révoqué. |
| Observateur du trafic, nœud de sortie mal configuré | HTTPS de bout en bout (certificat public de Tailscale), `Secure`, HSTS. |
| Page web malveillante ouverte sur le téléphone (CSRF, DNS rebinding) | Nom TLS et `Host` exacts, `SameSite=Strict`, en-tête `X-Kaona-Mobile` (exige CORS, jamais accordé), `Origin` exact sur les POST, CSP stricte, `X-Frame-Options: DENY`. |
| Téléphone appairé compromis ou volé | Lecture seule par défaut ; avec `repondre`, une option affichée seulement, jamais `!` ni `/` ; « Révoquer tous les appareils », expiration après 24 heures, redémarrage du cockpit. |
| Regard par-dessus l'épaule sur le code | 2 minutes, une seule fois, et l'appareil qui l'utilise apparaît dans Paramètres (adresse et nœud). |
| Programme local sur le poste | Inchangé : il pouvait déjà joindre `127.0.0.1`. Il doit lui aussi s'appairer. |

## Limites connues et points à auditer

1. **Nom du poste rendu public.** `tailscale cert` obtient un certificat Let's Encrypt : le nom `<poste>.<tailnet>.ts.net`
   apparaît dans les journaux publics de transparence des certificats. C'est inhérent aux certificats de Tailscale ;
   Paramètres le signale. Les tests n'appellent jamais `tailscale cert`.
2. **Portée dans le tailnet.** Tout appareil du tailnet, y compris un nœud partagé, peut joindre le port et recevoir la
   page vide. Il est recommandé de restreindre ce port au téléphone par une ACL Tailscale.
3. **Modèle d'hôte faible (macOS, Linux).** Ces systèmes peuvent accepter, sur une autre interface, un paquet adressé à
   l'adresse 100.x. Un appareil du réseau local qui route 100.x vers ce poste peut donc atteindre le port. Plusieurs
   barrières s'y opposent :
   - le contrôle de `remoteAddress` (100.64.0.0/10), qui refuse une source LAN ;
   - avec une source 100.x usurpée, les réponses partent dans le tunnel, si bien que la poignée de main TCP échoue ;
   - TLS et le jeton lié à l'adresse ;
   - sous Linux, Tailscale ajoute en principe une règle de pare-feu (`ts-input`) contre ce cas.

   Windows utilise le modèle d'hôte fort. **À évaluer par l'auditeur (audit P2-4)**, surtout pour le Mac. Ni la
   détection `utunN` confirmée ni l'écoute n'ont été essayées sur un vrai Mac : les tests les simulent.
4. **Adresse IP refusée dans la barre.** Le `Host` doit être exactement `<nom>.ts.net:<port>`. Ouvrir
   `https://100.x.y.z:47821/` donne une erreur de certificat puis 403 ; il faut le lien affiché (ou le code QR).
5. **Lancement depuis le téléphone.** Avec le droit `lancer`, un appareil appairé peut démarrer une session Claude
   Code, sur un dépôt de la liste fermée, avec un prompt libre (sauf `!` et `/` en tête). Ce lancement passe par le
   même chemin que le bouton du bureau (`preparerDonnees`, listes fermées, anti-doublon, collisions, tâche à usage
   unique, relais), en terminal intégré seulement, et un appui par carte.
6. **Réponse au terminal.** Avec le droit `repondre`, choisir une option peut accepter une demande de permission de
   Claude Code. C'est voulu : c'est la seule chose que le téléphone peut taper.
7. **Masquage heuristique.** Des faux négatifs restent possibles, comme pour les copies vers Gemini.
8. **État en mémoire.** Le limiteur, les appareils et le certificat disparaissent au redémarrage du cockpit, ce qui est
   voulu.
9. **Pare-feu Windows.** Au premier démarrage, Windows peut demander d'autoriser Node.js. N'autoriser que les réseaux
   privés. Le classement de l'interface Tailscale (`Get-NetConnectionProfile`) dépend du poste, il faut le vérifier.
   Le cockpit n'ajoute aucune règle lui-même.
10. **Code QR.** L'encodeur `qr.js` est écrit ici, sans dépendance.
    - Il a été vérifié par OpenCV sur 99 échantillons (versions 1 à 10, chacune avec les 8 masques, plus le masque
      choisi automatiquement).
    - Le détecteur Aruco d'OpenCV décode les 99. Le détecteur classique en manque un seul (version 5, masque 6), que
      Aruco décode.
    - L'exemple Reed-Solomon de la norme fait partie des tests ; un lien HTTPS sur un nom `*.ts.net` tient dans un code
      de version 10 au plus.

## Tests (`npm test` : `test-mobile.js`, plus un test dans `test.js` et un dans `test-bureau.js`)

| Exigence | Tests |
| --- | --- |
| 1. `127.0.0.1` par défaut | `cockpit : par défaut, 127.0.0.1 seulement, aucun serveur mobile…` ; `config.json : mobile…` ; `test.js` (clés de `config.json`, `mobile` éteint et en lecture seule) |
| 2. Tailscale seulement (P1-2) | `100.64.0.0/10 seulement…` ; `détection stricte…` (Cellular, CloudflareWARP, wt0, Not-Tailscale-VPN, utunN confirmée) ; `sans adresse Tailscale, refus de démarrer…` ; `appelant hors 100.64.0.0/10…` ; `arrêt… l'adresse Tailscale qui disparaît` ; `adresse d'essai 127.0.0.1 seulement…` ; `vraie adresse Tailscale de ce poste` (sauté sans Tailscale) |
| 3. HTTPS (P1-1) | `sans certificat HTTPS de Tailscale, l'activation est bloquée…` (consigne, autre nom, mauvaise clé, expiré, Tailscale muet, pas de `.ts.net`, adresse non confirmée, HTTP clair coupé) ; `mauvais nom TLS…` ; `cockpit : sans certificat Tailscale…` ; `surveillance… certificat renouvelé` |
| 4. Authentification | `sans appareil appairé, tout est refusé en 401…` (HSTS, pas de CORS) ; `appairage par lien…` (cookie `__Host-`) ; `appairage par code court…` ; `rate-limit…` ; `jeton lié à l'adresse…` (P2-2) ; `seul le cookie de ce nom exact compte…` (P3-2) ; `révocation…` ; `cockpit : allumé, appairé, droits…, cloisonné…` |
| 5. Droits (P2-1) | `lecture seule par défaut, « répondre » et « lancer » à part…` ; `cockpit : allumé, appairé, droits accordés puis retirés…` ; `cockpit : … les droits gardés valent dès le démarrage` |
| 6. Masquage (P2-3, P3-1, P3-5) | `masquerSecrets du serveur identique…` ; `dernières lignes…` ; `masquer avant le filtre du bruit…` ; `expressions linéaires… chemins, e-mails et adresses retirés` ; `vue d'une session en liste fermée…` |
| 7. Interface | `un appareil appairé (droits accordés) suit les sessions…` ; `test.js` : `Accès mobile : lancer, suivre, lire, répondre et fermer un vrai terminal intégré depuis le téléphone, sans orphelin` (HTTPS, faux relais dans un vrai pseudo-terminal) |
| Bureau Electron | `test-bureau.js`, essai réel : le code QR (SVG en `data:`) s'affiche dans la fenêtre Electron (`naturalWidth > 0`) |
| QR | `code QR (Reed-Solomon de référence…)` |
| Dépôt | `aucune clé ni certificat dans le dépôt…` |

## Vérification visuelle

La vérification de bout en bout (390 x 844, Chrome headless, sur la vraie adresse Tailscale) a été faite le
9 décembre 2026 sur l'état du commit `8c46217`, en HTTP. Depuis, la page mobile a pris le style Kaolu (police Inter,
thèmes sombre et clair, bandeau « Lecture seule ») et ne propose plus de réponse libre ; l'accès est en HTTPS. **Une
nouvelle vérification visuelle sur un vrai téléphone, avec un vrai certificat `tailscale cert`, reste à faire** avant
la fusion.

Captures (29 décembre 2026, données d'essai) : `docs/screenshots/mobile-sessions.png` et `docs/screenshots/mobile-import.png` (sans
adresse réelle).
