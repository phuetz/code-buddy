# Notes historiques du candidat C08

Source : `d3310efc6dc421eee19e26959c528dca51df5c6a`, 4 novembre 2026.
Ces notes décrivent le candidat C08, pas la branche intégrée 2.4.0-rc.1.
Les chiffres, le verrou et les limites ci-dessous sont ceux rapportés par ce lot ;
ils ne constituent pas une nouvelle validation de la branche courante.

## [2.3.0] — « Code Buddy 2 » (candidat non publié, 4 novembre 2026)

Code Buddy est un agent de programmation en TypeScript : interface terminal,
commandes automatisables, API HTTP/WebSocket et interface de bureau Cowork.
Ce candidat rassemble les évolutions suivantes ; il ne constitue pas une
qualification de toutes les intégrations disponibles dans le dépôt.

### Flotte et interface de bureau

- La flotte relie plusieurs instances par WebSocket : appel ponctuel d'un modèle
  distant (`peer.chat`), conversations persistantes (`peer.chat-session.*`),
  reprise après redémarrage et sérialisation des tours d'une même conversation.
  La liste des sessions expose leurs métadonnées, sans leur contenu.
- Les outils distants de lecture et de recherche (`peer.tool.invoke`) sont limités
  par une liste d'autorisation, le marquage `fleetSafe`, les droits du pair et une
  racine de travail explicite. Une racine absente interdit l'appel ; les chemins
  sortant de cette racine, y compris via un lien symbolique, sont refusés.
- Cowork propose une interface Electron pour les conversations et les workflows.
  L'exécution des workflows utilise le moteur d'orchestration commun ; les
  notifications du moteur rejoignent la fenêtre via le pont IPC.

### Fiabilité au quotidien

- Le premier démarrage détecte un Ollama accessible et propose des modèles adaptés
  aux appels d'outils. L'aide courte renvoie vers `/help all` ; les commandes de
  session affichent les identifiants complets et les instructions de reprise.
- Le mode automatisé `buddy -p` renvoie un échec lorsque le garde-boucle arrête le
  tour. Les appels d'outils parallèles de Gemini natif restent distincts dans le
  flux ; l'interface conserve un état d'attente lisible.
- `/undo` revient sur les éditions faites par les outils ; les checkpoints
  restaurent les octets des fichiers binaires et les droits d'exécution.
  `/clear` ouvre une nouvelle session sans écraser la conversation enregistrée.

### Sécurité et confidentialité

- Avec `allowedUsers`, les canaux Telegram, Discord et Slack ignorent les messages
  de groupe d'un utilisateur non autorisé. Les messages WebSocket cessent d'être
  honorés à l'expiration du JWT ; une socket fermée ne poursuit pas sa file.
- Le serveur écoute le bouclage par défaut. Un démarrage sans authentification
  hors bouclage est refusé, sauf dérogation explicite et signalée. Les proxys
  doivent être déclarés pour que leurs en-têtes soient pris en compte.
- Les lecteurs intégrés contrôlent les fichiers d'identifiants et les archives.
  L'environnement transmis au shell retire notamment les variables de jetons
  `*_PAT`, `*_HEADERS` et les proxys avec mot de passe. Le filtre statique du shell
  ne couvre pas toutes les lectures récursives ni les chemins construits à
  l'exécution : un secret suivi par Git peut encore être lu via les objets Git.
  Ce contrôle ne remplace pas un environnement d'exécution isolé.
- Sentry et OpenTelemetry sont désactivés par défaut ; `DO_NOT_TRACK=1` prévaut
  sur l'activation enregistrée.

### Vérifications et limites de ce candidat

- La campagne Linux du 3 novembre, sur le verrou candidat, rapporte 42 429 tests
  ordinaires réussis, 286 tests réseau réussis et deux essais avec un vrai modèle
  local. Installation dans un préfixe neuf, lecture d'un fichier par le CLI et
  ouverture de Cowork ont été vérifiées. Ce sont des preuves ciblées ; elles ne
  valident ni tous les fournisseurs ni tous les workflows et périphériques.
- **Dépendances :** l'audit npm de production du 3 novembre reste en échec avec
  61 avis (4 faibles, 17 modérés, 38 élevés, 2 critiques). Les avis critiques
  concernent `simple-git@3.36.0` et `@simple-git/argv-parser@1.1.1` ; la migration
  majeure et les chemins natifs de `node-llama-cpp` restent à éprouver.
- **Plateformes :** Node.js ≥ 22.23.4 requis. Sous Windows, seule la commande de
  version a abouti dans l'environnement distant sans dépendances ; build et tests
  ont échoué faute de TypeScript/Vitest. Les dépendances optionnelles natives ne
  sont pas qualifiées sur Windows. macOS n'a pas été exécuté.
- **Hooks Git :** les fichiers `.husky/*` doivent être installés et leur exécution
  vérifiée par l'utilisateur, avec leurs dépendances. Dans le candidat contrôlé,
  ils sont suivis en mode `100644` et `core.hooksPath` n'est pas configuré ; leur
  seule présence ne prouve pas qu'ils s'exécutent.
- **Publication :** les contrôles bruts du 3 novembre n'atteignent pas zéro pour
  les secrets et contacts : ils signalent notamment des témoins de sécurité dans
  les tests. Un balayage final sans exclusions et une décision sur ces résultats
  restent nécessaires avant tout envoi. Aucun tag, paquet ou release 2.3.0 n'est
  publié par cette préparation.
