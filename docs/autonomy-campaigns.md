# Campagnes `buddy autonomy` — tranche A

Activer explicitement `CODEBUDDY_AUTONOMY_CAMPAIGN=true`. Sans cette variable,
les commandes et l’aide historiques sont inchangées. Cette tranche ne fournit
aucun exécuteur : elle prépare, observe et conserve les campagnes.

```bash
CODEBUDDY_AUTONOMY_CAMPAIGN=true buddy autonomy campaign import /chemin/lot-historique \
  --source-revision <sha-Code-Buddy-figé> --dir /chemin/nouveau-stockage
CODEBUDDY_AUTONOMY_CAMPAIGN=true buddy autonomy campaign status --dir /chemin/nouveau-stockage
CODEBUDDY_AUTONOMY_CAMPAIGN=true buddy autonomy campaign export /chemin/nouveau-dossier \
  --dir /chemin/nouveau-stockage
```

L’import lit `FILE.json`, les `etat.json` des voies et de la racine,
`TERMINE.json` et `REPRISES.json`. Il ne répare et n’écrit aucun fichier source.
Les champs inconnus et les octets originaux restent dans le paquet historique
haché ; l’export les restitue exactement. Les exports refusent avant toute
écriture les destinations sous
le répertoire `Partage` dans `Videos` sous le HOME de l’utilisateur, sous un ancêtre contenant `FILE.json`, `etat.json`,
`TERMINE.json` ou `REPRISES.json`, et sous les `sourceRoot` connus de
l’appelant (`exportHistorical(campaign, destination, knownCampaigns)`). Les
chemins sont canonisés, y compris les alias pendants ; le store réutilise ce
même garde. Les marqueurs protègent aussi les lots jamais importés.
Les lots importés sont réservés à
l’observation : aucun bail ne peut les rendre exécutables. Les familles ou
révisions historiques absentes restent explicitement `unknown`/`null`.
Un état historique `running` devient `interrupted`, avec la raison
`historical_running_not_reconciled` : cela ne constate ni n’arrête le processus
historique. `TERMINE.json` ne constitue jamais une acceptation qualité.

Pour une campagne native, `createCampaign()` dans
`src/daemon/campaign/schema.ts` construit et hache les manifestes. La commande
`campaign create <manifest.json> --dir <stockage>` admet un document conforme à
`CampaignSchema`. La révision Git est obligatoire pour les manifestes natifs.
Le manifeste contient la mission, les racines, interdits, critères, rôles,
identités de modèles et familles, politique de revue et budgets. `Attempt`
sépare cause de fin d’exécution et verdict qualité ; `Artifact` décrit les
empreintes des preuves. L’export natif produit les anciennes enveloppes JSON,
avec le manifeste typé dans les métadonnées `codebuddy_*`. Une acceptation
native exportée reste en attente de contrôle du pilote pour l’ancien harnais.

Le coordinateur local nécessite Linux et l’utilitaire `flock`. Il refuse de
fonctionner si le verrou noyau est indisponible. L’identité de l’arbitre et
celles des acteurs sont créées par les opérations d’écriture, localement en mode 0600.
`status` et `export` ouvrent un magasin existant en lecture seule : aucun fichier,
clé, snapshot ou verrou n’est créé ; une fin de journal partielle reste intacte.
Tous les accès refusent un dossier historique ou un de ses descendants avant
toute écriture, y compris via un alias symbolique. Le contrat de
`RucheAuthority` provient de `c1c1ddde3e` ; aucun autre arbitre de bail n’est
implémenté. Cette tranche ne branche ni `peer.ruche.*` ni un arbitre distant.

Chaque transition vérifie la version et `RucheAuthority.assertLease`, y compris
pour les descripteurs d’artefacts. Le jeton croît après expiration/réattribution.
`acquire()` récupère un `running`/`leased` expiré en `interrupted`. Pour un lot
en attente (`queued`, `awaiting_review`, `retry_wait`) ou arrêté
(`failed`, `blocked`, `interrupted`), `recover()` acquiert un nouveau bail
Ruche et suit directement une arête légale dans le même événement durable,
sans passer par `leased`. Cela permet de bloquer/annuler dès l’admission ou
d’accepter une revue complète après expiration ; les preuves restent obligatoires. Un bail vivant d’un autre acteur bloque cette reprise.
Le passage vers `awaiting_review`, `retry_wait` ou `queued` libère le bail
dans le même événement durable : un relecteur ou worker distinct peut prendre
le relais immédiatement avec un jeton supérieur. Le rejeu vérifie le bail
avant d’appliquer la libération signée Ruche. Pour accepter après cette
libération, utiliser `recover(..., 'accepted', ...)`.
Aucun renouvellement d’un ancien jeton expiré n’est autorisé.
Une opération reçoit une clé d’idempotence stable ; sa répétition restitue son
reçu, même si l’ACK précédent a été perdu. Réutiliser cette clé pour un autre
contenu échoue. L’admission initiale n’a pas de version ni de bail préexistants.

`events.jsonl` est la vérité : `O_APPEND`, chaîne SHA-256, `fsync` avant ACK,
puis snapshot via `atomic-write.ts`. Le redémarrage relit les événements et
vérifie les signatures Ruche, versions, jetons et manifestes. Lors d’une écriture, seule une dernière
ligne incomplète est tronquée ; une ligne complète corrompue bloque la reprise.
La lecture reconstruit l’état en mémoire ; la prochaine écriture recrée le
snapshot absent ou illisible depuis le journal. Les
événements complets relus sont synchronisés avant de restituer un reçu.

Le socle interdit `accepted` sans auteur complet et descripteur de candidat,
revues requises positives sur le même hash, et familles distinctes connues.
Il ne prouve pas encore l’identité réelle d’un fournisseur, le contenu d’un
fichier d’artefact ou la qualité du candidat : les adaptateurs, la vérification
réelle des preuves, le parser Markdown et les oracles sont les tranches B/C.
Les échéances et budgets sont des données persistées ; le watchdog et
l’annulation de processus n’appartiennent pas à cette tranche.

Le banc `tests/daemon/campaign/store.test.ts` tue 100 processus par `SIGKILL`,
avant l’append, pendant une ligne, après l’append, après `fsync`, après snapshot
et avant ACK. Il couvre admission, acquisition et les états de transition,
dont l’acceptation et les trois reprises après expiration de bail. Les compteurs ne sont écrits qu’après toutes les assertions.
Il ne simule pas une coupure électrique ou un disque défaillant.
