# Modèles de l’abonnement ChatGPT

La politique hors ligne est dans `src/config/data/chatgpt-subscription.json` (après compilation : `dist/config/data/chatgpt-subscription.json`). Le routage, la compatibilité fournisseur et l’estimation historique des prix utilisent le même classifieur. Les fenêtres et capacités restent dans `model-capabilities.json`.

Pour ajouter ou retirer un modèle sans branche ni compilation, créer :

```text
<CODEBUDDY_HOME ou HOME>/.codebuddy/models/chatgpt-subscription.json
```

`CODEBUDDY_HOME` désigne le répertoire **parent** de `.codebuddy`, comme pour `model-capabilities.json`. La surcharge **remplace toute la politique** ; copier le JSON livré avant de modifier ses listes si l’on veut conserver les autres modèles. Redémarrer Buddy après édition (lecture une fois par processus).

```json
{
  "include": {
    "exact": ["mon-modele-abonnement"],
    "prefixes": [],
    "contains": []
  },
  "exclude": {
    "exact": [],
    "prefixes": [],
    "contains": [":", "/"]
  }
}
```

Les six listes sont obligatoires. Elles contiennent des chaînes non vides, comparées sans casse après suppression des espaces aux extrémités. `exact` compare le nom entier, `prefixes` son début et `contains` une sous-chaîne. Les exclusions l’emportent. Il n’y a pas d’expressions régulières. Seul `note`, une chaîne non vide facultative au niveau racine, est admis en plus. Toute clé inconnue, type invalide, erreur de lecture ou JSON illisible invalide la **surcharge entière**, avec un avertissement ; les données livrées sont alors conservées. Un fichier absent ne produit pas d’avertissement. Une table livrée invalide est une erreur de programmation et fait échouer le chargement.

La règle livrée exclut `gpt-5`, `gpt-5.1` et `gpt-5.4`. Elle ne présume pas que toute future famille GPT ou tout `oN` est disponible. Les entrées historiques conservées ne garantissent pas leur présence sur chaque compte : le catalogue découvert et la réponse du backend restent l’autorité. Ajouter une règle JSON ne crée pas un accès chez le fournisseur.

## Repli et coût

Le comportement de repli existant est conservé : sélection parmi le catalogue du compte, puis alternatives du catalogue après un refus de compatibilité 400/404 ; sans catalogue, une seule alternative de sécurité. Une substitution à la sélection est désormais annoncée par le fournisseur. Le JSON headless conserve `requestedModel` si différent et `model` pour le modèle effectif. Les erreurs d’authentification, de quota ou transitoires ne déclenchent pas ce repli. Les options du fournisseur `opts.model` et `disableModelFallback` gardent leurs comportements existants ; ce lot ne redéfinit pas le contrat de tous les points d’entrée `--model`.

La classification seule n’est pas une facture. Le contexte du **transport réellement utilisé** prime : OAuth abonnement → coût marginal nul, même après repli ; API payante → tarif par jeton, même si le modèle figure aussi dans la liste abonnement. Le prix de l’abonnement mensuel n’est pas inclus dans ce coût marginal.

La release installée du 13 octobre calculait le coût de session sur le nom demandé, tandis que son affichage de tour consultait OAuth : c’est la cause du désaccord pour les modèles exclus. Le code de cette branche possède déjà le raccordement au transport ; le nouveau test `tests/agent/chatgpt-subscription-cost.test.ts` couvre le repli, les compteurs et l’égalité du coût affiché et du résumé JSON. La release installée n’est pas modifiée par ce lot.
