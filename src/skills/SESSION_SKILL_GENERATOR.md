# Skills proposés en fin de session

Opt-in : `CODEBUDDY_SESSION_SKILLS=true`. Le CLI appelle le générateur après une
exécution headless et lors de la sortie du terminal (Ctrl+C, `exit`, `quit`, signal).
En headless `-p`, `CODEBUDDY_HEADLESS_PROJECT_STATE=true` est aussi requis,
pour respecter la suspension des écritures de projet par défaut.
Il utilise les appels d'outils réels, les erreurs suivies d'un résultat sans erreur
et les chemins écrits du transcript. Le résumé est extrait des réponses, borné et
expurgé par le filtre de secrets existant. Aucun modèle supplémentaire n'est appelé.

`generateSessionSkill()` et `maybeGenerateFromSessionEnd()` créent uniquement un
brouillon `.codebuddy/skill-proposals/authored-<sujet>-<empreinte>/SKILL.md`.
Le champ historique `register` est conservé pour compatibilité des appelants mais
n'autorise plus une installation. Le scanner s'applique à la proposition.

À la fin, le CLI affiche « Skill proposé : X, l'accepter ? » avec les commandes :

```sh
buddy skills
buddy skills proposals
buddy skills accept X --yes
buddy skills list --json
```

`--yes` est obligatoire. L'acceptation scanne à nouveau, refuse tout écrasement,
installe dans `.codebuddy/skills/` et enregistre au niveau workspace. Les brouillons
restent invisibles au registre avant cet accord. Les répétitions identiques sont
idempotentes ; une empreinte différencie les contenus d'un même sujet.

Les mesures sont heuristiques : un résultat contenant « error » peut décrire un
cas testé, et le résumé ne garantit pas qu'une méthode mérite d'être réutilisée.
La lecture et l'accord humains restent donc nécessaires.

Le brouillon présente un « Résumé de session à relire », pas une procédure validée.
Les chemins indiqués sont ceux ciblés par des outils d’écriture ; les simples lectures
ne sont pas comptées dans cette liste. Le résumé et les résultats restent à vérifier.

Les brouillons sont des données locales créées avec l’opt-in dans
`.codebuddy/skill-proposals/`. Ils apparaissent dans `git status` si le dépôt ne les
ignore pas ; la politique d’exclusion reste un choix du dépôt.
