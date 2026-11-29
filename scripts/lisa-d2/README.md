# Atelier Lisa D2 (18/10/2026)

Chaîne hors ligne pour le GLB TRELLIS.2 fourni pour le projet. Les résultats sont
des **candidats**, jamais une validation artistique implicite. Le rapport et le
jugement indépendant restent dans le lot Partage `20261018-lisa-3d-d2-finition`.
Aucun actif ni code du viewer mobile n'est remplacé par cet atelier.

## Procédure

Blender réellement utilisé : 5.2.2 LTS. Les versions Python utilisées sont dans
`requirements.txt`. L'environnement géométrique de la reprise Lisa précédente
a servi en lecture/exécution ; ses dépendances n'ont pas été modifiées.
Pour recréer un environnement, employer un venv sous `_qa/` et un HOME isolé.
Les commandes Blender doivent écrire sous `<QA_ARTIFACTS>/`.

Depuis la racine du dépôt, avec `HOME` isolé et `LISA_WORK` pointant sur le
sous-dossier auteur du lot (chemin absolu) :

```bash
# Python avec les dépendances géométriques (aucun GPU).
lm-resizer exec -- python scripts/lisa-d2/prepare.py \
  --source /chemin/lisa-style-d-face.glb --output "$LISA_WORK/preparation"

lm-resizer exec -- /snap/blender/current/blender -b --factory-startup -t 6 \
  --python-exit-code 1 -P scripts/lisa-d2/atelier.py -- \
  --prepared "$LISA_WORK/preparation" --output "$LISA_WORK/nettoyage"

lm-resizer exec -- /snap/blender/current/blender -b -t 6 \
  --python-exit-code 1 -P scripts/lisa-d2/refine.py -- \
  --blend "$LISA_WORK/nettoyage/nettoyage.blend" \
  --reference /chemin/lisa-style-d2-reference.png \
  --hair-reference /chemin/vues/lisa-face.png --output "$LISA_WORK/texture"

lm-resizer exec -- /snap/blender/current/blender -b -t 6 \
  --python-exit-code 1 -P scripts/lisa-d2/rig.py -- \
  --blend "$LISA_WORK/texture/nettoyage.blend" --output "$LISA_WORK/candidat" --skip-previews

lm-resizer exec -- python scripts/lisa-d2/check_glb.py \
  "$LISA_WORK/candidat/lisa-d2-candidat.glb" --output "$LISA_WORK/contrat.json"

lm-resizer exec -- /snap/blender/current/blender -b --factory-startup -t 6 \
  --python-exit-code 1 -P scripts/lisa-d2/reimport.py -- \
  --glb "$LISA_WORK/candidat/lisa-d2-candidat.glb" --output "$LISA_WORK/final"
```

`prepare.py` reprend l'occupation voxel du nettoyage des objets du salon et
la fermeture par intervalles de la reprise Lisa style D. Les trois volumes
anatomiques sont traités séparément pour éviter les membranes entre bras et
bassin. Les quads sont triangulés explicitement et les normales sont contrôlées.
La couleur TRELLIS est recuite sans éclairage ; les rayons manqués prennent la
couleur de la surface source la plus proche. Le visage et les mèches frontales
reçoivent une projection limitée des fiches fournies. Aucun dessin tiers ajouté.

Le squelette reprend les 19 noms de l'avatar mobile, dont `head`, `chest` et
`hand.L`. `salut` est le premier clip pour le viewer existant ; `respiration`
et `hochement` sont supplémentaires. Chaque clip couvre exactement 0–4 s.
Le salut garde la main près de la tête pour rester dans le cadre portrait.
Les poids ont quatre influences au maximum. Le GLB garde une texture JPEG
2048² et ne nécessite aucun décodeur de compression.

Pour reprendre uniquement les animations d'un atelier déjà riggué, ajouter
`--existing-rig` à `rig.py` : le maillage, la texture et les poids sont réutilisés.

## Contrôles et limites

`check_glb.py` lit les octets exportés indépendamment de Blender : taille,
ressources embarquées, os/noms, clips/boucles, pieds à Y=0, hauteur 1,65 m,
texture, poids et orientations des triangles. `reimport.py` recharge les octets
dans un nouveau Blender, mesure déplacements/retour/pieds/étirement, puis rend
les trois clips, quatre vues entières et le visage rapproché.

Le test réel charge le bundle **non modifié** du viewer mobile fourni, avec un
serveur 127.0.0.1 et un écran Xvfb privé authentifié ; Chrome conserve son bac
à sable. Il contrôle le salut et sa fin, les erreurs et le nettoyage :

```bash
HOME=/chemin/_qa/voie/home \
LISA_D2_GLB="$LISA_WORK/candidat/lisa-d2-candidat.glb" \
LISA_D2_MOBILE_ROOT=/chemin/cb-mobile-lisa-3d-2026-10-18 \
LISA_D2_OUT="$LISA_WORK/mobile" \
lm-resizer exec -- node tests/e2e/lisa-d2-artifact.real.mjs
```

`judge.py` envoie uniquement les références et les rendus anonymes à Qwen3.8
sur **gpu-worker**, ou au modèle visuel choisi par `--model`, sans auteur, procédé,
historique ni seuil annoncé. Le jugement final a employé `gemma4:12b`, une autre
famille que l'auteur GPT ; Qwen a jugé le premier candidat. Il conserve
la requête (empreintes des images) et la réponse brute. Le modèle est déchargé
après la requête (`keep_alive=0`). Aucune inférence lourde locale sur dev-host.

Une topologie fermée ou un test vert ne garantit pas une belle déformation.
Les mains, articulations, volumes des cheveux et détails du visage demandent
encore une reprise artistique. La projection est propre à cette source et
ne généralise pas à d'autres avatars. Il n'y a ni morphs de bouche/paupières,
ni expressions faciales, ni certification VRM. Le test du viewer ne constitue
pas une recette complète de conversation/TTS ni une mesure de téléphone physique.

## Chemins et serveur de recette

Les chemins des jeux de données sont fournis explicitement. Les juges visuels exigent `--ollama-host` ou `OLLAMA_HOST` ; aucun serveur local ni chemin personnel n’est choisi par défaut.
