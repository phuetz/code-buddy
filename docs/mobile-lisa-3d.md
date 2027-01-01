# Lisa en 3D — prototype mobile local

Activer les deux drapeaux au démarrage de `buddy server`, puis cocher
**Réglages → Lisa en 3D** dans la PWA :

```bash
CODEBUDDY_MOBILE_PWA=true CODEBUDDY_MOBILE_LISA_3D=true buddy server
```

Le réglage est désactivé par défaut et mémorisé sur l'appareil. Le bouton **2D**
revient immédiatement à la conversation habituelle. **＋** rapproche le visage.
Après un changement de drapeau serveur, actualiser la PWA ; une installation
possédant l'ancien service worker peut demander une seconde actualisation.

Sans `CODEBUDDY_MOBILE_LISA_3D=true`, HTML, app.js, CSS, service worker et CSP
historiques sont servis à l'identique. Les routes `/lisa-3d/*` répondent 404.
Avec le drapeau mais sans le réglage, seuls le petit contrôleur et sa CSS sont
chargés : Three.js et le GLB attendent l'activation et une conversation avec Lisa.
Les autres assistants et les autres onglets suspendent le rendu.

Le modèle et toutes les bibliothèques sont servis par le serveur Code Buddy,
sans CDN, caméra ni envoi de données pour la 3D. Le fournisseur de conversation
et le TTS suivent leurs réglages habituels. La CSP opt-in ajoute seulement
`wasm-unsafe-eval` pour le décodeur meshopt et `connect-src blob:` pour la texture
embarquée ; la CSP historique est conservée lorsque le drapeau est absent.
Le service worker opt-in ne conserve ni la coquille activée ni les fichiers 3D.
La 3D nécessite donc le réseau local vers le serveur, même après une visite.

## Animation et repli

Le salut du GLB est joué à l'ouverture. La respiration, le clignement et les
petits mouvements de tête/main pendant le vrai état `streaming` sont locaux.
La tête suit légèrement la position du pointeur et reste tournée vers l'écran.
Il n'y a pas de suivi de l'œil, de webcam ou de reconnaissance faciale.
Le mode système « réduire les animations » supprime les mouvements de repos et
le salut ; la bouche conserve son indication vocale.

La bouche suit le RMS d'un `AnalyserNode` branché sur **l'élément Audio déjà joué
par la PWA**, sans second lecteur, microphone ni synthèse supplémentaire.
L'analyse démarre après un geste utilisateur et ne se branche pas sur un
AudioContext suspendu. Revenir en 2D garde la voix en cours audible.

Le repli conserve l'avatar 2D, le fil et le composer :

- avant téléchargement pour ≤2 cœurs déclarés, ≤2 Gio déclarés ou économie de données ;
- si WebGL2, le modèle ou la texture échouent, ou si le chargement dépasse 20 s ;
- après deux fenêtres consécutives de 4 s sous 12 images/s, après échauffement ;
- lors de la perte du contexte WebGL.

La résolution interne est limitée à un pixel par pixel CSS et le rendu à
30 images/s. Les fenêtres invisibles ne contribuent pas au diagnostic de lenteur.
Pour réessayer après un repli, décocher puis recocher le réglage.

## Modèle provisoire et choix de format

**Ce témoin n'est pas le vrai style D final.** Son rapport de provenance du
17/10 indique un visage adouci/tacheté, des raccords d'épaule et un pli d'aisselle
imparfaits. Le style D final et la validation artistique restent à fournir.
L'intégration respecte ce caractère provisoire ; elle ne crée pas un nouvel
avatar ni de nouvelles matières.

La source est le témoin corrigé `lisa-d-salut.glb`, SHA256
`bcafcae66aa32574bf079bb7a68197f1747f53172bd7a85348debe21420ecec1`.
Ce témoin a été produit avec TRELLIS, QuadriFlow et Blender.
Les chemins absolus des extras du GLB ont été retirés du livrable.

GLB + Three.js est retenu : les 19 os et le salut sont utilisables directement,
sans conversion ou retargeting. VRM/three-vrm n'apporterait pas les expressions
absentes de ce témoin. Ce choix porte sur l'intégration actuelle ; les tenues,
visèmes et avatars interchangeables pourront justifier VRM plus tard.

Le modèle reste à 13 290 triangles (déjà allégé en amont). Il passe de 2 383 464
à 212 252 octets avec meshopt, quantification et atlas WebP 1024². KTX2 n'est pas
ajouté : une seule texture 1024² n'a pas justifié un transcodeur supplémentaire
dans ce premier budget mesuré. Aucune comparaison KTX2 exécutée n'est revendiquée.
Le bundle Three.js est aussi disponible en Brotli/gzip locaux selon le navigateur.

Deux morphs géométriques approximatifs `mouthOpen` et `blink` ont été ajoutés.
Ils déforment la surface texturée existante ; ce ne sont pas des lèvres, dents ou
paupières modélisées séparément. Leurs repères sont propres à ce GLB. Les
recalibrer au remplacement du modèle, et remplacer ces morphs par de vraies
expressions faciales avant une présentation artistique définitive.

## Reconstruction hors ligne de l'application

L'application distribue un bundle versionné : son build normal ne télécharge
aucune dépendance 3D. L'outillage de préparation possède son propre verrou npm,
sans modifier le `node_modules` partagé de la racine.

```bash
# HOME doit pointer sur un profil isolé pour l'installation.
npm ci --prefix scripts/mobile-lisa-3d --ignore-scripts
npm run --prefix scripts/mobile-lisa-3d prepare-model -- /chemin/lisa-d-salut.glb
npm run --prefix scripts/mobile-lisa-3d build
npm run build
```

Les empreintes, os, faces, extensions et repères de déformation sont consignés
dans `src/server/mobile/lisa-3d/lisa-mobile.json`.

## Licences vérifiées

| Bibliothèque | Version | Usage | Licence |
|---|---|---|---|
| Three.js, GLTFLoader inclus | 0.186.1 | Navigateur | MIT |
| meshoptimizer | 1.1.0 | Décodeur navigateur + compression en atelier | MIT |
| @gltf-transform/core, extensions, functions | 4.5.1 | Atelier seulement | MIT |
| esbuild | 0.27.1 | Atelier seulement | MIT |
| sharp | 0.34.5 | Atelier seulement | Apache-2.0 |

Les notices exactes des deux bibliothèques distribuées sont dans
`src/server/mobile/lisa-3d/LICENSES.txt`, copiées avec le bundle dans `dist`.
Le modèle fourni est un actif de travail du projet ; ce document ne lui attribue
pas une licence de redistribution à des tiers.

L'atelier possède aussi des dépendances transitives : les binaires libvips
utilisés par sharp portent notamment `LGPL-3.0-or-later`. Ils restent dans
`scripts/mobile-lisa-3d/node_modules`, sont ignorés par Git et ne sont pas
copiés dans le bundle navigateur ou dans `dist`. Le verrou npm conserve les
licences des variantes de plateforme, y compris celles non installées.

Sources primaires : [Three.js MIT](https://github.com/mrdoob/three.js/blob/r186/LICENSE),
[meshoptimizer MIT](https://github.com/zeux/meshoptimizer/blob/v1.1/LICENSE.md),
[GLTFLoader et meshopt](https://threejs.org/docs/pages/GLTFLoader),
[compression glTF](https://gltf-transform.dev/modules/functions/functions/meshopt),
[analyse d'un élément Audio existant](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaElementSource).

## Recette réelle reproductible

Depuis la racine du dépôt, après `npm run build`, adapter les deux chemins de
Piper. Le test exige un HOME isolé dont le nom contient `_qa`. Conserver le
chemin affiché pour retrouver les résultats.

```bash
work=$(mktemp -d "${TMPDIR:-/tmp}/lisa_qa.XXXXXXXX") || exit 1
printf '%s\n' "$work"
env HOME="$work" \
  LISA_QA_DIR="$work/recette" \
  LISA_QA_OUT="$work/preuves" \
  CODEBUDDY_PIPER_BIN=/path/to/piper/piper \
  CODEBUDDY_PIPER_VOICE=/path/to/voices/fr_FR-siwis-medium.onnx \
  LISA_QA_BUILT=true \
  LISA_QA_SLOW=true \
  node tests/e2e/mobile-lisa-3d.real.mjs
```

Prérequis : Linux, Xvfb/xauth, Chrome avec sandbox utilisable, ffmpeg, Piper et
voix locale, Ollama local avec `qwen3:4b-instruct`. Le script crée un écran privé,
un JWT jetable et un vrai serveur loopback, les arrête dans son `finally`, ne
journalise pas le JWT et n'utilise pas les comptes personnels. `LISA_QA_CHROME`,
`LISA_QA_MODEL` et `LISA_QA_OLLAMA` permettent d'adapter ces prérequis.

Les captures et la vidéo viennent du vrai navigateur 412×915 sur cet écran,
avec CPU ×4 ; la vidéo H.264 ajoute une ligne de marge pour la hauteur paire.
Les images/s viennent du rendu sans enregistrement, la vidéo est mesurée à part.
Le JSON conserve le transcript, les trames utiles sans secrets ni audio base64,
les transferts HTTP, la cadence, le délai et les amplitudes réellement jouées.

`LISA_QA_SLOW=true` observe d'abord trois fenêtres du rendu avec CPU ×100
(`LISA_QA_NATURAL_CPU=1` permet aussi un contrôle sans ralentissement). Le
verdict dépend des fenêtres mesurées : une scène restant au-dessus de 12 i/s
doit rester en 3D. Le multiplicateur CPU ne suffit jamais à exiger un repli.
Un second passage ajoute une charge JavaScript réelle de 140 ms par frame
dans la seule page de recette, puis l'arrête dans un `finally`. Ce passage
doit produire deux fenêtres effectivement lentes pour vérifier le repli ;
ni l'horloge, ni les compteurs, ni le seuil du produit ne sont remplacés.
Le JSON garde les fenêtres et la preuve d'arrêt de cette charge.

La capture de salut attend une opacité ≥0,99 et au moins 1,2 s dans le clip
réel : la première image calculée peut encore être masquée par le fondu CSS.

Tests de routes et de non-régression :

```bash
npm test -- tests/server/mobile-lisa-3d.test.ts tests/server/mobile-lisa-3d-probe.test.ts tests/server/mobile-pwa.test.ts
```
