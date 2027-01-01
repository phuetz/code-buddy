# Langue de l’interface publique du terminal

Décision du 25 octobre 2026 : l’anglais est la langue des aides, descriptions
d’options, erreurs, résumés et indications produits par la CLI publique.
Les identifiants et noms d’options restent stables. Les contributions doivent
respecter ce choix ; une aide et son erreur de configuration doivent utiliser
la même langue.

Les textes fournis par l’utilisateur, les commits, documents, notes d’évolution,
réponses de modèles et erreurs renvoyées par des outils externes gardent leur
langue d’origine. Cette règle ne traduit pas leur contenu.

Cette règle couvre les aides et messages propres à `buddy loop` et
`buddy changelog`, ainsi que l’étiquette d’endpoint de `buddy try`. La reprise
complète `buddy improve digest` (Markdown, carte HTML et erreurs), le présentateur
commun à `buddy self evolution`, et les diagnostics sans terminal. Une reprise
sans terminal ni consigne échoue avec le code 1 : reprendre ouvre le chat ;
`session list` reste la commande de consultation sans interaction. Les
régressions incluent `tests/commands/public-cli-language.test.ts`,
`tests/commands/self-evolution.test.ts`, `tests/commands/improve-digest.test.ts`
et `tests/cli/non-interactive-no-prompt.test.ts`. Cette règle ne
certifie pas une traduction exhaustive de toutes les commandes historiques.

Le test `tests/cli/help-language-inventory.test.ts` parcourt récursivement les
aides découvertes et signale des motifs français courants. Ce contrôle lexical
ne reconnaît pas toutes les langues et ne remplace pas une revue des libellés.
