# Code Buddy teste Cowork sur un bureau isolé

`scripts/qa/cowork-computer-use.mjs` démarre Xvfb et une session DBus privés,
ouvre le vrai Cowork, puis lance le vrai CLI Code Buddy pour douze consignes
françaises. Les clics et frappes des cas passent uniquement par les outils du
CLI. La configuration initiale utilise le preload de Cowork ; pendant les cas,
CDP sert seulement à lire l'état affiché pour la revue indépendante.

Prérequis Linux : dépendances déjà installées, `Xvfb`, `dbus-daemon`,
ImageMagick (`import`), Tesseract, `xdotool` (saisie Unicode X11), modèle avec vision et appels d'outils.
Compiler la racine (`npm run build`) et Cowork (`cd cowork && npx vite build`).
Le runner n'installe rien, n'utilise pas de compte ChatGPT et ne modifie pas
le profil personnel. Cowork utilise Ollama local, modèle
`qwen3.5-4b-ctx32k:latest`, indépendamment du fournisseur du pilote.

```bash
node scripts/qa/cowork-computer-use.mjs \
  --home "$PWD/_qa/computer-use/home" \
  --artifacts "$PWD/_qa/computer-use/preuves" \
  --display :79 --timeout 240
```

Pour OpenRouter, fournir `OPENROUTER_API_KEY` dans l'environnement du processus
(jamais `buddy -k/-u`), puis ajouter
`--provider openrouter --model openai/gpt-6-astra`. Le plafond de réponse est
4 096 jetons, celui de chaque consigne 12 tours d'outils et 1 USD.
Le fichier de permissions du seul répertoire QA autorise explicitement
`computer_control` et `gui_control` ; les autres outils sont filtrés.
Les protections propres aux actions restent actives.

Si l'auxiliaire sandbox des dépendances Electron est mal installé, fournir un
auxiliaire système **déjà** configuré, par exemple
`--sandbox-helper /opt/google/chrome/chrome-sandbox`. Le runner copie
temporairement l'exécutable sous `_qa/`, lie les ressources existantes et cet
auxiliaire, puis supprime la copie. Il n'utilise pas `--no-sandbox` et ne change
ni permissions système ni dépendances partagées. `--electron /chemin/electron`
permet aussi de choisir une installation déjà utilisable.

L'écran doit être libre ; `:0`, `:77`, `:78` sont refusés. Le port CDP (9479,
modifiable par `--cdp-port`) doit être libre et reste sur loopback. Chaque
invocation marque ses descendants pour nettoyer également les auxiliaires
détachés par DBus, sans arrêter ceux d'une autre voie.

Chaque cas produit `NN-command.json`, `NN-buddy.log` (appels/résultats et réponse),
`NN-tools.json` (audits persistés, y compris après timeout),
`NN-before.png`, `NN-after.png`, les observations DOM indépendantes et
`NN-requests.ndjson`. Ce dernier conserve seulement modèle, rôles des messages,
nombre/taille/empreinte des images envoyées, sans en-tête, clé ni texte de message.
Les images transmises sont aussi enregistrées séparément sous
`NN-requests-<empreinte>.jpeg` (ou png/webp), afin de pouvoir vérifier exactement
ce que le modèle a reçu. Les audits du cœur tronquent leurs longues chaînes :
leur champ `data.screenshot` ne doit pas être décodé comme une image complète.
`results.json` contient durée, sortie processus et timeout ; `manifest.json`
contient révision et état sale ; `cleanup.json` documente l'arrêt des enfants.

**Le code de sortie 2 signifie « preuves à examiner », pas succès utilisateur.**
La flotte doit vérifier captures et traces pour attribuer réussi/partiel/échec
et Cowork/computer use. Une sortie CLI 0, un clic déclaré ou du texte DOM ne
suffisent pas à valider un résultat visible. Un timeout est conservé comme tel.
Les erreurs de préparation sortent avec 1 et une interruption avec 130.
Ce script fournit une commande nocturne ; il n'installe aucun service ni timer.

`--only 4,5,6` reprend une partie des douze cas. `--cases fichier.json` accepte
une liste de consignes. Les cas partagent le même écran et dépendent des actions
précédentes ; le runner ne force aucun résultat entre deux consignes. Les écrans
et journaux doivent être conservés même lorsqu'un essai échoue.

Pour rejouer la preuve Avalonia sur une fixture compilée existante, utiliser
`--avalonia /chemin/CompteurDemo.dll --dotnet /chemin/dotnet --cases scripts/qa/cowork-computer-use-avalonia.json`.
Exemple de cas : cliquer Valider et vérifier le compteur, puis vérifier qu'un
texte volontairement absent n'est pas déclaré visible. Aucun fichier de la
fixture n'est modifié. Un HOME distinct permet de comparer Avalonia 11 (vision)
et 12 (AT-SPI).

La saisie Unicode Linux passe par `xdotool` avec le texte sur stdin. Le
presse-papiers reste intact. Un délai minimal de 120 ms entre frappes laisse
le client X11 traiter les changements de clavier Unicode ; une absence du backend devient une erreur
explicite. Les observations JSON incluent les valeurs des champs pour comparer
la saisie demandée et reçue. Ne tester que des données synthétiques.

La régression de saisie française se rejoue avec
`--cases scripts/qa/cowork-computer-use-unicode.json`. Comparer la valeur du
champ dans `01-after.json` au texte demandé, en plus de la capture visible.
