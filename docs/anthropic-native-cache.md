# Anthropic Messages et cache de prompt

Code Buddy utilise le SDK Anthropic et `/v1/messages` lorsque l'URL est
`https://api.anthropic.com` ou `https://api.anthropic.com/v1`. OpenRouter et les
passerelles restent sur leur transport habituel. Pour revenir explicitement au
transport OpenAI compatible, définir `CODEBUDDY_ANTHROPIC_NATIVE=false` avant de
créer le client. Ce repli ne promet pas de cache Anthropic.

## Préfixe et contexte

Les outils sont triés et leurs schémas sont canonisés. Le catalogue disponible au
premier tour est conservé pendant la session, y compris à la reprise sur le même
modèle. La sélection RAG ne le remplace plus entre deux questions. Un outil MCP
chargé après ce premier tour demande une nouvelle session. Les restrictions
d'outils restent prioritaires ; une modification explicite des autorisations ou
du modèle peut donc modifier le préfixe. Le premier envoi peut contenir davantage
d'outils qu'une sélection RAG courte.

Le système commence par les instructions stables de l'application. Leur dernier
bloc porte `cache_control: {type: 'ephemeral'}`. Le cache automatique de requête
est également activé : deux emplacements utilisés normalement, quatre au maximum.
Les données variables du dépôt, de date, mémoire, leçons et tâches sont ajoutées
au tour courant. Les anciens tours et blocs de réflexion signés sont conservés.
La sauvegarde du transcript utilise le stockage de messages existant, et son
chiffrement lorsqu'il est activé ; aucune signature ne va dans les métadonnées.

Les systèmes en cours de conversation sont activés uniquement pour les familles
reconnues par `getAnthropicCapabilities` : Fable/Mythos 5 et 5.1, Opus 4.8, 5 et
5.5, Sonnet/Haiku 5.5. Les modèles plus anciens ou inconnus gardent leur système
dans le champ supérieur ; ils ne bénéficient pas de la même stabilité des
contextes dynamiques. La liste suit la
[documentation Anthropic](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages).
Une compaction ou un changement de modèle est une rupture possible du préfixe ;
la persistance du cache à travers ces opérations n'est pas garantie.

## Mesure

`CACHE_TRACE=true` journalise des empreintes après sérialisation par le SDK :
corps exact, outils, système et messages, positions des marqueurs, modèle,
réflexion/effort et limite de sortie. `getAnthropicCacheDiagnostics()` expose les
40 derniers événements. Les événements de réponse contiennent le `request-id` et
les compteurs renvoyés par le fournisseur. Le contenu du prompt, les signatures
et la clé API ne sont pas journalisés par cette instrumentation.

- `R = cache_read_input_tokens` : entrée lue du cache.
- `W = cache_creation_input_tokens` : entrée écrite dans le cache.
- `U = input_tokens` : entrée hors cache.
- `prompt_tokens = R + W + U`, `completion_tokens = output_tokens`.

`stablePrefixSha256` empreinte le tableau `[outils, blocs système stables]`
extrait du corps sérialisé. `bodySha256` empreinte les octets du corps entier.
Le cache automatique avance avec l'historique : son suffixe varie normalement.
Les prix affichés par le suivi de coût générique ne constituent pas une mesure
de la remise du cache. Une empreinte stable ne prouve pas une lecture serveur :
seuls les compteurs fournisseur le montrent. Voir le
[fonctionnement du cache](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

## Preuve locale sans API

Depuis le dépôt, avec un HOME isolé sous un dossier dont le nom contient `cb-anthropic-natif` :

```bash
work=$(mktemp -d "${TMPDIR:-/tmp}/cb-anthropic-natif.XXXXXXXX") || exit 1
QA_ARTIFACTS="${QA_ARTIFACTS:-$work/preuves}"
mkdir -p "$work/home" "$QA_ARTIFACTS"
HOME="$work/home" \
  node --import tsx scripts/verify-anthropic-native-cache.ts "$QA_ARTIFACTS"
```

La sonde lance la vraie CLI dans un projet synthétique, interdit les sockets du
processus enfant et remplace le transport. Elle vérifie le résultat réel de
`view_file`, deux échanges, les octets du préfixe stable et l'historique conservé.
Elle compare le repli compatible au transport natif, sauvegarde les requêtes,
réponses, commandes et sorties, puis supprime son projet temporaire. Les usages
et signatures du faux fournisseur sont synthétiques. Aucun gain facturé ni
validation de signature par Anthropic ne peut être déduit de cette sonde.
