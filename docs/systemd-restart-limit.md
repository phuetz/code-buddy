# Service démon : redémarrages, boucles et limites

`buddy daemon start --install-daemon` écrit sous Linux une unité utilisateur `~/.config/systemd/user/NOM.service` qui lance `daemon start --foreground` avec `Restart=on-failure` et `RestartSec=5`. Les trois variables ci-dessous sont lues **au moment de l'installation** ; sans elles, l'unité est inchangée octet pour octet. Réinstaller le service est nécessaire pour changer son unité.

Le processus lancé par l'unité :

- sort en **1** avec `Failed to start daemon: Daemon already running (PID: …)` si un autre démon tient déjà le fichier PID (il ne touche pas à ce fichier et n'écrit pas d'artefact de crash) ;
- sort en **1** après avoir retiré son fichier PID si le serveur ne démarre pas (port occupé, par exemple) ;
- s'arrête en **0** sur `SIGTERM` (`systemctl --user stop`), fichier PID retiré.

## Exposition réseau : locale et sans authentification

Le démon sert l'API HTTP et le WebSocket `/ws` sur `127.0.0.1:PORT` (3000 par défaut) avec `authEnabled: false` : aucun jeton n'est demandé. Mesuré le 31/10/2026 : `ss -ltn` montre l'écoute sur `127.0.0.1` seulement, et `GET /api/sessions` sans jeton répond 200. Tout programme local de la machine peut donc appeler l'API du démon. Ne pas l'utiliser sur une machine partagée ; pour un accès distant, utiliser `buddy server` avec authentification (voir `docs/deployment.md`).

## Cron et boucle d'apprentissage : pas démarrés par défaut

Le démon ne démarre le planificateur cron (et la boucle d'apprentissage) que si `CODEBUDDY_LEARNING_DAEMON=true` est présent **dans l'environnement du service**. Une unité utilisateur n'hérite pas de l'environnement du shell, et l'installateur n'y écrit pas cette variable : un service installé tel quel sert l'API mais n'exécute aucune tâche cron. Pour l'activer, ajouter `Environment=CODEBUDDY_LEARNING_DAEMON=true` par `systemctl --user edit NOM.service`. Le comportement de la boucle elle-même relève d'une autre brique et n'est pas décrit ici.

## Limite native de systemd (`CODEBUDDY_SYSTEMD_RESTART_LIMIT=true`)

Ajoute `StartLimitIntervalSec=60` et `StartLimitBurst=5` à la section `[Unit]`. systemd refuse un démarrage s'il en a déjà compté cinq dans les 60 dernières secondes : six démarrages doivent tenir en une minute, donc la boucle n'est arrêtée que si chaque cycle (démarrage + durée de vie + `RestartSec=5`) dure moins d'environ **12 s**. Mesuré le 31/10/2026 : une boucle de période 16 s n'est pas arrêtée. Pour constater le blocage : `systemctl --user status NOM.service` et `journalctl --user -u NOM.service` (« Start request repeated too quickly »). Pour relancer : `systemctl --user reset-failed NOM.service` puis `systemctl --user start NOM.service`.

## Garde de boucle de redémarrage (`CODEBUDDY_DAEMON_RESTART_GUARD=true`)

Couvre la boucle lente que la limite native laisse passer. À l'installation, l'unité reçoit `RestartPreventExitStatus=78` et `Environment=CODEBUDDY_DAEMON_RESTART_GUARD=true`.

- Chaque démarrage du démon est noté dans `~/.codebuddy/daemon/restart-history.json` (droits 0600).
- Un démarrage resté vivant **60 s** vide l'historique : la configuration fonctionne, les échecs passés ne forment pas une boucle.
- Un arrêt gracieux (`systemctl --user stop`, `SIGTERM`) retire sa propre entrée : ce n'est pas un échec.
- Quand **5** démarrages instables tiennent dans les **10 dernières minutes**, le suivant est refusé avant d'écrire le fichier PID ou d'ouvrir le port, avec le code **78** (EX_CONFIG) ; grâce à `RestartPreventExitStatus=78`, systemd cesse de relancer. Un refus n'est pas noté.
- Fichier illisible, corrompu ou impossible à écrire : avertissement dans le journal et démarrage autorisé (la garde ne bloque jamais sur sa propre panne).
- Lancé à la main sans la variable, le démon ne lit ni n'écrit cet historique.

Ce qui est couvert : toute boucle dont chaque exécution meurt en moins de 60 s, quelle que soit la cause (port occupé, autre démon déjà lancé, crash, `SIGKILL`). Mesuré le 31/10/2026 avec une unité transitoire : port occupé, cinq relances puis `status=78/CONFIG` ; tué au bout de 8 s, période 16 s, arrêt au sixième démarrage. Ce qui ne l'est pas : une exécution qui meurt après plus de 60 s est jugée stable et relancée sans fin toutes les 5 s de pause ; un processus figé mais vivant n'est pas détecté (aucun watchdog n'est configuré).

Pour constater : `systemctl --user status NOM.service` affiche `status=78/CONFIG`, et `journalctl --user -u NOM.service` contient `Restart loop detected: 5 unstable daemon starts in the last 10 minutes`. Pour réarmer, corriger la cause, supprimer `~/.codebuddy/daemon/restart-history.json` (ou attendre dix minutes), puis `systemctl --user reset-failed NOM.service` et `systemctl --user start NOM.service`.

Les deux options se combinent ; la garde reste la seule des deux qui arrête une boucle lente.

## Linger (`CODEBUDDY_SYSTEMD_LINGER=true`)

Option séparée des deux précédentes, qui ne la déclenchent pas. Elle demande `loginctl enable-linger` pour l'utilisateur courant, afin que ses services utilisateur tournent hors session ouverte. Cette modification persistante concerne toute sa session utilisateur et peut nécessiter une autorisation système. Un refus fait échouer l'installation avant le démarrage ; l'unité est déjà écrite. Désinstaller le service ne désactive pas linger ; pour l'annuler volontairement, exécuter `loginctl disable-linger` pour cet utilisateur. Sans option, aucune commande linger n'est lancée.

## macOS et Windows : non couverts

Rien de ce qui précède ne s'applique hors systemd, et rien n'y a été testé. Sur macOS, le plist launchd utilise `KeepAlive=true` : launchd relance le service quelle que soit sa sortie, 78 compris, et l'installateur n'y écrit pas la variable de garde ; un service en échec peut être relancé indéfiniment. Sous Windows, la tâche `schtasks /sc onlogon` créée par l'installateur ne déclare aucune relance sur échec : rien ne garantit que le service redémarre.
