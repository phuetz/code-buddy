# Hooks utilisateur

Configurez les hooks du workspace dans `.codebuddy/hooks.json` :

```json
{
  "hooks": {
    "PreToolUse": [
      { "type": "command", "command": "node scripts/check-tool.cjs", "if": "bash" }
    ]
  }
}
```

Les handlers `command` reçoivent le contexte JSON sur stdin. Les handlers `http`
le reçoivent par POST à leur `url`. Le filtre facultatif `if` compare le nom de
l'outil (égalité ou sous-chaîne). `timeout` est exprimé en millisecondes,
avec une valeur par défaut de 10 000.

## Décisions JSON

Une commande avec code de sortie 0 ou une réponse HTTP réussie peut renvoyer :

```json
{ "decision": "block", "reason": "Cette action est interdite par le projet." }
```

Les champs `decision` et `permissionDecision` sont reconnus à plat ou sous
`hookSpecificOutput`. La forme de permission suivante est également reconnue sous
`hookSpecificOutput` :

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Cette commande doit être revue."
  }
}
```

| Valeur | Résultat du manager |
|---|---|
| `decision: "block"` | Refus, avec `reason` ou le JSON comme retour |
| `permissionDecision: "deny"` | Refus, avec `permissionDecisionReason`, puis `reason`, puis un message par défaut |
| `permissionDecision: "ask"` | Refus avec le message « Hook requires explicit approval » et la raison disponible |
| `decision: "allow"` / `"approve"`, `permissionDecision: "allow"` / `"defer"`, absence de décision | Poursuite des contrôles habituels de permissions |

Les décisions ignorent la casse et les espaces autour de la valeur ; toute décision présente inconnue ou non textuelle, ainsi qu'un `hookSpecificOutput` non objet, entraîne un refus explicite « décision de hook inconnue : … ». Cela inclut `decision: null` : omettez le champ pour ne pas donner d'avis.

Une racine JSON non objet (`null`, `true`, nombre, chaîne, tableau) est du texte :
elle laisse poursuivre avec un avertissement par défaut. Ainsi `jq -r .absent`,
qui affiche `null` pour une clé absente du contexte reçu sur stdin, ne bloque pas.
Les clés dupliquées suivent `JSON.parse` : la dernière valeur gagne.

Un refus à l'un des deux niveaux prime sur une autorisation à l'autre niveau.
Un `deny` prime sur un `ask`. Le premier refus arrête les handlers suivants.
Les champs `updatedInput` et `additionalContext` sont récupérés à plat ou sous
`hookSpecificOutput` ; les champs imbriqués priment pour une sortie autorisée.
Un refus efface aussi tout `updatedInput` accumulé par un hook précédent.
Leur usage dépend de l'appelant : l'adaptateur actuel `PreToolUse` transmet
uniquement `allowed` et `feedback` ; les outils mémoire appliquent `updatedInput`.

`ask` ne déclenche pas de boîte de confirmation : le contrat des hooks ne porte
qu'un booléen `allowed` et ne dispose pas d'un canal d'approbation commun.
L'action reste donc bloquée. Une approbation humaine doit être reflétée dans
la politique du hook avant de relancer l'action. Ce choix évite qu'une
autorisation de session ou un mode automatique transforme `ask` en `allow`.

## Codes de sortie et erreurs

Une commande sortant avec code 2 bloque et transmet stderr, à défaut stdout,
à défaut « Blocked by hook ». Un HTTP 403 bloque et transmet le corps.
Ces décisions de transport priment sur le JSON. Les autres codes non nuls,
les autres erreurs HTTP, les erreurs réseau, les délais dépassés et le JSON
invalide conservent leur comportement historique : avertissement si applicable,
puis poursuite des contrôles habituels. Une sortie JSON non analysable mentionnant `block` ou `deny` produit un avertissement sans bloquer. Le texte sans JSON est accepté. Par défaut, le délai HTTP se termine à la réception
des en-têtes : la lecture du corps reste sans limite de temps et sa décision
s’applique même si le corps se termine après le délai configuré.

## Mode strict (désactivé par défaut)

Activez `CODEBUDDY_HOOKS_STRICT=true` pour tous les handlers commande/HTTP,
ou `"failClosed": true` sur un handler dans `.codebuddy/hooks.json` :

```json
{ "type": "command", "command": "node scripts/check-tool.cjs", "failClosed": true }
```

Le mode strict refuse l'action avec une raison explicite et un avertissement si
le délai est dépassé, si la commande sort avec un code autre que 0 ou 2 (ou ne
peut pas démarrer), si HTTP échoue ou renvoie un code hors 2xx, si le JSON est
illisible ou entouré de texte, ou si sa racine n'est pas un objet. Une sortie
contenant un caractère de remplacement UTF-8 ou un NUL brut est également
refusée comme illisible. En strict seulement, le délai HTTP couvre les en-têtes et la lecture du corps.
Une sortie vide, du texte ordinaire sans JSON et un objet JSON sans refus restent
acceptés, y compris `[INFO] vérification ok` et `fichier {src/a.ts} vérifié`.
En cas d’échec d’analyse, le mode strict reconnaît le JSON si la sortie commence
par `{` (après les espaces), ou contient `{` suivi d’une clé entre guillemets,
même après du texte et sans clé de décision (`updatedInput`, `additionalContext`, etc.).
Les horodatages et listes textuelles (`[2026-…]`, `[1/3]`, `[ ]`, `[]`, `[-]`)
restent acceptés ; une racine tableau analysable reste refusée. Les codes 2 et HTTP 403 bloquent dans les deux modes.

Le drapeau global prime : `"failClosed": false` ne désactive pas
`CODEBUDDY_HOOKS_STRICT=true`. Un handler strict ne rend pas les suivants stricts.
Un refus strict arrête les handlers suivants et efface `updatedInput` accumulé.
Le refus n'empêche effectivement l'action que sur les événements dont l'appelant
applique `allowed`, indiqués ci-dessous. La compaction synchrone consultative et
les handlers `prompt`/`agent` n'utilisent pas ce protocole de sortie commande/HTTP.

## Événements réellement appliqués

- `PreToolUse` : le moteur vérifie le refus avant d'exécuter l'outil.
- `BeforeMemoryWrite` : les outils `remember` et `replace_memory` refusent l'écriture.
- `BeforeScheduledDelivery` : le pont cron refuse la livraison.
- `PostToolUse`, `PostToolUseFailure`, `SessionStart`, `SessionEnd` et
  `AfterRunComplete` : observation ; l'appelant n'applique pas `allowed`.

`Stop` est déclaré dans le type de ce manager, sans point d'exécution actuel.
`UserPromptSubmit` appartient à d'autres systèmes de hooks et n'est pas câblé
à ce manager. La [compaction synchrone](context-engine.md#pre-compaction-memory-flush)
traite les hooks `pre_compact`/`PreCompact` comme du contexte consultatif :
elle ne passe pas par les décisions JSON ci-dessus et ne peut pas être bloquée.
