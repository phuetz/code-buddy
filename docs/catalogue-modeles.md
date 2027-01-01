# Catalogue de modèles

On règle une partie des modèles dans le TOML déjà utilisé par Code Buddy. Cette page décrit uniquement ce que cette version applique vraiment. Le logiciel conserve aussi des données de modèles livrées avec l’application.

## Fichier lu

Le lecteur du catalogue, le préchargement de `--profile` et l'écriture de `/config set` passent par la même fonction, `resolveUserConfigFile` :

- `CODEBUDDY_CONFIG` s'il est posé (chemin complet du fichier)
- sinon `$CODEBUDDY_HOME/.codebuddy/config.toml` si `CODEBUDDY_HOME` est posée
- sinon `~/.codebuddy/config.toml`

Au démarrage d'une session, `.codebuddy/config.toml` du répertoire courant est analysé à part, puis fusionné par-dessus le fichier précédent. Les valeurs du projet gagnent, champ par champ, pour la session en cours. Elles ne sont pas recopiées dans le fichier utilisateur. `buddy models list --config <fichier>` et `buddy models show <modèle> --config <fichier>` lisent exactement ce fichier.

Un profil nommé s'active avec `buddy --profile <nom>`. `core` et `all` sont intégrés : ils n'ont pas besoin d'être recopiés dans le fichier, et ils ne choisissent pas de modèle. Un profil du fichier peut n'avoir aucun `active_model` : la session démarre quand même.

## Surcharge des modèles du catalogue fournisseurs

**Le modèle par défaut d’un fournisseur se règle à un seul endroit**, `provider-models.json`. Quelques fonctions ont depuis toujours un autre défaut livré (pairs de la flotte, démarrage guidé, plugin Ollama) : il est dans `fallbacks.json`, et votre réglage passe avant. Le changer dans la surcharge ci-dessous vaut pour la CLI, l’assistant de démarrage, la flotte, le serveur et le plugin Ollama. Une ancienne surcharge `defaults`, `onboarding`, `peerChatDefaults`, `serverModels` ou `ollamaPluginDefault` dans `fallbacks.json` reste lue et l’emporte pour le nom qu’elle fixe.

Les défauts et listes livrés se trouvent dans `src/config/data/provider-models.json`. Au démarrage, une surcharge partielle facultative est lue dans `$CODEBUDDY_HOME/.codebuddy/models/provider-models.json`, ou sous `HOME` si `CODEBUDDY_HOME` est absent. Par exemple :

```json
{ "openai": { "defaultModel": "mon-modele", "models": ["mon-modele"] } }
```

Seuls les fournisseurs présents dans la table livrée et les champs `defaultModel` et `models` sont acceptés. Les chaînes et listes doivent être non vides. Une surcharge illisible ou invalide est ignorée en entier avec un avertissement ; les données livrées restent utilisées. Redémarrer après modification. Elle concerne le catalogue fournisseurs, sans remplacer les choix explicites de modèles ou de rôles.

## Contexte, sortie, vision, outils, raisonnement et prix

Un modèle qui vient de sortir fonctionne sans rien régler : le menu lit la liste du fournisseur, et ses limites viennent de la première source qui les donne.

1. **Votre fichier** `~/.codebuddy/models/model-capabilities.json` (sous `CODEBUDDY_HOME` si elle est posée). `CODEBUDDY_MAX_CONTEXT` passe encore avant pour le contexte.
2. **Le fournisseur** (Anthropic, Gemini, Mistral, abonnement ChatGPT, OpenRouter, Groq, vLLM…), pour cette adresse seulement : le même nom peut avoir une autre limite en abonnement et par l'API. Anthropic, Gemini et l'abonnement ChatGPT remplacent la table livrée ; les autres, qui publient parfois des valeurs provisoires, complètent seulement une fiche absente.
3. **La table livrée**, puis le **catalogue public** models.dev.
4. **Estimé** : le plus proche parent de la même famille chez le même fournisseur (jamais pour un serveur local, jamais pour un prix).
5. **Repli prudent** : 32 768 jetons de contexte, 4 096 en sortie.

`buddy models show <modèle>` affiche chaque valeur retenue, sa provenance et le chemin du fichier à modifier. `--provider` ou `--base-url` choisit l'adresse.

```json
[
  { "model": "mon-modele*", "contextWindow": 200000, "maxOutputTokens": 32000, "supportsVision": true },
  { "model": "mon-modele-pro", "provider": "openai", "contextWindow": 400000,
    "price": { "inputPerMillion": 2, "outputPerMillion": 8, "cachedInputPerMillion": 0.2 } }
]
```

Champs acceptés : ceux de `src/config/data/model-capabilities.json`, plus `provider` et `price` (USD par million de jetons). `provider` limite l'entrée à un fournisseur. L'ancien format, sans ces deux champs, reste lu. Un fichier invalide est ignoré en entier, avec un message qui donne son chemin et le champ. Un projet ne peut ni remplacer ni compléter ce fichier. Redémarrer après modification.

Un prix que personne ne donne s'affiche « inconnu ». Les plafonds de dépense comptent alors au tarif du plus proche parent, et au moins au tarif prudent livré.

## Ordre réel au démarrage

`loadModel` appelle `resolveStartupModel`. Le premier niveau non vide gagne :

1. `--model` (ou `-m`)
2. `CODEBUDDY_MODEL`, puis `GROK_MODEL`
3. `active_model` du profil demandé, s'il en a un
4. `[model_roles] primary`, ou `active_model` s'il est différent de la valeur du fichier généré
5. la variable de modèle du fournisseur détecté (`OPENAI_MODEL`, `OLLAMA_MODEL`…)
6. le modèle sauvé dans les réglages, s'il est compatible avec le fournisseur détecté : celui du projet approuvé, puis celui gardé pour ce fournisseur (`providerModels`), puis celui de l'utilisateur
7. le modèle par défaut du fournisseur détecté

Le fichier généré contient `active_model = "grok-code-fast"`. Cette valeur ne masque pas le fournisseur détecté. Pour forcer ce modèle, passez `--model`, `CODEBUDDY_MODEL`, ou `[model_roles] primary`.

Si le fournisseur détecté est Ollama et qu'aucun des niveaux 1 à 4 n'est rempli, la sonde historique des modèles installés s'applique encore. `OLLAMA_MODEL`, s'il est posé et absent du serveur, n'est pas remplacé par un autre tag.

Une valeur vide est ignorée. Sans activation de la découverte dynamique, un nom fixé dans la configuration et inconnu du catalogue arrête la session avec `Configuration de modèle invalide`. Aucun autre modèle n'est mis à la place. Un modèle sauvé incompatible avec le fournisseur détecté est ignoré : c'est le comportement historique, le modèle par défaut du fournisseur est alors utilisé.

`CODEBUDDY_MAX_CONTEXT` reste un plafond de fenêtre. Il gagne sur la fiche.

## Ce qu'une entrée de modèle change

`[catalogue] mode = "merge"` est le seul mode. Il est aussi le défaut. Une entrée `[models.<nom>]` ne remplace que les champs qu'elle écrit, et seulement chez les consommateurs suivants :

- `max_context_tokens` (ou `context_window`), `max_tokens` (ou `max_output_tokens`), `reasoning`, `vision`, `tools` : lus par `getModelToolConfig` au démarrage de la session
- `input` ne contient que `text` et `image`. Sans clé `vision`, la présence de `image` pose la vision à vrai. Si `vision` est écrit, c'est lui qui est lu : `input` ne change plus la vision
- `price_per_m_input` et `price_per_m_output`, écrits ensemble : lus par `getModelPricing`

`provider` sur une entrée `[models.*]` reste une colonne historique. Cette version ne s'en sert pas pour choisir le fournisseur de la session. `model_id` écrit dans une entrée `[models.*]` est refusé, sauf s'il répète exactement l'identifiant déjà intégré pour ce nom (les fichiers générés le font, et cela ne change pas le nom envoyé). Pour choisir un modèle, utilisez le nom de la table, un alias ou `primary`. `buddy models show` n'affiche ni le `provider` d'une entrée ni `model_id`.

`[model_roles]` accepte `primary`, `fast`, `vision`, `companion`, `video`, `reasoning` et `a2a`. Les rôles spécialisés sont appliqués avec `CODEBUDDY_DYNAMIC_MODELS=true`. `primary` garde aussi son effet historique au démarrage. `[model_aliases]` est résolu avant le catalogue, au moment du choix ci-dessus et dans `buddy models show`. L'ordre des niveaux ne change pas : le premier jeton non vide gagne, puis l'alias est suivi jusqu'au modèle. Une chaîne `a` vers `b` vers un modèle connu aboutit à ce modèle. Un alias intégré (`sonnet`, `opus`, `haiku`, `gpt4`, `gpt-5.6`, `gemini`, `grok`, `flash`, `mini`) est surchargeable : la configuration remplace la cible intégrée, et `CODEBUDDY_ALIAS_<NOM>` ne reprend pas le dessus. Une cible inconnue, une boucle, ou un fournisseur qu'un alias ne peut pas choisir, arrête la session. Aucun autre modèle n'est mis à la place. Ces alias ne s'ajoutent pas à `/switch`.

Un alias peut être un nom, ou une table `model`, `provider` et `base_url`. Sans `provider` ni `base_url`, la clé et l'URL détectées restent celles de la session. Avec `provider`, la session utilise la clé d'environnement de ce fournisseur et son URL par défaut, sauf si `base_url` est écrit : cette URL est alors celle de la session. La clé n'est pas écrite dans le fichier. Avec `base_url` sans `provider`, la clé trouvée sur la machine ne sert que si cette URL est la sienne ; un serveur local ou privé n'en demande pas. Si la clé manque, la session ne démarre pas et n'emprunte pas la clé d'un autre fournisseur. Une clé ou une URL données sur la ligne de commande restent prioritaires. Une clé seule ne conserve pas l'URL d'un autre fournisseur : l'URL est celle du fournisseur de l'alias, sauf `base_url` ou URL explicite. Un alias ne sélectionne pas une connexion par jeton enregistrée sur la machine.

`/config set` relit uniquement le fichier utilisateur résolu ci-dessus, y applique la clé demandée, puis réécrit ce document. La configuration du projet n'entre pas dans cette écriture. Les clés déjà présentes sont conservées, y compris `surface`, `llm`, `model_pairs`, `agent.architect_model`, `agent.editor_model` et `tool_config.*.settings`. Cette réécriture n'ajoute aucune clé absente du fichier, sauf la clé que la commande modifie. `[catalogue]`, `[model_roles]`, `[model_aliases]` et `[profiles.*]` suivent la même règle.

## Ce que cette version ne fait pas

- pas de `mode = "replace"`
- pas de rôle `compact` ni de `mode = "replace"`
- pas de cache de fenêtre mesurée : les GET découvrent les identifiants et les capacités annoncées par Ollama ; les fenêtres restent celles des tables livrées ou du TOML
- les API natives Gemini/Anthropic et le catalogue OAuth ChatGPT conservent leur protocole propre ; le refresh de cette tranche couvre `/models` compatible OpenAI et `/api/tags` Ollama

## Lecture du choix actif

`buddy models list` et `buddy models roles` indiquent le modèle principal et sa
provenance, par exemple `[ollama; settings]` pour un choix enregistré. Le calcul
suit le démarrage sans lancer de sonde. Quand seul le serveur Ollama est connu,
la vérification attend la première question. La commande `buddy provider use ollama`
permet de choisir et d’enregistrer un modèle installé sans éditer de fichier.

Un modèle enregistré avec un fournisseur ne s’applique qu’à lui. Avec un autre
fournisseur actif dans le terminal, ou sans fournisseur enregistré,
`buddy provider model <nom>` conserve le choix principal et enregistre le nouveau
choix dans `providerModels`. `buddy doctor --fix` suit la même règle : il ne
remplace ni le fournisseur enregistré, ni une adresse enregistrée avec sa clé.
Arrêter les processus concernés au préalable. [Risque de téléchargement d’un modèle Ollama et de suppression de fichiers `.lock` et `.pid` sans confirmation](install.md#before-automatic-repairs).
`buddy server` et les commandes sans session lisent le même modèle enregistré.

Un modèle nommé seul, sans fournisseur, va là où sa famille convient :
`gpt-6.2-sol` chez OpenAI, `gemini-2.5-pro` chez Gemini. Une étiquette Ollama
avec sa taille (`qwen3:8b`, `gpt-oss:20b`) reste sur un serveur local, ou va à un
proxy placé à l’adresse du fournisseur (`OPENAI_BASE_URL`).

Un modèle que vous nommez est toujours accepté : `-m`, `/model`, `/new`, `/switch`,
le menu, `buddy provider model` et `buddy provider use -m`. Un nom d’une autre
famille, ou absent de la liste connue du fournisseur, donne un avertissement, jamais
un refus. Un modèle sorti après cette version fonctionne donc sans fichier à
modifier, aussi avec un abonnement ChatGPT : seul le service peut le refuser.

Un modèle enregistré avec une adresse, sans fournisseur (`buddy --setup`),
appartient au service de cette adresse. L’adresse xAI fait exception : les anciennes
versions l’écrivaient d’office. Une nouvelle adresse ou un nouveau fournisseur
n’hérite pas du modèle du précédent, qui garde le sien. Un modèle enregistré sans
fournisseur, qu’aucune connexion choisie ne sert, est retiré quand une nouvelle
adresse est enregistrée sans modèle, et un avertissement le nomme.

Un serveur que Code Buddy ne connaît pas (`--base-url`, adresse de
`buddy --setup`) garde ses propres modèles, sous le nom `custom`, commun à tous ces
serveurs. Un nom d’une famille connue, écrit seul dans le projet, ne lui est envoyé
que si aucun modèle n’a été choisi pour lui, et un choix fait pour lui ne le remplace
jamais. Sans `-m` et sans aucun de ces modèles, la session lui envoie encore celui de
la connexion trouvée sur la machine.

Dans un projet approuvé dont `.codebuddy/settings.json` contient déjà `model`,
`buddy provider use` et `buddy provider model` y mettent aussi à jour ce modèle,
avec son fournisseur dans `modelProvider`. Le modèle du projet passe avant celui
de l’utilisateur, pour ce fournisseur seulement. S’il a été choisi pour un autre
fournisseur, il est conservé et le nouveau choix va dans les réglages de
l’utilisateur. `/model` et `/new <modèle>` changent la session en cours et
enregistrent de même son fournisseur. Quand il n’est pas connu et que quelque chose
est déjà enregistré, rien n’est écrit : le choix reste actif dans la session et un
message le dit. Sans fournisseur ni adresse enregistrés, `buddy provider model`
garde le nom seul, qui sert là où sa famille convient. Une version antérieure à la 2.4.0
signale `providerModels` et `modelProvider` comme des clés inconnues, sans les
effacer.
Un nom explicite peut être plus récent que le catalogue local.

La rêverie utilise le choix rapide explicite, puis le modèle rapide livré pour
le fournisseur actif. Sans l’un ni l’autre, elle reprend le modèle de session.
Le raisonnement de `/think` suit la session, sauf réglage
`CODEBUDDY_AUXILIARY_REASONING_*`.

La vision suit les réglages `CODEBUDDY_AUXILIARY_VISION_*`. Sinon, elle garde le
modèle de session s’il lit les images. Pour un modèle texte, elle vérifie
`CODEBUDDY_MODEL_VISION`, puis `CODEBUDDY_VISION_MODEL` sur Ollama, avant le
choix de vision du fournisseur. Un repli affiché ne garantit pas son installation.

Les écrans sont en anglais par défaut. Utilisez `CODEBUDDY_LOCALE=fr` pour le français.

## Découverte et rôles (opt-in)

```bash
CODEBUDDY_PROVIDER=ollama OLLAMA_HOST=http://127.0.0.1:11434 buddy models refresh
CODEBUDDY_DYNAMIC_MODELS=true CODEBUDDY_PROVIDER=ollama buddy models roles
buddy models refresh ollama --force
```

Le cache JSON daté, sans clé, est sous `$CODEBUDDY_HOME/.codebuddy/models-cache/` (sinon HOME), avec une identité fournisseur + URL et un TTL de 60 minutes. Le catalogue livré est la base, le cache le complète, un refresh expiré (ou `--force`) consulte le réseau via le même inventaire que `provider models`. Une panne conserve l’ancien cache ou l’instantané livré. Aucun appel d’inférence. Les lecteurs de rôles, `list` et `show` ne déclenchent aucun réseau. L’expiration ne lance pas de tâche en arrière-plan : relancer `refresh`.

Ordre spécialisé : option explicite de la surface → `CODEBUDDY_MODEL_<ROLE>` → `[model_roles]` TOML (profil demandé, puis global) → modèles du cache de ce fournisseur/URL → repli central de compatibilité. Sans activation, les choix historiques sont conservés. Au démarrage CLI, les niveaux explicites existants 1 à 6 restent prioritaires ; les rôles interviennent avant le défaut détecté. Sans cache Ollama, sa sonde historique reste en place. `models roles --profile <nom>` montre le rôle du profil.

Un choix explicite absent du cache est conservé avec un avertissement et jusqu’à cinq candidats proches. L’ordre automatique est déterministe : capacité rapide/économique connue pour `fast`, puis capacité conversationnelle connue, puis identifiants en ordre naturel décroissant. Les familles embedding, transcription, synthèse vocale, modération et génération d’images sont exclues des choix automatiques. Les capacités natives `completion`/`chat`, lorsqu’elles sont fournies, priment sur le nom d’un alias. Cet ordre ne prouve ni la qualité ni la récence d’un modèle ; configurer le rôle pour un choix maîtrisé. `vision` et `reasoning` exigent une capacité annoncée par Ollama ou connue dans les tables ; aucune capacité inconnue n’est devinée. Les GET ne prouvent pas le support vidéo : `video` nécessite une préférence explicite, sinon son repli historique chez Gemini reste en place. Les replis par surface ne changent pas de fournisseur.



Les alias de rôles sont acceptés si leur fournisseur reste celui du transport de la surface. Un alias qui exige un autre fournisseur est refusé explicitement.

```bash
buddy models list --config ./config.toml
buddy models show grok-4 --config ./config.toml
```

## Exemple

Aucune clé secrète. Les adresses ne sont pas nécessaires ici : le fournisseur de la session reste celui qui est détecté.

```toml
[catalogue]
mode = "merge"

[model_roles]
primary = "exemple-principal"

[model_aliases]
best = "exemple-principal"

[model_aliases.atelier]
model = "exemple-rapide"
provider = "openai"
base_url = "https://models.example/v1"

[models.exemple-principal]
max_context_tokens = 128000
max_tokens = 8192
reasoning = true
vision = false
tools = true
input = ["text"]
price_per_m_input = 0
price_per_m_output = 0

[models.exemple-rapide]
max_context_tokens = 32000
reasoning = false
vision = false
tools = true

[models.grok-4]
max_context_tokens = 128000

[profiles.rapide]
active_model = "exemple-rapide"
```

Sans `--model` ni variable d'environnement, `buddy --profile rapide` utilise `exemple-rapide`. Sans profil, `primary` choisit `exemple-principal`. `best` désigne le même modèle. `atelier` désigne `exemple-rapide` et, pour cette session, la clé du fournisseur `openai` avec l'URL écrite. Le `provider` de `[models.exemple-principal]` ne change toujours pas le fournisseur.

Exemple de préférences spécialisées :

```toml
[model_roles]
fast = "mon-modele-rapide"
companion = "mon-modele-compagnon"
video = "mon-modele-video"
```

`models roles` affiche les défauts des surfaces raccordées : compagnon sur ChatGPT, vidéo cloud sur Gemini, pont A2A sur Ollama. `--provider` et `--base-url` inspectent les rôles de session ; ils ne changent pas ces transports imposés. Les options d’un appel futur ne sont pas connues de cette commande.

Quand `/api/tags` fournit `capabilities`, le cache conserve cette liste et en tire `chat` (completion/chat), `vision`, `tools` et `reasoning` (thinking). Une capacité absente d’une liste fournie vaut faux ; sans liste, les tables restent le repli. `models show` distingue les capacités découvertes des surcharges TOML, qui restent prioritaires à l’affichage.

Une lecture de cache périmé avertit une seule fois par cache et date, avec la commande `buddy models refresh` à lancer. Les lecteurs (`roles`, `list`, `show`, démarrage) ne font toujours aucun réseau et conservent les choix de secours. Un rafraîchissement renouvelle la date ; une nouvelle expiration pourra être signalée.

L’exemple `docs/config.toml.example` est généré intégralement depuis le schéma ; le test d’exhaustivité vérifie chaque clé. La régénération pour les rôles conserve donc aussi `codexClientVersion`, déjà présent dans le schéma avant cette tranche. Cette ligne ne crée aucun nouveau réglage.
