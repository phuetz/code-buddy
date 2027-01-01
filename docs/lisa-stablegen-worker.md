# Lisa et StableGen sur le poste de calcul

Compte rendu expérimental. Les scripts de test et les données de travail ne sont pas distribués.

## Installation utilisée

Poste Windows avec deux RTX 3090. Le service ComfyUI sur 8188 reste en place.
Son code et ses bibliothèques Python sont partagés en lecture avec
deux instances privées, 8199 et 8201, toutes deux liées à `127.0.0.1`.
Les nouveaux poids, environnements, profils, bases SQLite et sorties sont sur C:.
La sélection `--cuda-device 1` concerne le second GPU physique ; les journaux
peuvent l'appeler `cuda:0` après le masquage de l'autre GPU.

- Blender portable **4.5.3 LTS**, vérifié en exécution ; StableGen **v0.3.1**,
  archive officielle, `blender_manifest.toml` GPL-3.0-or-later.
- Python ComfyUI 3.12.10, PyTorch 2.8.0+cu128 ; Blender apporte son Python 3.11.
- Venv privé avec un `.pth` vers les dépendances du ComfyUI existant ; aucune
  installation pip dans celui-ci. `comfy-env==0.3.89` crée ses environnements
  pixi privés sous le HOME dédié.
- ComfyUI_IPAdapter_plus, ComfyUI-TRELLIS2 et ComfyUI-GeometryPack installés
  depuis des archives publiques. Aucun `git clone` ni nouveau worktree.
  Les SHA des archives et poids sont enregistrés dans les traces d'installation.

Les scripts appellent les modules officiels de StableGen
pour fabriquer les workflows, projeter les vues et cuire les textures.
Les opérateurs modaux sont pilotés séquentiellement sur le thread Blender.
Aucune fenêtre n'est ouverte.

## Préparation

Les deux instances utilisent des environnements isolés. Vérifier les
empreintes des téléchargements. La voie B exige les poids DINOv3 obtenus
avec l’autorisation requise et acceptation de la licence. Conserver la
licence et la provenance des poids.

Vérifier `/system_stats` et `/object_info`, notamment `SaveImageWebsocket`,
`IPAdapterUnifiedLoader`, `Trellis2ImageToShape`, `Trellis2ExportTrimesh`.
Exécuter A et B l'un après l'autre ; décharger les modèles de **notre** serveur
inactif avec `POST /free` avant l'autre calcul. Ne jamais vider les autres
services. Arrêter les deux instances privées et leurs workers en fin de recette.

## Correctifs d'installation observés

1. L'archive StableGen v0.3.1 range `raycast.osl` et `feather.osl` à sa racine,
   tandis que `texturing/projection.py` les cherche auprès de lui. Le bootstrap
   copie ces deux ressources dans `texturing/` et active Cycles/OSL avant la
   projection et la cuisson. Les sources shader restent identiques.
2. Un venv qui partage les paquets avec `.pth` peut voir `uv` installé sans
   posséder son exécutable. Installer le binaire dans le venv privé ; la mission
   a réutilisé celui déjà présent sur le poste de calcul. Le lanceur reproductible impose
   `uv==0.11.7` dans le venv privé.
3. `comfy-env` 0.3.89 propage `base_path` mais omet `models_dir` dans ses workers.
   Le premier essai B a commencé un téléchargement dans D:. Il a été arrêté ;
   le dossier nouvellement créé a été déplacé sur C: après inventaire des dates
   et fichiers. Le correctif local corrige **le paquet du venv privé**,
   conserve l'isolation et propage `LISA_STABLEGEN_MODELS_DIR` aux workers.
   Vérifier la ligne `[Lisa] isolated models:` et l'absence de nouveau cache D:.
4. Le `mask` de ComfyUI `LoadImage` vaut `1-alpha`. Le nœud TRELLIS.2 attend
   un masque blanc sur le personnage. L'adaptateur B ajoute `InvertMask`,
   et conserve le workflow effectivement soumis dans `output/B/`.
5. Le backend `attn_backend` demandé ne règle pas à lui seul la sélection
   automatique de `comfy-sparse-attn`. SageAttention est resté occupé sans
   progression visible pendant plusieurs minutes sur cette machine. Le worker
   privé sélectionne maintenant PyTorch pour les calculs denses et le binaire
   FlashAttention pour les séquences variables. Un petit contrôle CUDA BF16
   contre la référence PyTorch a réussi : erreur absolue maximale
   `0.00048828125`, 2,36 s, RTX 3090. Cette sélection ne modifie pas les poids.
6. Les chemins d'entrée, de sortie, de profil et de SQLite doivent être
   explicites. `--base-directory` seul ne suffit pas pour isoler la base SQLite
   avec cette version du ComfyUI existant.

Le lanceur consolidé inclut ces corrections. Sa syntaxe PowerShell est
contrôlée sur le poste de calcul. La mission a exécuté les opérations par des scripts
WMI intermédiaires équivalents ; une réinstallation complète depuis zéro via
le lanceur consolidé n'est pas revendiquée.

## Les deux voies

Entrées : `input/reference.png`, `input/face-rgba.png` (détourage
BiRefNet_lite), `input/original.glb` (maillage original).

A : le scan d'origine contient des surfaces déchirées/superposées. Le témoin
neutre les révèle. La reconstruction remplit l'intersection des intervalles
occupés sur trois axes, puis extrait une surface lissée. Le remesh Blender
direct avait perdu le volume : rejet visuel documenté, malgré ses compteurs
topologiques verts. Le maillage retenu est réduit à 50 000 triangles, puis
repeint par StableGen SDXL à partir de la référence. Une graine fixe, 30 pas, CFG 5.5,
deux unités ControlNet profondeur (défaut 0.5 et ajout 0.8) et IPAdapter Plus 0.85 sont employés. Le placement
automatique Orbit Ring conserve une caméra de face définie dans la scène,
puis en ajoute quatre : **cinq vues de texture**, quatre vues de comparaison.

B : workflow StableGen **forme seule** TRELLIS.2, 1024 cascade, BF16, graine
18102026, 32768 jetons maximum, puis reconstruction de la surface et même projection SDXL. Le maillage brut B
contient 3210996 triangles et de nombreuses arêtes non manifold ; la décimation
seule ne suffit pas. Le même nettoyage volumique que A est donc appliqué avant
la préparation pour la projection. Le pipeline local
ne contient pas les poids `tex_*`, inutilisés. Pas de nœud Native PBR,
`Trellis2RasterizePBR` ni `Trellis2ShapeToTexturedMesh` dans le graphe soumis.
Le nettoyage global `C:/tmp` proposé par l'extension est neutralisé dans
l'adaptateur : les caches d'autres travaux sont préservés.

## Mesure et jugement

Le moteur de rendu réimporte chaque GLB, normalise sa hauteur à 2 unités,
et rend face/45°/profil/dos en Cycles CPU : caméra orthographique, 768×1024,
48 échantillons, même monde, même éclairage et même cadrage.
Le script de mesure produit les planches et compte les pixels opaques dont
la luminance sRGB pondérée vaut moins de 0,10. Les cheveux et le costume
comptent aussi : ce taux ne constitue pas seul une preuve artistique.

Le script d’évaluation envoie la référence, une planche et un détail du visage à un VLM
Qwen sur l'Ollama du poste de calcul. Les codes aveugles sont séparés du mapping ;
la consigne ne révèle ni auteur, ni méthode, ni seuil. Chaque vue et l'ensemble
reçoivent deux notes sur 20. Le JSON brut, les empreintes des images normalisées
et les paramètres sont conservés. Après une coupure du poste de calcul et son retour,
les comparatifs finaux ont été rendus en CPU sous Linux avec le même Blender
4.5.3, dans un Xvfb privé. Le juge Qwen3.8:27b a bien tourné sur le poste de calcul.
Un repli Moondream local (1B annoncé) a été rejeté : réponses non conformes et
hallucination de cheveux blonds absents de la référence. Le modèle local nommé 4B annonçait
4.7B dans ses métadonnées ; il n’a pas été chargé. Le tableau ci-dessous présente les notes obtenues.

## Licences vérifiées

| Élément | Source primaire et licence |
| --- | --- |
| StableGen | [Extension officielle](https://github.com/sakalond/StableGen), GPL-3.0-or-later |
| SDXL base 1.0 | [Texte du modèle](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/LICENSE.md), CreativeML Open RAIL++-M du 26/07/2023 : usage commercial possible, restrictions d'usage à respecter |
| IPAdapter Plus SDXL ViT-H | [Modèle officiel](https://huggingface.co/h94/IP-Adapter), Apache-2.0 |
| ControlNet profondeur SDXL | [Xinsir](https://huggingface.co/xinsir/controlnet-depth-sdxl-1.0), Apache-2.0 |
| Encodeur CLIP ViT-H | [LAION](https://huggingface.co/laion/CLIP-ViT-H-14-laion2B-s32B-b79K), MIT, utilisé dans les poids IPAdapter |
| TRELLIS.2 | [Microsoft](https://github.com/microsoft/TRELLIS.2), MIT ; vérifier aussi les dépendances et poids associés |
| DINOv3 | Licence Meta DINOv3, distincte de MIT ; accès/consentement antérieurs consignés lors de la préparation des poids ; licence et provenance de l'archive conservées |

Qwen Image Edit est indiqué Apache-2.0 dans sa [fiche officielle](https://huggingface.co/Qwen/Qwen-Image-Edit),
mais n'est pas le moteur de texture de cette recette. FLUX.1-dev est exclu.
La licence de l'extension ne remplace pas celle des poids. L'absence du mode
Native est prouvée par le graphe et les traces ; elle ne constitue pas à elle
seule un avis juridique sur toute redistribution future d'un paquet de modèles.

Pour une autre identité ou un objet : nouveau dossier réservé sur C:, mêmes versions
vérifiées, nouvelle fiche et son détourage, consigne adaptée dans le script,
nouvelle mesure et nouveau jugement. Ne pas réutiliser une texture de Lisa,
ni inférer la qualité de la prochaine génération à partir de celle-ci.


## Résultats mesurés du 18 octobre 2026

| Cas | Pixels très sombres, quatre vues | Ressemblance globale /20 | Finition globale /20 |
| --- | ---: | ---: | ---: |
| Original | 8,2783 % | 10 | 2 |
| A — Maillage nettoyé et repeint | 1,5180 % | 12,5 | 10,75 |
| B — nouvelle forme et projection SDXL | 1,5054 % | 12,5 | 10,5 |

Verdict **PARTIEL** : grandes taches supprimées, seuil artistique de 16/20 non
atteint. Les deux visages reçoivent 14/20 en ressemblance et 12/20 en finition.
Le nettoyage et le texturage changent ensemble ; le gain ne mesure pas SDXL
seul. La référence approuvée n’offrant qu’une face, les profils et dos restent
partiellement interprétés. Les trois GLB et les planches sont livrés même sous
le seuil. Il reste à traiter la fidélité du visage et la netteté des matières.
