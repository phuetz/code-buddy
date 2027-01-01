# Atelier Flow — génération image et vidéo cohérente

Atelier Flow réunit les moteurs image et vidéo existants de Cowork dans un
workspace narratif unique. L'objectif n'est pas de copier un fournisseur, mais
d'ajouter la continuité créative qui manquait entre une génération et la
suivante.

## Workflow

1. Importer des images depuis la médiathèque ou le sélecteur natif.
2. Cliquer un ingrédient pour l'insérer dans le prompt sous la forme `@Nom`.
3. Choisir Texte, Ingrédients ou Images clés.
4. Définir ratio, variantes, durée, caméra, ambiance et voix.
5. Générer avec `media.generateImage` ou `film.produce`.
6. Comparer les variantes dans le Scenebuilder et étendre le plan retenu.
7. Monter les clips vidéo en un film unique ou basculer entre plusieurs projets.

Le compilateur de prompt ajoute les références visuelles, images de début/fin,
mouvement caméra, contrat audio et contraintes d'identité. Les variantes sont
lancées en parallèle et rattachées à la timeline, sans introduire un troisième
moteur média.

Les projets sont enregistrés dans un catalogue local versionné. Le montage final
délègue au cœur `assembleFilm` avec transitions dissolve et ajoute le résultat
comme plan vidéo exportable, sans écraser les clips sources.

Pour la vidéo cinématique, les ingrédients locaux sont validés dans le processus
principal (format image, 15 Mo maximum), transformés en références de données et
transmis à `video_generate`. Le moteur `film.produce` reste un fallback distinct
pour les présentations narrées lorsque le fournisseur vidéo est indisponible.

## Architecture

- `FlowIngredientRail.tsx` : bibliothèque filtrable et références `@`.
- `FlowInspector.tsx` : paramètres de génération et images clés.
- `FlowSceneTimeline.tsx` : plans, variantes et extension.
- `flow-studio-model.ts` : modèle pur et compilation du prompt.
- `VideoStudioView.tsx` : orchestration des bridges Electron existants.

La conception s'inspire des principes documentés publiquement par Google Flow :
ingrédients réutilisables, Frames to Video, variantes, extension et
Scenebuilder. Références :

- https://support.google.com/flow/answer/16353334
- https://support.google.com/flow/answer/16352836
- https://blog.google/innovation-and-ai/models-and-research/google-labs/flow-updates-february-2026/

Référence visuelle :
[`designs/code-buddy-flow-studio-concept.png`](designs/code-buddy-flow-studio-concept.png).

## Production hybride avec un catalogue compagnon et YouTube

La production commerciale n'utilise pas un moteur unique :

- LongCat sur GPU node anime les avatars parlants et synchronise chaque langue ;
- ComfyUI sur GPU node produit le volume, avec un second poste en secours ;
- Google Flow/Veo est réservé aux plans publics `safe` sans parole : variations,
  plans cinématiques et quelques plans premium ;
- les médias `sensual` et `explicit` restent sur l'infrastructure contrôlée par le
  projet et ne sont jamais envoyés dans le pipeline YouTube/Flow.

Le routage est défini par `src/tools/video/hybrid-video-router.ts`. Le paquet
Flow est un handoff assisté par navigateur : il ne tente pas de transformer les
crédits de l'abonnement Google AI Ultra en crédits API, ne se connecte pas au
compte et ne publie rien automatiquement.

Le processus de production décrit ici utilise des scripts non distribués.
Pour les commandes disponibles dans le dépôt, voir le [guide du pilote Flow](google-flow-driver.md).
Vérifier les sources, les durées, les empreintes et les droits des voix avant le montage. Le
registre reste local dans `~/.codebuddy/voice-rights-registry.json`. Le fichier
[`specs/voice/voice-rights-registry.example.json`](specs/voice/voice-rights-registry.example.json)
est volontairement non approuvé : chaque profil doit être relié à une preuve de
licence réellement revue avant d'obtenir le statut et le scope commerciaux.

Après rendu, le gate technique vérifie le master vertical, les trois clips, les
droits, les codecs, l'audio, les images noires, le VTT et tous les SHA-256. La revue humaine précède la création du bundle privé.

Le bundle porte toujours `visibility: private` et `autoPublish: false`. Il ne
contient aucun client OAuth ni action d'upload.

Grille Google AI Ultra constatée le 18 juillet 2026 : Lite 5 crédits, Fast 10,
Quality 100, et mise à l'échelle 4K +50 par génération. Quality accepte seulement
8 secondes. Les limites peuvent changer : l'interface Flow reste la source de
vérité avant validation humaine du lot.

Référence officielle :
[gérer les crédits Google Flow](https://support.google.com/flow/answer/16526234?hl=fr).
