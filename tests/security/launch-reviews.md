# Revue des lanceurs

Une ligne par fichier, un statut par lancement dans l’ordre du source.
`U` signifie **non vérifié**. Les notes après `U:` conservent les anciennes
classifications pour guider la relecture. Elles ne certifient rien, même quand
elles citent un contrôle. Les lignes `guard` de `network-inventory.md` signalent
aussi de simples occurrences.

Une certification porte sur la décision de Code Buddy au point d’appel.
`local` désigne une opération locale et `controlled` un blocage ou une option
hors ligne en mode local. Chaque statut certifié exige sa propre justification
après ` | `, dans l’ordre des appels certifiés. Cette revue statique ne garantit
ni le comportement des exécutables installés ni leur confinement.

L’empreinte SHA-256 lie le chemin, le fichier entier (CRLF ramené à LF),
les appels dans l’ordre et la fin exacte de la ligne, motifs compris. Les lignes
certifiées incluent aussi les sources entières de `model-egress.ts` et
`git-safety.ts`. Leurs imports relatifs directs et les scripts nommés figurent
dans `source-reviews.md`. Avant de s’appuyer sur une autre dépendance, l’ajouter à
`dependencies` dans `scripts/launch-inventory.ts` et relire les décisions.
En cas de doute, inscrire `U`.

Après modification, examiner le diff, notamment les contrôles hôte et leurs
exceptions, les fonctions englobantes et les tables de commandes. Adapter les
statuts et les motifs. Pour une nouvelle ligne, mettre `-` à la place du SHA.
Exécuter depuis la racine du dépôt

```sh
node --import tsx scripts/launch-inventory.ts
```

Reporter manuellement l’empreinte proposée après revue. Un ajout, un retrait,
une modification ou un déplacement exige une nouvelle décision, y compris
pour les lignes non vérifiées. `--update` ne réécrit jamais ce tableau. Il ne
rafraîchit que `network-inventory.md` et `source-reviews.md` une fois les revues
et modules validés. Relire leur diff avant de l’inscrire.

Les notes historiques `L` (opération présumée locale), `R` (contrôle réseau
présumé) et `P` (programme choisi par la personne ou son agent) peuvent porter
un suffixe `+nomDuContrôle` pour le contrôle hôte attendu. Les appels sans
suffixe étaient des exceptions. Ces notes sont figées dans la même empreinte
que le source. Les moteurs de hooks passent par `spawnHook` ou, pour
PreCompact synchrone, par `hostCommandRefusalSync`.

Le refus lié aux compétences importées vise les répertoires et liens `imported-*`
directement sous le dossier `skills` du profil et les racines supplémentaires
`CODEBUDDY_IMPORTED_SKILL_ROOTS`. Une racine absente est vide. En cas d’erreur
de lecture, l’exécution est refusée. Le contenu peut se limiter à un document.
Ce signal ne classe pas les autres compétences du dépôt ou du Hub.
`edit_file` peut utiliser l’API Morph, sans lancer de programme local.
Les noms hérités `glob` et `todo` restent refusés avec imports, faute d’adaptateur
audité dans les fabriques par défaut de ToolManager.

## Périmètre de la revue

- Node, Bun et commandes injectées, y compris les adaptateurs de délai,
  hooks, services d’intégration, groupes de processus, terminaux et workers.
- SDK MCP stdio (construction et démarrage différé), exécution Bash du SDK
  de bureau, ouverture système, processus Electron, navigateurs Playwright
  ou Stagehand, workers OCR et utilitaires externes.
- Imports statiques et dynamiques, CommonJS, alias, déstructuration, rappels,
  promesses, appels indirects et formes synchrones. Voir aussi
  [les dépendances examinées](launch-modules.md). Les programmes auxiliaires
  non JavaScript des deux racines sont vérifiés par empreinte complète.

Les exceptions de commande et de projet sont les délégués bas niveau
(`child-timeout`, surveillance Windows, `killable-spawn`, fonction par défaut
de ShadowWorkspace), les intégrations qui appellent un lanceur gardé, les
agents invités Lima et WSL, les bacs à sable et les exécuteurs Bash et code
soumis à leur propre contrôle des imports ou au confinement. Les sondes,
opérations locales, médias et ouvertures système restent identifiés par leur
classement. Les rappels `execFn` de Companion et `spawnFn` de Batch délèguent
à des outils ou à des agents. Leur inscription est volontairement prudente.

```text
cowork/src/main/autonomy/autonomy-daemon-bridge.ts 3b2c421463f470ec389bc59d7bb0e134831a4df1483ddb5c46854c5b4013395f execFile=U:L-helper execImpl=U:L-helper
cowork/src/main/claude/agent-runner.ts 6cf4761c39623a3a432d95341b425079c3ba7b9ca0299c43b966281810df892b execFileSync=U:L-os+importedHostRefusal execFileSync=U:L-os+importedHostRefusal spawn=U:P-worker+assertHostLaunch originalExecute=U:P-command+assertHostLaunch originalExecute=U:P-command+assertHostLaunch execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os
cowork/src/main/comfy-lab/comfy-lab-service.ts 9343237766865891d0e6bb977667ab73ed275865ddc1e79cb39516b7bc9dc403 this.openExternal=U:P-open
cowork/src/main/diff/hunk-diff-service.ts 34c8ad9945bde4876013841f58ac4c9dc304cf212d9cf5b7177e70a60df92c6e execFileSync=U:L-git execFileSync=U:L-git
cowork/src/main/fleet/discovery.ts ada790e4ee788c680bfba45ef2dd8e8dd57b6d467d2bbe5ac06733fd1a004aab spawn=U:L-os
cowork/src/main/git/git-bridge.ts 1092fd8a605f025a31bf360a6f4e68cf6b4a8acafd37c114e5119e66aadcb0ce execFileSync=U:R-withGitSafety
cowork/src/main/hooks/hooks-bridge.ts ef05ae9d29956483cd730d3504264469cbe2d3cfaa153e3d2097c5869340f3ff spawnHook=U:P-command+hookCommandRefusal
cowork/src/main/index.ts 1fec312ca7e47fd1e8ab2f9afec59987f6dc75511a7ac6d0761d860fe8ce82e4 BrowserWindow=U:L-helper shell.openExternal=U:P-open shell.openExternal=U:P-open shell.openExternal=U:P-open BrowserWindow=U:L-helper shell.openExternal=U:P-open BrowserWindow=U:L-helper shell.openExternal=U:P-open shell.openPath=U:P-open execFileSync=U:L-os shell.showItemInFolder=U:P-open shell.showItemInFolder=U:P-open execFileSync=U:L-os shell.showItemInFolder=U:P-open shell.showItemInFolder=U:P-open shell.openPath=U:P-open shell.openPath=U:P-open
cowork/src/main/ipc/config-model-ipc.ts 9670f5907e6a7c8873f138e3578ead7118860bdd3f89642dcdb74c472d666944 shell.openExternal=U:R-codexLoginInteractive
cowork/src/main/ipc/logs-ipc.ts 128f5a98cfd6fcf5112c574fea1cf599e45e0e5e3ae576305e0eb0606ea11d18 shell.openPath=U:P-open
cowork/src/main/ipc/spec-next-ipc.ts 0c0f950de4d1742c10eb85ca3c46754a078d8eb171ee07fb770ddf3af6becb6f spawn=U:L-helper
cowork/src/main/launcher/live-launcher-bridge.ts a4784148a23b116ab55db999ceb54c58290a0c93d9ca63bb59c5bd23c056241f this.spawnImpl=U:L-helper this.spawnSyncImpl=U:L-helper
cowork/src/main/mcp/gui-operate-server.ts 296e83df8eab21bd982d2bf6e196dc389cc8e4cb0cbef8688704c7f646be26bd spawn=U:L-os spawn=U:L-os spawn=U:L-os execFileAsync=U:L-os
cowork/src/main/mcp/mcp-manager.ts a92101225ce6714f77ebf3c62766f384c9f38062ea5b29d2bea67cdb6c50c8ae execFileAsync=U:L-os+assertHostLaunch execFileAsync=U:L-os+assertHostLaunch shell.openExternal=U:R-checkRequestAddress execAsync=U:L-os+assertHostLaunch StdioClientTransport=U:P-worker+assertHostLaunch spawn=U:P-worker+assertHostLaunch
cowork/src/main/mcp/mcp-oauth.ts 37cd5b8dbb64b1e24c9c32877269a04449da094d21b73de288a64c9793e134bd this._openExternal=U:P-open
cowork/src/main/mcp/software-dev-server-example.ts 91c5b397b86b6602f8c1798f5f7869396e6fc5e3d6045e5ed74658a602a2bfa9 execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker exec=U:P-command+assertHostLaunch execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:P-worker execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:P-worker+assertHostLaunch execFileAsync=U:P-command+assertHostLaunch
cowork/src/main/meeting/local-speaker-diarization.ts 099f677aed90e791d75a3002c082c996baa54bb1d086474e0e55cb5639e5b0e8 spawn=U:P-worker
cowork/src/main/meeting/meeting-display-audio.ts 5c285fadc77b0fc7f516ecede9c651771c68f7533b8ac5c0718e5ad49a5a049a spawn=U:L-os spawnSync=U:L-os this.spawnSyncProcess=U:L-media this.spawnProcess=U:L-media
cowork/src/main/nav-credentials.ts 3b2b3c0c1741448407df021dea0e33ca496f0be1935f536b75f10275336945a4 promisify(execFile)=U:L-os
cowork/src/main/quickask-appshot-ipc.ts 2c6de5c0c9c2a5fbf6ad03e4ec7a07c5bba09f6de13b6e885b50bc18bb7a0c69 execFileSync=U:L-os execFileSync=U:L-os
cowork/src/main/sandbox/lima-agent/index.ts 78708d26a16d2388d3c06ab01356413fcf0bb9036fd1e17bf039c0bc1ff8f8f9 spawn=U:P-command spawn=U:P-worker
cowork/src/main/sandbox/lima-bridge.ts 10621079eeff84438ec1d3a944cc420439a46c192eafca3e50d70646074e749d execFileAsync=U:R-checkAutomaticNetwork execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os spawn=U:R-checkAutomaticNetwork execAsync=U:L-os spawn=U:R-checkAutomaticNetwork execAsync=U:L-os spawn=U:P-worker
cowork/src/main/sandbox/lima-sync.ts 08e3cda2830343aee11e9d36ab69b91371e8b8aeeadccd2c843e8d5574b91b30 execFileAsync=U:L-os
cowork/src/main/sandbox/native-executor.ts eb4e261a5afeade0c94447f024c6ba70de69b5c8e57d1b0b5224f8a049f7ee25 spawn=U:P-command+assertHostLaunch
cowork/src/main/sandbox/sandbox-sync.ts 1d08d590355d941963970edc4b88f99953836b000553c955e58ce536ad12eead execFileAsync=U:L-os
cowork/src/main/sandbox/wsl-agent/index.ts 35d17c4c9dc0dddf49558f566935adbb53c8ef39b737cd588c2c6c797b8b4714 spawn=U:P-command spawn=U:P-worker
cowork/src/main/sandbox/wsl-bridge.ts 45e27d69febe55cec107d1695fb45c045ec89f2a36b71cb78dd34ad2fe9e2305 execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork spawn=U:P-worker
cowork/src/main/skills/plugin-runtime-service.ts b2034126c0e6c1a286da268c977ada4208e7e0a1bc1132a3cb5a66c1d612c927 execSync=U:L-os execSync=U:L-os execFileAsync=U:R-checkAutomaticNetwork
cowork/src/main/studio/child-env.ts 2275f32aa354246ac464d0657f2ff6bfced54179d8326dfb4f1b27b5e19718bf spawn=U:L-os
cowork/src/main/studio/command-runner.ts 68236c33f3e19c579eb88a056fed553b370d87f3b0e482947cd18a0293904571 this.spawnImpl=U:P-project+assertHostLaunch this.spawnImpl=U:P-project+assertHostLaunch
cowork/src/main/studio/github-service.ts ad9c63d9b9e0cfaf063d8b6f5eb0b1a8c1fb2196155a37beec15e17c49890dcf this.exec=U:L-probe+assertHostLaunch this.exec=U:R-isLocalOnly+assertHostLaunch this.exec=U:L-git+assertHostLaunch this.exec=U:R-isLocalOnly+assertHostLaunch
cowork/src/main/studio/preview-probe-service.ts 7f81df89c4110905d3eeb5ce83a6ff502e48983762d35031cd2842b7c506e432 spawn=U:P-project+assertHostLaunch
cowork/src/main/studio/site-export-service.ts aa7b4332e2132ed25e8c81b9bf06cc3a3df7f84eb5276f5ab6d43578996c8b6f spawn=U:P-project+assertHostLaunch
cowork/src/main/studio/studio-versions-service.ts 82fe5fa209bd1148634df9194228de231015d30da822cc8faa9769c89a9e5759 execFile=U:L-git
cowork/src/main/studio2/deploy-service.ts 39eb542801a1bc6ac220ea0c8af8b1858a28e2f21c64a02bd5d4b00c93fe38c6 execFileAsync=U:L-probe+importedHostRefusal execFileAsync=U:R-checkAutomaticNetwork+importedHostRefusal
cowork/src/main/studio2/git-service.ts 3d4aa0b159e3c06bd19024a0680d8c591f9ec88863148c6f5122dff2a7e029b4 gitFileAsync=U:R-withGitSafety+assertHostLaunch
cowork/src/main/testing/test-runner-bridge.ts f84b9be059ec507bc2d0a0dcecda7bbf51860c703dedb66bbf87668dbf2206aa spawnSync=U:L-os spawn=U:P-project+importedHostRefusal
cowork/src/main/tools/tool-executor.ts b65ae5fe93bd30f92684236439c840f1670064d570a0a9eef048bac2677224c6 spawn=U:P-command+assertHostLaunch spawn=U:P-command+importedHostRefusal
cowork/src/main/updater.ts 3cf1080781d9e62a35057b5ca8de49d41c7d1a71449dcec57874215e8fe02c4d updater.quitAndInstall=U:L-helper
cowork/src/main/voice/kyutai-bridge.ts dd6e1eea8d6d1e696ebdc18d05c31807b7a5b5e45c9d611fb31831c64e02b1c4 spawn=U:P-worker
cowork/src/main/voice/system-dictation.ts b7b2038f1dacb0b19b703bd9ec4f2dd87d433b4a6f63389fe8d5a3ac0f090ce9 execFile=U:L-os nodeExecFile=U:L-os
cowork/src/main/voice/tts-bridge.ts 4bde5be40ccbf1e90592e8c5ab9d7a0cd9411122874b587dc0acb4e4271043fe spawn=U:P-worker
cowork/src/main/voice/voice-bridge.ts f3c570d156cac1b1fd5e7d8dae428da5e07ca892ea6d0e49a0621a520c7864e0 spawn=U:P-worker
cowork/src/main/workflow-service.ts b146b9c5517fb31252f7e3ab60aa8a2ac44c9a7b496cceee9d29c98a1f4afa4d spawn=U:P-project+assertHostLaunch
src/action/index.ts 19a89ba5f576daba742be061285fd140fc77de0bd9b114ec0dacddb110c9d902 execSync=U:L-helper
src/agent/autonomous/agentic-coding-edits.ts e370ae7ad7e50be6f2038873ecd2a67091edfb4865f58197bdd6e23099f53047 execAsync=U:P-command+assertHostLaunch
src/agent/autonomous/agentic-coding-runner.ts fbd1f3231773911418c1eaf0d4690d9bcf0c52bdd43fc797cc8728d77dcf2fe5 execAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git execFileAsync=U:L-git
src/agent/autonomous/edit-proposal-producer.ts c4a704435a7040c6792a705e2259b183494cd02d9bc9cd5f6ce74b672f00efbc spawn=U:L-files spawn=U:L-git
src/agent/autonomous/fleet-tick-handler.ts 708d673a8f4b5ddb0f357b4d7e363bcd0b1f21f304ca564a715b81eeb23ab60f execFileP=U:R-withGitSafety
src/agent/autonomous/verification-loop.ts 8e8dce5749ef502e1579cf716a0337b67eeb8029793bff1cc1dd907b210fc87d execFileAsync=U:L-git
src/agent/background-tasks.ts 3121e6e9ba6be371c02bb4e1eccdc2bc96ad6bcdc42306ba03d47fb62ffb18ff spawn=U:P-command+hostCommandRefusalSync spawnSync=U:L-os spawnSync=U:L-os
src/agent/dev-loop/dev-loop.ts 83de14e5cbdb0696359dd8927da746902b75f6a148b41af78520db9db026b9c8 runWindowsCommandSync=U:P-command+refuseTrackedSecretExecution spawnSync=U:P-command+refuseTrackedSecretExecution
src/agent/dev-loop/structural-gate.ts 13b7a2b90be4865ed5c482a4111d65aa7213c3f7cf06fd9c0dea72fbf1cf9177 execFileAsync=U:L-git
src/agent/film/film-producer.ts 1279d007e5d81e1b64f7409ca47ff5bed6f213dd7ea550612dbe92f90234dcb9 spawn=U:L-media
src/agent/film/video-studio.ts 2fcd5ef0ee682284a1dba34dc04ded08c47dd333ee22341a368134ceed5c9a76 spawn=U:L-media
src/agent/hermes-browser-backends.ts f4b5eaf246f0aff419f28cbaf13e409ab643a221f2e9707332e973b693690e39 spawnSync=U:L-probe Stagehand=U:R-checkAutomaticNetwork+assertHostLaunch stagehand.init=U:R-checkAutomaticNetwork+assertHostLaunch playwright.chromium.launch=U:P-worker+assertHostLaunch
src/agent/hermes-runtime-backends.ts 1e7fc240042c3d289b9a481d039557254d700f33d452089cdeb45f1f001d3765 spawnSync=U:L-probe spawnSync=U:R-checkAutomaticNetwork spawnSync=U:L-probe
src/agent/hermes-runtime-lifecycle.ts a54242d6005f68328291f863b9c4e105f7182d81487e9eeceecc47b5c314387d spawnSync=U:R-checkAutomaticNetwork
src/agent/multi-agent/agent-tools.ts da958accc31a36f23083fcdd63490d2901f92491417b853a78e46312e76d4a01 execSync=U:L-git
src/agent/parallel/advanced-parallel-executor.ts 2b9369a8e8773bbdde56cf7019f442c8d8491e51b6c6599c480ff2555a95c863 spawn=U:P-command+assertHostLaunch
src/agent/repair/iterative-repair.ts f379678e79c494b707a68fc9a9e6b5ac8af67595b2b47493ef4d7ed8c02c9643 spawn=U:P-project+importedHostRefusal
src/agent/research-script-job-runner.ts 9a5fc239e19b3e86b752a1accedb6f3a30a4540984bd8114bb10af40ce731746 spawnTimed=U:R-checkAutomaticNetwork
src/agent/scope-awareness.ts 3523d42125aaf59bfd9f764e165fb431891106b017cb2f4e1dd0b334394ab61d execFileAsync=U:L-git
src/agent/self-improvement/evolution/archived-experiment.ts 21291d4d8aa66409c37515d1f61b27ae61f2bedf2a316599e5a54d4b367be8db execFileSync=U:L-git
src/agent/self-improvement/evolution/evolution-engine.ts 3e5507e637e7e68ac500fd659af2d6ecb611c6b468e0bf41a26c7281d6af1081 execFileSync=U:L-git execFileSync=U:L-git spawn=U:P-project+assertHostLaunch
src/agent/self-improvement/evolution/protected-paths.ts 53a19247bbd3bf77d345bce047e3b0c723860c1269b1d9d16e25683d00201aed execFileSync=U:L-git execFileSync=U:L-git
src/agent/self-improvement/evolution/variant-fitness.ts 6f036981db79cef2f73573223cf3627134ed78e2aa08f639187d105866ca1d39 execFile=U:L-os spawn=U:P-project+assertHostLaunch
src/agent/self-improvement/evolution/worktree-scorer.ts ae5cf731b00ce12947730178179e623b43926bf8e70f560693aeaa13114adf82 execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git
src/agent/self-improvement/learning-store.ts f74ee34bb516c5dd72928b59e85123310247ce835d814570e659374492872aba spawn=U:R-withGitSafety
src/agent/teams/tmux-manager.ts 87c3fe2e912144ec60fec4249f7fb877f68d38f9225426c38f8c29876a7b0b16 execSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os
src/analytics/code-evolution.ts 5cdf5c0cd2bfb48e8f362a7ee0a6ad86f125b0d0775bb41039c38a88bc4b4d38 execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git
src/analytics/codebase-heatmap.ts 7c7e88997759a4161af53d1d59da5119d231064423ec2d19d2c225047036e1ee execSync=U:L-git execSync=U:L-git
src/analytics/repo-explainer-collector.ts 5116b0b02e4efcf0d1319bf9fc5e5b45a2e8d74bfffcd6a3226d6b2727a17fd7 execFileSync=U:L-git execFileSync=U:L-git
src/automation/polls.ts 5b9a52edaaea444fbf5bf76c556c71142daba1e874fd4a72b0b31c5b6164ae81 execSync=U:P-command+assertHostLaunch
src/browser-automation/browser-manager.ts 8793ae448741ec79478bc8ddb220def463d65a9e301be4f618a39665b2220302 browserType.launch=U:P-worker+assertHostLaunch
src/browser-automation/browser-operator-executor.ts a177d71d24298fa035697aeff1d290a22e40f7c1b31928cec4874cd498d429a1 Stagehand=U:R-checkAutomaticNetwork+assertHostLaunch this.stagehand.init=U:R-checkAutomaticNetwork+assertHostLaunch
src/browser-automation/browser-tool.ts 89c95b6c728f8a1a72aaba93792bd0c13a6ae906a672b15303ca9edd422bb9ac this.manager.launch=U:P-worker+assertHostLaunch
src/browser-automation/browser-use-runner.ts e59804c6f61a899269ce459edafe70e736176b77b1e2dfef49b529282d9f4e20 spawnSync=U:L-probe spawn=U:R-checkRequestAddress
src/browser-automation/camofox-runner.ts 8804cca8c7b31875508e8ce5adb6e910495b12a92097db18d53edb241c4dccf8 spawn=U:P-worker+assertHostLaunch
src/browser-automation/chrome-discovery.ts 35d2d370655adc6bdc846271af5857a30f5f9ce0aac6736c2a9c9dc20f98ed3d execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os
src/browser/controller.ts 61758ba3b7d1640e044713bdd1f2fbe98c23b2a16ac002bbf484b656712dda41 spawn=U:P-worker+assertHostLaunch browserInstance.launch=U:P-worker+assertHostLaunch
src/browser/embedded-browser.ts b38f1b348dc5d15a1643311a47e3cf5d3eb4690ccdb838a7aa81bab3a90f3a78 spawn=U:R-checkRequestAddress spawn=U:R-checkAutomaticNetwork spawn=U:R-checkAutomaticNetwork
src/canvas/canvas-manager.ts a78b80923b1a69cc8b1963e2cfac1cf4ac4bced5763f0ff4f05cdbb99534e6e7 execFileAsync=U:L-files
src/capture/captured-bridge.ts d144314c42e34e70c75caad9f1639e12b294367a12868ef151a696f4a01da3ce spawn=U:L-helper
src/capture/screen-recorder.ts c671eeab5a32fe1401fb349731f5849c306498a7c8ca60c7591e435af69270d1 this.doSpawn=U:L-media this.doSpawn=U:L-media
src/capture/screen-watcher.ts 60d384256d750a4f55988b636804ce502801a8cb313d6f24cd019cc2b663c224 execFile=U:L-files
src/catalog/generate.ts 24b917d4653960a70aceb1cfe895a4c0d5d19e15b2c18636571794eb24b52c58 execFileSync=U:L-git
src/channels/companion-channel-turn.ts f85ddab500faa7f1547ba06384d2e6d6bf84adbb93bea2a3082569a0451de582 execFn=U:L-helper
src/channels/pro/enhanced-commands.ts 488d5f322afb272d03352fb770bf32616a724cce412736f65ddd6c5394857aa5 execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:R-checkAutomaticNetwork execSync=U:R-checkAutomaticNetwork
src/checkpoints/ghost-snapshot.ts 7a8374460834928880efe587be8dd93fcdcb35370dc0eed9755899df579e1fa0 execFileAsync=U:L-git
src/cli/headless.ts a768801e70fb2741713c3eb824980c2d89729dd5e2756254e6fa6ee6a9c67d6a execFileSync=U:L-git
src/cloud/cloud-task-subprocess.ts 35bcfdc75aa07e1777d946cb11adcffb38936542f020ea8da14746fc9d5507e0 forkFn=U:L-helper
src/codebuddy/providers/provider-agy-cli.ts 48f2bedee15af9670b5aa0ecefd044301afada7b903423bc9039cd2a7c7c5488 spawnTimed=U:R-checkAutomaticNetwork
src/codebuddy/providers/provider-claude-cli.ts 692570470aefb1bd725cc004619f2f9d710e131ed95dbbee5610c0157b6516bc (this.config.spawn??spawnTimed)=U:R-checkAutomaticNetwork
src/codebuddy/providers/provider-gemini-cli.ts 6352b7ffe89bcad048f9eebf1fa847c5c38cd5132431ebff7f5b03ce251b5d6c spawnTimed=U:R-checkAutomaticNetwork spawnTimed=U:R-checkAutomaticNetwork
src/commands/assistant.ts 05af07763638da99041957306c1393844d96f12be1d7c9cc35d57644e3c6cd7a execFileSync=U:L-media
src/commands/changelog.ts 7c498882e89b492d179b1a4b213fd8f69078ab6f1bbeae7b04816075c11d168e execFile=U:L-git
src/commands/cli/catalog-command.ts e79a1be42fbbd49d7d82174f9c83583981a2e2e11a09b92f5538ee9f19069b4a execFileSync=U:L-git
src/commands/cli/evolve-command.ts 52c42a926304030fdbd2ed3adc3289a41bcec7156f12deaa828099961564cc37 execFileSync=U:L-git execFileSync=U:L-git
src/commands/cli/fleet-mission-commands.ts f90a1931dcdc13c2a6e3a89ae1e93a98896c965da75a8fbae3cf5d287d5a0b04 execFileSync=U:L-git
src/commands/cli/ruche-command.ts f1e02c0bea9ce36c5514d229d04c0f0d70a5c2172fa061d2113ca7c346031163 execFileSync=U:L-git
src/commands/cli/screen-commands.ts 63a8b454a45158ba32e128b6fe0cf05cfa38ebeef5653e327e4eb42e4c1e0bb3 execFile=U:L-os execFile=U:L-os
src/commands/cli/speak-command.ts 84f122032585714cdb9d9aebe3527200caf91f1512853dacb1b52ca7a1dcb7bd execFileSync=U:L-media
src/commands/delegate.ts 90a95073683aebb705936023ff8848ad817ee64ccb5cc6d4c56cd6edf8fa62b5 execFileAsync=U:R-checkAutomaticNetwork
src/commands/dev/golden-path.ts 27d68c6614236c9b38fe7c0814fa39305513390b42c57f3aa21949c2960f2d67 execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:R-isLocalOnly
src/commands/dev/issue-pipeline.ts 77826383f81c3e42f6c33b3a9f7f5105f81333c501f3cd074b0d947fdda99c5a execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:R-checkAutomaticNetwork execFileSync=U:R-checkAutomaticNetwork execSync=U:R-checkAutomaticNetwork
src/commands/dev/workflows.ts 8514f4fc86925b67aa4582847fc9af0d39027457d03fd10fbbf29538806f9575 execSync=U:P-project+assertHostLaunch
src/commands/gpu-worker.ts 4e19cb3b5e29261154d69fa68a5c00c43333c76f134decdcccb65fa5c84d28ec execFile=U:L-os
src/commands/handlers/batch-handlers.ts ff003716b7ab547bf2c598447c2b5289f7729cbfcd43a59b7d2aabd6ccc6ae0e spawnFn=U:L-helper execFileSync=U:L-git execFileSync=U:L-git
src/commands/handlers/dev-handlers.ts a41e75773f32e92bcd05645d1696338e4dfef21c91097dd11a9301c941f38551 execSync=U:L-git execSync=U:L-git
src/commands/handlers/extra-handlers.ts 77359f57e2f7ce1879b54e610aadb9fd58471f3c5c6af8fa528a187b2ead8b39 execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git spawnSync=U:P-project+assertHostLaunch execFileSync=U:L-git execFileSync=U:L-git spawnSync=U:P-project+assertHostLaunch
src/commands/handlers/pr-handlers.ts cbae8ccd1d5238463d9c671812b3f11f3c22f1a955c683482ab0b0741e1f7ed8 spawnSync=U:L-probe spawnSync=U:L-probe spawnSync=U:L-probe execFileSync=U:L-git spawnSync=U:L-git spawnSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:R-checkAutomaticNetwork
src/commands/handlers/worktree-handlers.ts 3f6be2d95c995bb93838584fbcadfb4237242712f95d413ee715d64e6860be4e execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git
src/commands/influencer.ts a500dc568238db4f1f70be9832b80deaac385e98cb7c7cedb72001efd1b1c9c0 spawn=U:P-worker+assertHostLaunch
src/commands/login-chatgpt.ts 81823c80dbd24d1febdf4d5e9c70409d2dc85003246cab7e60886844c76d569c open=U:P-open
src/commands/login-xai.ts 14c950979edd5ec69256587b4ad7ba6c2e6fc40e28d3fea6011d93d89e3ff91b openModule.default=U:R-xai.beginLogin
src/commands/ollama.ts dee57e00425b5292419f31a3a45f04fcfafaaf8c34fce6691fdd2fce16824cac spawn=controlled | runOllamaUpdatePlan appelle checkAutomaticNetwork sans condition avant spawn. Son exception rejette la promesse avant le lancement.
src/commands/scrape.ts 28a92967889a00c6498d09cd0eeae210b636ad5df71f11e85aef92c85ad647f2 spawn=U:R-checkAutomaticNetwork
src/commands/share.ts fd374e84a3719cd57970d79f3232ea88c7c71c7dd9ddda198b4cdecb1cbbc1c5 open=U:P-open
src/commands/spec-next.ts c760691edf4225d0d107519645dbafc44eeedc1a97a37f0a159abca5e925804f execFileSync=U:L-git
src/commands/token.ts 30ff73c90eaef95c1b7fb03d60f70c18a88d645f8dead8580263c8634b269a70 spawn=U:L-os
src/commands/try.ts ad1e978fbe8a2766c81fe9f0562bdb9deae65357d2e1308c010d826b06b05581 execFile=U:L-helper
src/commands/update.ts 7f20a3361b1f047ba95dd25c1880d54fd50d8b3d1624ca2ac56acdefb941739b execSync=U:R-checkAutomaticNetwork execSync=U:R-checkAutomaticNetwork
src/companion/assistant-config.ts 45fd595b7b2e62871b580c8729f8a5aab2e3b2da923de727b2dc7f8687b5d6e3 execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os
src/companion/attached-image-grounding.ts e8505568aeb7da76678fe442730c0725cb31b8d63a9c7fd915dba6a65f755e32 spawn=U:L-files
src/companion/camera.ts 7958a9e6a9f296902af00c4b22b77aa15a210ab7ed13f89ca35929e9f602055e nodeExecFile=U:L-os nodeSpawn=U:L-os runtime.execFile=U:L-os runtime.spawn=U:L-os
src/companion/companion-mode.ts 40ab35a1c39d3fc77085541088a8bb635ae31ca2edf6bf6783cd93e0a0fe5032 runtime.execFile=U:L-probe nodeExecFile=U:P-worker nodeExecFile=U:P-worker
src/companion/idle-loop.ts 9aaa224c1bd6b4d747fd0d3f1abb7fac7c2669bd185e9eec138c75b0645c3da2 spawn=U:L-git
src/companion/inner-life.ts 475e47378a8a4d18556bb5e3f4e60b6ec5280cf346b79e23cd819dc3cc266962 execFile=U:L-git
src/config/advanced-config.ts 3a95845b36b7e2f91922d381b8c261febbd4c1b5bd0b536ee0e522b6d2c46ee8 execFileSync=U:P-command+assertHostLaunch
src/config/secret-ref.ts 534bc1ec5ac97ca7da1fe77a37ad411482d2d5de0c0d63d3656fe48742f5cc79 execFileSync=U:P-worker+importedHostRefusal execSync=U:P-worker+importedHostRefusal
src/context/codebase-map.ts f11a33203bc397ee7c2eaf160e29cf955f258ad39024247e105ecdb7a1b9c3a3 execFileAsync=U:L-files
src/context/git-context.ts 8135488a3130d442d0e456b33e6b850fe84921e3df49fe4fd55f81d18a30cc95 spawn=U:L-git
src/context/lm-resizer-compressor.ts 46b12a6662ff0a6c3babeed9750f03db150bf20d9faf29ebaafb9065d720c89d spawnImpl=U:L-helper
src/context/lm-resizer-diagnostics.ts 582b6758a8cb61258003f1d4835bc240f66bb0b46a62bbba4a61f8aaa0f5babb run=U:L-helper run=U:L-helper run=U:L-helper
src/context/smart-preloader.ts cd83d0588e6122056c9db0958f6d15097550d6a80b88e9e0e97cd244bf59cacf spawn=U:L-git
src/daemon/agent-task-executor.ts c32bcdf9300998f64ac108c8776edd729b01f73912f6a3f6109cc1538d10ebdb spawnKillable=U:P-command doSpawn=U:L-helper doSpawn=U:P-command+refuseTrackedSecretExecution
src/daemon/campaign/store.ts 6daf7de94dcb10a553e7102b403ebc6aee95ebc700407be8988f4375a9515149 spawnSync=U:L-os
src/daemon/daemon-manager.ts 3c7e8d1ef2bd7919e7773ba01d9767d78f871870cebc3c836b30bc87a339921d fork=U:L-helper
src/daemon/killable-spawn.ts 38aab786e9945a913cd870b6ee80303e6a889c1d12e8378109757a647f40e5de spawn=U:P-command
src/daemon/linger-diagnostic.ts 9b403ad314c83e77782a46dd4bca52a6e5747132650df71fc6d915c02dc20f6a execFileAsync=U:L-os
src/daemon/service-installer.ts b15675e56dc2097a8e7502263307e71ba5bf721f2a2a9b4a7ed51c3820c92662 execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os
src/daemon/systemd-notifier.ts 8ba9124f84ac1cd422e54565860d29934b69ac5ddd9010906814e5a63456395f execFileAsync=U:L-os
src/deploy/one-click-engine.ts b13d6856dee4822280e24e7379c775007189a50eee2ff1044fd9e22e44b01b1d execFileAsync=U:R-checkAutomaticNetwork+assertHostLaunch execFile=U:L-probe+importedHostRefusal execFile=U:P-project+importedHostRefusal execFile=U:R-checkAutomaticNetwork+importedHostRefusal
src/desktop-automation/automation-manager.ts 6d2f3ccb82157d075f5f04957948da79d8ce20435c09165179be802f7c4ce201 execSync=U:L-os
src/desktop-automation/base-native-provider.ts 87b9dd64eea5fb1cff3c4aa226d6fe839277180767174dfb5119c7a96de5394c execAsync=U:L-os execSync=U:L-os execSync=U:L-os
src/desktop-automation/linux-native-provider.ts 41e1a837bfc217f6659687795d83f89cf423b5c40750aca4ba1e82e47ae78b83 execFileSync=U:L-os spawn=U:P-open nodeExecSync=U:L-os nodeExecSync=U:L-os
src/desktop-automation/linux-text-input.ts 9630ccbae2a84090d9c7dc7de22daf31cbc423379bdca35d3915c228e1516987 execFileSync=U:L-os
src/desktop-automation/macos-native-provider.ts 1253e2814e96c9f161ce26e1591df73070de80187c1fa1924c7bfb00af616aba spawn=U:P-open nodeExecSync=U:L-os nodeExecSync=U:L-os
src/desktop-automation/nutjs-provider.ts 8bb7508ed69f8acba01ab4fa41ccffad85891acd570f24607731f3b7a0a691f5 execFileSync=U:L-os
src/desktop-automation/permission-manager.ts 659ab18e7722df3956596619a63719506d6a4ae8a30e18a6171bd19b2c856060 execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execAsync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execAsync=U:L-os
src/desktop-automation/screen-recorder.ts b1a9e6aaa04b3812d67eaceb00c725a934b3b4ea89d3f96cdb07ea2ff26ca439 execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os spawn=U:L-os execSync=U:L-os
src/desktop-automation/smart-snapshot.ts edaabf240cd46e2a4a0ec983944e5616e4cad2176a231baf2b27cd4ad2fe7b2a execAsync=U:L-os execAsync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execAsync=U:L-os execSync=U:L-os execSync=U:L-os execAsync=U:L-os execAsync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os
src/desktop-automation/system-control.ts a9aa393019cfbb55713c98303aea0274f9458e078748ae4c4103a4d1829dceb8 execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execFileSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execFileSync=U:L-os execSync=U:L-os execFileSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execFileSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os
src/desktop-automation/visual-regions.ts 48cc71086001c915715f97e867aa5aa03536a841305dd50ac8beb88bebc6ca4b promisify(execFile)=U:L-media
src/desktop-automation/window-evidence.ts 7aa3ff11e2dd0069c9ceebf38dc2db4d8ca52b383978d5f57b8194500bf5df7b exec=U:L-os exec=U:L-os exec=U:L-os
src/desktop-automation/windows-native-provider.ts b1886683a2a197e2b3f2c5a6953237c60119a2bf64eff9dcbce4f044ea1b77bf execSync=U:L-os execSync=U:L-os spawn=U:P-open
src/desktop/installer.ts 8b7fe1c776e823bd2791d62dac40f8dcf66d95b0310bcb5015dd667261ae76e5 runNpm=U:R-checkAutomaticNetwork runNpm=U:R-checkAutomaticNetwork runNpm=U:R-checkAutomaticNetwork execFileSync=U:R-checkAutomaticNetwork
src/desktop/launcher.ts c7f26f3192e96468e763929070aa6a2a00a8fe45f3a951de6d8f6ebbc2b107ca spawn=U:L-helper
src/docs/config.ts 2b47eefba904e0ebdf34988d140eb42c63e3a0f78f49c54e46cd0d85fab0f6c2 execFileSync=U:L-git execFileSync=U:L-git
src/doctor/assistant-runtime.ts e78a529f05eb4ff8cbfb39f76b9a3e8c27f05cb0c445b61be4691e39f48a69fb execFile=U:L-os
src/doctor/index.ts 841d24d5910c687ef0ba2c1a78155825a11ee240e94016081863b90bcf374b13 execSync=U:L-probe execSync=U:L-git execSync=U:R-checkAutomaticNetwork
src/fleet/capability-registry.ts b384db71fb318cb5785e0390c2bdcac6c9b083fa33506b65491614c350f4eff0 pty.spawn=U:P-command+assertHostLaunch
src/fleet/peer-tool-bridge.ts ab500f6a5c286c6d3d250dfaef6f6d242eecccb40c95aa1511e9ae6bb95494d6 spawn=U:L-files
src/git/safe-worktree-removal.ts c44edb0339389f82ffe8e97417655a11f98cb6c246a05f142764ddfe3d6d1125 execFileSync=U:L-git execFileSync=U:L-git
src/git/worktree-sessions.ts 86bf61db2627d23d6a9b82685e5054e6ab8327c7986da010feeae6ed642f4186 execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git
src/gpu-worker/gpu-media-worker-server.ts 5300e7ada1ae8d47bd024321ff199bfbf86d7a3f5c89f87b6461857cac493a13 spawn=U:P-worker
src/hardware/gpu-monitor.ts 92919e8cd94107bd3243321037637fe103c1d210968e7c1c069a8430bc751ed9 execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os
src/harness/mission-store.ts 8180de9e1593e1c470098d2c46d3cc9fe61a8b7787207502b29e8c150396ed6d execFileSync=U:L-git execFileSync=U:L-git
src/hooks/advanced-hooks.ts a79f9fdcc0e799aff86a64730b9dd7d83f01c240bc0110c5760075a621620357 spawnHook=U:P-command+hookCommandRefusal
src/hooks/hook-manager.ts 80f48049b477a401ff4fad10776f2bb6e3e4c603b2f9fcb76c2efaffb82a9f41 spawnHook=U:P-command+hookCommandRefusal
src/hooks/hook-process.ts bc798f9a5745bc6567d1d484d2f42743254bca5c7b355d530e9ef005063030a4 spawnTimed=U:P-command+assertHostLaunch spawnTimed=U:P-command+assertHostLaunch
src/hooks/hook-runner.ts 56704c385e694236f9ecd8b3352b206898ca3c11ea8c8cbf8d9f7c6a398840ec spawnHook=U:P-command+hookCommandRefusal
src/hooks/hook-system.ts 324cab4ff1131f9bc2bf91e886e06649871502845961357d4c5f0d2f316b7531 spawnHook=U:P-command+hookCommandRefusal
src/hooks/lifecycle-hooks.ts 29a358d8a1e800f6dd71ec52b8f9478dc41444e434043413bb16b92e6f2c7da3 spawnHook=U:P-command+hookCommandRefusal
src/hooks/smart-hooks.ts 626efed6e58e1f734178b402a53a39fd1dc347c45d943e88856fbd2702d98843 spawnHook=U:P-command+hookCommandRefusal
src/hooks/user-hooks.ts c435bbb1bfb5042d51ab22cd0643f86cc975ba87a8ca1e231bd219eb1bc06f7d runWindowsCommandSync=U:P-command+hostCommandRefusalSync spawnSync=U:P-command+hostCommandRefusalSync spawnHook=U:P-command+hookCommandRefusal
src/inference/inference-optimizer.ts 9c7ac7ef73ba8849a76abf6abca30d369757195f91ecc2ad903f267578f67644 execSync=U:L-os
src/input/context-mentions.ts 7f5a83d949c017587b713e8761c38ed641566e821994966ed3ad0b13daedc725 execFileAsync=U:L-files execAsync=U:L-git execAsync=U:L-files
src/input/multimodal-input.ts 6ee2ddbeb19d53fbc59d38431b7c842b924eeb5bd50e56d41c60b755efdc45f4 spawn=U:L-os spawn=U:R-checkRequestAddress
src/input/text-to-speech.ts 2fac5eda1e23fddb93e280dc7cb5fa1d3ee361538bdc5c7eeaae4ece24699a0a spawn=U:R-assertAddressAllowed spawn=U:L-media spawn=U:L-media spawn=U:L-media spawn=U:L-media spawn=U:R-assertAddressAllowed
src/input/voice-control.ts 508c3370f0e918e5caa1e75ee4ffe6f5969a51abfb9468fd84fd171083adf3b6 spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker
src/input/voice-input-enhanced.ts 8f0d13ee4bbd5f361467b9539a053cd18d3f0f13fd436af9c16fd5b319da9389 spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker
src/input/voice-input.ts dcd7bc7fdbaa16f46eb5cf5538807d2d5607575d78c4daf42bb5b38e584bd388 spawn=U:P-worker spawn=U:P-worker
src/integrations/cicd-integration.ts 849fb9ca4de81986c2f9947a246ef228aa5fc6eea8308735a5a5cdde32e08b86 spawn=U:R-checkAutomaticNetwork spawn=U:R-checkAutomaticNetwork
src/integrations/code-review.ts abd58a33802a07469c18b5d70d9daa19e5214f4fff7f78181699bdd5d2705db2 spawn=U:L-git
src/integrations/git-platform-integration.ts 5c61f42a34d2c09b70b032f6534f124cda8601a297d59c594db2ac7bc51ad303 execSync=U:L-git execSync=U:L-git
src/integrations/github-actions.ts c9195d6a550fab86a6f335b5f9fdc6f9e5fe065c552877798f6105178b830deb spawn=U:L-git spawn=U:R-checkAutomaticNetwork
src/integrations/host-command.ts acc33545f8c6622e38b30ef27a5afdba0a00bf224781ddcfa06a678dfdfbe463 runShell=U:P-command+assertHostLaunch runFile=U:L-files+assertHostLaunch
src/integrations/json-rpc/server.ts af3da067ec376bd5aeaa8f16b8ece1fb7e875e49d525533f5d63832a6a9ab5e1 integrationSearch=U:L-files integrationCommand=U:P-command integrationCommand=U:L-git integrationCommand=U:L-git integrationCommand=U:L-git
src/integrations/mcp/mcp-server.ts 7f353ea6378a1e67f10de23993cb247b0ae565e47203d072a55be5c824540ed1 integrationSearch=U:L-files integrationCommand=U:L-git integrationCommand=U:L-git integrationCommand=U:P-command integrationCommand=U:L-git integrationCommand=U:L-git integrationCommand=U:L-git
src/integrations/pr-session-linker.ts 14591fbfe58d13c9c06f4d337207644bfeb60a809646344efe5069ec10762c35 execFileAsync=U:L-git
src/integrations/tailscale.ts db9a5dffa299c367ab2b19dedb1fa9b416a068fae3b26f76f4ee23deee96e39b execFileAsync=U:L-probe execFileAsync=U:L-probe execFileAsync=U:R-isLocalOnly execFileAsync=U:R-isLocalOnly execFileAsync=U:R-isLocalOnly execFileAsync=U:R-isLocalOnly execFileAsync=U:R-isLocalOnly execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-probe
src/intelligence/proactive-suggestions.ts 984720e7ec231962e1b934acfea565c87bcc9e78027193ee983361cd49a228c3 execSync=U:L-git execSync=U:L-git execSync=U:L-git execSync=U:L-git execSync=U:L-git
src/intents/intent-checker.ts 686702c17d935bb03993031872555e1d4c5ab7878d2b95d6405854262dbad616 spawnProcess=U:P-command+assertHostLaunch
src/interpreter/computer/os.ts 8ce86a1533de6409f928e5efa73e047c6e0c630a09af78eebee21bd7ccd0e194 execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os spawn=U:L-os spawn=U:L-os spawn=U:L-os spawn=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execAsync=U:L-os execFileAsync=U:P-open execFileAsync=U:P-open execFileAsync=U:P-open execFileAsync=U:P-open spawn=U:P-open spawn=U:P-open execAsync=U:P-command+assertHostLaunch execSync=U:P-command+assertHostLaunch execFileAsync=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os
src/interpreter/computer/skills.ts 071f220b834ebde100ff98872c5667f2de51a00cb96e5c84b4a6effe789fcbf5 execAsync=U:P-command+assertHostLaunch
src/lsp/lsp-client.ts cf6ff8407e314599af1d725cee0d48ad0921c5bf017b6a77d8ead20976efdb87 this.launchServer=U:P-worker spawn=U:P-worker+assertHostLaunch
src/mcp/guard-stdio-start.ts f13c9b50026a13593dbfa696d6e77a1013f45fc40e50f5987ce6b00426c07840 startStdio.call=U:P-worker+assertHostLaunch
src/mcp/mcp-client.ts 9e4175f8c219dc4541ee9ca320af55c8332ccadb4320c199aea9a5a7df0126dc spawn=U:P-worker+assertHostLaunch
src/mcp/mcp-oauth.ts 222f8633860e69cda92d0d5a4773dd57c17d850ec1c376c5713b717866638bd6 execFile=U:R-checkRequestAddress
src/mcp/mcp-resources.ts 770c8c587f0f4b264c6b088a307a97addef76ef7b83e37f8b460e0a553a8ab13 execSync=U:L-git+importedHostRefusal
src/mcp/transports.ts b0a5b40bc414815162fa2202e6fd307799935a727ef6571fc647b73ad77be368 StdioClientTransport=U:P-worker+assertHostLaunch (StdioClientTransportasunknownas(config:typeoftransportConfig)=>StdioClientTransport)=U:P-worker+assertHostLaunch
src/memory/adapters/cli-memory-adapters.ts 7ff6c2ef842e5c0ad5c5b8cab1f26c6afaa0c53cda239b1eb5da0161c49bedb1 spawnTimed=U:P-worker+importedHostRefusal spawnTimed=U:P-worker+importedHostRefusal
src/memory/buddy-memory-client.ts bac0d4cd53374fd40ee6a62ea058aa40eecd80ce6a530882134537df79c67c77 spawn=U:P-worker+importedHostRefusal
src/memory/ocr-memory-pipeline.ts 78caf9eb88e0504ac10debca5ac9209547c5a64455854ccafc9164d521866378 createWorker=U:L-media+assertHostLaunch
src/modes/code-review.ts 15c0fd5eab27063741b1bb103680071daed2f8411102ee883802a5e22f244812 spawn=U:L-git
src/nodes/transports/process-runner.ts ba2489f49c4fb97a1f465870029a2bfa4648ba1319f71b9fa393b49eab8340d8 spawn=U:R-checkAutomaticNetwork+importedHostRefusal spawnSync=U:L-os
src/observability/run-viewer.ts 0950417ef9f16cef7495f01007a36759ec582059c8828dc15dfc474c2f82216c execSync=U:P-project+assertHostLaunch
src/openclaw/gateway-bridge.ts 968c1f6e3b924c4cde135f209b16c5309ddbae9116132993baa6a30f1cea6d64 execFile=U:P-worker
src/plugins/code-explorer/CodeExplorerManager.ts 107f08ae4cb4485b54d4a7899c6d7b1a677d453ef6c833123949ac0de3228861 execSync=U:P-worker+importedHostRefusal spawn=U:P-worker+assertHostLaunch execFileSync=U:L-git execFileSync=U:P-worker+assertHostLaunch spawn=U:P-worker+assertHostLaunch spawn=U:P-worker+assertHostLaunch
src/plugins/git-plugin-installer.ts b03e860b301a90e844daf3e3a97849f39c7a63d1a77a3ee257eae2f7ea656640 execFile=U:R-withGitSafety
src/plugins/isolated-plugin-runner.ts 8f46eede2d1616e4355ce7ad3dbd5e3fd2cb4a5fba32c1d8667fd4c045616d2d Worker=U:P-worker+assertHostLaunch
src/plugins/sandbox-worker.ts 1c2a1f34480e31df72d05af14b1b3913ebe52ccf50b3e27b9004ee8024af8fb4 Worker=U:P-worker+assertHostLaunch
src/protocols/acp/acp-agentic-runner.ts e7a9cc26d050dc65d8a01375a7c6d0242d203d2495c6db684a552e59379eff85 spawn=U:L-files
src/providers/chatgpt-models.ts fb2ced45701e4e3b61b7b1a8b8748c03c338e050e1eb0df1ced184a028da1646 spawnSync=U:L-probe
src/providers/codex-oauth.ts d4fc7469269044ce507b4b8ce392184b19895052ac927833ebe890dff1e39a0a open=U:R-checkAutomaticNetwork
src/providers/gemini-oauth.ts 409010f4585a4ab4af2485d158bb9e71df6be9c04d8c986c803b95c540a90385 open=U:R-checkAutomaticNetwork
src/providers/xai-oauth.ts f42270a7702d7dc6e465c3c20bfeac5f536fe45e160bcbfb4790caad64aba444 open=U:R-checkAutomaticNetwork
src/research/paper-qa/pdf-structure.ts 4dbc4c94c092baf2c3d06a7fab132ab2e840889bb0266f67f09ec226cdffd502 tesseractModule.createWorker=U:L-media+assertHostLaunch
src/runtime/runtime-status.ts 0ff098fef7c72ae2c8881e5849f75c9c64f5a6e92266f99dcc52572e02388db5 execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os
src/sandbox/auto-sandbox.ts 1f1571fb7750a767708402ef738554fbcbcfe89566076da18f83ffc7a8f99734 spawnSync=U:L-os
src/sandbox/docker-sandbox.ts 9594085ad1dd9f36826a1c4b991824434828f864383ad0e3b318f0520f5a1124 execFile=U:L-os spawnSync=U:L-os execSync=U:L-os execSync=U:L-os spawnSync=U:L-os spawn=U:P-command
src/sandbox/openshell-backend.ts 563d69ddafe9275f91cde1da93d2373a737e929aeeac77f72081c3cda36d4b97 spawn=U:P-command+refuseTrackedSecretExecution
src/sandbox/os-sandbox.ts 65c1e27120eef0824ad6217c73e69e5a6a2e777144ece37bbcc33d741d8db380 spawnTimed=U:P-command spawn=U:P-command spawn=U:P-command spawn=U:L-git
src/sandbox/ssh-sandbox.ts 1b1453958ebe0ba6f3844f33e13c1a22fe162f091cf00a4c5af6cfc027964a3c spawnSync=U:L-probe this.spawnImpl=U:R-isLoopbackHostOrAddress+assertHostLaunch this.spawnImpl=U:R-isLoopbackHostOrAddress
src/scheduler/pre-check-runner.ts 97eef48751fb7c42f6ec1b11cc104b03b265389e4fa9a61a9a6fb8f5fa49008d spawnTimed=U:P-command+assertHostLaunch
src/scheduler/script-runner.ts 923f55aa0691762e214ae30828d0a8fc4023eca39ef5ecd926a071a4a1b4fee1 spawnTimed=U:P-command+assertHostLaunch
src/scheduler/watchdog-handlers.ts a423b2c144360b233aaf41efdba18c0ba3c553fa545eb6daf58a5662d020d7c0 spawn=U:P-command+importedHostRefusal
src/scripting/builtins.ts 1f8640986b8b46ce6e01affa0a6222ce4750f299c0e4391cc8892c115c0f8ad1 execSync=U:P-command+assertHostLaunch spawn=U:P-command+assertHostLaunch execSync=U:P-command+assertHostLaunch spawn=U:P-command+assertHostLaunch
src/scripting/codebuddy-bindings.ts a90d76f2e6f5aabfea2b51b99de4da59db52df14ba81a4e88624509912d11e6e execFileSync=U:L-files execFileSync=U:L-files execFileSync=U:L-files execSync=U:L-git execSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execFileSync=U:L-git execSync=U:L-git
src/security/dependency-vuln-scanner.ts d843b822710e839b02e0922065aa036be9220509d8c443b5bccfc0374a07165e execSync=U:R-checkAutomaticNetwork
src/security/host-command-sync.ts 14ba5950e0c47391c9393075bc42b64ef899009cc4472176e72204ff20090e97 execFileSync=U:L-git+importedHostRefusal
src/security/native-sandbox.ts 0c35c86d1c58ab5ce78072493aed620ffbca58ae012bf27dba16ca98839a436c spawnSync=U:P-command run=U:P-command
src/security/powershell-parser.ts 34dda6e7ce208cfcd964badef58d9f990a701485374203df599122a0f0ce01f2 spawnSync=U:L-os
src/security/project-tool.ts 2a13b9db90d07eb9889e06f1734e3c4ee3c292943cb1b3b00eaa46d0b5d10e51 execFileSync=U:L-probe+assertHostLaunch spawnTimed=U:P-project+assertHostLaunch
src/security/security-audit.ts 4a3390e2578c30d9d3673af5ce3b7341f7c8d3748958a161f2b9ffe7ec983200 execSync=U:L-os execSync=U:L-git execSync=U:R-checkAutomaticNetwork
src/security/tracked-secret-shell.ts c68c23a1ffb2bae6819bacfac05dc63781f506ec3cfe7918f63ad24097777fd8 run=U:L-git
src/security/user-data-scope.ts c90e20eb528a23c62929f699065da4fa972b76568ea11d0dc76ebd7c47f7b15d execFileSync=U:L-git
src/sensory/conversation-stt.ts d79bb022086b103b478ab60a39c11b4ebb37a6d3adf4be75b04ee526b7ae4f4f spawn=U:P-worker
src/sensory/elevenlabs-library.ts bf9a1854c3f6648f07fa34d308790fbd61a569cfa27bf153cafae7f7a0279062 spawnSync=U:L-media
src/sensory/reachy-process.ts 069c71662d934d4aed25b9cb8a42aedaf1193a60fbf3223e0fe759cd9c9bcb1e spawn=U:R-checkAutomaticNetwork
src/sensory/resident-conversation.ts 32fc78ad1e647ef0ac57e5143e91f17d3abc29fc906441f930b61a9dbce187b9 spawn=U:P-worker
src/sensory/robot-gpu-nvml.ts f78a05fc6405c2e07c733e3a1094bd5eb38fe672d5d277a8fded455ebea62e90 run=U:L-os
src/sensory/sensory-action-executor.ts d132174a88820d1f43a5c01b5d8f0ed972aebce709a053def892f17cc53ea059 spawnTimed=U:P-command+refuseTrackedSecretExecution spawnTimed=U:L-helper+importedHostRefusal
src/sensory/speech-reaction.ts 977db1d84ddee6e80eb3568cd3bc9f7652df7326ecb0fcf75877f8ecde542757 spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker spawn=U:P-worker
src/sensory/voice-loop.ts ee9b79549b376c85da07563e51e8acc622b6376e065e424d6a4cbe493d032afc spawn=U:L-media spawn=U:L-media
src/sensory/voice-playback-duck.ts d0b2e6f40af020eddf0bfd80c0220905a03e8f522300b2b5b0de3729fbf20c73 promisify(execFile)=U:L-os
src/sensory/voice-playback-observer.ts 3bfdc443e2742573911dea53fcd62a413435f6dd20401f338c92fc6eefe41a39 spawn=U:L-media
src/server/mobile/voice-note.ts c3b6971e1bb75298f685158792a4880da7791ff1671839367e9d2ad8dd865b43 spawn=U:L-media spawn=U:L-media
src/server/tls-config.ts 483f13824f8156df7c76626d4eee105f9f8630e7e91d9449b4cf5ea468f635f3 execFileSync=U:L-os execFileSync=U:L-os
src/sessions/timeline-snapshot.ts 85e2c7c00d0167c0b9876ceed1c1a2b959a717e17b4654b59cf59ec4713c3f5d execFileSync=U:L-git execFileSync=U:L-git
src/sidecar/sidecar-bridge.ts 2fcb2cc41e3d96113cca64aaff5b5f49e76ed3cdca7f895848aa6bed4807367b spawn=U:L-helper
src/skills/bash-injection.ts 16f6ad9fc9fdabbdc486188ab4b75c3604f175534c57ace5052f8ac86dbf7312 execFileSync=U:P-command+importedHostRefusal
src/skills/eligibility.ts c15637b886c197e31bfb8fd58ae64b5c960e7e2c145a47e4d26949070f924097 spawnSync=U:L-os
src/skills/skill-sources.ts 21732d791ae4beef786cbc73794050c3b5c1c1127cb588ba6df336b41334c8ea execFileSync=U:R-checkAutomaticNetwork execFileSync=U:R-checkAutomaticNetwork
src/speculative/shadow-workspace.ts 2e0764ecdcef4ba7e6454f5dacaa687c78c7d10896b5feeb53124dbe9b242998 spawn=U:P-project this.spawnFn=U:P-project+assertHostLaunch spawnSync=U:L-os+assertHostLaunch
src/talk-mode/providers/edge-tts.ts ffcb53bc6b7f304f753557e803ee575ceb48438e28965528db62266190cf7c79 spawn=U:L-probe spawn=U:R-assertAddressAllowed spawn=U:R-assertAddressAllowed
src/talk-mode/providers/pocket-tts.ts 6a2f30eea6f639d20dafbdf854432d6b471082235cfc735a3d9deba6b4c3b830 spawn=U:P-worker spawn=U:P-worker
src/tasks/background-tasks.ts 3a1eb67c450df58f4283839708c568ca04aa02b9d8d6ea175cff359ac56a40a2 spawn=U:L-helper
src/templates/project-scaffolding.ts 9b90388900c6943666334af90c30e2d1a2eb6234ddd881383f32510fbc11220e spawn=U:R-checkAutomaticNetwork
src/tools/app-server-tool.ts 492d6a07008966ae67c63b57ff25faa182f282316c5f09612a587e3caf53fa03 spawnSync=U:L-os spawn=U:P-command+refuseTrackedSecretExecution spawn=U:R-checkAutomaticNetwork+refuseTrackedSecretExecution
src/tools/archive-tool.ts 406f0aa1fd0a7eb7b4c431c46f8eb932e7e652f87ccd283191d5c910dd59c995 execFile=U:L-files spawn=U:L-files spawn=U:L-files spawn=U:L-files spawn=U:L-files spawn=U:L-files spawn=U:L-helper
src/tools/auto-commit.ts 4e9a80129b70f554aa45b7fdbd4310cfb57f26bd44b455da0d7f88f445217de4 execFileAsync=U:L-git
src/tools/bash/bash-tool.ts 5dfe146d2b715da0caa18832396c0692b1272d3ee8c7a7ad6338c719a5731857 spawnTimed=U:P-command spawnTimed=U:P-command
src/tools/bash/rtk-rewrite.ts 54d692ac856dbb71321d74d699aaeaa677c133de41c7872202a76b66c9991ab7 spawn=U:L-helper+importedHostRefusal
src/tools/bash/streaming-executor.ts e2f262681bd1cbea1296ba115fe2ebed4d1ba7e206aef280b735185d409a8177 spawnTimed=U:P-command
src/tools/browser-tool.ts cddade461f61e4bdf528862349ac8fac25939a17a4d7598cf43c8f9eedb66ed9 browserLauncher.launch=U:P-worker+assertHostLaunch
src/tools/browser/playwright-tool.ts 47d43986e19c7fc0cd56ab16dd1a5ff1319c598020204e53392d78e883b112c1 chromium.launch=U:P-worker+assertHostLaunch
src/tools/changelog-generator.ts 5badf87df8577b241e30f535e66eff08700071d365e5b692a040cdf2d83e6892 execSync=U:L-git execSync=U:L-git
src/tools/clipboard-tool.ts 0f78de73a637970b79dd7a5e55fcab994e82487f6c0d350a7978d7239a04d8e3 execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os spawn=U:L-os spawn=U:L-os spawn=U:L-os spawn=U:L-os execSync=U:L-os spawnSync=U:L-os spawnSync=U:L-os spawnSync=U:L-os spawnSync=U:L-os spawnSync=U:L-os spawnSync=U:L-os spawnSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os
src/tools/code-exec-preflight.ts a24456d1b1ce9f3da4fb125fe80b28497186b31b54b96d37e92a77b9dac906da spawn=U:L-helper
src/tools/code-exec-tool.ts 3543c23cfe87e794d8608f59d7baba3f726c9b22752ec721f6ce3b71838582ca spawn=U:P-command
src/tools/code-formatter.ts 299f79ab6972b206df9b8a9a0fdb0423ee775531612292cc979c1403313def7b spawnSync=controlled spawnSync=U:L-files execSync=controlled | formatJavaScript place --offline avant prettier dans les arguments de npx en mode local. | checkFormatters ne sonde que les versions de Black par python -m et de Prettier et ESLint par npx. Les deux entrées npx commencent par le préfixe remplacé par npx --offline en mode local.
src/tools/codebase-replace-tool.ts b1a08e9dffed4a0165f0d06a1271aadf744ce7cfb1ec94f233362f2549aef760 execFileAsync=U:L-files execFileAsync=U:L-files
src/tools/comment-watcher.ts 8106ad85b3f669954a71886c7745437aa7d15f4b1f5def0beb1ed5f85fc6a083 execFile=U:L-files
src/tools/computer-control-tool.ts 0802bdfc632ddb54439a5a3eb015671a53fa60ff4657dca5d1e8f1c4ff84d669 execFile=U:L-os execFileAsync=U:L-os execFileAsync=U:L-os exec=U:L-os
src/tools/dependency-analyzer.ts 3852c94199a3a2e993c2e878e1e9c38ff4f542a31a7ebd308a7edc3c0b94aa01 execSync=U:R-isLocalOnly execSync=U:R-isLocalOnly
src/tools/deploy-tool.ts b71fbc76e3244e036c3e9a1e1454394020417afad7830a66ca19a8d6eedb5c50 execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork execFileAsync=U:R-checkAutomaticNetwork
src/tools/diagram-tool.ts 67c84a755b1ff4836cca170a4ac5fe410cc82355ec802636485c336f674732a0 execSync=U:L-files spawn=U:L-files
src/tools/docker-tool.ts c5217ad5c8da2f0876955ebe3f4ee7c8a79951085ca5e4e00277af97fe5baeb8 spawn=U:R-checkAutomaticNetwork+importedHostRefusal
src/tools/enhanced-search.ts 89cfe2c679a5021d533eb74170f3e9af9bd774102345a75ff80127f37b6e6392 spawn=U:L-files
src/tools/env-doctor-tool.ts f5cc05cb13655844e186fa39c21ae06b5a6f686ba32c15943e7e719f5a00acc8 execFileAsync=U:L-probe
src/tools/execute-code-rpc-invoker.ts 6d6328ca29621da02a0afca3669f7e427bb9567e5896a507999311c62fc7757f spawn=U:L-files
src/tools/execute-code-runner.ts 09d9c054f45d953b7c6febc27e9c086a4f31608228daf665356f04274e7eec63 spawnTimed=U:P-command
src/tools/export-tool.ts 09113942a60b9a8b0b71606c1e24151b5adbd77255eb79645254a1821d845b8a execFileSync=U:L-files
src/tools/git-summary-tool.ts 2eaa3e6404eb0a12b938a1aa606c0f9800ca167bee9fefa3f33834a049fa19ca execFileAsync=U:L-git
src/tools/git-tool.ts 313799e13bde3e3f8f05f16b43cc54e159333318c076c8cafb9e2b3e393d2385 spawn=U:R-withGitSafety
src/tools/gui-tool.ts 42196e98fdea4ba4502231c07a5274d8dbb7815a99c85c93122e84c635fdb932 execSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os execFileSync=U:L-os
src/tools/kubernetes-tool.ts bdf0236cd54c820683b6881b939626ba862eff49b00d3d2ec562ef4928f6c27b spawn=U:R-checkAutomaticNetwork+importedHostRefusal spawn=U:R-checkAutomaticNetwork+importedHostRefusal
src/tools/markdown-convert.ts eff77f763add895abe160d6712cee6c6c7903c1b44efe03b08cec33b6270d0cf this.spawnFn=U:L-files
src/tools/mcp/mcp-manager.ts cb68c406fc5162d28efc934b40d0738b59357e7183ffe8b0af483e46c331a2a2 StdioClientTransport=U:P-worker+importedHostRefusal
src/tools/merge-conflict-tool.ts 42c9c361c16c48a7fa842f5de907efba3e0e1d3a12e492e2e83f7fd4c2d06e01 spawnSync=U:L-git
src/tools/notebook-tool.ts 9217c6924e4668dc58ac0ec0370619adf44f4315c590c2d4b427e24f8d1cc657 execFileAsync=U:L-probe execFileAsync=U:P-command+assertHostLaunch execFileAsync=U:P-command+assertHostLaunch spawn=U:P-command+assertHostLaunch
src/tools/ocr-tool.ts bf0e46702cca7cf6aa983736e30d0cf83fc32b07034d02e0636d4583694fd07d this.execSyncImpl=U:L-media+importedHostRefusal this.spawnImpl=U:L-files+assertHostLaunch this.execSyncImpl=U:L-media+assertHostLaunch this.execSyncImpl=U:L-media+assertHostLaunch this.execFileSyncImpl=U:L-media+assertHostLaunch this.execFileImpl=U:L-media+assertHostLaunch createWorker=U:L-media+assertHostLaunch
src/tools/office-macro-tool.ts db22936454c3eee52541dc96f0f03a7ed280db135538860cd28b1abd3b41d431 execAsync=U:P-command+importedHostRefusal
src/tools/post-write-syntax-check.ts b43042ba092d947d4781d483f99bc8e01f2c7dfad29b024506d6dbe3f9be28a2 spawnSync=U:L-os
src/tools/process-tool.ts 6a728f01f71dcfe94b342ed073f13bacc0d80d9eba0981bc1193deb9ba0e5f4c execSync=U:L-os
src/tools/qr-tool.ts c9adaba1b63baaa6359ec51dbd6959826e270d115aea8c856f6ce4f5b11db8c1 spawnSync=U:L-os
src/tools/registry/code-graph-tools.ts 04327079d680ead209cae199d0422502cab110d0b48afa532456e5b48cf55383 execSync=U:L-git execSync=U:L-git
src/tools/registry/lessons-tools.ts 7f1252d91e486e36287c5de2e4b17b4829f6eba25a1ffadadf091a49f53ba728 spawnTimed=U:P-command+assertHostLaunch
src/tools/registry/subagent-isolation.ts fddf362e3895c680c759a4786d34ce7294438d97d8c9c84e890de00b370e7221 execFileAsync=U:L-git
src/tools/screenshot-tool.ts 701aa4615739b2546a853bad15f377a195e9105b3b157c9c72a07aea949bbbc5 spawn=U:L-os execSync=U:L-os spawn=U:L-os spawn=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os spawn=U:L-os execAsync=U:L-os execAsync=U:L-os
src/tools/search-diagnostics.ts d7024db1ef82dea3055ca234e5ff6ae079d7c4adfb4b9f92c5e76632d95255b0 spawn=U:L-files
src/tools/search.ts d09370d58ebb95dea366faa799c25387dd3f1c9d60ab00ce5f3645793ad63963 spawn=U:L-files
src/tools/text-to-speech-tool.ts 19fb04ba041149003eea72f20202ffb5eeb79608fe8192dc7e7f225438c6fe7c options.spawnImpl=U:R-checkAutomaticNetwork
src/tools/video-tool.ts aa4d692374ffd57e975da41368b7acee862702731538c8988e0694b34ea0e3f3 spawn=U:L-media spawn=U:L-media spawn=U:L-media spawn=U:L-media
src/tools/video/film-assemble.ts b12631d3f613f9c578add2101774933b68165535728842d130e85891685ad7b5 spawn=U:L-media
src/tools/video/film-project.ts 4da4daea83e6974da25277e79930f0c583678987d88a12a92ead5e4650273f54 spawn=U:L-media
src/tools/video/frame-sample.ts b3fb5ff7140bab68aa8f797c06e5e01d44185a3701ac81abac730c27927ea2ab spawn=U:L-media spawn=U:L-media
src/tools/video/google-flow-result-import.ts f0c4fb88a743082876de3588e6741124a4f9f65a9325c9fd0c5b29e9c0bebd6a execFile=U:L-media execFile=U:L-media
src/tools/video/long-transcribe.ts 663c857af9ff2570e4db2f0036d153ee944316adfb4e3234dd193a09b2dbcc12 spawn=U:L-media
src/tools/video/media-fetch.ts 9b5a74535cac3df6b6c1ae7d935711ae8a21e7ff8a8012316ceedd0cec5de57e execFileSync=U:L-probe spawn=U:R-isLocalOnly resolveYtdlp=U:R-isLocalOnly resolveYtdlp=U:R-isLocalOnly
src/tools/video/mermaid-render.ts 520900210fcbd988e07c0801caf047d11679a53b546a1439c8059e7631068c94 spawn=U:L-media
src/tools/video/narration.ts 53906f4330f777e7e140ceb646d2fcbebce17ec61f6342fe59907348c78d851a spawn=U:L-media
src/tools/video/scene-render.ts caad15dd875887b3dfa6dc98c364032edf1cc5d5f8c5191d5eb2810a9939d898 spawn=U:L-media
src/tools/video/youtube-master-quality.ts 4412d0128e8983c2e82d948b01e89b8126d9fe8a021f59286a9ab5bfd77baa0d execFile=U:L-media execFile=U:L-media
src/tools/video/youtube-storyboard.ts e9eff576f388fa6d24536e3aed235e50500013cab0053291a89a8522480f2b1c spawn=U:R-isLocalOnly resolveYtdlp=U:R-isLocalOnly
src/tools/vision/blender-render.ts 4684e91936d86bed1586543deaca05261eedb2bff459db59d3a2316b28728c39 spawn=U:L-media
src/tools/vision/object-detection.ts 1e8dbdf0afdfc99589697d8b3f3655e8b0c50ffbd6891855877b1a1ea48cbe54 spawn=U:P-worker
src/tools/vision/ocr-tool.ts 475a182b28d592df0a331325565edd0580286c8ebc641102b848a3e28a64657f createWorker=U:L-media+assertHostLaunch
src/tools/voice-input.ts 759361e20f3937b938f11bc631fa33df28c11ee7a8698ab7326f909c2e7fe517 execAsync=U:P-worker execAsync=U:P-worker execAsync=U:P-worker execAsync=U:P-worker spawn=U:P-worker execAsync=U:P-worker
src/tools/web-scrape-tool.ts 8e9be34c7db7709839992ad1f20994328011cf75a5b8d4ddc2e663d647536324 spawnProcess=U:P-worker+assertHostLaunch
src/ui/clipboard-manager.ts 02729bcb82a908b76057f1ff3d1b1802fd8c4e9012dfc95ab1b32e4930152924 exec=U:L-os exec=U:L-os
src/ui/interactive-shell-handoff.ts 06f58d077fe5ad3c0a1d30eaf0d14fbd08ab237250a6b37381a022dd92457570 spawnSync=U:P-command+refuseTrackedSecretExecution
src/ui/sound-notifications.ts 5343c74f829b2f42db5eb375257e117e61326c9c584d7c100031d4c05651976b exec=U:L-os exec=U:L-os exec=U:L-os exec=U:L-os
src/ui/status-line.ts e01976b71be3244401ea0dbd82a093c32dc6478443836a62e9abb8822b9153d8 execSync=U:P-command+assertHostLaunch
src/undo/checkpoint-manager.ts 5f5a65ab0c9529552d24a36f8d025277a2a42f42cbdbe3bb5ed604bc064eae87 spawn=U:L-git
src/utils/audio-player.ts dc183354a302947e711368092d8b4070872d6d58d0666bded557970e45e4d993 execFileAsync=U:L-media execFile=U:L-media
src/utils/child-timeout.ts c9baf55da311d295092fc6aab08332110bca0d3cc1132e036a16fd4d1281f27e spawn=U:P-command spawn=U:P-command spawnSync=U:L-probe spawnSync=U:L-os spawnSync=U:L-os Worker=U:L-helper spawnSync=U:P-command
src/utils/clipboard.ts 59124784c17deb2769616c60129088b99e6fe4769b1d0e08f164c2c3eafac31f execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os execSync=U:L-os
src/utils/command-exists.ts ca6f12eabd189c284845ce39f9fe939c815eeea9835e7219368f4dc3691abbf3 runtime.spawn=U:L-probe
src/utils/confirmation-service.ts da2c253f821e449b030b63c94a3b33a71979a2cb9b992be4d8a0f403001b57ee spawn=U:P-worker
src/utils/git-safety.ts 63f4cdebb21196c7719a4a57eede67da80d1196c9decaac9a8c118e31af4ad1c execFileSync=U:L-git
src/utils/shell-snapshot.ts 09067eb47e6440c9c26503ea640716a10f0dab6275d0b5cb0c6c09dec8ccce6c execSync=U:P-worker+assertHostLaunch
src/utils/terminal-notifications.ts b118c17fa1ed6f287957f06cf26dcbd542320c22a7ec1ec7c34e1cc70caa34b3 spawn=U:L-os spawn=U:L-os spawn=U:L-os
src/utils/windows-job.ts 5f690c6e639f95f420ed5a83116c2f5d180dc4d8cfca95751e06d61573e63891 execFileSync=U:L-helper execFileSync=U:L-probe
src/utils/windows-tree-worker.ts f1d157c7bc8483ae6618bac6b929a277602f73c2c7996c420193ab34dcd6f960 spawn=U:P-command
src/voice/local-tts.ts 4a80db91e968ca6ec1191a228d48d01e91443b55755825d0acaa007a8ea21bf9 spawn=U:P-worker spawn=U:P-worker
src/voice/local-whisper.ts b8facffa12ce6d862f0e8eaf3c54b86338b065a296e44dd564a4e5600a578683 spawn=U:P-worker
src/voice/speech-adapters.ts ef5c79966021d0c259557ccc694fd9085199d71dcc9a8f20b9021ff6ff8613b7 spawn=U:P-worker spawn=U:P-worker
src/voice/speech-recognition.ts f3baffb9d27f04764ef92a2484d49fde6d7f7a569e61300a6c8081207a695f39 execFileAsync=U:P-worker
src/voice/stt-gpu.ts d456cf4684ecc2ac13f4f29a53c12e4d36e1f940062920f54e27114c7079b8d6 execFile=U:P-worker
src/widgets/widget-image-renderer.ts 16c636ace6f37d2724ad922f6ebd1bad71027e0563552cec81cdd157444442bf launch.call=U:P-worker+assertHostLaunch launch.call=U:P-worker+assertHostLaunch launcher.launch=U:P-worker+assertHostLaunch
src/wizard/ollama-install.ts 71e7e1d8d33e2cc4fdd8a7e9a370c387568e1e225b7ef2db10da344b5920ff50 spawn=controlled | runInherited retourne une promesse résolue à null en mode local avant de créer le processus d’installation.
src/wizard/onboarding.ts ba6dd9f340b2ef0073a28bc830ab811535cc3ad6dfb7b57ce51dc0fc75008b66 spawn=U:R-checkAutomaticNetwork
src/workspace/workspace-config.ts 60f12221f5f9e10cc087f7929dca8a3e58f179cb0be98dd7938c8b70ab067e65 execFileSync=local | isGitRepositoryRoot ne demande à Git que rev-parse --show-toplevel dans le répertoire indiqué, avec les options de withGitSafety et sans shell.
```
