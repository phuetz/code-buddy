# Frontière des sorties de secrets (6a)

`CODEBUDDY_SECRET_BOUNDARY=true` active la frontière au démarrage du processus.
Toute autre valeur conserve le chemin historique. Sans option, `full` reste brut ;
avec option, il signifie complet mais caviardé. `redactionCount` compte les
occurrences réellement remplacées dans le corps et son en-tête, avant troncature.
Aucun courtier, aucune saisie de secret et aucune fonction 6b ne sont introduits.

## Frontières couvertes

- `resolveDeliveryBody` et `formatScheduledSummary` : sortie, titre, statut et risque.
- `CronAgentBridge` : résultat final, stdout de script, erreurs, événements externes,
  artefacts RunStore, dernier résultat de continuité ; enveloppe filtrée avant le
  hook de livraison, le POST webhook et le fan-out des canaux. Un retour de
  sous-agent réémis dans le résultat final suit les mêmes frontières.
- `CronScheduler` : résultat de l'exécuteur avant historique, événements de fin et
  entrée d'un job chaîné ; erreur publique et `lastError` persisté.
- `executeSendMessage` : corps et métadonnées avant aperçu, outbox et transport ;
  refus de politique et résultat/erreur du transport avant persistance et retour.
  La validation de politique et l'exigence `approvedBy` restent appliquées.
- Les `send` des instances inscrites dans `ChannelManager` sont protégés, y compris
  les appels directs sur ces instances et le broadcast. Les réponses textuelles
  finales de `channel-handlers` sont filtrées avant rendu/découpage et sauvegarde
  du contenu livré. Les aperçus `CHANNEL_STREAM_EDITS` sont désactivés sous cette
  option : un fragment seul ne permet pas de reconnaître un secret entier.
- `RunStore` : objectif, métadonnées, événements, artefacts et JSON de résumé avant
  écriture. Le nouvel index SQLite d'artefacts n'est pas ouvert sous l'option ; la
  recherche utilise le repli par fichiers pour éviter des fichiers annexes non
  protégés. Les anciens index ne sont ni purgés ni migrés.
- Les appels existants à `scrubSecrets`/`scrubValue` (journaux et télémétrie) utilisent
  également le filtrage strict sous l'option. En panne ils produisent un texte
  constant, sans original ni cause contenant les données.

Le filtre réutilise les patterns du scrubber sans son raccourci par préfixe. Il
ajoute les valeurs exactes d'environnement dont le nom désigne une clé, un token,
un mot de passe ou un secret ; les valeurs résolues par `SecretSource`/1Password,
les credentials lus/écrits par `CredentialManager`, les clés données à l'agent et
au pont cron, et les champs sensibles directs des configurations de canaux.
Ces valeurs restent en mémoire jusqu'à l'arrêt, afin de couvrir les erreurs
retardées après remplacement d'une clé. Aucun coffre n'est relu par le filtre.
Pour le remplacement exact des secrets runtime, seules les valeurs d'au moins
**8 unités UTF-16** (`string.length` en JavaScript) sont prises en compte. Les
valeurs plus courtes ne sont pas remplacées par cette recherche exacte : un vrai
secret court peut donc apparaître en sortie s'il ne correspond à aucun des motifs
du scrubber. Ces motifs restent appliqués quelle que soit la longueur du secret ;
ce seuil ne garantit pas leur détection de toutes les valeurs courtes.

Une configuration sensible personnalisée doit enregistrer sa valeur via
`rememberRuntimeSecret` après résolution. Activer l'option nécessite un redémarrage
pour enregistrer aussi les credentials déjà chargés.

`ServiceInstaller` propage la valeur exacte `true` de l'environnement d'installation
à son environnement de service, sauf si `config.env` exprime déjà un choix
explicite de l'opérateur. Une variable absente, vide, `false` ou invalide ne change
pas l'unité générée. La génération systemd est testée ; aucun service réel n'a
été installé et launchd/Windows restent hors validation.

Une panne, un cycle, un accesseur, un type non pris en charge, une collision de
clés caviardées ou une profondeur excessive bloque l'enveloppe avec un message
constant. Le filtre ne tronque jamais pour contourner une erreur. Un secret qui
resterait dans un placeholder provoque aussi le blocage. Un identifiant de
routage/une URL webhook sensibles sont refusés plutôt que transformés en une autre
destination. Les credentials nécessaires à l'authentification interne des
adaptateurs restent leur responsabilité ; ils ne deviennent pas du contenu.

## Stockage Linux

Sous l'option : outbox, historique cron, notepads et fichiers RunStore utilisent
les primitives privées. Les nouveaux répertoires sont 0700 ; fichiers,
journaux et temporaires 0600. Les ouvertures initiales utilisent O_EXCL ; un
journal existant n'est ouvert en append qu'après vérification. Les fichiers trop
ouverts, liens symboliques, liens physiques multiples, propriétaires inattendus
et parents de création inscriptibles par d'autres sont refusés. Aucun chmod de
l'existant n'est effectué. Il faut provisionner un répertoire privé approprié si
l'activation rencontre un ancien répertoire 0755 ou un parent 0775.

Le parcours des parents utilise des descripteurs épinglés et O_NOFOLLOW à chaque
composant, puis `/proc/self/fd` pour les opérations de fichier. Les remplacements
sont écrits dans un temporaire exclusif, synchronisés puis renommés. Un arrêt
brutal peut laisser un temporaire 0600 : il n'est pas récupéré ou effacé
implicitement. Les diagnostics de stockage nomment le chemin refusé après
filtrage de ses valeurs sensibles connues ; ils ne conservent pas la cause brute.
La prévalidation de l'outbox précède l'envoi de `send_message`.

Lors de son premier import sous l'option, la CLI crée son `~/.codebuddy` en 0700
avant l'initialisation des journaux et de la configuration. Le scheduler crée aussi
ses répertoires cron et historique en 0700. Un répertoire hérité trop ouvert est
refusé sans chmod automatique : le diagnostic nomme le chemin et propose
`chmod 700` (ou `chmod 600` pour un fichier), après vérification par l'opérateur.
Les commandes CLI attendent leur échec de stockage et sortent en erreur contrôlée,
sans rejet de promesse non traité. Les appels de bibliothèque rejettent leur
promesse à attendre ; `persistJobs` n'émet plus un événement `error` sans auditeur
sous cette option.

Un événement RunStore non sérialisable est bloqué et signalé par un avertissement
constant ; il n'est pas écrit ni substitué par l'original. Le tour d'outil peut
continuer : une télémétrie facultative ne fait pas échouer son exécution.

Cette implémentation refuse le stockage privé hors Linux. POSIX/macOS et les ACL
Windows nécessitent une implémentation et une recette séparées. Les anciens
journaux du logger conservent leurs permissions historiques ; ce ne sont pas de
nouveaux registres introduits par 6a.

## Limites et assemblage

La sortie CLI interactive et headless de `src/index.ts`, les fichiers de session
`~/.codebuddy/sessions/*.json` et la mémoire compagnon ne sont **pas filtrés** par
cette frontière. La création privée de `~/.codebuddy` ne caviarde pas ces contenus.
Les prompts et résultats affichés dans ces surfaces peuvent donc contenir une
valeur sensible ; ne pas en déduire une protection générale de toute la CLI.

Il ne s'agit pas d'une garantie sur toute mémoire : prompts d'entrée opérateur,
configuration `jobs.json` hors `lastError`, anciens fichiers, buffers internes
avant frontière, médias/binaires, encodages arbitraires et appels à un adaptateur
jamais inscrit dans `ChannelManager` sont hors contrat. Le filtre traite des
enveloppes JSON, pas l'intérieur des pièces jointes. Aucun effacement de toutes
les chaînes JavaScript n'est promis.

Les futurs ledger/inbox/outbox des briques 4/5 doivent appeler `secretBoundary`
**avant** leur première sérialisation et utiliser les primitives privées pour
leurs fichiers. Cette branche ne contient pas ces nouveaux registres ; leur
raccordement doit être vérifié à l'assemblage. Ne pas lancer une recette externe
avec des contenus réels tant que ce raccordement et l'activation de 6a ne sont
pas qualifiés. Aucune fusion avant décision du pilote après publication.

## Preuves

Tests : `tests/security/secret-boundary*.test.ts`, `private-output.test.ts` et suites
voisines. Ils couvrent clé factice, mot de passe arbitraire connu, SecretSource,
credentials, filtre en panne, métadonnées, canal injecté, webhook factice,
historique chaîné, télémétrie et agent factice démarré puis en erreur/libéré.
Le retour de sous-agent est représenté par une réponse finale d'agent factice ;
aucun sous-agent réel n'est lancé par ces tests.

Les essais initiaux du lot étaient non concluants (sortie vide, skill non trouvé,
écoute refusée). La reprise vérifie les parcours avec `CODEBUDDY_CRON_RELIABLE=1`
et un webhook HTTP réel en 127.0.0.1 ; consulter le rapport de reprise pour les
commandes, résultats et limites encore non vérifiées. Sans l'option, les
exceptions de `job:start` et du début d'enregistrement gardent leur place
historique hors du `try` du job.
