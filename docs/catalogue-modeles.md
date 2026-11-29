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

Les défauts et listes livrés se trouvent dans `src/config/data/provider-models.json`. Au démarrage, une surcharge partielle facultative est lue dans `$CODEBUDDY_HOME/.codebuddy/models/provider-models.json`, ou sous `HOME` si `CODEBUDDY_HOME` est absent. Par exemple :

```json
{ "openai": { "defaultModel": "mon-modele", "models": ["mon-modele"] } }
```

Seuls les fournisseurs présents dans la table livrée et les champs `defaultModel` et `models` sont acceptés. Les chaînes et listes doivent être non vides. Une surcharge illisible ou invalide est ignorée en entier avec un avertissement ; les données livrées restent utilisées. Redémarrer après modification. Elle concerne le catalogue fournisseurs, sans remplacer les choix explicites de modèles ou de rôles.

## Ordre réel au démarrage

`loadModel` appelle `resolveStartupModel`. Le premier niveau non vide gagne :

1. `--model` (ou `-m`)
2. `CODEBUDDY_MODEL`, puis `GROK_MODEL`
3. `active_model` du profil demandé, s'il en a un
4. `[model_roles] primary`, ou `active_model` s'il est différent de la valeur du fichier généré
5. le modèle sauvé dans les réglages, s'il est compatible avec le fournisseur détecté
6. le modèle par défaut du fournisseur détecté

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

Un alias peut être un nom, ou une table `model`, `provider` et `base_url`. Sans `provider` ni `base_url`, la clé et l'URL détectées restent celles de la session. Avec `provider`, la session utilise la clé d'environnement de ce fournisseur et son URL par défaut, sauf si `base_url` est écrit : cette URL est alors celle de la session. La clé n'est pas écrite dans le fichier. Si la clé manque, la session ne démarre pas et n'emprunte pas la clé d'un autre fournisseur. Une clé ou une URL données sur la ligne de commande restent prioritaires. Une clé seule ne conserve pas l'URL d'un autre fournisseur : l'URL est celle du fournisseur de l'alias, sauf `base_url` ou URL explicite. Un alias ne sélectionne pas une connexion par jeton enregistrée sur la machine.

`/config set` relit uniquement le fichier utilisateur résolu ci-dessus, y applique la clé demandée, puis réécrit ce document. La configuration du projet n'entre pas dans cette écriture. Les clés déjà présentes sont conservées, y compris `surface`, `llm`, `model_pairs`, `agent.architect_model`, `agent.editor_model` et `tool_config.*.settings`. Cette réécriture n'ajoute aucune clé absente du fichier, sauf la clé que la commande modifie. `[catalogue]`, `[model_roles]`, `[model_aliases]` et `[profiles.*]` suivent la même règle.

## Ce que cette version ne fait pas

- pas de `mode = "replace"`
- pas de rôle `compact` ni de `mode = "replace"`
- pas de cache de fenêtre mesurée : les GET découvrent les identifiants et les capacités annoncées par Ollama ; les fenêtres restent celles des tables livrées ou du TOML
- les API natives Gemini/Anthropic et le catalogue OAuth ChatGPT conservent leur protocole propre ; le refresh de cette tranche couvre `/models` compatible OpenAI et `/api/tags` Ollama

## Découverte et rôles (opt-in)

```bash
CODEBUDDY_PROVIDER=ollama OLLAMA_HOST=http://127.0.0.1:11434 buddy models refresh
CODEBUDDY_DYNAMIC_MODELS=true CODEBUDDY_PROVIDER=ollama buddy models roles
buddy models refresh ollama --force
```

Le cache JSON daté, sans clé, est sous `$CODEBUDDY_HOME/.codebuddy/models-cache/` (sinon HOME), avec une identité fournisseur + URL et un TTL de 60 minutes. Le catalogue livré est la base, le cache le complète, un refresh expiré (ou `--force`) consulte le réseau via le même inventaire que `provider models`. Une panne conserve l’ancien cache ou l’instantané livré. Aucun appel d’inférence. Les lecteurs de rôles, `list` et `show` ne déclenchent aucun réseau. L’expiration ne lance pas de tâche en arrière-plan : relancer `refresh`.

Ordre spécialisé : option explicite de la surface → `CODEBUDDY_MODEL_<ROLE>` → `[model_roles]` TOML (profil demandé, puis global) → modèles du cache de ce fournisseur/URL → repli central de compatibilité. Sans activation, les choix historiques sont conservés. Au démarrage CLI, les niveaux explicites existants 1 à 5 restent prioritaires ; les rôles interviennent avant le défaut détecté. Sans cache Ollama, sa sonde historique reste en place. `models roles --profile <nom>` montre le rôle du profil.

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
