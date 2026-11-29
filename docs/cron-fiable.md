# Cron fiable — `CODEBUDDY_CRON_RELIABLE`

Première brique d'autonomie (écarts Hermes, 31/10/2026). Le mode fiable est **opt-in**. Même sans cette variable, un job `every` en retard est désormais replanifié après son exécution lorsque le planificateur est démarré.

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
