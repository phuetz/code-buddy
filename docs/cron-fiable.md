# Cron fiable — `CODEBUDDY_CRON_RELIABLE`

Première brique d'autonomie (écarts Hermes, 31/10/2026). Le mode fiable est **opt-in**. Même sans cette variable, un job `every` en retard est désormais replanifié après son exécution lorsque le planificateur est démarré.

## Arrêt, reprise et sauvegarde

Dans les deux modes, `buddy cron`, `buddy server` et `buddy daemon` peuvent partager le même `jobs.json` sur une machine. Une instance garde un seul registre en mémoire. Chaque passage du planificateur et chaque demande HTTP de liste ou de déclenchement le mettent à jour. L’arrêt coupe les minuteurs avant d’attendre les écritures.

Chaque écriture relit le fichier sous verrou et applique uniquement l’opération demandée. Une fin d’exécution peut ajouter ses compteurs sans annuler une pause, une reprise ou un changement d’horaire. Elle ne recrée pas une tâche supprimée. Si une autre instance abaisse `maxRuns` pendant une exécution planifiée, la réussite compte pour la nouvelle limite. À la limite, la tâche active passe à `completed`. Un nouvel horaire posé pendant la dernière exécution permise n’en ajoute pas une autre. Un nouvel essai réussi efface l’attente après erreur, un essai raté la conserve sauf si l’horaire a été remplacé. Si une tâche disparaît après sa sélection, `buddy cron remove`, `pause` et `resume` signalent son absence et sortent avec le code 1. Un verrou distinct par tâche évite que deux démons lancent la même échéance. Il laisse les autres tâches et les modifications accessibles pendant l’exécution. Un lancement manuel reste une demande distincte.

Utiliser un disque local et la même version du planificateur dans tous les processus. Arrêter les anciens démons avant la mise à jour. Les anciens dossiers de verrouillage ne participent plus à la coordination. Si un marqueur désigne un autre processus vivant, un avertissement invite à vérifier les anciens démons. Il ne bloque pas la prise du verrou, car le système peut avoir réattribué le numéro. Un volume réseau qui ne garantit pas les verrous de fichiers SQLite ne convient pas à ce partage.

Les fichiers `jobs.json.lock.sqlite` et `jobs.json.run-….lock.sqlite` restent sur disque. Ne pas les supprimer pendant le fonctionnement. Ils ne contiennent aucune tâche. Chaque propriétaire ouvre une transaction SQLite avec `BEGIN IMMEDIATE` et garde la connexion pendant l’écriture ou pendant toute l’exécution. Le système rend le verrou à la fermeture ou à la mort du processus, même si son numéro est réutilisé. Utiliser Node.js 22.23.4 ou plus récent avec `node:sqlite` activé. Au premier chargement, le planificateur filtre uniquement l’avertissement expérimental de SQLite. Le démarrage de développement sous Bun utilise `bun:sqlite`.

Une contention produit un avertissement par verrou et par minute au maximum. Pour écrire, l’attente entre deux essais augmente de 50 à 500 ms. Après dix secondes, un dernier essai précède l’erreur, qui indique le chemin et la dernière cause. Si le dossier est inaccessible ou en lecture seule, vérifier les droits et le montage dès le premier refus. Une tâche déjà en cours garde son verrou sans limite de durée. Une panne entre un effet externe et sa sauvegarde peut laisser une exécution sans compte rendu et entraîner une répétition.

### Si un verrou est abîmé

Le diagnostic indique le fichier concerné. Si le verrou d’une tâche est abîmé, les autres tâches restent planifiées. Le verrou du registre protège les écritures de toutes les tâches. Le démon signale la même erreur au plus une fois par minute pour chaque tâche.

1. Arrêter tous les démons, serveurs et commandes qui utilisent ce registre sur la machine.
2. Uniquement si le diagnostic indique un verrou abîmé, retirer le seul fichier `.lock.sqlite` désigné. Conserver `jobs.json`, ses sauvegardes et les autres verrous.
3. Redémarrer les processus avec la même version. Le verrou sera recréé à la prochaine utilisation. Vérifier les échéances et les dernières exécutions avec `buddy cron list --json`.

### Prochaine échéance dans les deux modes

| Événement et processus | `cron` | `at` | `every` |
| --- | --- | --- | --- |
| Démarrage après une échéance manquée, sans repli | Prochaine minute prévue | Pas de rattrapage, échéance expirée signalée | Exécution dès le démarrage puis reprise de la période |
| Renommage ou échec manuel, ici ou depuis une autre instance | Minute en cours de planification conservée | Échéance conservée si elle était en attente | Même période depuis la création ou le dernier passage |
| Échec planifié, démon exécutant et autres instances | Date de reprise partagée | Minuteur réarmé pour la reprise | Le repli remplace temporairement la période |
| Redémarrage pendant un repli | Attendre la reprise ou la tenter si elle est due | Même règle | Même règle |
| Réussite planifiée, tous les processus | Prochaine minute prévue | Échéance consommée | Dernier démarrage plus la période |
| Autre instance qui remplace l’horaire ou le type | Nouveau calendrier | Nouvelle date, y compris si elle vient de passer entre deux lectures | Nouvelle période |

Le repli passe de 1 à 5, puis 15 et enfin 60 minutes après des échecs successifs. Une réussite planifiée ou un remplacement d’horaire le réinitialise. Les passages du démon continuent à lire les ajouts pendant une exécution longue. Les champs `status`, `lastError`, `nextRunAt` et `nextRetryAt` sont visibles avec `buddy cron list --json`. Une modification ou une suppression vérifie à nouveau la présence de la tâche sous verrou. Un changement d’horaire incompatible avec le type courant est refusé.

### Récupération du registre

Un fichier absent donne un registre vide. Si la lecture échoue, l’écriture est refusée et la prochaine opération réessaie. Pour du JSON abîmé, le lecteur cherche une sauvegarde ou un fichier temporaire valide, puis se replie sur une liste vide. Avant de remplacer le fichier abîmé, il en conserve une copie `jobs.json.corrupt-…` dans le même dossier.

Un refus d’écriture de `jobs.json` lors d’une de ces opérations est signalé à l’appelant. La modification refusée ne remplace pas l’état accepté. Cette protection ne rend pas atomiques les écritures séparées de l’historique et du bloc-notes. En mode ordinaire, une exécution déjà commencée peut finir après l’arrêt. Le mode fiable attend aussi ces exécutions. Une modification de la tâche `every` en cours ne démarre pas une deuxième exécution de la même échéance.

## Le problème (mesuré sur `b3d2516fab`)

Sans la variable, un job créé par `buddy cron add` **ne s'exécute jamais seul**, et les lancements manuels mentent :

| Chemin | Comportement historique |
| --- | --- |
| `buddy daemon` | le planificateur n'est démarré que si `CODEBUDDY_LEARNING_DAEMON=true` ; l'exécuteur n'est attaché que si `GROK_API_KEY`/`XAI_API_KEY` existe |
| `buddy cron run`, outil `cronjob` (`run`), `POST /api/cron/jobs/:id/trigger` | aucun exécuteur : le run est enregistré `success` avec `{ executed: true }` sans avoir rien fait |
| depuis la fusion du 01/11 : `buddy cron run`, outil `cronjob` (`run`) | même sans la variable, le pont réel `src/scheduler/manual-executor.ts` est attaché avant le run (un exécuteur déjà présent est gardé) ; la route HTTP n'est pas concernée |
| job `every` en retard au démarrage du démon | sur `b3d2516fab`, exécuté une fois sans reprogrammation ; désormais replanifié dans les deux modes |
| `jobTimeoutMs` du pont | déclaré, jamais appliqué : un job LLM peut bloquer sans fin |

## Ce que fait `CODEBUDDY_CRON_RELIABLE=true` (ou `1`)

- **Démon** : le planificateur démarre toujours, avec un exécuteur réel (`CronAgentBridge`). Journal : `[reliable-cron] cron scheduler started (N job(s))`.
- **Lancements manuels** (`cron run`, outil `cronjob`, route HTTP) : un exécuteur réel est attaché avant le run. `cron run --json` sort en code 1 si le run échoue ; la route renvoie `success: false`.
- **`cron run` rend la main** : après un job LLM, des ressources du processus (clients MCP, observateurs) resteraient ouvertes ; la commande pose son code de sortie puis sort au plus tard 1,5 s après l'affichage (même schéma que le mode headless).
- **Route HTTP** : `POST /api/cron/jobs/:id/trigger` accepte l'id complet ou un préfixe unique, comme `cron run` et l'outil `cronjob` ; un préfixe ambigu répond 409 (`Job id prefix "…" is ambiguous (N matches)`).
- **Jobs sans fournisseur** (`script`, `watchdog`, `skill`) : n'ont jamais besoin de clé.
- **Jobs LLM** (`message`, `tool`, `agent`) : le fournisseur est résolu à chaque job par le même résolveur que `buddy research`/`flow`/`film` (`resolveCommandProvider` : Ollama, ChatGPT OAuth, toute clé configurée — plus seulement Grok). Aucun fournisseur ⇒ erreur explicite `No LLM provider configured for cron job …`.
- **Délai** : `jobTimeoutMs` (5 min par défaut) est appliqué ; au-delà, le job échoue (`timed out after … ms`) et l'agent est abandonné (`abortCurrentOperation`).
- **Plus de faux succès** : un run sans exécuteur échoue (`No task executor attached`) ; un tour d'agent en échec (l'exécuteur le signale par « Sorry, I encountered an error: … », par exemple un modèle Ollama absent) fait échouer le run (`agent turn failed: …`) au lieu d'enregistrer ce texte comme un succès.
- **Un agent par run, libéré** : après chaque job LLM, l'agent retire ses écouteurs du `RepairCoordinator` global et arrête sa minuterie de snapshot (`releaseInstanceResources()`). Mesuré sur 60 runs réels : 59 agents collectés par le GC, seul le dernier reste tenu par le fournisseur `ContextEngine` partagé (borné à 1) ; sans libération, les 60 restaient en mémoire et Node signalait `MaxListenersExceededWarning` dès le 11ᵉ run. `dispose()` n'est volontairement pas appelé : il déclenche le hook `SessionEnd`, remet à zéro le fournisseur `ContextEngine` partagé et détruit des singletons (`RepairCoordinator`, `EnhancedMemory`) dont un autre job en cours peut avoir besoin.
- **Période conservée** : un job `every` en retard au démarrage est relancé puis reprogrammé dans les deux modes.

L’installateur transmet `CODEBUDDY_CRON_RELIABLE` et `CODEBUDDY_INBOUND_AUTONOMY` quand ils sont actifs, comme la frontière des secrets ; une configuration `env` explicite conserve la priorité. Un refus de stockage privé (au bootstrap ou au démarrage du cron fiable) sort en 78 ; tout autre échec du démarrage du cron fiable sort en 1, pour que le gestionnaire de service relance. En mode détaché, `buddy daemon start` attend la confirmation de l’enfant après le démarrage du serveur et du cron (60 secondes maximum) ; une sortie anticipée ou un délai dépassé produit une erreur, et les refus permanents conservent le code 78. Le diagnostic distingue le stockage privé de la garde anti-boucle ; si la cause ne parvient pas au parent, il invite à consulter le journal sans la deviner. Les droits existants ne sont pas modifiés. Le service systemd actif empêche la relance du code 78 ; sous launchd, le lanceur traduit ce refus permanent en succès avec `KeepAlive.SuccessfulExit=false`. Aucun service historique n’est modifié sans réinstallation.

Une erreur d’écriture d’un job `every`, futur ou en retard, est signalée sans rejet non traité. Le prochain essai est temporisé (au moins 1 s) ; un dossier refusé ne provoque pas de boucle immédiate.

## Essayer

```bash
export CODEBUDDY_CRON_RELIABLE=true
buddy cron add canari --every 60000 --script '{"executable":"sh","args":["-c","date >> /tmp/canari.txt"]}'
buddy cron run <id>      # le fichier reçoit une ligne
buddy daemon start       # le job tourne ensuite seul, chaque minute
```

## Limites connues

- Un job `script` interrompu par le délai du pont n'est pas tué : il reste borné par son propre `timeoutMs` (600 s max).
- Avec l’option fiable, `stop()` ferme la planification puis attend les runs commencés et leurs écritures d’historique. Le démon borne cette attente à 15 s, puis l’arrêt du serveur/canaux à 10 s, sous le plafond global de 30 s. Un run encore bloqué au-delà peut rester sans écriture de fin ; ne pas assimiler cette borne à une garantie de livraison exactement une fois.
- Un job LLM planifié consomme le fournisseur résolu au moment du run : vérifier quotas et coûts avant d'en planifier.
- L'échec d'un tour d'agent est reconnu à son préfixe textuel (« Sorry, I encountered an error: »), comme le font déjà les canaux (`channel-handlers.ts`, `stream-edits.ts`) : si l'exécuteur change ce texte, la détection doit suivre.
- Un agent dont le tour ne se termine jamais, même après abandon, n'est libéré qu'à la fin de son tour.
- La RSS du démon ne mesure pas une fuite d'objets : sans libération (43 runs en 90 s), elle restait vers 770 Mo alors que chaque agent était retenu ; avec la libération (33 runs), elle est passée de 666 à 943 Mo. La mesure qui tranche est le nombre d'agents collectés (sonde `FinalizationRegistry`). Le poids par agent retenu après un tour court est faible (tas après GC forcé : 147 Mo avec libération, 148 Mo sans, sur 60 runs).

Tests : `tests/daemon/reliable-cron.test.ts`, `tests/server/cron-jobs-real-http.test.ts` (`RUN_REAL_TESTS=true`).
