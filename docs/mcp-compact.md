# Mode compact du serveur MCP

Activer explicitement le mode compact pour le serveur entrant :

```bash
CODEBUDDY_MCP_COMPACT=true buddy mcp serve
```

Seule la valeur exacte `true` active ce mode. Sans cette variable, ou avec
`false`, la réponse `tools/list` conserve le catalogue historique, ses schémas,
ses annotations et son ordre.

Le catalogue annoncé contient cinq outils usuels (`view_file`,
`list_directory`, `search`, `read_file`, `find_symbols`), lorsque ces outils
sont disponibles et autorisés, puis `tool_search` et `tool_call`. Une sélection
`--tools` peut donc réduire ce nombre. Les deux outils génériques restent
annoncés pour permettre la découverte du catalogue sélectionné.

`tool_search` utilise le moteur BM25 existant et les mots-clés du catalogue
de métadonnées. Il cherche uniquement dans les outils exécutables autorisés
par la configuration du serveur. Il retourne un objet JSON `tools` contenant
les noms, descriptions, schémas d'entrée, annotations et scores. La recherche
ne fait aucun appel au modèle ni au réseau.

```json
{"name":"tool_search","arguments":{"query":"lire fichier","max_results":3}}
```

`max_results` est un entier de 1 à 50 (défaut 5). La requête comporte de 1 à
4 096 caractères. Appeler ensuite le nom trouvé avec ses arguments d'origine :

```json
{"name":"tool_call","arguments":{"name":"read_file","arguments":{"path":"README.md"}}}
```

L'appel générique valide le schéma cible, puis utilise le même callback que
l'appel direct. Il conserve les résultats MCP, la validation de l'adaptateur,
le confinement des écritures, les chemins protégés, le refus d'une escalade
shell non confinée et la confirmation MCP. Les outils supplémentaires
historiques sont aussi accessibles lorsqu'ils sont autorisés. Les noms
inconnus, désactivés, filtrés ou récursifs (`tool_call`, `tool_search`) sont
refusés. Les callbacks de tâches MCP futurs exigent un appel direct.

Le mode compact modifie la découverte, pas les permissions : `--allow-write`,
`CODEBUDDY_MCP_ALLOW_WRITE`, `--tools` et `CODEBUDDY_MCP_TOOLS` continuent de
définir les cibles autorisées. Les appels directs aux outils autorisés restent
possibles. Les ressources et prompts MCP restent disponibles.

Pour un client qui attend obligatoirement tous les schémas dans `tools/list`,
laisser le mode désactivé. La réduction de la liste implique une étape de
découverte pour les outils moins usuels ; le gain d'un dialogue complet dépend
de la tâche et du client.

## Recette reproductible

Depuis le dépôt avec ses dépendances installées :

```bash
python3 scripts/verify-mcp-compact.py baseline
python3 scripts/verify-mcp-compact.py compact
python3 scripts/verify-mcp-compact.py after
python3 scripts/verify-mcp-compact.py false
cmp _qa/mcp-compact/artifacts/baseline-wire.json _qa/mcp-compact/artifacts/after-wire.json
cmp _qa/mcp-compact/artifacts/baseline-wire.json _qa/mcp-compact/artifacts/false-wire.json
```

Le profil, l'espace de travail, les réponses exactes, les entrées/sorties et les
mesures restent dans `_qa/mcp-compact/`. La recette lance le vrai `mcp serve`
via le chargeur source `node --import tsx`, utilise le tokenizer
`tiktoken/o200k_base`, puis vérifie une recherche, une lecture et le refus d'un
outil d'écriture non autorisé. Ne pas régénérer la fixture de compatibilité
depuis une implémentation modifiée : elle provient du serveur avant changement.
Après `npm run build`, ajouter `--dist` à une recette (par exemple
`python3 scripts/verify-mcp-compact.py compact-dist --dist`) pour vérifier le
CLI construit.
