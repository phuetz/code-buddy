# Économiseur de jetons par dépôt

Quatre mécanismes indépendants et désactivés par défaut prolongent la sélection RAG,
les leçons et la garde anti-boucle. Ils s'inspirent de
[TokenEconomizer](https://github.com/microsoft/TokenEconomizer) et de
[l'article](https://arxiv.org/abs/2610.22732), sans reprendre son contrôleur Python.
Aucun pourcentage d'économie n'est garanti.

- `CODEBUDDY_ECONOMIZER_TOOLS=true` : masque un outil jamais appelé après 10 prompts
  répartis sur au moins 2 sessions antérieures, ou 5 sessions antérieures. Seules les
  occasions où le schéma était candidat après RAG comptent. Lecture, édition,
  recherche, shell, restauration de contexte et `tool_search` restent protégés.
  Les outils requis pour la question et ceux explicitement découverts restent visibles.
  `buddy tools restore` efface l'historique d'élagage pour les prochains tours.
- `CODEBUDDY_ECONOMIZER_FACTS=true` : observe les échecs puis réussites d'alternatives
  de commandes configurées. Une réussite dans trois sessions distinctes confirme une
  leçon. Un échec de l'alternative ou une réussite de la commande supposée défaillante
  retire immédiatement cette leçon pour les sessions suivantes. Un test qui échoue
  pour une autre raison peut donc retirer une leçon : choix volontairement prudent.
- `CODEBUDDY_ECONOMIZER_JUDGE=true` : au premier avertissement de boucle, demande au
  juge une autre approche. Une seule tentative par tour, seuil de confiance 0,7.
  L'arrêt déterministe ne change pas, même si le juge échoue ou répond trop tard.
- `CODEBUDDY_ECONOMIZER_COST=true` : comptabilise les usages reçus à chaque appel
  principal, avec prix de lecture/écriture du cache et palier de contexte. Les appels
  auxiliaires sont comptabilisés dès qu'ils sont activés, même sans ce drapeau.

Option additionnelle : `CODEBUDDY_ECONOMIZER_ANALYSIS=true`, avec FACTS, propose des
alternatives depuis les observations des trois dernières sessions toutes les trois
sessions. Ses propositions doivent encore être observées et confirmées ; une analyse
ne constitue jamais une confirmation. Ce mécanisme couvre les alternatives de commandes,
pas les dépendances de build ou les emplacements de fichiers générés.

Le juge et l'analyse exigent un modèle explicitement choisi : `auxiliaryModel` dans le
JSON, ou `CODEBUDDY_AUXILIARY_ECONOMIZER_MODEL`. Les réglages auxiliaires existants
`CODEBUDDY_AUXILIARY_ECONOMIZER_PROVIDER|BASE_URL|API_KEY` choisissent la route.
Choisir un modèle économique adapté ; aucun modèle de repli n'est imposé.

## Configuration et état

Valeurs livrées : `src/agent/economizer/defaults.json`. Surcharge partielle validée
strictement : `$CODEBUDDY_HOME/economizer.json`, sinon `~/.codebuddy/economizer.json`.
Une surcharge invalide est ignorée entièrement. Exemple :

```json
{"prunePrompts":10,"pruneMinSessions":2,"pruneSessions":5,"confirmations":3,"judgeConfidence":0.7}
```

Le JSON règle aussi bornes de stockage, budget de contexte, timeout, plafond de sortie
auxiliaire, protections d'outils et alternatives de commandes. La surcharge ne peut
pas supprimer le noyau protégé livré. Les multiplicateurs de cache écrit sont 1,25
pour 5 minutes et 2 pour 1 heure ; vérifier les tarifs de son fournisseur.

L'état est dans `~/.codebuddy/economizer/<sha256-chemin-réel>/`, jamais dans le dépôt.
Les leçons utilisent `LessonsTracker` ; les confirmations sont un index d'évidence,
pas un autre moteur de mémoire. Écritures atomiques en 0600, répertoire 0700, verrou
exclusif non bloquant. Une écriture concurrente ou une panne abandonne l'apprentissage.
Un verrou laissé après un crash bloque seulement les futures mises à jour : après avoir
vérifié qu'aucun processus ne l'utilise, retirer le fichier `.lock` de cet état.
Les commandes contenant des secrets/PII détectés sont rejetées. Aucun résultat brut de
shell n'est conservé. Les candidats, sessions et tailles sont bornés dans le JSON.
Une session correspond à une instance d'exécuteur jusqu'au reset, pas à chaque prompt.

## Mesures

`buddy cost economizer` affiche un JSON : schémas et caractères retirés, leçons
injectées, redirections, coût principal, coût du juge et coût d'analyse. Les caractères
retirés sont un indicateur avant encodage fournisseur, pas des jetons facturés.
`savingsUsd: null` signifie qu'aucune économie monétaire causale n'est revendiquée sans
banc A/B. `unpricedCalls` indique des appels dont le coût n'a pas pu être établi.
Les chiffres sont des coûts calculés sur l'usage fournisseur, pas une facture vérifiée.
Les requêtes interrompues avant réception d'usage peuvent être facturées par le fournisseur.

Chaque action visible est annoncée sur une ligne. Variables absentes : aucun état,
aucun appel auxiliaire, aucun schéma filtré ni contexte injecté.
