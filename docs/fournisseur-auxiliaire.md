# Fournisseur des appels auxiliaires

Un tour Code Buddy peut, en plus du modèle choisi, lancer des appels courts : extraction de leçons, candidats de mémoire, consolidation, classification, résumé de compaction, réflexion. Ces appels envoyaient le transcript au premier compte connecté, souvent ChatGPT OAuth (`gpt-6-sol`), même quand la session utilisait un autre fournisseur (`-m` + `GROK_BASE_URL`).

## Règle

1. **Rôle explicite** — si l'utilisateur a nommé un fournisseur pour ce rôle, lui seul est utilisé. S'il n'est pas configuré, l'appel est abandonné (pas de repli vers un autre compte).
2. **Session** — sinon, la clé, l'URL et le modèle du client de la session (publiés par l'agent). En `-p`, le flush de fin de session reçoit aussi ce client, mais il ne s'en sert que si aucun rôle explicite ne l'emporte et si `CODEBUDDY_LOCAL_ONLY` l'autorise.
3. **Ambiant** — seulement s'il n'y a ni rôle ni session : le fournisseur configuré sur la machine (variables, connexion, puis fournisseur local enregistré par `buddy onboard`). Un login ChatGPT peut alors servir, parce que c'est le seul fournisseur.
4. **Sinon** — l'appel n'a pas lieu et le message dit quoi régler. Aucun autre fournisseur ne le remplace.

`CODEBUDDY_LOCAL_ONLY=true` (alias `CODEBUDDY_LLM_LOCAL_ONLY`) n'autorise ensuite que cet ordinateur : `localhost`, `127.0.0.1`, `::1`. C'est l'adresse qui décide, pas le nom du fournisseur : un Ollama distant est refusé, comme un nom `.local` ou une adresse privée, parce que la demande quitte la machine. La même règle s'applique à l'image et à la vidéo, à la flotte autonome et au repli entre fournisseurs. Ce réglage ne bloque pas le modèle principal que vous choisissez vous-même.

Un `*_MODEL` seul ne change pas de fournisseur : il remplace le modèle de la session (ou de l'ambiant).

## Fonctions concernées

Les sous-agents (`spawn_subagent`, `spawn_parallel_agents`), `/think` et l'outil `reason`, `/agents`, `/swarm` et `/team`, la réparation automatique, `/parallel research`, les fonctions IA des scripts, l'OCR par un modèle, l'analyse d'une vidéo, les outils d'agent du serveur MCP, les tâches planifiées et le battement utilisent le **modèle, l'adresse et la clé de la session, pris ensemble**. Ils demandaient auparavant un modèle Grok, ou refusaient sans `GROK_API_KEY`.

Ces fonctions font le travail demandé, pas une petite tâche annexe : le réglage générique `CODEBUDDY_AUXILIARY_*` ne les déplace pas. Seul leur propre rôle le fait : `SUBAGENT`, `REASONING`, `AGENTS`, `RESEARCH`, `SCRIPT`, `MCP_AGENT`, `CRON`, `HEARTBEAT`, `GOAL_JUDGE`.

Le modèle est celui choisi dans la session (`-m`, `/model`). Sans session, c'est la variable du fournisseur (`OPENAI_MODEL`, `OLLAMA_MODEL`…), puis son défaut ; sur Ollama ou LM Studio, un modèle réellement installé dès que la liste du serveur est connue. `GROK_MODEL` ne sert que chez xAI ou au serveur nommé par `GROK_BASE_URL` ; ailleurs, une ligne d'avertissement dit quelle variable utiliser.

Lire une image (rôle `VISION`) : le modèle de la session s'il lit les images, sinon `CODEBUDDY_MODEL_VISION`, sinon le modèle de vision du même fournisseur dans les données (`CODEBUDDY_VISION_MODEL` pour Ollama).

## Quelle clé pour quelle adresse

Une clé ne part qu'à l'adresse de son propre service. Dans l'ordre : la clé écrite à côté de l'adresse (`*_BASE_URL` et `*_API_KEY`), la clé du service qui répond à cette adresse, sinon une valeur factice pour un serveur de cet ordinateur ou du réseau privé. Dans les autres cas, rien n'est envoyé et le message nomme la variable à régler. Une clé écrite sans son adresse est refusée aussi.

Cela vaut pour `CODEBUDDY_VIDEO_ANALYSIS_*`, `CODEBUDDY_VIDEO_CLOUD_*`, `CODEBUDDY_VISION_*`, `CODEBUDDY_IMAGE_*`, `CODEBUDDY_VIDEO_*` et la chaîne de repli `fournisseur:modèle@http://hôte`. La clé donnée au serveur LSP ou à `--api-key` du serveur JSON-RPC est une clé xAI : elle part chez xAI.

## Réglage

Pour un rôle (`LESSONS`, `MEMORY`, `COMPRESSION`, `CONSOLIDATION`, `RELATION`, `SKILLS`, `TOOLS`, `VERIFICATION`, …) :

```bash
CODEBUDDY_AUXILIARY_LESSONS_PROVIDER=openrouter
CODEBUDDY_AUXILIARY_LESSONS_MODEL=deepseek/deepseek-v4.1-flash
CODEBUDDY_AUXILIARY_LESSONS_BASE_URL=https://openrouter.ai/api/v1
CODEBUDDY_AUXILIARY_LESSONS_API_KEY=...
```

Les alias `AUXILIARY_<ROLE>_*` sont lus aussi. Le réglage générique `CODEBUDDY_AUXILIARY_PROVIDER|MODEL|BASE_URL|API_KEY` s'applique à tous les rôles qui n'ont pas le leur.

Sans aucun de ces réglages, une session `buddy -p -m deepseek/deepseek-v4.1-flash` avec `GROK_BASE_URL=https://openrouter.ai/api/v1` garde les extractions de fin de session sur ce même endpoint. Pour les couper entièrement : `CODEBUDDY_SESSION_END_FLUSH=false` et `CODEBUDDY_MEMORY_AUTO_PROPOSE=false`.

L'ordre `buddy -p -m <modèle> "prompt"` est celui de la flotte. Commander prenait `-m` comme texte de `-p` : le modèle n'était pas posé, `loadApiKey` retombait sur ChatGPT OAuth, et le nom du modèle était quand même lu dans `argv`. La session entière partait alors chez ChatGPT. `-p` suivi d'une option devient le commutateur interne `--headless` ; `buddy -p "prompt"` reste inchangé.

Les commandes qui *sont* la session (`buddy research`, `buddy flow`, le serveur) continuent de choisir leur fournisseur principal par le catalogue. Elles ne réutilisent pas une route auxiliaire laissée par un autre processus.
