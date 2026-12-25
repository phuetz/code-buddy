# Conseiller Anthropic

Le conseiller natif est désactivé par défaut. L’outil maison reste utilisé sur les autres fournisseurs et lorsque cette option est désactivée. Son modèle par défaut est désormais un conseiller économique, défini dans les données, sans référence à Opus dans sa description.

Pour activer le conseiller serveur sur l’API Anthropic directe, dans votre TOML :

```toml
[advisor]
native_enabled = true
max_uses = 2
max_tokens = 2048
conversation_max_uses = 6
expected_calls = 2
```

`model` permet de choisir explicitement le conseiller. Sans ce champ, `defaults` choisit le modèle économique associé à l’exécutant. Pour Haiku 5.5, le choix produit demandé est Sonnet 5.5. La documentation actuelle autorise aussi Haiku comme conseiller : ce choix moins cher ne remplace pas cette consigne produit explicite. Les autres défauts économiques suivent la table de compatibilité. Une entrée `null` impose un choix explicite ; elle ne déclenche aucun repli coûteux.

Les familles Opus, Fable et Mythos sont exclues des défauts automatiques. Un choix explicite compatible déclenche un avertissement unique avec les tarifs d’entrée et de sortie. Les tarifs API standard se trouvent dans `src/config/data/model-prices.json` ; les surcharges du catalogue utilisateur TOML restent prioritaires.

## Configuration

`src/config/data/advisor.json` contient les valeurs livrées. `advisorSchema`, dans `src/config/advisor-config.ts`, valide la fusion avec `[advisor]`. Les champs inconnus, les limites invalides et les défauts automatiques coûteux sont refusés. Tous les champs peuvent être surchargés dans le TOML ; une table fournie remplace entièrement la table correspondante.

Les données comprennent le type d’outil et les en-têtes bêta, les paires autorisées et leurs défauts, l’avertissement, les plafonds, les paramètres du cache, les actions associées aux erreurs, l’intervalle du signal de vie et le nombre maximal de reprises. `cache_threshold` vaut trois appels prévus. `cache_ttl` sélectionne la durée du cache du conseiller ; `executor_cache_ttl` décrit la durée par défaut du cache exécutant pour la comptabilité lorsque l’API omet sa ventilation.

La configuration native est figée pendant la conversation pour éviter de changer le cache et les outils en cours de tour. Ouvrez une nouvelle conversation pour appliquer des modifications. `/clear` remet le compteur à zéro. Les identifiants d’appels sont conservés dans les métadonnées internes de l’historique, sans les envoyer à l’API.

## Exécution et coût

Le client conserve les blocs natifs opaques. Une pause reprend avec l’outil en attente. Le plafond de conversation retire l’outil une fois les appels en attente terminés ; l’en-tête reste présent pour relire l’historique. Les contrôles de liaison de réflexion accompagnent les requêtes concernées. Les erreurs du conseiller laissent continuer l’exécutant ; les données permettent aussi de désactiver les consultations suivantes pour un code donné.

Le SDK consomme les pings serveur. Pendant une attente, un signal interne sans texte maintient le contrôle de flux actif ; la requête conserve son délai maximal et son annulation.

Chaque itération est tarifée au prix de son modèle, avec lectures et écritures de cache séparées. Le pied de page et `buddy cost` distinguent exécutant et conseiller, même si leurs modèles sont identiques. L’appel maison est également enregistré ; il n’active pas un conseiller natif récursif.

## Mesure reproductible

Les scripts `scripts/verify-advisor.ts` et `scripts/verify-advisor-cli.ts` prennent trois arguments : configuration JSON, dossier de résultats et fichier d’environnement contenant la clé Anthropic. La configuration de mission réside sous `_qa/`, hors Git. Elle fixe les modèles autorisés, la tâche, les répétitions, les limites et le budget. Le schéma est dans `scripts/advisor-measure-config.ts`.

Les scripts refusent de remplacer un registre existant. Ils réservent un montant avant chaque requête puis le remplacent par le coût issu de l’usage ; une interruption garde la réserve. Ils n’affichent et n’enregistrent jamais la clé. Le premier script vérifie le code produit dans un contexte JavaScript restreint ; le second lance le vrai CLI et capture les événements sans les en-têtes d’authentification.

Références : [outil conseiller](https://platform.claude.com/docs/fr/agents-and-tools/tool-use/advisor-tool), [tarifs](https://platform.claude.com/docs/en/about-claude/pricing).
