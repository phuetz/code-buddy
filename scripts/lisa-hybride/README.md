# Hybride Lisa / tasse / panier — essai interne du 18 octobre 2026

Conserve **le conteneur géométrique B octet pour octet**, puis ajoute les PNG de
couleur et de matière transférés depuis A. Les références d’images changent ; les
maillages, scènes, transformations, normales, UV, accesseurs et matériaux restent
identiques. Les GLB portent `asset.extras.vendable=false` et `nvdiffrast=true`.

La maquette 2D D2 est la référence artistique. Aucun re-modelage, re-génération,
recalage indépendant A/B, lissage ou allègement n’est effectué ici.

## Reproduction CPU

HOME de configuration : `<workspace>DEV/_qa/lisa-hybride-nvdiffrast/home`.
Python 3.11 avec numpy, scipy 1.15.3, Pillow 11.3.0 et trimesh 4.9.0 ; installation
isolée sous le même dossier QA (uv). Aucun nvdiffrast ni modèle chargé sur dev-host.

```bash
export HOME=<workspace>DEV/_qa/lisa-hybride-nvdiffrast/home
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
PY=<workspace>DEV/_qa/lisa-hybride-nvdiffrast/venv/bin/python
$PY scripts/lisa-hybride/transfer.py \
  --source-dir <QA_ARTIFACTS>/20261018-colab-ab-nvdiffrast/glb \
  --output <QA_ARTIFACTS>/20261018-lisa-hybride-nvdiffrast/glb
$PY -m unittest discover -s tests/lisa-hybride -v
```

La recherche utilise sept échantillons intérieurs par triangle source, puis une
projection exacte sur les triangles candidats. On rejette tout triangle A de
normale géométrique opposée à la normale géométrique de B (`dot <= 0`). Une seconde
recherche dans six groupes d’orientations évite qu’un empilement de surfaces
opposées masque les voisins admissibles. La recherche reste une approximation
par candidats, pas une garantie mathématique du triangle admissible globalement
le plus proche. Le JSON conserve les distances, rejets et trous avant remplissage.

Les couleurs glTF sont déjà codées en sRGB : on décode pour filtrer en lumière
linéaire, puis on réencode. Aucune seconde correction gamma artistique. Les
canaux metallic/roughness restent linéaires. Les PNG opaques reçoivent alpha=255.

Les trous et les marges reprennent **un texel valide réellement existant**, jamais
une moyenne de couleurs. L’EDT de scipy calcule le voisin euclidien exact sur CPU,
qui remplit le même rôle que le jump-flood GPU demandé. Si une île entière n’a
aucun échantillon, ce remplissage peut emprunter une couleur à une île voisine :
les pourcentages de trous et les rendus permettent de juger cette limite.

## Rendus réels

Démarrer son propre Xvfb avec `-displayfd 1 -nolisten tcp`, récupérer son numéro et
l’affecter à `DISPLAY`. Ne pas utiliser le bureau de l’opérateur. Blender snap écrit
les rendus sous `<QA_ARTIFACTS>/…`.

```bash
export DISPLAY=:NUMERO_PRIVE
export BLENDER_USER_CONFIG="$HOME/blender-config"
export BLENDER_USER_SCRIPTS="$HOME/blender-scripts"
export XDG_CACHE_HOME="$HOME/.cache"
lm-resizer exec -- blender -b --factory-startup --python-exit-code 1 -t 4 \
  -P scripts/lisa-hybride/render.py -- \
  --config <QA_ARTIFACTS>/20261018-lisa-hybride-nvdiffrast/auteur/render-config.json
$PY scripts/lisa-hybride/boards.py
```

Cycles CPU, quatre threads, 24 échantillons, AgX ; caméra, tailles et puissances
des trois lumières reprises de la finition passe 4. A/B/hybride ont une seule
transformation commune par objet, définie par B. StableGen est normalisé en
hauteur pour retrouver le cadrage passe 4. La finition est son PNG passe 4 exact,
pas une reconstruction à partir du modèle final ultérieur. Les fonds des PNG
transparents sont composités seulement dans les planches ; les mesures utilisent
leur alpha réel. D2 est recadrée uniformément en hauteur, sans déformation ; une
image 2D ne permet pas de retrouver sa caméra exacte.

## Diagnostic du travail 102, sans relance Colab

`diagnose.py` contrôle les six GLB et le journal du retour. La Lisa B est noire sur
tous les canaux ; la tasse et le panier B ne le sont pas entièrement. Le code
`ab_export.py` passe la forme sparse occupée comme résolution monde. Le code
amont calcule cette forme avec `max(coords)+1`, alors que la génération utilise
`voxel_size=1/512`. L’export officiel redéduit un pas incorrect depuis cette
fausse résolution. La reproduction numérique ciblée montre le passage de
lectures occupées à des lectures entièrement vides sur un objet étroit.

Le patch `job-102-proposition.patch` propose seulement de passer
`voxel_size=mesh.voxel_size` à la place de `grid_size`. `proposed_export.py` rend
le contrat physique explicite. **Le travail Colab original n’est pas modifié.**
Ajouter avant un prochain essai : formes/étendues coords, origine/pas réels,
proportion de texels UV couverts, min/max/moyenne des attributs avant
quantification, comparaison des lectures aux mêmes points avec `mesh.query_attrs`,
et rejet d’une couleur entièrement nulle. Les tenseurs originaux non sauvegardés
empêchent d’exclure un défaut GPU concurrent du rasteriseur ou du sampler.

## Jugement indépendant

```bash
export OLLAMA_HOST=http://gpu-worker.example.invalid:11434
$PY scripts/lisa-hybride/judge.py calibrate
$PY scripts/lisa-hybride/judge.py compare
```

Modèle exact : `qwen3.6:35b-a3b-q4_K_M`, famille Qwen, vision vérifiée via
`/api/show`. La fiche est notée en premier. Puis deux comparaisons par paires,
chacune inversée X/Y ; méthodes et auteurs absents de la consigne. Une planche
unique par requête évite l’ambiguïté de prise en compte de plusieurs images. Les
requêtes complètes, réponses brutes et correspondances privées sont conservées.
Ce sont des avis de modèle sur des vues frontales, pas un test utilisateur humain.

## Chemins et serveur de recette

Les chemins des jeux de données sont fournis explicitement. Les juges visuels exigent `--ollama-host` ou `OLLAMA_HOST` ; aucun serveur local ni chemin personnel n’est choisi par défaut.

`boards.py` attend `--root`, `--reference` et `--finished`. `diagnose.py` attend `--job`, `--sources` et `--output`. Le juge attend `--root` et `--reference`, en plus du serveur.
