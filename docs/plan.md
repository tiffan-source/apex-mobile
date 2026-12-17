# Plan — Apex mobile

Apex mobile est le client iOS et Android d'Apex : il reprend les fonctionnalités d'Apex V1 (le client
web Angular, `tiffan-source/apex`), parle à Apex Brain (`tiffan-source/apex-brain`) et dessine avec
Empreinte React Native (`@empreinte-studio/react-native`). Ce document dit ce qui a été repris, ce qui
diffère du web et pourquoi, et ce qui reste à faire. Les décisions sont dans [`adr/`](./adr).

## 1. Sources

- **Fonctionnalités et voix** : le client web (`apps/apex-client`), son cahier
  `docs/features/migration-empreinte.md` (périmètre V1, vocabulaire, voix, annonces, thème) et ses
  stores (`chore/stores`), dont la file d'écritures et les gestes optimistes sont repris.
- **Contrat** : `docs/api.md` d'Apex Brain et son document OpenAPI, copié dans
  `openapi/apex-brain.openapi.json`.
- **Identité** : Empreinte (tokens, `noyau`, composants React Native 0.6), et le kit CSS d'Empreinte
  pour ce que les composants React Native n'ont pas encore (menus, feuilles, matrice, conversation…).

## 2. Ce qui est repris d'Apex V1

| Écran                        | Web                                                                                                       | Mobile                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Connexion `/auth`            | Connexion, création de compte, adresse à confirmer, messages par code                                     | Pareil ; le champ fautif reçoit le focus, la réponse du serveur s'efface dès qu'on change ce qu'on avait envoyé |
| Objectifs `/`                | Cartes (horizon, pourquoi, pas, légende, Ouvrir), accomplis dans un repli, invitation quand il n'y a rien | Pareil, en onglet ; tirer pour recharger                                                                        |
| Nouvel objectif              | Phase « brouillon » d'Akari, brouillon en direct, « Je m'y engage » puis Akari                            | Pareil ; l'horizon se choisit dans le calendrier du téléphone                                                   |
| L'arête `/objectifs/:id`     | L'arête (repli « Faites » au-delà de 8 étapes), étape choisie et ses pas, pas sans étape, feuilles        | Pareil ; l'arête est dressée (verticale, noms entiers), l'étape choisie s'ouvre dessous et vient à l'écran      |
| Akari `/objectifs/:id/akari` | Conversation en Markdown, invitation, demande d'accord, ajouts sur l'arête, zone de réponse               | Pareil ; le résumé de l'arête est un repli en tête de la conversation                                           |
| Le quota d'Akari             | Akari dit la limite du compte dans le fil, et quand il répondra de nouveau ; le message revient           | Pareil, mêmes phrases ; l'heure est celle de l'appareil                                                         |
| Le flux de l'assistant       | La réponse arrive dès qu'elle est annoncée ; un tour joué ailleurs est rattrapé (onglet visible)          | Pareil, tant que l'écran est affiché et l'application au premier plan                                           |
| La matrice `/matrice`        | Retirée en attendant que l'API rende le quadrant d'un pas                                                 | Vue d'ensemble des quatre panneaux, le quadrant ouvert dessous ; aucun pas ne s'y déplace                       |
| Effacer                      | Un pas part tout de suite (trace « Remettre »), une étape après validation, un objectif nom réécrit       | Pareil ; un pas se glisse, ou part du pied de sa feuille ; l'étape se valide dans une feuille d'alerte          |
| Réglages                     | Menu de la coque : le thème ; le type du compte sous le nom, dans la navigation                           | Feuille : la personne et le type de son compte, le thème, la déconnexion                                        |
| Annonces                     | `AnnoncesStore` : réussites dites aux lecteurs d'écran, signalements dans une note d'Akari                | `AnnouncementCenter`, mêmes phrases ; VoiceOver et TalkBack                                                     |

Ce que le périmètre V1 laisse dehors reste dehors : l'écran Focus du jour (le quadrant « Maintenant »
joue ce rôle), les statistiques, les toasts.

## 3. Ce qui diffère, et pourquoi

- **Les feuilles sont des routes** (`/objectifs/:id/modifier`, `/etapes/:id/nouveau-pas`…) : le geste
  de retour d'Android les ferme, et un lien peut les ouvrir, comme un écran.
- **Retirer un horizon ou une échéance** est possible : Apex Brain accepte `dueDate: null`. Le web le
  refusait faute de cas d'usage.
- **La déconnexion** est dans les réglages : Apex Brain a `POST /v2/auth/logout`, et le coffre de
  l'appareil garde la session jusque-là.
- **La feuille d'un pas dit son quadrant** (« Dans la matrice, ce pas se range dans « À planifier ». ») :
  sur un téléphone, la matrice n'est pas à côté.
- **La typographie française** (espaces insécables avant « ? », « : »… et dans les guillemets) est posée
  sur tous les textes et sur les répliques d'Akari, comme le web le fait dans ses gabarits.
- **Akari, sur un téléphone** (ADR 0008) : un tour trouvé en cours à l'ouverture de l'écran est rattrapé à sa
  fin (les objectifs ne viennent pas d'être chargés, comme sur une page web) ; l'invitation revient quand c'est
  son message qui a été refusé (il n'a pas sa place dans la zone de réponse) ; le flux se ferme en arrière-plan,
  et ce que le quota dit s'efface aussi au retour au premier plan.
- **Effacer, sur un téléphone** (maquette « Effacer », mobile) : un pas se glisse vers la gauche (`EGlissable`)
  plutôt qu'un ×, et part aussi du pied de sa feuille (« Effacer ce pas »), le geste visible ; VoiceOver et
  TalkBack ont « Effacer » dans les actions du pas. La validation d'une étape est une feuille d'alerte, avec
  l'arête en aperçu (l'étape qui sort du plan en pointillés), plutôt qu'une validation dépliée sur place.

## 4. État

- Tous les écrans, feuilles et gestes de la V1, sur le contrat d'Apex Brain, avec ses rôles, le quota d'Akari
  et le flux de l'assistant (ADR 0008).
- 892 tests (Jest), dont les parcours de chaque écran sur les vraies routes, en iOS et en Android ;
  lint (avec la règle de dépendance), types (avec les routes typées), format.
- Les bundles iOS et Android se construisent (`npm run export`) ; `expo prebuild` produit les projets
  natifs (icônes, écran de lancement Jour et Nuit).
- Vérifié dans l'aperçu web, à 375 points, en Jour et en Nuit, contre un Apex Brain en mémoire :
  connexion, objectifs, arête, feuilles, sélection, Akari (Markdown, invitation, accord, ajout), matrice
  (filtres), nouvel objectif, réglages, effacer (glisser un pas, sa trace, la validation d'une étape, le nom
  d'un objectif réécrit) ; puis le quota (le message refusé et sa réplique, le compte passé premium sans se
  reconnecter), le type du compte dans les réglages, et le flux (la réponse annoncée, un tour joué ailleurs, un
  accord donné ailleurs).

## 5. Reste à faire

### Avant une première version

- **Essayer sur de vrais téléphones**, iOS et Android : VoiceOver et TalkBack, texte agrandi, clavier
  dans les feuilles, geste de retour d'Android, calendrier natif, thème de l'appareil. L'aperçu web ne
  remplace pas ce passage.
- **Le flux de l'assistant sur un téléphone** : la lecture au fil de l'eau d'`expo/fetch` n'a été jouée que
  dans l'aperçu web. À regarder : la réponse d'Akari qui arrive sans attendre, un tour joué sur le web pendant
  que l'écran Akari est ouvert, le passage du Wi-Fi au réseau cellulaire, le retour d'arrière-plan.
- **Compléter le verrou** : le premier `npm install` avec `NODE_AUTH_TOKEN` ajoute `resolved` et
  `integrity` aux trois paquets `@empreinte-studio/*` ; enregistrer le fichier.
- **Construire avec EAS** : `eas.json` (profils de développement, d'essai et de production), l'adresse
  d'Apex Brain de chaque profil (`EXPO_PUBLIC_APEX_API_URL`), les identifiants
  (`studio.empreinte.apex` est provisoire), les comptes des magasins.
- **Le secret de la CI** : `NODE_AUTH_TOKEN` (un jeton `read:packages`). Sans lui, la CI s'arrête à
  `npm ci` : le `GITHUB_TOKEN` du dépôt n'a pas accès aux paquets d'Empreinte (`403` de GitHub Packages, à
  chaque exécution depuis novembre). L'autre voie : ouvrir ces paquets à ce dépôt, dans leurs réglages.

### Ensuite

- Remonter dans le noyau la typographie française et les mots de la voix
  ([`empreinte-amont.md`](./empreinte-amont.md)).
- Garder le contrat à jour : `npm run api:pull` (copie `/docs-json` d'Apex Brain dans `openapi/`), puis
  `npm run api:types`.
- **Fait d'une étape ou d'un objectif, en attente d'Apex Brain** : la v2 rend le `done` tel qu'il est en base,
  sans le tenir à jour ; tant qu'Apex Brain ne le tient pas, et que les commandes qui le changent (cocher,
  décocher, ajouter, déplacer ou effacer un pas, effacer une étape) ne rendent pas les objectifs touchés, aucune
  étape ni aucun objectif ne s'affiche fait (ADR 0007). Le jour où elles les rendent, ils passent par
  `acceptObjective` dans `ObjectiveCommands`.
- Des tests de bout en bout sur appareil (Maestro, par exemple), sur un Apex Brain de test.
- **Relire la conversation à la fin d'un tour quand un message garde son id temporaire**, comme le client web
  (`refreshHistory`). Ici, si aucune lecture de l'état n'a vu le message enregistré (un tour de moins d'une
  seconde, une interrogation perdue), il reste en encre douce jusqu'à la prochaine lecture de la conversation,
  et la réponse d'Akari peut se ranger avant lui quand l'horloge du téléphone avance sur celle du serveur.
- Reporter dans le client web la règle du retour en arrière (`PendingChanges`) : ses stores remettent la
  valeur d'avant le geste, et cocher puis décocher hors connexion y laisse le pas coché alors que la base
  ne l'est pas.
- Ce qui attend Apex Brain, comme pour le web : laisser filer un objectif, une étape ou un pas ; la
  pause et la reprise ; les domaines de vie ; les échéances des pas ; les empreintes et les paliers.
- **La suite d'Apex Brain** (ses ADR 0012 à 0014, pas encore livrés) : la collaboration sur un objectif, Akari
  par participant, et un flux par personne (`GET /v2/events`). Le lecteur de flux (`event-stream.ts`) est écrit
  pour servir aussi à ce dernier : l'arête et la liste des objectifs apprendront alors ce qui change ailleurs.
  Inviter sera réservé à `premium` et `admin` : les rôles sont déjà dans le client.
- **Ce que le serveur pourrait annoncer par le flux** : la demande d'accord et la fin d'un tour en panne.
  L'interrogation chaque seconde pourrait alors s'espacer.
