# Harnais de flotte — tranche 1 opt-in

Le harnais Python reste la référence. Cette surface est désactivée par défaut :
`CODEBUDDY_FLEET_HARNESS=true` active la commande et les API du registre.
Aucun service, agent externe, routage automatique ou fusion n'est lancé par la CLI.

```bash
CODEBUDDY_FLEET_HARNESS=true buddy harness status
CODEBUDDY_FLEET_HARNESS=true buddy harness list
CODEBUDDY_FLEET_HARNESS=true buddy harness --root /chemin/partage show nom-du-lot
```

La racine par défaut est le répertoire de partage vidéo du dossier personnel. `CODEBUDDY_FLEET_HARNESS_ROOT` et
`--root` permettent de la remplacer. `list` examine les lots directs ; `show`
accepte aussi `lot/reprise-1`. Les fichiers malformés sont signalés individuellement.
Les rapports absolus et les liens entre lots sont acceptés lorsque leurs cibles restent
dans la racine du registre. Les cibles extérieures, même si le Python les lit, sont
refusées. La CLI retourne alors un message métier et le code 1 sans créer de contexte
de récupération de session. Une racine absente est refusée avant la lecture. Le lecteur ne crée aucun fichier.
Il expose le statut enregistré dans `TERMINE.json` et ceux des `etat.json`, sans
les assimiler à une preuve de succès. En l'absence de terminaison : `running` si
une étape est déclarée en cours, sinon `waiting`. Un processus vivant n'est pas
vérifié dans cette tranche. Les FILE historiques à `jobs`/`key` restent lisibles.

Le cœur TypeScript est exporté par `src/fleet/harness/index.ts` :

```ts
const registry = new HarnessRegistry('/chemin/registre-execution');
await createHarnessLot(registry, 'nouveau-lot',
  { name: 'auteur', agent: 'astra', cwd: '/chemin/projet' },
  { name: 'revue', agent: 'deepseek', cwd: '/chemin/projet' });
await runHarnessLot(registry, 'nouveau-lot', launcher);
```

`launcher: HarnessLauncher` est fourni explicitement par l'intégrateur. Il reçoit
l'étape, le rôle, le tour, le rapport auteur pour la revue et la revue précédente
pour la correction. Il retourne le texte du rapport et l'identité effective du
modèle. Son implémentation doit borner la durée et les coûts, respecter les
permissions habituelles et ne pas effectuer de repli de famille silencieux.
Aucun adaptateur de lancement externe n'est activé dans cette tranche.

Une famille inconnue, identique à celle de l'auteur, ou différente de celle
annoncée est refusée. La surcharge `model` prime sur l'alias d'agent. L'auteur
doit rendre LIVRÉ ou PARTIEL ; la revue doit rendre un verdict reconnu. Une revue
négative déclenche un second tour auteur/relecteur avec transmission du rapport.
Après deux revues négatives, `ESCALADE.json` est écrit et le lot s'arrête en
`queue-ended-needs-attention`. L'escalade appelle une décision humaine, sans
sélectionner ou lancer un troisième modèle. Les deux rapports sont conservés.

Les lots d'exécution sont créés exclusivement ; un lot existant n'est jamais
écrasé. Un verrou exclusif interdit deux exécutions simultanées. Après un crash,
le verrou ou l'état `running` bloque toute reprise implicite : arbitrage manuel
requis. Les lots Python sont uniquement consultables. Ce mécanisme ne remplace
ni leurs reprises, ni les quotas, ni les baux du superviseur de missions existant.

## Banc de parité de lecture

```bash
CODEBUDDY_FLEET_HARNESS=true node --import tsx scripts/harness-parity.ts \
  /chemin/partage /chemin/harnais-python
```

Le script choisit les 20 premiers lots terminés par nom décroissant, sans filtrer
leurs résultats. Il appelle `lots.charger`, `lots.rapport` et `verdicts.fichier`
dans la référence Python (`-B`, aucune écriture de bytecode), puis compare les
statuts persistés et verdicts TS. La sortie JSON contient le taux d'accord,
chaque résultat et les écarts. Moins de 20 lots ou un écart entraîne un code non
nul. Aucun lot ni rapport n'est réécrit. Un accord de lecture ne démontre pas la
parité du lancement, des reprises ou des effets sur les services ; le Python
reste donc la référence même à 100 % sur ce banc.

Passer `all` en troisième argument du banc pour comparer tous les lots terminés
directs, sans filtre de statut. Les erreurs de l’oracle sont conservées parmi les
écarts ; un HOME isolé sans table des versions peut en produire.
