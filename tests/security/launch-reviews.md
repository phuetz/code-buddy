# Revue des lanceurs

Une entrée par appel, dans l’ordre du source. Le premier champ identifie le fichier.
L’empreinte suit la fonction, les appels, leurs arguments, leurs conditions et leur ordre.
Les commentaires et les options `timeout` et `maxBuffer` sont ignorés.
Après examen du changement, adapter les décisions dans ce tableau si un appel a été ajouté,
retiré ou remplacé. Puis lancer depuis la racine du dépôt

```sh
node --import tsx scripts/launch-inventory.ts --update
```

La commande vérifie les classements avant de régénérer les empreintes et
`network-inventory.md`. Sans `--update`, elle vérifie les deux fichiers sans les écrire.
Relire les différences. Une vérification statique ne prouve pas tous les chemins d’exécution.

- **L** — local par nature. `os` interroge ou pilote la machine, `probe` vérifie la présence ou la version, `git` travaille sur le dépôt local, `files` traite des fichiers, `media` traite ou joue un média local, `helper` démarre un composant local de Buddy ou un utilitaire de compression.
- **R** — opération distante refusée en mode local. Le suffixe nomme le contrôle dans les arguments ou en amont dans la même fonction, y compris ses rappels immédiats. La décision porte sur l’opération distante. Un utilitaire peut encore travailler hors ligne. Un même assistant peut aussi servir une opération locale. Pour SSH la destination réelle doit être une boucle locale. Les appels OAuth passent par les fournisseurs Codex et xAI.
- **P** — programme choisi par la personne ou son agent. `command` exécute la commande, le script, le hook ou le carnet fourni. `project` exécute les outils de construction, de test ou de formatage du projet. `worker` lance un moteur installé ou configuré séparément, un serveur MCP, une extension ou un navigateur. `open` confie la cible choisie à l’application du système. Ces programmes gardent leur accès réseau.

```text
cowork/src/main/autonomy/autonomy-daemon-bridge.ts 61b0c4db45fdddf9 execFile=L-helper
cowork/src/main/claude/agent-runner.ts 98f37d6abd48d038 execFileSync=L-os execFileSync=L-os spawn=P-worker execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os
cowork/src/main/diff/hunk-diff-service.ts 5d8ce8852e6ce403 execFileSync=L-git execFileSync=L-git
cowork/src/main/fleet/discovery.ts f93b741ec36e17f2 spawn=L-os
cowork/src/main/git/git-bridge.ts 03c5e6cb19fb59f6 execFileSync=R-withGitSafety
cowork/src/main/hooks/hooks-bridge.ts bf0875e7560293ae spawn=P-command
cowork/src/main/index.ts 9eb2ace63078a4f9 shell.openExternal=P-open shell.openExternal=P-open shell.openExternal=P-open shell.openExternal=P-open shell.openExternal=P-open execFileSync=L-os execFileSync=L-os
cowork/src/main/ipc/config-model-ipc.ts 6640f711c183256c shell.openExternal=R-codexLoginInteractive
cowork/src/main/ipc/spec-next-ipc.ts 72bea7d0f732c972 spawn=L-helper
cowork/src/main/launcher/live-launcher-bridge.ts d3c2c0c406fe5492 this.spawnImpl=L-helper
cowork/src/main/mcp/gui-operate-server.ts bcd2e5ee90c0d077 spawn=L-os spawn=L-os spawn=L-os execFileAsync=L-os
cowork/src/main/mcp/mcp-manager.ts 60556fa8ebc955ed execFileAsync=L-os execFileAsync=L-os shell.openExternal=R-checkRequestAddress execAsync=L-os spawn=P-worker
cowork/src/main/mcp/software-dev-server-example.ts 28b2a1ad50167692 execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker exec=P-command execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=P-worker execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=P-worker execFileAsync=P-command
cowork/src/main/meeting/local-speaker-diarization.ts 187b0732deac421d spawn=P-worker
cowork/src/main/meeting/meeting-display-audio.ts 76ddbcdb29ffb777 spawn=L-os spawnSync=L-os
cowork/src/main/quickask-appshot-ipc.ts f7422ec664d50346 execFileSync=L-os execFileSync=L-os
cowork/src/main/sandbox/lima-agent/index.ts 6f485d7b9e419a85 spawn=P-command spawn=P-worker
cowork/src/main/sandbox/lima-bridge.ts 837507a4cf2231a7 execFileAsync=R-checkAutomaticNetwork execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os spawn=R-checkAutomaticNetwork execAsync=L-os spawn=R-checkAutomaticNetwork execAsync=L-os spawn=P-worker
cowork/src/main/sandbox/lima-sync.ts fe042a093fb25587 execFileAsync=L-os
cowork/src/main/sandbox/native-executor.ts ef3467b2140c0042 spawn=P-command
cowork/src/main/sandbox/sandbox-sync.ts e53089ad5199370b execFileAsync=L-os
cowork/src/main/sandbox/wsl-agent/index.ts 2d05cf4a83337d07 spawn=P-command spawn=P-worker
cowork/src/main/sandbox/wsl-bridge.ts 643ad5e027a972e2 execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork spawn=P-worker
cowork/src/main/skills/plugin-runtime-service.ts b1999c4f22f01b44 execSync=L-os execSync=L-os execFileAsync=R-checkAutomaticNetwork
cowork/src/main/studio/child-env.ts ef87e944095983ed spawn=L-os
cowork/src/main/studio/command-runner.ts b8e4d512412df429 this.spawnImpl=P-project this.spawnImpl=P-project
cowork/src/main/studio/preview-probe-service.ts e93d54390195c05f spawn=P-project
cowork/src/main/studio/site-export-service.ts 2540c026af26290b spawn=P-project
cowork/src/main/studio/studio-versions-service.ts cd67e584674e5661 execFile=L-git
cowork/src/main/studio2/deploy-service.ts de1e054b26812f73 execFileAsync=L-probe execFileAsync=R-checkAutomaticNetwork
cowork/src/main/studio2/git-service.ts 9a7085b942536ca8 gitFileAsync=L-git
cowork/src/main/testing/test-runner-bridge.ts d3220714855c4c90 spawnSync=L-os spawn=P-project
cowork/src/main/tools/tool-executor.ts 77c896d41e835997 spawn=P-command spawn=P-command
cowork/src/main/voice/kyutai-bridge.ts fe4f2e3effa13f88 spawn=P-worker
cowork/src/main/voice/system-dictation.ts 9fba22f73b0a4e27 execFile=L-os nodeExecFile=L-os
cowork/src/main/voice/tts-bridge.ts a42fe1e046044e59 spawn=P-worker
cowork/src/main/voice/voice-bridge.ts 3062214071e83224 spawn=P-worker
cowork/src/main/workflow-service.ts faa86b9c1ca6d48b spawn=P-project
src/action/index.ts c1172f48f4e068a5 execSync=L-helper
src/agent/autonomous/agentic-coding-edits.ts 60df0436433f4755 execAsync=P-command
src/agent/autonomous/agentic-coding-runner.ts ef1d2e28ed7833d3 execAsync=L-git execAsync=P-project execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git execFileAsync=L-git
src/agent/autonomous/edit-proposal-producer.ts 0dab651bfc5d21d4 spawn=L-files spawn=L-git
src/agent/autonomous/fleet-tick-handler.ts 1c0434a8df5913f0 execFileP=R-withGitSafety
src/agent/autonomous/verification-loop.ts ff1220d8de3fe02e execFileAsync=L-git
src/agent/background-tasks.ts 8e4fc8a86da3347f spawn=P-command spawnSync=L-os spawnSync=L-os
src/agent/dev-loop/dev-loop.ts 77d254e598a66c16 spawnSync=P-command
src/agent/dev-loop/structural-gate.ts 3ed47a0969475b58 execFileAsync=L-git
src/agent/film/film-producer.ts ee56693ddb450456 spawn=L-media
src/agent/film/video-studio.ts e22a16b962726841 spawn=L-media
src/agent/hermes-browser-backends.ts fa37c066acb3950b spawnSync=L-probe Stagehand=R-checkAutomaticNetwork
src/agent/hermes-runtime-backends.ts 4012375742555d0c spawnSync=L-probe spawnSync=R-checkAutomaticNetwork spawnSync=L-probe
src/agent/hermes-runtime-lifecycle.ts 411d7c485e4b715d spawnSync=R-checkAutomaticNetwork
src/agent/multi-agent/agent-tools.ts cb39914bb66d182f execSync=L-git
src/agent/parallel/advanced-parallel-executor.ts afe24cdaf13b3bb8 spawn=P-command
src/agent/repair/iterative-repair.ts 76a1feaac5d7c9bf spawn=P-project
src/agent/research-script-job-runner.ts e087e5f6739bb4b7 spawn=R-checkAutomaticNetwork
src/agent/scope-awareness.ts 7c9eed3ebf46f6cd execFileAsync=L-git
src/agent/self-improvement/evolution/archived-experiment.ts 8f9b0f6bdbce54c2 execFileSync=L-git
src/agent/self-improvement/evolution/evolution-engine.ts 4a6528254a0b316e execFileSync=L-git execFileSync=L-git spawn=P-project
src/agent/self-improvement/evolution/protected-paths.ts fee48b6785d26903 execFileSync=L-git execFileSync=L-git
src/agent/self-improvement/evolution/variant-fitness.ts 273c1c3ee2393077 execFile=L-os spawn=P-project
src/agent/self-improvement/evolution/worktree-scorer.ts 5192f2c457a4664e execFileSync=L-git execFileSync=L-git execFileSync=L-git
src/agent/self-improvement/learning-store.ts c6cb0269631347e4 spawn=R-withGitSafety
src/agent/teams/tmux-manager.ts 14cd19b2418f0945 execSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os
src/analytics/code-evolution.ts 55d3d8d2095bf1f5 execFileSync=L-git execFileSync=L-git execFileSync=L-git
src/analytics/codebase-heatmap.ts 6b7b9005b624da3f execSync=L-git execSync=L-git
src/analytics/repo-explainer-collector.ts 487f6d0d07173c80 execFileSync=L-git execFileSync=L-git
src/automation/polls.ts a72bcf5535d7ca56 execSync=P-command
src/browser-automation/browser-operator-executor.ts 2655e9809891d3a2 Stagehand=R-checkAutomaticNetwork
src/browser-automation/browser-use-runner.ts be7b9fbd6d4d8bf7 spawnSync=L-probe spawn=R-checkRequestAddress
src/browser-automation/camofox-runner.ts 1c4692b130d842b8 spawn=P-worker
src/browser-automation/chrome-discovery.ts de581b1c1a759de7 execSync=L-os execSync=L-os execSync=L-os execSync=L-os
src/browser/controller.ts f09cc4ff24bb1723 spawn=P-worker
src/browser/embedded-browser.ts 4e1edd9558f753a8 spawn=R-checkRequestAddress spawn=R-checkAutomaticNetwork spawn=R-checkAutomaticNetwork
src/canvas/canvas-manager.ts fbd90b9ff7b12a5d execFileAsync=L-files
src/capture/captured-bridge.ts 732b97b3e685846a spawn=L-helper
src/capture/screen-watcher.ts 1619c0dc14e697ae execFile=L-files
src/catalog/generate.ts 0b81cb9b6e5468db execFileSync=L-git
src/channels/pro/enhanced-commands.ts 35ea7ff0111028a0 execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=R-checkAutomaticNetwork execSync=R-checkAutomaticNetwork
src/checkpoints/ghost-snapshot.ts 33954770466455be execFileAsync=L-git
src/cli/headless.ts 7d9540725626d92f execFileSync=L-git
src/codebuddy/providers/provider-agy-cli.ts 17b071bee6406ed5 spawn=R-checkAutomaticNetwork
src/codebuddy/providers/provider-claude-cli.ts 43f0e8dae499873c (this.config.spawn??spawn)=R-checkAutomaticNetwork
src/codebuddy/providers/provider-gemini-cli.ts b885fa64e8856519 spawn=R-checkAutomaticNetwork spawn=R-checkAutomaticNetwork
src/commands/assistant.ts cab9d44f96cd0caf execFileSync=L-media
src/commands/changelog.ts 4458e0c091ce62eb execFile=L-git
src/commands/cli/catalog-command.ts 897e4c275483d6ff execFileSync=L-git
src/commands/cli/evolve-command.ts 92132070621dd885 execFileSync=L-git execFileSync=L-git
src/commands/cli/fleet-mission-commands.ts 055afa71bb8b916d execFileSync=L-git
src/commands/cli/ruche-command.ts 4bf5ac4dcddcc7cc execFileSync=L-git
src/commands/cli/screen-commands.ts 2842fefc801ee75d execFile=L-os execFile=L-os
src/commands/cli/speak-command.ts e7a4828aac13daad execSync=L-media
src/commands/delegate.ts 57c01489fc22c78b execFileAsync=R-checkAutomaticNetwork
src/commands/dev/golden-path.ts 051ade192f8e545b execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=R-isLocalOnly
src/commands/dev/issue-pipeline.ts 555d735d96eb1951 execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=R-checkAutomaticNetwork execFileSync=R-checkAutomaticNetwork execSync=R-checkAutomaticNetwork
src/commands/dev/workflows.ts de3d063317747a0f execSync=P-project
src/commands/gpu-worker.ts b7fd5c011a45046c execFile=L-os
src/commands/handlers/batch-handlers.ts 7d0332fe25fffa72 execFileSync=L-git execFileSync=L-git
src/commands/handlers/dev-handlers.ts 61688e2aeef1b77a execSync=L-git execSync=L-git
src/commands/handlers/extra-handlers.ts 09e8b60b1fb30c46 execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git spawnSync=P-project execFileSync=L-git execFileSync=L-git spawnSync=P-project
src/commands/handlers/pr-handlers.ts 85cbd642ad387fd0 spawnSync=L-probe spawnSync=L-probe spawnSync=L-probe execFileSync=L-git spawnSync=L-git spawnSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=R-checkAutomaticNetwork
src/commands/handlers/worktree-handlers.ts c171774e35a1ab87 execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git
src/commands/influencer.ts 5b9378de715562d6 spawn=P-worker
src/commands/login-xai.ts cf956d7224e99388 openModule.default=R-xai.beginLogin
src/commands/ollama.ts c2502d9a82a3ae40 spawn=R-checkAutomaticNetwork
src/commands/scrape.ts 0a9f32e815123274 spawn=R-checkAutomaticNetwork
src/commands/token.ts 35dcfad1721eb340 spawn=L-os
src/commands/try.ts b2774f368636d37d execFile=L-helper
src/commands/update.ts 811d7bec9e05d6d6 execSync=R-checkAutomaticNetwork execSync=R-checkAutomaticNetwork
src/companion/assistant-config.ts 081c94656e293ff5 execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os
src/companion/attached-image-grounding.ts 277d9c165ea3596a spawn=L-files
src/companion/camera.ts c2c353237cc5b2e0 nodeExecFile=L-os nodeSpawn=L-os
src/companion/companion-mode.ts d9bc071c5c311a59 nodeExecFile=P-worker nodeExecFile=P-worker
src/companion/idle-loop.ts 67ea4dff62c3aeb4 spawn=L-git
src/companion/inner-life.ts 20c4d6b0f2bdcfc2 execFile=L-git
src/config/advanced-config.ts 7e71ed5d641503bd execSync=P-command
src/config/secret-ref.ts f76cfd957c3b9012 execFileSync=P-worker execSync=P-worker
src/context/codebase-map.ts a12a6f750ddf48a9 execFileAsync=L-files
src/context/git-context.ts 50071147d67a6eb5 spawn=L-git
src/context/lm-resizer-compressor.ts 3aca56d912c7cb9a spawnImpl=L-helper
src/context/lm-resizer-diagnostics.ts 8f091bc50c0bc30e run=L-helper run=L-helper run=L-helper
src/context/smart-preloader.ts e3bddc0f19d162ca spawn=L-git
src/daemon/agent-task-executor.ts 24c510eebb465b7c doSpawn=L-helper doSpawn=P-command
src/daemon/campaign/store.ts c8efd8ba57c7b579 spawnSync=L-os
src/daemon/daemon-manager.ts 230590a534578444 fork=L-helper
src/daemon/killable-spawn.ts 2113f42ccec41705 spawn=P-command
src/daemon/linger-diagnostic.ts d91d6db624c3e42c execFileAsync=L-os
src/daemon/service-installer.ts 50ab7bd56f0b4c7d execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os
src/daemon/systemd-notifier.ts 89b7c24538d844da execFileAsync=L-os
src/deploy/one-click-engine.ts dff1a649179570ac execFileAsync=R-checkAutomaticNetwork execFile=L-probe execFile=P-project execFile=R-checkAutomaticNetwork
src/desktop-automation/automation-manager.ts 2afef8b690eb0be7 execSync=L-os
src/desktop-automation/base-native-provider.ts 33876d0d36a94b0c execAsync=L-os execSync=L-os execSync=L-os
src/desktop-automation/linux-native-provider.ts 12341615df07c20e execFileSync=L-os spawn=P-open nodeExecSync=L-os nodeExecSync=L-os
src/desktop-automation/linux-text-input.ts 7d81a6ac68654434 execFileSync=L-os
src/desktop-automation/macos-native-provider.ts 19a1a5f720096413 spawn=P-open nodeExecSync=L-os nodeExecSync=L-os
src/desktop-automation/nutjs-provider.ts da0831b6b2b1d6a0 execFileSync=L-os
src/desktop-automation/permission-manager.ts a270661e9b4b0267 execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execAsync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execAsync=L-os
src/desktop-automation/screen-recorder.ts 80304a05ea200cfa execSync=L-os execSync=L-os execSync=L-os execSync=L-os spawn=L-os execSync=L-os
src/desktop-automation/smart-snapshot.ts 72dc09c048ed9b71 execAsync=L-os execAsync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execAsync=L-os execSync=L-os execSync=L-os execAsync=L-os execAsync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os
src/desktop-automation/system-control.ts 2889adbc448b2ccf execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execFileSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execFileSync=L-os execSync=L-os execFileSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execFileSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os
src/desktop-automation/window-evidence.ts b7c78eacb305ba10 exec=L-os exec=L-os exec=L-os
src/desktop-automation/windows-native-provider.ts dc99613a08fe7f24 execSync=L-os execSync=L-os spawn=P-open
src/desktop/installer.ts 6745f15b44756cf9 runNpm=R-checkAutomaticNetwork runNpm=R-checkAutomaticNetwork runNpm=R-checkAutomaticNetwork execFileSync=R-checkAutomaticNetwork
src/desktop/launcher.ts 81bf13261d54a51a spawn=L-helper
src/docs/config.ts 2b6b76664ac33f60 execFileSync=L-git execFileSync=L-git
src/doctor/assistant-runtime.ts 55b4e38107684702 execFile=L-os
src/doctor/index.ts 7f73115b2bc88aba execSync=L-probe execSync=L-git execSync=R-checkAutomaticNetwork
src/fleet/peer-tool-bridge.ts 5e5709fb9166c582 spawn=L-files
src/git/safe-worktree-removal.ts 95acb83163df1dbb execFileSync=L-git execFileSync=L-git
src/git/worktree-sessions.ts 59ec0a61a663fe16 execFileSync=L-git execFileSync=L-git execFileSync=L-git
src/gpu-worker/gpu-media-worker-server.ts 674ac33235484c4b spawn=P-worker
src/hardware/gpu-monitor.ts 24ffe54f6c54dccd execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os
src/harness/mission-store.ts 103f5bcabe6f7b11 execFileSync=L-git execFileSync=L-git
src/hooks/advanced-hooks.ts 44437d1f75dc4ceb spawn=P-command
src/hooks/hook-manager.ts a184536286c8d6e7 spawn=P-command
src/hooks/hook-runner.ts 63fe8be8cd2fc979 spawn=P-command
src/hooks/hook-system.ts 711087f78ac3c02b spawn=P-command
src/hooks/lifecycle-hooks.ts eca5ecdee5ea9743 spawn=P-command
src/hooks/smart-hooks.ts 48cd7f1ceef281f3 spawn=P-command
src/hooks/user-hooks.ts 2a3fc9b725c34cc9 spawnSync=P-command spawn=P-command
src/inference/inference-optimizer.ts 1562749b941c376b execSync=L-os
src/input/context-mentions.ts bf8e3bf659e052c5 execFileAsync=L-files execAsync=L-git execAsync=L-git execAsync=L-files
src/input/multimodal-input.ts 9bd915e4ebcf3bf6 spawn=L-os spawn=R-checkRequestAddress
src/input/text-to-speech.ts ce5283b29f640078 spawn=R-assertAddressAllowed spawn=L-media spawn=L-media spawn=L-media spawn=L-media spawn=R-assertAddressAllowed
src/input/voice-control.ts b519a70585393c68 spawn=P-worker spawn=P-worker spawn=P-worker spawn=P-worker spawn=P-worker spawn=P-worker spawn=P-worker
src/input/voice-input-enhanced.ts d4efada1d9df991c spawn=P-worker spawn=P-worker spawn=P-worker
src/input/voice-input.ts 7391d2ca2269f9f0 spawn=P-worker spawn=P-worker
src/integrations/cicd-integration.ts b28276c27d3025b3 spawn=R-checkAutomaticNetwork spawn=R-checkAutomaticNetwork
src/integrations/code-review.ts 4608c859fcd1900f spawn=L-git
src/integrations/git-platform-integration.ts d78d1214176f74dc execSync=L-git execSync=L-git
src/integrations/github-actions.ts c93c261573c2c49d spawn=L-git spawn=R-checkAutomaticNetwork
src/integrations/json-rpc/server.ts 7e5df114fb01056b execAsync=L-files execAsync=P-command execAsync=L-git execAsync=L-git execAsync=L-git
src/integrations/mcp/mcp-server.ts 981c325fe66bbb22 execAsync=L-files execAsync=L-git execAsync=L-git execAsync=P-command execAsync=L-git execAsync=L-git execAsync=L-git
src/integrations/pr-session-linker.ts 2fd2e1691bf0a13f execFileAsync=L-git
src/integrations/tailscale.ts 1fa9d7fd5be97b20 execFileAsync=L-probe execFileAsync=L-probe execFileAsync=R-isLocalOnly execFileAsync=R-isLocalOnly execFileAsync=R-isLocalOnly execFileAsync=R-isLocalOnly execFileAsync=R-isLocalOnly execFileAsync=L-os execFileAsync=L-os execFileAsync=L-probe
src/intelligence/proactive-suggestions.ts 0750e43f70f116af execSync=L-git execSync=L-git execSync=L-git execSync=L-git execSync=L-git
src/interpreter/computer/os.ts 75a2c30d51256702 execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os spawn=L-os spawn=L-os spawn=L-os spawn=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execAsync=L-os execFileAsync=P-open execFileAsync=P-open execFileAsync=P-open execFileAsync=P-open spawn=P-open spawn=P-open execAsync=P-command execSync=P-command execFileAsync=L-os execFileAsync=L-os execFileAsync=L-os
src/interpreter/computer/skills.ts 3b57429c8421606e execAsync=P-command
src/lsp/lsp-client.ts 06f8aaa37fe24877 spawn=P-worker
src/mcp/mcp-client.ts b0d5d57c6586deef spawn=P-worker
src/mcp/mcp-oauth.ts 102b3cc7dd0beece exec=R-checkRequestAddress
src/mcp/mcp-resources.ts 5d45e2127a17192e execSync=L-git
src/memory/adapters/cli-memory-adapters.ts 7f9a612d9002a446 spawn=P-worker spawn=P-worker
src/memory/buddy-memory-client.ts f5a89a84ec014368 spawn=P-worker
src/modes/code-review.ts cc5e002a3810b25c spawn=L-git
src/nodes/transports/process-runner.ts 207c6198256f36a4 spawn=R-checkAutomaticNetwork spawnSync=L-os
src/observability/run-viewer.ts 0bab0a55eed517a3 execSync=P-project
src/openclaw/gateway-bridge.ts 3204f95e823d63ca execFile=P-worker
src/plugins/code-explorer/CodeExplorerManager.ts ab5a72d2fbc90e55 execSync=P-worker spawn=P-worker execFileSync=L-git execFileSync=P-worker spawn=P-worker spawn=P-worker
src/plugins/git-plugin-installer.ts d61bcaf84481e659 execFile=R-withGitSafety
src/protocols/acp/acp-agentic-runner.ts 70276434bc26a0f6 spawn=L-files
src/providers/chatgpt-models.ts 08178d828ddebc38 spawnSync=L-probe
src/runtime/runtime-status.ts 87bcb628140fdc8e execFileSync=L-os execFileSync=L-os execFileSync=L-os
src/sandbox/auto-sandbox.ts c9967a29ddfe0094 spawnSync=L-os
src/sandbox/docker-sandbox.ts afcceb976067199b execFile=L-os spawnSync=L-os execSync=L-os execSync=L-os spawnSync=L-os spawn=P-command
src/sandbox/openshell-backend.ts 7e633f8cd966e184 spawn=P-command
src/sandbox/os-sandbox.ts a39a938c77f2a868 spawn=P-command spawn=P-command spawn=P-command spawn=P-command spawn=L-git
src/sandbox/ssh-sandbox.ts 0d80710d3105492b spawnSync=L-probe this.spawnImpl=R-isLoopbackHostOrAddress this.spawnImpl=R-isLoopbackHostOrAddress
src/scheduler/pre-check-runner.ts 8632f0b0d00f7906 spawn=P-command
src/scheduler/script-runner.ts a92de034269ba05a spawn=P-command
src/scheduler/watchdog-handlers.ts e8ccb490d778dcb2 spawn=P-command
src/scripting/builtins.ts a164ff10371b82c5 execSync=P-command spawn=P-command execSync=P-command spawn=P-command
src/scripting/codebuddy-bindings.ts f43e47c8509d5cad execFileSync=L-files execFileSync=L-files execFileSync=L-files execSync=L-git execSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execFileSync=L-git execSync=L-git
src/security/dependency-vuln-scanner.ts d9b214711c9ea89a execSync=R-checkAutomaticNetwork
src/security/native-sandbox.ts 015a02a1882ea014 spawnSync=P-command run=P-command
src/security/powershell-parser.ts 3b7bb938f2307672 spawnSync=L-os
src/security/sandboxed-terminal.ts dec188e3e812c84a spawn=P-command spawn=P-command
src/security/security-audit.ts 2c9b664301cd8271 execSync=L-os execSync=L-git execSync=R-checkAutomaticNetwork
src/security/tracked-secret-shell.ts 30ba5f8199afd98a run=L-git
src/security/user-data-scope.ts bacdabf29d62ae7a execFileSync=L-git
src/sensory/conversation-stt.ts 831c66b0dff82780 spawn=P-worker
src/sensory/elevenlabs-library.ts 6b0746d79799d9e4 spawnSync=L-media
src/sensory/reachy-process.ts b04f5aa9ca1ab159 spawn=R-checkAutomaticNetwork
src/sensory/resident-conversation.ts 6809e3bebd0ba776 spawn=P-worker
src/sensory/robot-gpu-nvml.ts 949059fcae0a0fe7 run=L-os
src/sensory/sensory-action-executor.ts 7995368214ce338e spawn=P-command spawn=L-helper
src/sensory/speech-reaction.ts a9974b5ebcb1daf2 spawn=P-worker spawn=P-worker spawn=P-worker spawn=P-worker spawn=P-worker
src/sensory/voice-loop.ts e17d6efa65c51fc8 spawn=L-media spawn=L-media
src/sensory/voice-playback-observer.ts 10f7b0d84a3096d7 spawn=L-media
src/server/mobile/voice-note.ts 8d1b9756ba7cb912 spawn=L-media spawn=L-media
src/server/tls-config.ts 5bc6e3e81c7654ff execFileSync=L-os execFileSync=L-os
src/sessions/timeline-snapshot.ts 6fd6b47ba48e0032 execFileSync=L-git execFileSync=L-git
src/sidecar/sidecar-bridge.ts abbb7901793ddba8 spawn=L-helper
src/skills/bash-injection.ts d9625bc6aba3829d execFileSync=P-command
src/skills/eligibility.ts 05042ded5bb50ec5 spawnSync=L-os
src/skills/skill-sources.ts 93ef9b8ee124aab0 execFileSync=R-checkAutomaticNetwork execFileSync=R-checkAutomaticNetwork
src/speculative/shadow-workspace.ts 9dc1cce80b0bcaa2 spawn=P-project spawnSync=L-os
src/talk-mode/providers/edge-tts.ts 2976575fd7e94382 spawn=L-probe spawn=R-assertAddressAllowed spawn=R-assertAddressAllowed
src/talk-mode/providers/pocket-tts.ts bef997f02ddb5da4 spawn=P-worker spawn=P-worker
src/tasks/background-tasks.ts b50c3bb11a7321e5 spawn=L-helper
src/templates/project-scaffolding.ts 2d6b81cb60cb88b1 spawn=R-checkAutomaticNetwork
src/testing/auto-lint.ts a23586430700fa59 spawn=P-project
src/testing/auto-test.ts dfe3fe68e973b83e spawn=P-project
src/tools/app-server-tool.ts bfdb556d44dcce37 spawnSync=L-os spawn=P-command spawn=R-checkAutomaticNetwork
src/tools/archive-tool.ts da1f9c0ade4f110b spawn=L-files spawn=L-files spawn=L-files spawn=L-files spawn=L-files spawn=L-files spawn=L-files spawn=L-files
src/tools/auto-commit.ts 1a528301e983584f execFileAsync=L-git
src/tools/bash/bash-tool.ts fafa30aeacefb5e6 spawn=P-command spawn=P-command spawn=L-files
src/tools/bash/rtk-rewrite.ts 13706b6bbb6c6b4a spawn=L-helper
src/tools/bash/streaming-executor.ts 39ed7260644434f3 spawn=P-command
src/tools/build-project-tool.ts 1aabd5b68f9d836c execFile=P-project
src/tools/changelog-generator.ts 3d533c89a642d160 execSync=L-git execSync=L-git
src/tools/clipboard-tool.ts 38e2139e72c9f7f6 execSync=L-os execSync=L-os execSync=L-os execSync=L-os spawn=L-os spawn=L-os spawn=L-os spawn=L-os execSync=L-os spawnSync=L-os spawnSync=L-os spawnSync=L-os spawnSync=L-os spawnSync=L-os spawnSync=L-os spawnSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os
src/tools/code-exec-preflight.ts 336a35c886ccff90 spawn=L-helper
src/tools/code-exec-tool.ts 585e963a880f4793 spawn=P-command
src/tools/code-formatter.ts c38c640abb88c3bb spawnSync=R-isLocalOnly spawnSync=L-files execSync=R-isLocalOnly
src/tools/codebase-replace-tool.ts 308bbcba6d6d4e29 execFileAsync=L-files execFileAsync=L-files
src/tools/comment-watcher.ts 193f97615e4ab23b execFile=L-files
src/tools/computer-control-tool.ts d51c314bb25a0c3c execFile=L-os execFileAsync=L-os execFileAsync=L-os exec=L-os
src/tools/dependency-analyzer.ts b788e5bcfcd0dca2 execSync=R-isLocalOnly execSync=R-isLocalOnly
src/tools/deploy-tool.ts 9aa2cb1ebe95bb20 execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork execFileAsync=R-checkAutomaticNetwork
src/tools/diagram-tool.ts 720b50932809ae5e execSync=L-files spawn=L-files
src/tools/docker-tool.ts 53cac12ba380a0d1 spawn=R-checkAutomaticNetwork
src/tools/enhanced-search.ts 0ddca16a402e54a7 spawn=L-files
src/tools/env-doctor-tool.ts 9f8efaef065cfc35 execFileAsync=L-probe
src/tools/execute-code-rpc-invoker.ts f4fc97b422b3105e spawn=L-files
src/tools/execute-code-runner.ts cc52ef21a8aa2d8d spawn=P-command
src/tools/export-tool.ts 3b72367febb4d183 execFileSync=L-files
src/tools/format-project-tool.ts a07a2c5ede8a724b execFile=P-project
src/tools/git-summary-tool.ts 282c9b14ce62afbe execFileAsync=L-git
src/tools/git-tool.ts f5eb0ab412dd247b spawn=R-withGitSafety
src/tools/gui-tool.ts 5262a64caa63d985 execSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os execFileSync=L-os
src/tools/interactive-bash.ts 28cf1dd677ab4a8f spawn=P-command
src/tools/kubernetes-tool.ts 08c9c6ced70f8308 spawn=R-checkAutomaticNetwork spawn=R-checkAutomaticNetwork
src/tools/lint-project-tool.ts fa093d46430f3a2f execFile=P-project
src/tools/lint-runner.ts d3901feed20eb4a8 spawnSync=L-os spawnSync=P-project spawnSync=P-project
src/tools/merge-conflict-tool.ts 6d4ed816a58dc662 spawnSync=L-git
src/tools/notebook-tool.ts 5235fee80cc4036e execFileAsync=L-probe execFileAsync=P-command execFileAsync=P-command spawn=P-command
src/tools/ocr-tool.ts eaaa4df352b73910 this.spawnImpl=L-files
src/tools/office-macro-tool.ts 9d83ac7ab89e384e execAsync=P-command
src/tools/post-write-syntax-check.ts db0924cf2b8e36f9 spawnSync=L-os
src/tools/process-tool.ts 388a604a119c60bb execSync=L-os
src/tools/qr-tool.ts 71fd61cb3cf5d92c spawnSync=L-os
src/tools/registry/code-graph-tools.ts 12b8c7e1023250be execSync=L-git execSync=L-git
src/tools/registry/lessons-tools.ts 38749e4844ad2dc2 spawnSync=P-command spawnSync=P-command
src/tools/registry/subagent-isolation.ts 54dbc579615407d5 execFileAsync=L-git
src/tools/screenshot-tool.ts 937ddd1238427c1e spawn=L-os execSync=L-os spawn=L-os spawn=L-os execSync=L-os execSync=L-os execSync=L-os spawn=L-os execAsync=L-os execAsync=L-os
src/tools/search-diagnostics.ts 19c2f52a944c8dec spawn=L-files
src/tools/search.ts 7784f95ab4922deb spawn=L-files
src/tools/test-generator.ts 1e3f79da1b62c232 execAsync=P-project execAsync=P-project
src/tools/test-runner-tool.ts e73ca2d6e1791125 execFile=P-project
src/tools/text-to-speech-tool.ts 5bb2cfad9eb0149d options.spawnImpl=R-checkAutomaticNetwork
src/tools/video-tool.ts b28941d1a7045f74 spawn=L-media spawn=L-media spawn=L-media spawn=L-media
src/tools/video/film-assemble.ts 6f568e3f979dd735 spawn=L-media
src/tools/video/film-project.ts 1254c2b49a37ccd1 spawn=L-media
src/tools/video/frame-sample.ts 975c82173fb9b769 spawn=L-media spawn=L-media
src/tools/video/google-flow-result-import.ts c25b887248c62018 execFile=L-media execFile=L-media
src/tools/video/long-transcribe.ts 6f568e3f979dd735 spawn=L-media
src/tools/video/media-fetch.ts 7161fde1164bb173 execFileSync=L-probe spawn=R-isLocalOnly resolveYtdlp=R-isLocalOnly resolveYtdlp=R-isLocalOnly
src/tools/video/mermaid-render.ts 509cc09164e964e1 spawn=L-media
src/tools/video/narration.ts f78c315c8288304f spawn=L-media
src/tools/video/scene-render.ts 1254c2b49a37ccd1 spawn=L-media
src/tools/video/youtube-master-quality.ts 5c85822152319251 execFile=L-media execFile=L-media
src/tools/video/youtube-storyboard.ts 70f353d462a5d3a6 spawn=R-isLocalOnly resolveYtdlp=R-isLocalOnly
src/tools/vision/blender-render.ts e17b413f18ab3026 spawn=L-media
src/tools/vision/object-detection.ts 53316dc526dd68ff spawn=P-worker
src/tools/voice-input.ts bc3d86792f04ac54 execAsync=P-worker execAsync=P-worker execAsync=P-worker execAsync=P-worker spawn=P-worker execAsync=P-worker
src/ui/clipboard-manager.ts f1c09fea32f215f6 exec=L-os exec=L-os
src/ui/interactive-shell-handoff.ts 5ef70f5ab816d81d spawnSync=P-command
src/ui/sound-notifications.ts 7a20360c5a3b067e exec=L-os exec=L-os exec=L-os exec=L-os
src/ui/status-line.ts c2d6503637a5ff5b execSync=P-command
src/undo/checkpoint-manager.ts 89102eb049180363 spawn=L-git
src/utils/audio-player.ts 423d1723e211e742 execFileAsync=L-media execFile=L-media
src/utils/clipboard.ts 9a25199967e07fcb execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os execSync=L-os
src/utils/confirmation-service.ts 5d08c648d9010007 spawn=P-worker
src/utils/git-safety.ts 564e42f09731d315 execFileSync=L-git
src/utils/rtk-compressor.ts 0155eb2994ee3ac8 execSync=L-helper
src/utils/shell-snapshot.ts 2f71eaca1e3e198e execSync=P-worker
src/utils/terminal-notifications.ts 608b78da63a91eeb spawn=L-os spawn=L-os spawn=L-os
src/voice/local-tts.ts e87f5e6a75de2475 spawn=P-worker spawn=P-worker
src/voice/local-whisper.ts eb3f56a79a9d7f4b spawn=P-worker
src/voice/speech-adapters.ts 1e2aa4e52970e759 spawn=P-worker spawn=P-worker
src/voice/speech-recognition.ts a643af4107133225 execFileAsync=P-worker
src/voice/stt-gpu.ts ec16df095cb1c6bc execFile=P-worker
src/wizard/ollama-install.ts 8458041462a86ecb spawn=R-isLocalOnly
src/wizard/onboarding.ts 1fa7b0fba1b35ca6 spawn=R-checkAutomaticNetwork
src/workspace/workspace-config.ts 3cd4761145d6efca execFileSync=L-git
```
