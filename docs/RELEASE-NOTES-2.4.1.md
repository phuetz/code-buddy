## Code Buddy 2.4.1

Version de corrections de la 2.4.0. Aucune commande ni option n’est retirée.

### Avant la mise à jour

- Node.js 22.23.4 au minimum, comme en 2.4.0.
- Les règles de refus reconnaissent mieux les différentes écritures d’un même chemin sous Windows et macOS. Une règle peut donc refuser un chemin qu’elle laissait passer sous une autre écriture. Pour accorder l’accès, Code Buddy vérifie la destination réelle et, selon la règle, le nom saisi. Deux noms du même dossier peuvent donc partager un accord ([détails](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/securite/chemins-2-4-1.md)).
- Pour composer une scène vidéo, Code Buddy essaie d’abord `magick` d’ImageMagick 7. Hors Windows, il peut aussi utiliser `identify` et `convert` d’ImageMagick. Sans ces outils, il utilise le rendu simplifié de FFmpeg. Il évite le `convert` système de Windows.

### Corrections

- Le démarrage évite de charger les outils d’observabilité quand la télémétrie est désactivée et diffère certains autres chargements facultatifs. Le chargeur d’instructions évite les doublons par chemin réel. Si le projet possède un index documentaire, le premier échange peut réutiliser celui du démarrage.
- L’analyse du style parcourt les dossiers de façon asynchrone et lit jusqu’à 200 fichiers répartis entre sources et tests. Elle évite le dossier personnel et la racine du disque. Si vous changez de projet pendant la lecture, le résultat reste associé au projet de départ.
- Le registre revérifie les anciens dossiers des compétences, y compris après réattribution d’un nom court Windows. Une identité incertaine ne relève pas la priorité d’une compétence. Une mesure incomplète empêche son installation automatique.
- Sous Windows, quand un programme dépasse son délai, Code Buddy tente d’arrêter toute son arborescence. Si la supervision et l’arrêt groupé échouent, seuls les processus directement contrôlés peuvent être arrêtés. Les écritures atomiques réessaient certains renommages après un verrouillage temporaire.
- Sous macOS, le script de postinstallation corrige l’ouverture de `spawn-helper` qui pouvait échouer avec `EINVAL`. Seatbelt protège aussi le nom et la cible du profil configuré par un lien.
- Avant d’annoncer un succès, `code_exec` attend aussi les appels d’outils lancés sans `await`. Un rejet non traité fait échouer le script et son erreur est transmise. Une exception du script ou l’expiration du délai peut interrompre cette attente.
- Le résultat d’une commande refusée porte une décision de refus et un motif nettoyé des séquences de contrôle. Ce refus ne déclenche plus la réparation automatique d’une commande en erreur.

Les autres corrections figurent dans le [journal des versions](https://github.com/phuetz/code-buddy/blob/v2.4.1/CHANGELOG.md).
