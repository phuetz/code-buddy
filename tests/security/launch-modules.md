# Dépendances d’exécution des deux applications

La liste porte sur les imports de production de `src` et `cowork/src/main`.
Les modules externes sont recensés même quand aucun nom d’appel n’est connu.
Les lignes `api` précisent les imports des bibliothèques qui peuvent lancer un
processus. Une ligne `dynamic` désigne un chargement dont la cible n’est pas
une chaîne littérale. Les réexportations de lanceurs sont aussi signalées.
Cette liste est vérifiée séparément des appels. La commande de mise à jour
ne la modifie jamais.

Avant d’inscrire un module, vérifier ses points d’entrée et les éventuels
processus lancés à l’initialisation. Ajouter les méthodes de démarrage à
`scripts/process-launchers.ts`, les classer et tester le refus. Examiner à la
main les cibles variables, notamment les extensions, les grammaires, les
moteurs facultatifs et les passerelles entre le bureau et le cœur. Le code
tiers chargé à l’exécution sort du périmètre des sources analysées.

```text
api cowork/src/main/a2a/a2a-bridge.ts import { app } from 'electron';
api cowork/src/main/autonomy/autonomy-daemon-bridge.ts import { execFile, type ChildProcess } from 'child_process';
api cowork/src/main/claude/agent-runner.ts import { app } from 'electron';
api cowork/src/main/claude/agent-runner.ts import { createAgentSession, SessionManager as PiSessionManager, SettingsManager as PiSettingsManager, createCodingTools, type AgentSession as PiAgentSession, type ToolDefinition, } from '@mariozechner/pi-coding-agent';
api cowork/src/main/claude/agent-runner.ts import { execFileSync, spawn } from 'child_process';
api cowork/src/main/claude/agent-runner.ts import('@mariozechner/pi-coding-agent')
api cowork/src/main/claude/shared-auth.ts import { AuthStorage, ModelRegistry } from '@mariozechner/pi-coding-agent';
api cowork/src/main/clipboard/clipboard-watcher.ts import { clipboard } from 'electron';
api cowork/src/main/commands/custom-commands-service.ts import { app } from 'electron';
api cowork/src/main/config/config-export-service.ts import { app } from 'electron';
api cowork/src/main/db/database.ts import { app } from 'electron';
api cowork/src/main/diff/hunk-diff-service.ts import { execFileSync } from 'child_process';
api cowork/src/main/fleet/discovery.ts import { spawn } from 'node:child_process';
api cowork/src/main/fleet/fleet-bridge.ts import { app } from 'electron';
api cowork/src/main/git/git-bridge.ts import { execFileSync } from 'child_process';
api cowork/src/main/gpu-media/gpu-media-admin-bridge.ts import { dialog } from 'electron';
api cowork/src/main/identity/identity-bridge.ts import { app } from 'electron';
api cowork/src/main/index.ts import { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, Tray, globalShortcut, session, clipboard, desktopCapturer, nativeImage, screen, Notification, } from 'electron';
api cowork/src/main/index.ts import { execFileSync } from 'child_process';
api cowork/src/main/ipc-main-bridge.ts import { BrowserWindow } from 'electron';
api cowork/src/main/ipc/a2a-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/audit-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/automations-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/backup-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/bookmarks-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/browser-operator-runtime-ipc.ts import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
api cowork/src/main/ipc/channels-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/checkpoint-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/ckg-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/clipboard-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/command-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/companion-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/config-model-ipc.ts import { ipcMain, shell } from 'electron';
api cowork/src/main/ipc/cost-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/custom-commands-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/desktop-snapshot-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/device-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/diff-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/fleet-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/folder-instructions-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/git-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/gpu-media-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/hooks-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/identity-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/knowledge-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/lessons-candidate-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/live-launcher-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/logs-ipc.ts import { ipcMain, app, dialog, shell, type BrowserWindow } from 'electron';
api cowork/src/main/ipc/maison-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/mcp-ipc.ts import { app, ipcMain } from 'electron';
api cowork/src/main/ipc/meeting-live-ipc.ts import { app, ipcMain, type BrowserWindow } from 'electron';
api cowork/src/main/ipc/memory-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/mention-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/mission-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/mobile-supervision-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/orchestrator-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/os-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/pairing-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/permission-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/persona-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/plugins-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/profiles-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/project-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/reasoning-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/rules-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/science-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/server-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/session-insights-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/skill-md-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/skills-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/snippets-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/spec-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/spec-next-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/spec-next-ipc.ts import { spawn } from 'node:child_process';
api cowork/src/main/ipc/subagent-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/team-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/template-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/test-runner-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/user-model-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/video-experiments-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/widgets-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/workflow-service-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/ipc/workspace-presets-ipc.ts import { ipcMain } from 'electron';
api cowork/src/main/launcher/live-launcher-bridge.ts import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
api cowork/src/main/mcp/gui-operate-server.ts import { execFile, spawn } from 'child_process';
api cowork/src/main/mcp/mcp-config-store.ts import { app } from 'electron';
api cowork/src/main/mcp/mcp-manager.ts import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
api cowork/src/main/mcp/mcp-manager.ts import { app, BrowserWindow, shell } from 'electron';
api cowork/src/main/mcp/mcp-manager.ts import('child_process')
api cowork/src/main/mcp/software-dev-server-example.ts import { exec, execFile } from 'child_process';
api cowork/src/main/media/creative-asset-ipc.ts import { dialog } from 'electron';
api cowork/src/main/meeting/local-speaker-diarization.ts import { spawn } from 'child_process';
api cowork/src/main/meeting/meeting-display-audio.ts import { spawn, spawnSync, type ChildProcess } from 'child_process';
api cowork/src/main/nav-credentials.ts import { execFile } from 'node:child_process';
api cowork/src/main/notification/notification-bridge.ts import { Notification as ElectronNotification } from 'electron';
api cowork/src/main/office-export/office-export-ipc.ts import { dialog, type BrowserWindow } from 'electron';
api cowork/src/main/preflight.ts import { app } from 'electron';
api cowork/src/main/presence/face-recognizer.ts import { app } from 'electron';
api cowork/src/main/presence/presence-bridge.ts import { ipcMain, dialog, type IpcMainInvokeEvent } from 'electron';
api cowork/src/main/presence/presence-store.ts import { app } from 'electron';
api cowork/src/main/quickask-appshot-ipc.ts import { execFileSync } from 'node:child_process';
api cowork/src/main/sandbox/lima-agent/index.ts import { spawn } from 'child_process';
api cowork/src/main/sandbox/lima-bridge.ts import { app } from 'electron';
api cowork/src/main/sandbox/lima-bridge.ts import { spawn, exec, execFile, ChildProcess } from 'child_process';
api cowork/src/main/sandbox/lima-sync.ts import('child_process')
api cowork/src/main/sandbox/native-executor.ts import { spawn } from 'child_process';
api cowork/src/main/sandbox/sandbox-adapter.ts import { dialog, BrowserWindow } from 'electron';
api cowork/src/main/sandbox/sandbox-sync.ts import { execFile } from 'child_process';
api cowork/src/main/sandbox/wsl-agent/index.ts import { spawn } from 'child_process';
api cowork/src/main/sandbox/wsl-bridge.ts import { app } from 'electron';
api cowork/src/main/sandbox/wsl-bridge.ts import { spawn, execFile, ChildProcess } from 'child_process';
api cowork/src/main/session/session-manager.ts require('electron')
api cowork/src/main/session/turn-journal.ts import { app } from 'electron';
api cowork/src/main/skills/plugin-registry-store.ts import { app } from 'electron';
api cowork/src/main/skills/plugin-runtime-service.ts import { app } from 'electron';
api cowork/src/main/skills/plugin-runtime-service.ts import { execFile } from 'node:child_process';
api cowork/src/main/skills/plugin-runtime-service.ts require('child_process')
api cowork/src/main/skills/skills-manager.ts import { app } from 'electron';
api cowork/src/main/snippets/snippets-service.ts import { app } from 'electron';
api cowork/src/main/studio/child-env.ts import { spawn } from 'child_process';
api cowork/src/main/studio/command-runner.ts import { spawn } from 'child_process';
api cowork/src/main/studio/github-service.ts import { execFile } from 'node:child_process';
api cowork/src/main/studio/preview-probe-service.ts import { spawn } from 'child_process';
api cowork/src/main/studio/site-export-service.ts import { spawn } from 'child_process';
api cowork/src/main/studio/studio-versions-service.ts import { execFile } from 'child_process';
api cowork/src/main/studio2/deploy-service.ts import { execFile } from 'node:child_process';
api cowork/src/main/studio2/git-service.ts import * as childProcess from 'node:child_process';
api cowork/src/main/testing/test-runner-bridge.ts import { spawn, spawnSync, type ChildProcess } from 'child_process';
api cowork/src/main/tools/tool-executor.ts import { spawn } from 'child_process';
api cowork/src/main/updater.ts import { ipcMain } from 'electron';
api cowork/src/main/updater.ts import('electron-updater')
api cowork/src/main/utils/core-loader.ts import { app } from 'electron';
api cowork/src/main/utils/logger.ts import { app } from 'electron';
api cowork/src/main/utils/store-encryption.ts import { app } from 'electron';
api cowork/src/main/utils/store-key-material.ts import * as electron from 'electron';
api cowork/src/main/voice/kyutai-bridge.ts import { spawn } from 'node:child_process';
api cowork/src/main/voice/system-dictation.ts import { execFile as nodeExecFile } from 'node:child_process';
api cowork/src/main/voice/tts-bridge.ts import { spawn } from 'node:child_process';
api cowork/src/main/voice/voice-bridge.ts import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
api cowork/src/main/workflow-service.ts import { spawn, ChildProcess } from 'child_process';
api cowork/src/main/workflows/workflow-bridge.ts import { app } from 'electron';
api cowork/src/main/workspace/workspace-presets-service.ts import { app } from 'electron';
api src/action/index.ts import { execSync } from 'child_process';
api src/agent/autonomous/agentic-coding-edits.ts import { exec } from 'node:child_process';
api src/agent/autonomous/agentic-coding-runner.ts import { exec, execFile } from 'node:child_process';
api src/agent/autonomous/edit-proposal-producer.ts import { spawn } from 'node:child_process';
api src/agent/autonomous/fleet-tick-handler.ts import * as childProcess from 'child_process';
api src/agent/autonomous/verification-loop.ts import { execFile } from 'node:child_process';
api src/agent/background-tasks.ts import { spawn, spawnSync, ChildProcess } from 'child_process';
api src/agent/dev-loop/dev-loop.ts import('child_process')
api src/agent/dev-loop/structural-gate.ts import { execFile } from 'child_process';
api src/agent/film/film-producer.ts import { spawn as realSpawn } from 'child_process';
api src/agent/film/video-studio.ts import { spawn as realSpawn } from 'child_process';
api src/agent/hermes-browser-backends.ts import { spawnSync } from 'child_process';
api src/agent/hermes-browser-backends.ts import('@browserbasehq/stagehand')
api src/agent/hermes-browser-backends.ts import('playwright')
api src/agent/hermes-runtime-backends.ts import { spawnSync } from 'child_process';
api src/agent/hermes-runtime-lifecycle.ts import { spawnSync } from 'child_process';
api src/agent/multi-agent/agent-tools.ts import { execSync } from 'child_process';
api src/agent/parallel/advanced-parallel-executor.ts import { spawn } from 'child_process';
api src/agent/repair/iterative-repair.ts import { spawn } from 'child_process';
api src/agent/scope-awareness.ts import { execFile } from 'node:child_process';
api src/agent/self-improvement/evolution/archived-experiment.ts import { execFileSync } from 'node:child_process';
api src/agent/self-improvement/evolution/evolution-engine.ts import { execFileSync, spawn } from 'child_process';
api src/agent/self-improvement/evolution/protected-paths.ts import { execFileSync } from 'child_process';
api src/agent/self-improvement/evolution/variant-fitness.ts import { spawn, execFile } from 'child_process';
api src/agent/self-improvement/evolution/worktree-scorer.ts import { execFileSync } from 'node:child_process';
api src/agent/self-improvement/learning-store.ts import { spawn } from 'child_process';
api src/agent/teams/tmux-manager.ts import { execSync, execFileSync } from 'child_process';
api src/analytics/code-evolution.ts import { execFileSync } from 'child_process';
api src/analytics/codebase-heatmap.ts import { execSync } from 'child_process';
api src/analytics/repo-explainer-collector.ts import { execFileSync } from 'node:child_process';
api src/automation/polls.ts import('child_process')
api src/browser-automation/browser-manager.ts import('playwright')
api src/browser-automation/browser-operator-executor.ts import('@browserbasehq/stagehand')
api src/browser-automation/browser-operator-executor.ts import('playwright-core')
api src/browser-automation/browser-use-runner.ts import { spawn, spawnSync } from 'child_process';
api src/browser-automation/camofox-runner.ts import { spawn } from 'child_process';
api src/browser-automation/chrome-discovery.ts import { execSync } from 'child_process';
api src/browser/controller.ts import { spawn, ChildProcess } from 'child_process';
api src/browser/embedded-browser.ts import { spawn, ChildProcess } from 'child_process';
api src/canvas/canvas-manager.ts import { execFile } from 'child_process';
api src/capture/captured-bridge.ts import { spawn, type ChildProcess } from 'child_process';
api src/capture/screen-recorder.ts import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
api src/capture/screen-watcher.ts import('child_process')
api src/catalog/generate.ts import { execFileSync } from 'node:child_process';
api src/channels/pro/enhanced-commands.ts import { execFileSync, execSync } from 'child_process';
api src/checkpoints/ghost-snapshot.ts import { execFile } from 'child_process';
api src/cli/headless.ts import { execFileSync } from 'node:child_process';
api src/cloud/cloud-task-subprocess.ts import { fork as nodeFork, type ChildProcess } from 'child_process';
api src/commands/assistant.ts import { execFileSync } from 'node:child_process';
api src/commands/changelog.ts import { execFile } from 'node:child_process';
api src/commands/cli/catalog-command.ts import { execFileSync } from 'node:child_process';
api src/commands/cli/evolve-command.ts import { execFileSync } from 'child_process';
api src/commands/cli/fleet-mission-commands.ts import { execFileSync } from 'node:child_process';
api src/commands/cli/ruche-command.ts import { execFileSync } from 'node:child_process';
api src/commands/cli/screen-commands.ts import { execFile } from 'child_process';
api src/commands/cli/speak-command.ts import("child_process")
api src/commands/delegate.ts import { execFile } from 'child_process';
api src/commands/dev/golden-path.ts import { execFileSync } from 'node:child_process';
api src/commands/dev/issue-pipeline.ts import('child_process')
api src/commands/dev/workflows.ts import('child_process')
api src/commands/gpu-worker.ts import { execFile as realExecFile } from 'child_process';
api src/commands/handlers/batch-handlers.ts import { execFileSync } from 'node:child_process';
api src/commands/handlers/dev-handlers.ts import('child_process')
api src/commands/handlers/extra-handlers.ts import { execFileSync, spawnSync } from 'child_process';
api src/commands/handlers/pr-handlers.ts import { execFileSync, spawnSync } from 'child_process';
api src/commands/handlers/ultraplan-handler.ts import { exec } from 'child_process';
api src/commands/handlers/worktree-handlers.ts import { execFileSync } from 'child_process';
api src/commands/influencer.ts import { spawn } from 'child_process';
api src/commands/login-chatgpt.ts import open from 'open';
api src/commands/login-xai.ts import('open')
api src/commands/ollama.ts import { spawn } from 'child_process';
api src/commands/scrape.ts import { spawn } from 'child_process';
api src/commands/share.ts import('open')
api src/commands/spec-next.ts import { execFileSync } from 'node:child_process';
api src/commands/token.ts import { spawnSync } from 'node:child_process';
api src/commands/try.ts import { execFile } from 'node:child_process';
api src/commands/update.ts import { execSync } from 'child_process';
api src/companion/assistant-config.ts import { execFile } from 'node:child_process';
api src/companion/attached-image-grounding.ts import { spawn } from 'node:child_process';
api src/companion/camera.ts import { spawn as nodeSpawn, execFile as nodeExecFile } from 'child_process';
api src/companion/companion-mode.ts import { execFile as nodeExecFile } from 'child_process';
api src/companion/idle-loop.ts import { spawn } from 'node:child_process';
api src/companion/inner-life.ts import { execFile } from 'node:child_process';
api src/config/advanced-config.ts import('child_process')
api src/config/secret-ref.ts import { execSync, execFileSync } from 'child_process';
api src/context/codebase-map.ts import { execFile } from "child_process";
api src/context/git-context.ts import { spawn } from 'child_process';
api src/context/lm-resizer-compressor.ts import { spawn } from 'child_process';
api src/context/lm-resizer-diagnostics.ts import { execFile } from 'child_process';
api src/context/smart-preloader.ts import { spawn } from 'child_process';
api src/daemon/agent-task-executor.ts import { spawnSync, type SpawnSyncReturns, type SpawnSyncOptionsWithStringEncoding } from 'child_process';
api src/daemon/campaign/store.ts import { spawnSync } from 'node:child_process';
api src/daemon/daemon-manager.ts import { fork, ChildProcess } from 'child_process';
api src/daemon/killable-spawn.ts import { spawn, type SpawnSyncReturns } from 'node:child_process';
api src/daemon/linger-diagnostic.ts import { execFile } from 'node:child_process';
api src/daemon/service-installer.ts import { execSync } from 'child_process';
api src/daemon/systemd-notifier.ts import { execFile } from 'node:child_process';
api src/deploy/one-click-engine.ts import { execFile as execFileCb } from 'node:child_process';
api src/desktop-automation/automation-manager.ts import { execSync } from 'child_process';
api src/desktop-automation/base-native-provider.ts import { execSync, exec as execCb } from 'child_process';
api src/desktop-automation/linux-native-provider.ts import { spawn, execFileSync, execSync as nodeExecSync } from 'child_process';
api src/desktop-automation/linux-text-input.ts import { execFileSync } from 'child_process';
api src/desktop-automation/macos-native-provider.ts import { spawn, execSync as nodeExecSync } from 'child_process';
api src/desktop-automation/nutjs-provider.ts import { execFileSync } from 'child_process';
api src/desktop-automation/permission-manager.ts import { execSync, exec } from 'child_process';
api src/desktop-automation/screen-recorder.ts import { spawn, execSync, ChildProcess } from 'child_process';
api src/desktop-automation/smart-snapshot.ts import { execSync, exec } from 'child_process';
api src/desktop-automation/system-control.ts import { execSync, exec, execFileSync } from 'child_process';
api src/desktop-automation/visual-regions.ts import('child_process')
api src/desktop-automation/window-evidence.ts import { execFile } from 'node:child_process';
api src/desktop-automation/windows-native-provider.ts import { spawn, execSync, ChildProcess } from 'child_process';
api src/desktop/installer.ts import { execFileSync } from 'child_process';
api src/desktop/launcher.ts import { spawn } from 'child_process';
api src/docs/config.ts require('child_process')
api src/doctor/assistant-runtime.ts import { execFile } from 'node:child_process';
api src/doctor/index.ts import { execSync } from 'child_process';
api src/fleet/capability-registry.ts import('node-pty')
api src/fleet/peer-tool-bridge.ts import { spawn } from 'child_process';
api src/git/safe-worktree-removal.ts import { execFileSync } from 'child_process';
api src/git/worktree-sessions.ts import { execFileSync } from 'child_process';
api src/gpu-worker/gpu-media-worker-server.ts import { spawn as realSpawn, type ChildProcessWithoutNullStreams } from 'child_process';
api src/hardware/gpu-monitor.ts import { exec } from "child_process";
api src/harness/mission-store.ts import { execFileSync } from 'node:child_process';
api src/hooks/user-hooks.ts import { spawnSync } from 'child_process';
api src/inference/inference-optimizer.ts import { execSync } from 'child_process';
api src/input/context-mentions.ts import { exec, execFile } from "child_process";
api src/input/multimodal-input.ts import { spawn } from 'child_process';
api src/input/text-to-speech.ts import { spawn, ChildProcess } from 'child_process';
api src/input/voice-control.ts import { spawn, ChildProcess } from 'child_process';
api src/input/voice-input-enhanced.ts import { spawn, ChildProcess } from 'child_process';
api src/input/voice-input.ts import { spawn, ChildProcess } from "child_process";
api src/integrations/cicd-integration.ts import { spawn } from "child_process";
api src/integrations/code-review.ts import { spawn } from "child_process";
api src/integrations/git-platform-integration.ts import { execSync } from 'child_process';
api src/integrations/github-actions.ts import { spawn } from 'child_process';
api src/integrations/host-command.ts import { exec, execFile } from 'node:child_process';
api src/integrations/pr-session-linker.ts import { execFile } from 'child_process';
api src/integrations/tailscale.ts import { execFile } from 'child_process';
api src/intelligence/proactive-suggestions.ts import { execSync } from 'child_process';
api src/intents/intent-checker.ts import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
api src/interpreter/computer/files.ts import { exec } from 'child_process';
api src/interpreter/computer/os.ts import { exec, execFile, execSync, spawn } from 'child_process';
api src/interpreter/computer/skills.ts import('child_process')
api src/lsp/lsp-client.ts import { spawn, ChildProcess } from 'child_process';
api src/mcp/mcp-client.ts import { spawn, ChildProcess } from 'child_process';
api src/mcp/mcp-oauth.ts import('child_process')
api src/mcp/mcp-resources.ts import('child_process')
api src/mcp/transports.ts import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
api src/memory/buddy-memory-client.ts import { spawn, type ChildProcessByStdio } from 'child_process';
api src/memory/ocr-memory-pipeline.ts import('tesseract.js')
api src/modes/code-review.ts import { spawn } from 'child_process';
api src/nodes/transports/process-runner.ts import { spawn, spawnSync, type SpawnOptions } from 'child_process';
api src/observability/run-viewer.ts import('child_process')
api src/offline/offline-mode.ts import { ChildProcess } from 'child_process';
api src/openclaw/gateway-bridge.ts import { execFile as execFileCallback } from 'node:child_process';
api src/plugins/code-explorer/CodeExplorerManager.ts import { execFileSync, execSync, spawn, ChildProcess } from 'child_process';
api src/plugins/git-plugin-installer.ts import { execFile } from 'child_process';
api src/plugins/isolated-plugin-runner.ts import { Worker } from 'worker_threads';
api src/plugins/plugin-worker.ts import { parentPort } from 'worker_threads';
api src/plugins/sandbox-worker.ts import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
api src/protocols/acp/acp-agentic-runner.ts import { spawn } from 'child_process';
api src/providers/chatgpt-models.ts import { spawnSync } from 'node:child_process';
api src/providers/codex-oauth.ts import('open')
api src/providers/gemini-oauth.ts import open from 'open';
api src/providers/xai-oauth.ts import open from 'open';
api src/research/paper-qa/pdf-structure.ts import('tesseract.js')
api src/runtime/runtime-status.ts import { execFileSync } from 'node:child_process';
api src/sandbox/auto-sandbox.ts import('child_process')
api src/sandbox/docker-sandbox.ts import { execFile, execSync, spawn, spawnSync } from 'child_process';
api src/sandbox/openshell-backend.ts import('child_process')
api src/sandbox/os-sandbox.ts import { spawn, SpawnOptions } from 'child_process';
api src/sandbox/ssh-sandbox.ts import { spawn as defaultSpawn, spawnSync } from 'child_process';
api src/scheduler/watchdog-handlers.ts import { spawn } from 'child_process';
api src/scripting/builtins.ts import { execSync, spawn } from 'child_process';
api src/scripting/codebuddy-bindings.ts import { execSync, execFileSync, spawnSync } from 'child_process';
api src/security/dependency-vuln-scanner.ts import { execSync } from 'child_process';
api src/security/host-command-sync.ts import { execFileSync } from 'node:child_process';
api src/security/native-sandbox.ts import { spawnSync as realSpawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'child_process';
api src/security/powershell-parser.ts import { spawnSync } from 'node:child_process';
api src/security/project-tool.ts import { execFileSync, type ChildProcess } from 'node:child_process';
api src/security/security-audit.ts import { execSync } from 'child_process';
api src/security/tracked-secret-shell.ts import { execFile } from 'node:child_process';
api src/security/user-data-scope.ts import { execFileSync } from 'node:child_process';
api src/sensory/conversation-stt.ts import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
api src/sensory/elevenlabs-library.ts import { spawnSync } from 'child_process';
api src/sensory/reachy-process.ts import { spawn } from 'node:child_process';
api src/sensory/resident-conversation.ts import { spawn } from 'child_process';
api src/sensory/robot-gpu-nvml.ts import { execFile } from 'node:child_process';
api src/sensory/speech-reaction.ts import('child_process')
api src/sensory/voice-loop.ts import { spawn } from 'child_process';
api src/sensory/voice-playback-duck.ts import { execFile } from 'node:child_process';
api src/sensory/voice-playback-observer.ts import { spawn } from 'node:child_process';
api src/server/mobile/voice-note.ts import { spawn } from 'node:child_process';
api src/server/tls-config.ts import { execFileSync } from 'child_process';
api src/sessions/timeline-snapshot.ts import { execFileSync } from 'node:child_process';
api src/sidecar/sidecar-bridge.ts import { spawn, ChildProcess } from 'child_process';
api src/skills/bash-injection.ts import { execFileSync } from 'child_process';
api src/skills/eligibility.ts import { spawnSync } from 'child_process';
api src/skills/skill-sources.ts import { execFileSync } from 'child_process';
api src/speculative/shadow-workspace.ts import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
api src/talk-mode/providers/edge-tts.ts import { spawn } from 'child_process';
api src/talk-mode/providers/pocket-tts.ts import { spawn } from 'child_process';
api src/tasks/background-tasks.ts import { spawn, ChildProcess } from 'child_process';
api src/templates/project-scaffolding.ts import { spawn } from 'child_process';
api src/tools/app-server-tool.ts import { spawn, spawnSync } from 'child_process';
api src/tools/archive-tool.ts import { execFile } from 'node:child_process';
api src/tools/archive-tool.ts import { spawn } from 'child_process';
api src/tools/auto-commit.ts import { execFile } from 'child_process';
api src/tools/bash/bash-tool.ts import { SpawnOptions, ChildProcess } from 'child_process';
api src/tools/bash/rtk-rewrite.ts import { spawn } from 'child_process';
api src/tools/browser-tool.ts import(/* webpackIgnore: true */ specifier)
api src/tools/browser/playwright-tool.ts import { chromium, Browser, Page, BrowserContext } from 'playwright-core';
api src/tools/changelog-generator.ts import { execSync } from 'child_process';
api src/tools/clipboard-tool.ts import { spawn, execSync, spawnSync } from 'child_process';
api src/tools/code-exec-preflight.ts import { spawn, type ChildProcess } from 'node:child_process';
api src/tools/code-exec-tool.ts import { spawn, type ChildProcess } from 'node:child_process';
api src/tools/code-formatter.ts import { execSync, spawnSync } from 'child_process';
api src/tools/codebase-replace-tool.ts import { execFile } from 'child_process';
api src/tools/comment-watcher.ts import { execFile } from "child_process";
api src/tools/computer-control-tool.ts import { execFile } from 'child_process';
api src/tools/computer-control-tool.ts import('child_process')
api src/tools/dependency-analyzer.ts import { execSync } from 'child_process';
api src/tools/deploy-tool.ts import { execFile } from 'child_process';
api src/tools/diagram-tool.ts import { spawn, execSync } from 'child_process';
api src/tools/docker-tool.ts import { spawn } from 'child_process';
api src/tools/enhanced-search.ts import { spawn, ChildProcess } from 'child_process';
api src/tools/env-doctor-tool.ts import { execFile } from 'child_process';
api src/tools/execute-code-rpc-invoker.ts import { spawn } from 'child_process';
api src/tools/export-tool.ts import('child_process')
api src/tools/git-summary-tool.ts import { execFile } from 'child_process';
api src/tools/git-tool.ts import { spawn } from "child_process";
api src/tools/gui-tool.ts import { execSync, execFileSync } from 'child_process';
api src/tools/kubernetes-tool.ts import { spawn } from 'child_process';
api src/tools/markdown-convert.ts import { spawn } from 'child_process';
api src/tools/mcp/mcp-manager.ts import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
api src/tools/merge-conflict-tool.ts import { spawnSync } from 'child_process';
api src/tools/notebook-tool.ts import { execFile } from 'child_process';
api src/tools/notebook-tool.ts import('child_process')
api src/tools/ocr-tool.ts import { spawn as defaultSpawn, execSync as defaultExecSync, execFileSync as defaultExecFileSync, execFile as defaultExecFile, } from 'child_process';
api src/tools/ocr-tool.ts import('tesseract.js')
api src/tools/office-macro-tool.ts import { exec } from 'node:child_process';
api src/tools/post-write-syntax-check.ts import { spawnSync } from 'child_process';
api src/tools/process-tool.ts import { execSync } from 'child_process';
api src/tools/qr-tool.ts import('child_process')
api src/tools/registry/code-graph-tools.ts import('child_process')
api src/tools/registry/subagent-isolation.ts import { execFile } from 'node:child_process';
api src/tools/screenshot-tool.ts import { spawn, execSync, exec } from 'child_process';
api src/tools/search-diagnostics.ts import { spawn } from 'child_process';
api src/tools/search.ts import { spawn } from "child_process";
api src/tools/text-to-speech-tool.ts import { spawn } from 'child_process';
api src/tools/video-tool.ts import { spawn } from 'child_process';
api src/tools/video/film-assemble.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/film-project.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/frame-sample.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/google-flow-driver.ts import('playwright')
api src/tools/video/google-flow-result-import.ts import { execFile as realExecFile } from 'child_process';
api src/tools/video/long-transcribe.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/media-fetch.ts import { execFileSync } from 'child_process';
api src/tools/video/media-fetch.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/mermaid-render.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/narration.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/scene-render.ts import { spawn as realSpawn } from 'child_process';
api src/tools/video/youtube-master-quality.ts import { execFile as realExecFile } from 'child_process';
api src/tools/video/youtube-storyboard.ts import { spawn as realSpawn } from 'child_process';
api src/tools/vision/blender-render.ts import { spawn as realSpawn, type SpawnOptions } from 'child_process';
api src/tools/vision/object-detection.ts import { spawn } from 'child_process';
api src/tools/vision/ocr-tool.ts import { createWorker } from 'tesseract.js';
api src/tools/voice-input.ts import { exec, spawn } from 'child_process';
api src/tools/web-scrape-tool.ts import { spawn } from 'child_process';
api src/ui/clipboard-manager.ts import { exec, execSync as _execSync } from 'child_process';
api src/ui/interactive-shell-handoff.ts import { spawnSync } from 'node:child_process';
api src/ui/sound-notifications.ts import { exec } from 'child_process';
api src/ui/status-line.ts import { execSync } from 'child_process';
api src/undo/checkpoint-manager.ts import { spawn } from 'child_process';
api src/utils/audio-player.ts import { execFile } from 'child_process';
api src/utils/child-timeout.ts import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
api src/utils/child-timeout.ts import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
api src/utils/clipboard.ts import { execSync } from 'child_process';
api src/utils/command-exists.ts import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
api src/utils/confirmation-service.ts import { spawn } from 'child_process';
api src/utils/git-safety.ts import { execFileSync } from 'node:child_process';
api src/utils/shell-snapshot.ts import { execSync } from 'child_process';
api src/utils/terminal-notifications.ts import { spawn } from 'child_process';
api src/utils/windows-job.ts import { execFileSync } from 'node:child_process';
api src/utils/windows-tree-exit.ts import { workerData } from 'node:worker_threads';
api src/utils/windows-tree-worker.ts import { spawn } from 'node:child_process';
api src/utils/windows-tree-worker.ts import { workerData, type MessagePort } from 'node:worker_threads';
api src/voice/local-tts.ts import { spawn, type ChildProcess } from 'node:child_process';
api src/voice/local-whisper.ts import { spawn } from 'node:child_process';
api src/voice/speech-adapters.ts import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
api src/voice/speech-recognition.ts import { execFile } from 'child_process';
api src/voice/stt-gpu.ts import { execFile } from 'node:child_process';
api src/wizard/ollama-install.ts import { spawn } from 'child_process';
api src/wizard/onboarding.ts import { spawn } from 'child_process';
api src/workspace/workspace-config.ts import { execFileSync } from 'node:child_process';
dynamic cowork/src/main/index.ts import( /* webpackIgnore: true */ /* @vite-ignore */ adapterUrl )
dynamic cowork/src/main/index.ts import( /* webpackIgnore: true */ /* @vite-ignore */ permBridgeUrl )
dynamic cowork/src/main/index.ts import( /* webpackIgnore: true */ /* @vite-ignore */ tomlUrl )
dynamic cowork/src/main/ipc/permission-ipc.ts import( /* webpackIgnore: true */ resolve(enginePath, 'security', 'permission-modes.js') )
dynamic cowork/src/main/utils/core-loader.ts import(/* @vite-ignore */ importUrl)
dynamic src/agent/hermes-browser-backends.ts require(packageJsonPath)
dynamic src/agent/specialized/archive-agent.ts require(moduleName)
dynamic src/agent/specialized/pdf-agent.ts import(PDF_PARSE_SPECIFIER)
dynamic src/channels/matrix/index.ts import(optionalSpecifier)
dynamic src/channels/whatsapp/index.ts import(BAILEYS_SPECIFIER)
dynamic src/knowledge/scanners/tree-sitter-scanner.ts import(this.config.grammarModule)
dynamic src/performance/lazy-loader.ts import(PDF_PARSE_SPECIFIER)
dynamic src/plugins/marketplace.ts import(modulePath)
dynamic src/plugins/plugin-manager.ts import( options.freshImport ? `${pathToFileURL(entryPoint).href}?reload=${Date.now()}` : entryPoint )
dynamic src/plugins/plugin-system.ts import(mainPath)
dynamic src/plugins/plugin-worker.ts import(pathToFileURL(initData.pluginPath).href)
dynamic src/plugins/plugin-worker.ts originalRequire(moduleName)
dynamic src/research/paper-qa/pdf-structure.ts import(PDF_PARSE_SPECIFIER)
dynamic src/sandbox/e2b-sandbox.ts import(/* webpackIgnore: true */ modName)
dynamic src/search/usearch-index.ts import(usearchSpecifier)
dynamic src/search/vector-index-factory.ts import(specifier)
dynamic src/server/mobile/lisa-3d/bootstrap.js import(BASE + 'viewer.bundle.js')
dynamic src/tools/browser-tool.ts import(/* webpackIgnore: true */ specifier)
dynamic src/tools/vision/load-sharp.ts import(specifier)
dynamic src/widgets/widget-image-renderer.ts require(name)
dynamic src/widgets/widget-image-renderer.ts require(require.resolve(name, { paths: [root] }))
module @actions/core
module @actions/github
module @anthropic-ai/sdk
module @browserbasehq/stagehand
module @codebuddy/security/secret-files.js
module @e2b/code-interpreter
module @google/generative-ai
module @huggingface/transformers
module @iarna/toml
module @larksuiteoapi/node-sdk
module @mariozechner/pi-ai
module @mariozechner/pi-coding-agent
module @mlc-ai/web-llm
module @modelcontextprotocol/sdk/client/auth.js
module @modelcontextprotocol/sdk/client/index.js
module @modelcontextprotocol/sdk/client/sse.js
module @modelcontextprotocol/sdk/client/stdio.js
module @modelcontextprotocol/sdk/client/streamableHttp.js
module @modelcontextprotocol/sdk/server/index.js
module @modelcontextprotocol/sdk/server/mcp.js
module @modelcontextprotocol/sdk/server/stdio.js
module @modelcontextprotocol/sdk/server/zod-compat.js
module @modelcontextprotocol/sdk/server/zod-json-schema-compat.js
module @modelcontextprotocol/sdk/shared/transport.js
module @modelcontextprotocol/sdk/types.js
module @ngrok/ngrok
module @noble/curves/secp256k1
module @noble/hashes/sha256
module @noble/hashes/utils
module @nut-tree-fork/nut-js
module @opentelemetry/api
module @opentelemetry/exporter-trace-otlp-http
module @opentelemetry/instrumentation-http
module @opentelemetry/resources
module @opentelemetry/sdk-node
module @opentelemetry/semantic-conventions
module @phuetz/companion-core
module @picovoice/porcupine-node
module @resvg/resvg-js
module @sentry/node
module @sinclair/typebox
module @vscode/ripgrep
module @whiskeysockets/baileys
module adm-zip
module archiver
module async_hooks
module axios
module better-sqlite3
module bun:sqlite
module chalk
module child_process
module chokidar
module cli-highlight
module commander
module cors
module crypto
module d3
module d3-node
module diff-match-patch
module dns
module dns/promises
module docx
module dotenv
module electron
module electron-store
module electron-updater
module entities
module events
module express
module form-data
module fs
module fs-extra
module fs/promises
module glob
module google-auth-library
module highlight.js
module http
module https
module ignore
module ink
module js-yaml
module jszip
module marked
module marked-terminal
module matrix-js-sdk
module meshoptimizer
module ml-matrix
module module
module net
module node-llama-cpp
module node-pty
module node:async_hooks
module node:buffer
module node:child_process
module node:crypto
module node:dgram
module node:dns
module node:dns/promises
module node:events
module node:fs
module node:fs/promises
module node:http
module node:https
module node:module
module node:net
module node:os
module node:path
module node:perf_hooks
module node:readline
module node:readline/promises
module node:sqlite
module node:stream/promises
module node:string_decoder
module node:timers/promises
module node:tls
module node:tty
module node:url
module node:util
module node:vm
module node:worker_threads
module node:zlib
module onnxruntime-node
module open
module openai
module original-fs
module os
module path
module pdf-parse
module pdfkit
module perf_hooks
module playwright
module playwright-core
module pptxgenjs
module react
module readline
module semver
module sharp
module sql.js
module stream
module string-width
module tar
module terminal-image
module tesseract.js
module three
module three/addons/loaders/GLTFLoader.js
module tiktoken
module timers/promises
module tls
module tree-sitter
module tree-sitter-bash
module typescript
module undici
module url
module usearch
module util
module uuid
module v8
module vm
module vscode-languageserver-textdocument
module vscode-languageserver/node
module web-push
module worker_threads
module wrap-ansi
module ws
module xlsx
module yaml
module youtube-caption-extractor
module zlib
module zod
```
