# ADR 0008 — Les rôles, le quota d'Akari et le flux de l'assistant

- Statut : accepté
- Date : 2026-12-17

## Contexte

Apex Brain a livré trois choses que ce client ignorait (ses ADR 0008, 0009 et 0010) :

- **Des rôles** (`standard`, `premium`, `admin`) dans `user.roles`, rendus à la connexion, à l'inscription, au
  renouvellement et par `GET /v2/auth/me`. Le serveur les lit dans le jeton d'accès : un rôle donné ou retiré ne
  compte qu'au renouvellement de la session, une heure plus tard au plus.
- **Un quota d'Akari** par rôle : un nombre de réponses, au total, par jour ou par mois, comptés en UTC. Aucune
  route ne dit ce qui reste. Le client n'apprend la limite qu'au refus d'un envoi : `403 AKARI_QUOTA_EXCEEDED`,
  avec `{ limit, used, window, resetsAt }`, ou `403 FORBIDDEN` quand aucun rôle n'ouvre Akari.
- **Un flux** (SSE) par objectif, `GET /v2/objectives/{id}/assistant/events`. Il annonce la réponse d'Akari
  (`turn.succeeded`, avec l'id de son message), et rien d'autre : ni l'état, ni la demande d'accord, ni les
  pannes. Il demande le jeton en en-tête et ne rejoue rien après une coupure.

Deux autres décisions d'Apex Brain ne changent pas le contrat mais ce qu'on en disait : la v1 est retirée (son
ADR 0007), et chaque commande n'écrit plus qu'un élément et les champs qu'elle change (son ADR 0011).

Le client web a intégré les trois en même temps (`tiffan-source/apex`, branches `feat/akari-quota`,
`feat/roles`, `feat/akari-flux-sse`). Une même personne passe d'un écran à l'autre : elle doit y lire la même
chose, et un tour joué sur l'un doit arriver sur l'autre.

## Décision

### Le quota : Akari le dit lui-même, le serveur reste seul juge

- **Une réplique d'Akari dans le fil**, pas une note en haut de l'écran : ce n'est ni une panne, ni un souci de
  connexion. Elle suit les messages et prend la place de l'invitation (Akari n'invite pas à ce que le compte ne
  lui permet pas). Le fil ne se lit pas à voix haute : la phrase est aussi annoncée aux lecteurs d'écran.
- **Les phrases du client web, mot pour mot** (`domain/akari/quota.ts`) : « Ton compte me permet 10 réponses
  par jour, et je te les ai données. Je te retrouve demain à 1 h. » ; sans rôle qui ouvre Akari, une limite à
  zéro ou un détail qui ne se lit pas : « Ton compte ne me permet pas de te répondre pour l'instant. » Le moment
  du retour se dit à l'heure de l'appareil : minuit UTC n'est pas minuit chez la personne.
- **Rien n'est compté ni fermé d'ici.** La zone de réponse reste ouverte, le message refusé y revient
  (`EComposeur`), et l'envoi suivant repart : une règle peut changer à tout instant sur le serveur.
- **La réplique s'en va** au prochain message accepté, ou quand le quota se relève : un minuteur jusqu'à
  l'instant rendu par le serveur, et un regard au retour au premier plan (une application en veille n'a pas de
  minuteur, et un minuteur ne sait pas attendre plus de 25 jours).
- **Les autres refus d'un envoi se disent par leur raison** dans la note : un tour déjà en cours, un message
  trop long, trop de messages à la suite.
- Le détail d'une erreur d'Apex Brain peut être un objet, plus seulement la liste des champs refusés :
  `Failure.details` le garde tel quel, et le domaine vérifie ce qu'il y lit (`akariQuotaOf`).

### Les rôles : lus, montrés, et renouvelés quand ils peuvent avoir changé

- **`User.roles`** (`domain/session/user.ts`), lu de façon tolérante : un rôle que ce client ne connaît pas est
  ignoré, une session retenue par une version d'avant les rôles se relit sans rôle, et la vérification du
  lancement (`/v2/auth/me`) la corrige.
- **Le type du compte se lit dans les réglages**, sous le nom : « Compte standard », « Compte premium »,
  « Compte admin » (le plus élevé des rôles). Rien d'autre ne dépend des rôles dans le client : c'est le
  serveur qui accorde ou refuse.
- **Un compte passé premium n'a ni à se reconnecter, ni à renvoyer son message.** Quand un envoi est refusé
  faute de quota ou de droit, la session est renouvelée une fois (`SessionManager.renew`) ; si les rôles ont
  changé, le message repart seul, une seule fois (`FreshRolesAssistant`, un décorateur du port posé par la
  composition). Deux renouvellements demandés pour les rôles sont séparés d'une minute, comme sur le web.

### Le flux : un confort, lu par `fetch`, qui ne remplace pas l'interrogation

- **React Native n'a pas d'`EventSource`**, et celui des navigateurs n'envoie pas d'en-tête `Authorization`.
  Le flux se lit par un `fetch` dont le corps arrive au fil de l'eau : `expo/fetch`
  (`infrastructure/http/streaming-fetch.ts`), par le client d'Apex Brain, qui porte la session. Aucune
  dépendance n'est ajoutée.
- **Un lecteur générique** (`infrastructure/http/event-stream.ts`) découpe le format `text/event-stream` et
  tient la connexion : rouverte après le délai du serveur (3 s), puis de plus en plus espacée (30 s au plus) ;
  tenue pour morte après une minute sans rien recevoir (le serveur écrit toutes les 25 s) ; arrêtée par un
  `404`, la fin de la session, ou un jeton refusé deux fois de suite. Il servira au flux par personne
  (`GET /v2/events`, ADR 0014 d'Apex Brain).
- **Le port** (`AssistantGateway.followEvents`) ne rend que ce que l'application connaît : `turn.succeeded`.
  Un autre événement, ou des données qui ne se lisent pas, sont ignorés.
- **Ouvert tant que l'écran Akari est affiché et l'application au premier plan** (`useAppActive`). En
  arrière-plan la connexion est fermée ; au retour, tout ce que l'écran affiche est relu, comme avant.
- **L'interrogation chaque seconde ne change pas** pendant un tour : elle seule donne les étapes du tour, la
  demande d'accord et les pannes. Les soucis du flux ne sont jamais signalés.

Ce que l'écran en fait (`state/akari.ts`), avec les règles du `ChatStore` du client web :

| Ce qui arrive                                                                                     | Ce que fait l'écran                                               |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| La réponse est annoncée pendant un tour suivi ici                                                 | Relit l'état tout de suite, sans attendre la seconde suivante     |
| La réponse annoncée est déjà au fil                                                               | Rien                                                              |
| La réponse est annoncée alors que l'écran croyait Akari au repos, ou attendait un accord          | Le tour s'est joué ailleurs, ou l'accord y a été donné : rattrapé |
| L'état relu montre un tour en cours, ou un message nouveau, alors que l'écran le croyait au repos | Pareil                                                            |
| Une demande d'accord n'attend plus de réponse (`NO_PENDING_PERMISSION`)                           | Pareil                                                            |
| Un message est refusé parce qu'un tour est en cours (`WORKFLOW_BUSY`)                             | Pareil                                                            |
| Le flux se rouvre après une coupure                                                               | Relit l'état : rien n'est rejoué                                  |

**Rattraper**, c'est relire la conversation et les objectifs, une fois, à la fin du tour
(`AkariWritesWatcher.reloadAfterTurnElsewhere`) : l'écran n'a pas vu le message écrit ailleurs, ni ce qu'Akari
a ajouté avec l'accord de la personne. La réponse d'un tour joué ailleurs est annoncée aux lecteurs d'écran ;
le dernier message d'une conversation qu'on ouvre ne l'est pas.

### Ce qui diffère du client web, et pourquoi

- **Un tour trouvé en cours à l'ouverture de l'écran est rattrapé à sa fin.** La page web vient de charger les
  objectifs ; ici ils peuvent dater d'avant ce que ce tour a ajouté.
- **Une réponse annoncée pendant qu'un message part d'ici** est tenue pour celle d'un tour d'avant, que
  l'écran n'a pas vu : il est rattrapé avec le tour qui commence.
- **L'invitation revient quand c'est son message qui a été refusé** : il n'a pas sa place dans la zone de
  réponse, alors que le web l'y pose. `EComposeur` garde son propre brouillon : un message écrit depuis le refus
  l'emporte sur le message refusé, que le web, lui, remet devant ([`empreinte-amont.md`](../empreinte-amont.md)).
- **Le premier plan de l'application** tient lieu d'onglet visible, et le minuteur du quota est doublé d'un
  regard au retour au premier plan.

## Conséquences

- Le contrat recopié (`openapi/apex-brain.openapi.json`, Apex Brain `920d3b2`) porte les rôles, le refus de
  l'envoi et la route du flux ; il ne décrit plus la v1.
- **Une seconde connexion par écran Akari ouvert**, tenue par le serveur aussi longtemps que l'écran est
  affiché. Elle se ferme en arrière-plan : rien ne tourne quand la personne ne regarde pas.
- Un tour joué ailleurs coûte une relecture de la conversation et de l'arbre. C'est une raison de plus de relire
  l'arbre, avec le premier chargement, l'écran tiré, le retour au premier plan, un ajout d'Akari et un effacement
  refusé : toujours pas après un geste accepté (ADR 0007).
- **La file d'écritures ne protège plus la base** : depuis l'ADR 0011 d'Apex Brain, deux commandes ne
  s'écrasent plus. Elle garde l'ordre des gestes, l'id définitif d'un élément créé et le retour en arrière.
  Le même ADR interdit à un pas de sortir de son arbre : la feuille d'un pas ne propose que les étapes de son
  objectif, rien n'est à changer.
- **Non vérifié sur un téléphone** : la lecture au fil de l'eau d'`expo/fetch` et le comportement du flux quand
  le réseau change (Wi-Fi vers cellulaire). Les tests jouent le lecteur sur des flux écrits à la main, et le
  parcours a été joué dans l'aperçu web contre un Apex Brain en mémoire.
- Le serveur tourne sur une seule instance : un flux n'annonce que les tours joués sur elle. Le jour où il en
  a plusieurs, c'est à lui de relayer ; le client n'y change rien.
- À reprendre avec le flux par personne (`GET /v2/events`) : l'arête et la liste des objectifs apprendront
  alors ce qui change ailleurs, sans passer par l'écran Akari.
