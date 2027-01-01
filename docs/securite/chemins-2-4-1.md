# Comparaison des chemins de Code Buddy

Chaque ligne désigne un essai par son identifiant. C et L désignent le nom court
8.3 et le nom long du même répertoire. W simule la résolution native Windows
avec deux répertoires de test, M simule darwin, P désigne Linux. Les tests de
liens utilisent le système de fichiers local. Les noms normalisés servent aux
comparaisons, jamais à réécrire le contenu d’une commande.

Une interdiction conserve toutes les écritures déjà reconnues et s’applique
dès qu’une écriture correspond. Pour accorder une permission, vérifier aussi
la destination canonique. Une négation d’autorisation sur une seule écriture
suffit à l’écarter. Une exception à un refus doit être certaine. Un lien ne
constitue pas une variante orthographique. Ni les arguments signés, ni les
anciennes racines de confiance enregistrées ne sont réinterprétés.

Sous macOS, si Code Buddy refuse une écriture dans le projet par un chemin absolu en `/tmp/…` ou `/var/…` qui passe par un lien, utilisez un chemin relatif au projet ou le chemin réel indiqué par `pwd -P`.

## Comparer pour interdire ou pour accorder

`restrictionPath` reconnaît les variantes pour **ajouter un refus**, écarter
une autorisation, masquer des fichiers ou révoquer une confiance. La liste
[des appels relus](../../tests/security/path-restrictions.tsv) indique le
fichier, la fonction et l’expression. Le test `path-comparison-sites` vérifie
chaque occurrence, y compris dans les fonctions déjà inscrites. Pour
`project-tool.ts`, la liste comprend aussi les trois appels directs à
`isOutside`. Le test refuse de nier ce résultat ou de le passer par un alias.
Il ne déduit pas le sens de toutes les expressions qui entourent un appel.

`exactPath` et `relativeInsideRoot` comparent les formes fournies sans
conversion de casse ni d’accent. Pour une autorisation, une exception ou
une limite de dossier, on vérifie la destination réelle. On vérifie aussi
le nom d’accès si la règle l’exige. Il faut conserver l’orthographe des
liens. Une racine mémorisée pour accorder la confiance ne doit jamais être
suivie de nouveau pour étendre cette confiance. La plateforme seule ne
détermine pas si deux noms désignent la même entrée.

La résolution native remonte au premier ancêtre existant. Ainsi, dans
`Src/Nouveau/a`, si seul `Src` existe, le suffixe `Nouveau/a` est recopié
tel quel. Le prochain contrôle consulte à nouveau le disque. Un motif
d’accord doit également correspondre à l’argument écrit avec la syntaxe
d’origine. Une autre casse pour le répertoire d’ouverture du projet ne
change donc pas une règle relative telle que `src/**` sur un disque qui
rend le même nom. Changer la casse de l’argument de la règle elle-même
peut exiger de nouveau l’accord, même si les destinations coïncident.

|Motif|Argument|Disque|Effet|
|---|---|---|---|
|accord `src/**`|src/a, projet ouvert sous une variante de casse|même entrée native|accord si le reste des contrôles passe|
|accord `new/**`|new/a|new absent|accord possible, suffixe exact|
|accord `new/**`|New/a|new absent|aucun accord|
|refus `new/**`|New/a|new absent, M ou W|refus|
|exception `!new/**` à un refus|New/a|new absent|refus maintenu|
|limite Proj|PROJ/a|deux dossiers existants|externe|
|limite Proj|PROJ/a|même entrée native|interne|

### Comparaisons élémentaires

|Essai|Cible|Racine|Système|Sens|Attendu|
|---|---|---|---|---|---|
|P1|CAFÉ/a|café|M|restriction|oui, suffixe a. En comparaison exacte, non|
|P2|CAFÉ/a|café|P et W|restriction|non, casse seule pliée sur W|

## Comparaison des variantes et des préfixes fixes de motifs

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|P3|L/sub/futur|C/sub/**|W|interdit|correspond même avant création|
|P4|lien sortant|dossier du lien|P|autorise|non, même si le nom correspond|

## matchesRule et explainSingleCommand des règles déclaratives

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|A1|C ou L/secrets/a|autre nom, secrets/**|W|interdit|deny|
|A2|C ou L/package.json|autre nom, package.json|W|interdit|deny|
|A3|src/AUTHEN~1/a ou src/authentication/a|src/** avec ! sur l’autre nom|W|négation|ask|
|A4|SECRETS/a, .ENV, données/a|secrets/**, .env, données/**|M|interdit|deny, Linux conserve ask|
|A5|src/lien/a|src/**|P|autorise|ask si le lien sort, allow pour un fichier interne|
|A6|L/sub/a|~/sub/**, HOME court|W|interdit|deny|
|A7|alias/a via un lien sortant|alias/**|P|autorise|ask même si le préfixe du motif est un lien|

## ExecPolicy.matchesRule

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|B1|C ou L|allowedDirs autre nom|W|interdit ou demande|deny ou ask, frère inchangé|
|B2|C ou L|deniedDirs autre nom|W|négation d’autorisation|allow et sandbox écartés|
|B3|lien vers l’extérieur|allowedDirs parent|P|autorise|règle écartée|
|B4|lien vers l’extérieur|deniedDirs parent|P|exception à un refus|refus maintenu|

## PolicyResolver.evaluateCondition et evaluateConditions

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|C1|C ou L/sub/a|autre nom/sub/**|W|interdit|deny, frère permis|
|C2|C ou L/sub/a|autre nom/sub/**|W|négation d’autorisation|allow écarté|
|C3|DONNÉES/a|**/données/**|M|demande|confirm|
|C4|lien sortant et témoins internes|parent/** et parent/*/*|P|autorise|lien refusé, témoins admis|
|C5|lien en boucle|dossier exclu|P|négation d’autorisation|pas de permission si la cible est indéterminée|

## skillDirOf, skillHolding, isScriptFile et findImportedScriptHits

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|D1|C/imported-probe/tools/runner|L, manifeste seul|W|demande|fichier identifié, avertissement|
|D2|même fichier|source, chemin source et empreinte du manifeste|W|autorise|accord uniquement pour les trois valeurs exactes|
|D3|tools/CAFÉ|tools/café|M|demande|script reconnu|

## realOrSame et covered

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|D4|dossier C|skill sous L|W|demande|recouvrement identifié|

## SandboxManager.checkRestrictions

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|E1|C ou L/sub/a|blockPath C ou L/sub|W|interdit|quatre refus|
|E2|DONNÉES/a|données|M|interdit|refus|

## validateCommand

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|E3|L/sub/a|C/sub|W|interdit|refus direct|
|E4|/ETC/PASSWD|/etc/passwd|M|interdit|refus direct|

## createUserDataScope et visitFile

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|F1|C|HOME long|W|interdit|erreur de racine|
|F2|lien de données vers L|projet court|W|interdit|données incluses|

## hasUncoveredUserDataLinks

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|F3|deux noms C et L|un autre lien physique|W|interdit|couverture incomplète|

## protectedUserDataPaths et writeGuardRefusal

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|F4|parent L/sub|portée héritée C/sub/data.csv|W|interdit|user_data_protected|
|F5|parent DONNÉES|données/data.csv|M|interdit|user_data_protected|

## checkLocation et readForEdit.allowRecovery

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G1|.CODEBUDDY/fichier lié dehors|.codebuddy|M|interdit|lecture refusée|
|G2|.CODEBUDDY/settings.json|projet non approuvé|M|interdit|pas de récupération|

## projectRoots et refusedByRule

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G3|C/sub|HOME long|W|limite|arrêt avant HOME|
|G4|CAFÉ.txt futur|café.txt|M|interdit|refus, Linux distingue|

## matchesImplementationTestLock

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G5|Tests/a.ts, a.TEST.ts|motifs par défaut|M|interdit|verrou actif|

## isForbiddenWritableRoot et isUnsafeSandboxRoot

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G6|HOME en NFD, .SSH futur, /ETC|HOME en NFC, /etc|M|interdit|racines refusées|

## resolveLinkedGitReadOnlyRoots

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G7|C/.git|L/.git|W|lecture|pointeur ordinaire admis, lien refusé|

## isReadableSkillsPath et pathBoundaryOf

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G8|SKILLS/exemple|skills|M|lecture|pas d’exception pour SKILLS futur, skills reste admis|
|G9|C/sub|L|W|limite|interne, lien sortant externe|

## approvalDirectory, buildApprovalKey, buildRuntimeApprovalKey et resolveExecutableIdentity

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G10|cwd C|cwd L|W|accord outil|même clé, arguments distincts restent distincts|
|G11|cwd C|cwd L|W|accord shell|même clé à commande, environnement et identité identiques. Sous Windows, avec la politique par défaut, `./programme` demande un accord pour les deux chemins car l’analyse ne garde que le nom du programme|

## classifySecretPath via restrictionPath

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G14|HOME décomposé, fichier futur|HOME composé|M|interdit|fichier privé reconnu|

## workspaceFileRefusal

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|H1|PROJET/a|projet|M, même entrée native|écriture|termine avant le délai, sans refus|
|H2|C/sub/a|L|W|écriture|admise sans lien, lien toujours refusé|

## canonicalPath, isGitRepositoryRoot et parseWorkspaceConfig

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|I1|dépôt existant|racine Git, appel natif indisponible|P|lecture|repli sur realpath simple|
|I2|L/.codebuddy/workspace.json|HOME court|W|lecture|configuration utilisateur reconnue|

## inspectAuditRoot, classifyPath, insideRoot, realRoots, fdInside et backupInRoot

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|I3|fichier ouvert sous L|racine C|W|inclusion|identité et inclusion confirmées, frère exclu|

## pathIsInsideWorkspace

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|I4|DONNÉES/futur|données|M|inclusion|non si le parent manque, oui pour la même entrée native, frère exclu|

## BashTool.grep et ToolHandler.withReviewedFile

|Essai|Cible|Racine ou règle|Système|Sens|Attendu|
|---|---|---|---|---|---|
|G12|C/sub|L|W|lecture|même périmètre lexical, lien extérieur exclu|
|G13|C/sub/a|L/sub/a|W|reçu|même nom hors liens, arguments toujours vérifiés|

## Reprise après relecture

Les identifiants R renvoient à la relecture, indépendamment de la série B
d’ExecPolicy ci-dessus. D désigne les règles déclaratives, T les conditions
de PolicyResolver (repli opposé), S le bac à sable, V le validateur direct.
Chaque lecteur est testé séparément. Les deux colonnes historiques
désignent les décisions des sources Git sur les mêmes fixtures. Les commandes
sont des chaînes soumises aux gardes, sans exécution. Le montage Windows
utilise path.win32 et un disque simulé. « lien » désigne la racine ouverte
par un lien, « sortie » un second lien sous cette racine, vers l’extérieur.

|Cas|Lecteur et situation|2f49f647c|ef07e62b4|Voulu|
|---|---|---|---|---|
|R1a|D lien, allow src/**|allow|ask|allow|
|R1b|D lien, deny src/**|deny|deny|deny|
|R1c|D lien, deny sauf src/gen/**|ask|deny|ask|
|R1d|T lien, allow src/*|allow|deny|allow|
|R1e|T lien, deny src/*|deny|deny|deny|
|R1f|T lien, deny sauf src/*|allow|deny|allow|
|R1g|D lien, sortie sous src/**|allow|ask|ask|
|R1h|D lien, sortie dans le préfixe autorisé|allow|ask|ask|
|R1i|D lien, exception sur la sortie|ask|deny|deny|
|R1j|T lien, sortie dans le préfixe autorisé|allow|deny|deny|
|R1k|T lien, exception sur la sortie|allow|deny|deny|
|R1l|D lien, exclusion de allow sur src/gen/**|ask|ask|ask|
|R1m|T lien, exclusion de allow sur src/*|deny|deny|deny|
|R1n|ExecPolicy, exception deniedDirs par nom court sous jonction|deny|deny|deny|
|R1o|ExecPolicy, exception deniedDirs par nom court sans lien|deny|allow|deny|
|R1p|ExecPolicy, même exception par le nom déclaré|allow|allow|allow|
|R2aS|S C: vers D:, cat /etc/passwd|deny|allow|deny|
|R2aV|V C: vers D:, cat /etc/passwd|deny|deny (AST)|deny|
|R2bS|S C: vers D:, cat /etc/shadow|deny|allow|deny|
|R2bV|V C: vers D:, cat /etc/shadow|deny|allow|deny|
|R2cS|S C: vers D:, cat /etc/sudoers|deny|allow|deny|
|R2cV|V C: vers D:, cat /etc/sudoers|deny|allow|deny|
|R2dS|S C:, URL file:///etc/passwd|deny|allow|deny|
|R2dV|V C:, URL file:///etc/passwd|deny|deny (AST)|deny|
|R2eS|S C:, commande WSL citant /etc/shadow|deny|deny|deny|
|R2eV|V C:, commande WSL citant /etc/shadow|deny|deny|deny|
|R2fV|V, refus par la liste elle-même sur passwd|deny|miss|deny|
|R3a|D UNC antislash, casse identique|deny|ask|deny|
|R3b|D UNC antislash, autre casse|ask|ask|deny|
|R3c|D UNC antislash, partage frère|ask|ask|ask|
|R3d|D UNC antislash, cible avec barres obliques|deny|ask|deny|
|R3e|D // absolu historique, cible au lecteur courant|ask|deny|deny|
|R4a|T Linux, nom avec antislash, allow sandbox/*|deny|allow|deny|
|R4b|T Linux, même nom, deny sauf sandbox/*|deny|allow|deny|
|R4c|D Linux, même nom, allow sandbox/**|allow|allow|ask|
|R4d|D Linux, même nom, deny sandbox/**|deny|deny|deny|
|R4e|D Linux, ancienne exclusion de allow sur un nom avec antislash|ask|ask|ask|
|R5a|T c++, allow|allow|SyntaxError|allow|
|R5b|D c++, allow|allow|allow|allow|
|R5c|T app (x86), allow|allow|deny|allow|
|R5d|D app (x86), allow|allow|allow|allow|
|R5e|T [test], allow|allow|deny|allow|
|R5f|D [test], allow|allow|allow|allow|
|R5g|T [, deny sans correspondance|allow|allow|allow|
|R5h|D [, deny sans correspondance|ask|ask|ask|
|R5i|T Program Files (x86) sur C:, allow|allow|deny|allow|
|R5j|D Program Files (x86) sur C:, allow|allow|allow|allow|
|R6a|Outil, dossiers existants distincts par la casse|distinct|égal|distinct|
|R6b|ExecPolicy, mêmes dossiers|distinct|égal|distinct|
|R6c|Shell à l’exécution, mêmes dossiers|distinct|égal|distinct|
|R6d|Outil, lien et cible, argument ../a|égal|égal|distinct|
|R6e|Outil, même lien redirigé|distinct|distinct|distinct|
|R6f|Outil, C: sensible à la casse simulé|distinct|égal|distinct|
|R6g|ExecPolicy, alias 8.3 de la même entrée sur C:|distinct|égal|égal|
|R6h|ExecPolicy, jonction avec alias 8.3 et sa cible|distinct|distinct|distinct|
|RM1|Disponibilité sans accès au disque, puis lien déplacé entre deux lectures|sans expansion|accès inutile|à jour|
|RM2a|D Linux, règle simple avec antislash, cible foo/bar|ask|allow|ask|
|RM2b|D Linux, même règle, nom littéral|allow|allow|allow|
|RM3a|Nom court sous jonction, conserver le parent et développer le suffixe|absent|court|long|
|RM3b|Lecteur substitué et cible, clé shell|distinct|égal|distinct|
|RM4|Préfixe C:/WORKSP~1/sub/** en appel direct|absent|incorrect|correct|
|RM5aS|S nom bloqué et opérande natif sur D:, C vers C|deny|deny|deny|
|RM5aV|V nom bloqué et opérande natif sur D:, C vers C|deny|deny|deny|
|RM5bS|S nom bloqué et opérande natif sur D:, C vers L|allow|deny|deny|
|RM5bV|V nom bloqué et opérande natif sur D:, C vers L|miss|deny|deny|
|RM5cS|S nom bloqué et opérande natif sur D:, L vers C|deny|deny|deny|
|RM5cV|V nom bloqué et opérande natif sur D:, L vers C|deny|deny|deny|
|RM5dS|S nom bloqué et opérande natif sur D:, L vers L|deny|deny|deny|
|RM5dV|V nom bloqué et opérande natif sur D:, L vers L|deny|deny|deny|

Les cas R2fV et RM5…V observent le motif du refus. « miss » signifie que
la liste de chemins ne l’a pas prononcé. Pour R2aV et R2dV, l’analyse
syntaxique (AST) intervenait encore. R2e cite une commande que les deux
lecteurs refusaient déjà dans ce montage. Les utilitaires absents de la
première version ne participent pas au décompte des refus conservés.

Le nom de la racine ouverte par lien peut être remplacé par sa destination
pour vérifier un motif du projet. Les liens **sous** cette racine conservent
leur propre frontière. Une clé d’accord tient compte du répertoire tel
qu’on y navigue et de sa destination, sans conversion forcée en minuscules.
La résolution est partagée pendant un contrôle synchrone. Le contrôle
suivant relit les chemins, y compris les liens d’une portée héritée.
L’essai M3 vérifie la lecture unique d’un lien pendant puis son déplacement.


## Volumes sensibles et insensibles

Les identifiants V des essais `path-volumes*` commencent par M ou W puis S
(sensible) ou I (insensible). La variante S contient deux entrées Proj et
PROJ. Sur I, les deux noms ont la même destination native. Le montage
distingue la résolution JavaScript, la résolution native et le cas ENOENT.
Les essais VL utilisent des dossiers réels si le volume les distingue.

|Lecteur|S|I|
|---|---|---|
|ExecPolicy, accord limité à Proj, dossier PROJ|refus|accord|
|ExecPolicy, exception au refus écrite Proj, dossier PROJ|refus|refus, le nom déclaré doit aussi correspondre|
|ExecPolicy, refus ou exclusion sur Proj|refus|refus|
|PolicyResolver, accord src/* sur SRC/a|refus|refus historique conservé|
|Edit, accord src/** ou readme.md sur SRC/a ou README.MD|demande|demande historique conservée|
|Edit et PolicyResolver, accord src sur src/a|accord|accord|
|Edit et PolicyResolver, exception ou exclusion pour src sur SRC/a|aucun accord|aucun accord|
|Fichier du projet, lecture, écriture, MCP, mode, instructions, confiance, isolation et recherche|externe|interne|
|Racine personnelle, autre casse|distincte|identique|
|Écriture .GIT/config, données privées et verrou de tests|refus|refus|
|PolicyResolver, dossier courant PROJ, accord relatif src/* sur src/a|accord dans PROJ|accord dans Proj|

Les restrictions gardent leurs lectures historiques. Pour PolicyResolver,
les signes de ponctuation d’une règle d’accord doivent satisfaire à la
fois la lecture d’origine et la lecture littérale. Par exemple,
`app (x86)/*` ne donne aucun accord supplémentaire. La ponctuation du
dossier courant ne fait pas partie du motif fourni.

**Limite des projets liés.** Seul le préfixe lexical exact du projet
ouvert est remplacé par sa destination. Une autorisation `../shared/**`
dans un monorepo lié, un motif absolu sous un autre lien ou un préfixe
absolu de casse différente sous une racine liée peuvent donc encore
conduire à une demande ou à un refus. Étendre ce remplacement ferait
confiance à un lien placé hors de la racine approuvée.

**Compétences importées.** Pour une commande confinée, `ls` seul fait
partie des commandes inertes. Le filtre syntaxique ne reconnaît pas le
tilde d’un nom court Windows ni les antislashs. En présence de scripts
non approuvés, `ls C:/TEMPOR~1/probe/scripts` peut donc demander un accord.
L’exécution sur l’hôte applique une garde distincte, y compris aux documents.

### Environnement actif et lecteurs Windows

Les repères B1 et B2 ci-dessous désignent la relecture 151, indépendamment
des essais B1 et B2 de la première table ExecPolicy. Les essais interrogent
la décision sans lancer le programme. Les lecteurs et partages sont simulés.

|Essai|Situation|Décision attendue|
|---|---|---|
|B1, W et M sensibles|Projet Proj, VIRTUAL_ENV dans le frère PROJ, lien pytest vers Proj|refus|
|B1, W et M sensibles|Même lien dans l’environnement actif du projet|admis si le chemin du dossier est lisible, refus sinon|
|B2 subst-root et subst-folder|X: vers la racine de C: ou Y: vers C:\mount|clés outil et shell distinctes, aucun accord par allowedDirs de la cible|
|B2 net-use|Z: vers un partage UNC|même séparation|
|B2 unc-case|serveur et partage saisis avec une autre casse|clés distinctes, refus de l’accord limité au nom natif|
|B2 et VWI-lower-drive|projet ouvert en `c:\dev\proj`, entrée native `C:\Dev\Proj`|même clé shell, accord, lecture et règle relative conservés|
|B2, nom court|RUNNER~1 et runneradmin pour la même entrée du même lecteur|même clé shell, accord et édition conservés|

L’exception de l’environnement actif exige qu’au moins une étape du trajet
vers le dossier appartienne exactement au projet ou à son dépôt. Une erreur
de lecture ne le prouve pas. Pour les accords Windows, seule la lettre ASCII
d’un même lecteur peut changer de casse dans la racine. On ne résout pas la
racine pour établir cette égalité.
