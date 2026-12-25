# Configuration du client et du contexte Gemini

Les paramètres de transport du client sont définis dans
`src/config/data/client-runtime.json` et validés par `src/config/client-runtime.ts`.
Les valeurs historiques restent les valeurs par défaut. Les prix et capacités
restent dans leurs fichiers JSON existants, avec leurs surcharges habituelles.

Une surcharge partielle peut être placée dans
`<CODEBUDDY_HOME ou HOME>/.codebuddy/models/client-runtime.json`. Par exemple :

```json
{
  "defaults": {
    "temperature": 0.2,
    "geminiTimeoutMs": 90000
  }
}
```

Redémarrer le processus après modification. Les paramètres explicites d'un appel
et les variables d'environnement existantes conservent leur priorité sur les
valeurs par défaut. La section `env` contient leurs noms ; `agentEnv` contient
ceux de l'agent et de son exécuteur. `models`, `endpoints`, `providerNames`,
`defaults` et `agentDefaults` regroupent les modèles, routes, identifications,
délais, budgets et limites. Les clés inconnues, types incorrects, nombres
invalides, regex invalides et routes sans emplacement `{model}` sont rejetés au
chargement. Une surcharge invalide arrête le chargement avec une erreur, sans
repli silencieux. Le chemin de découverte provient toujours du fichier livré.

Pour Gemini, le transcript scellé est sauvegardé et restauré lors de `--continue`
et `--resume` pour le même modèle. Le stockage réutilise le champ historique
`anthropicTranscript` et le marqueur `anthropic_stable`, déjà employés pour
les préfixes compatibles ; aucun nouveau format de fichier n'est introduit.
Une ancienne session sans ce transcript reçoit un système reconstruit en tête.
Un changement de modèle ne réutilise pas ce transcript fournisseur.

Les ajouts de contexte restent dans la conversation à leur position. Le préfixe
système et les contextes déjà engagés restent stables entre les rounds ; la
compaction demeure autorisée à raccourcir l'historique. Les outils RAG ne sont
pas figés par cette modification : une sélection différente peut toujours
empêcher un hit de cache implicite.
