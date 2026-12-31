import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';
import { CLI_TEST_TIMEOUT_MS, runCliWithFileOutput } from '../helpers/cli-process.js';
import { getCheckpointManager, resetCheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { handleListCheckpoints, handleRestoreCheckpoint } from '../../src/commands/handlers/missing-handlers.js';
import { handleUndo } from '../../src/commands/handlers/extra-handlers.js';
import { handleRedo } from '../../src/commands/handlers/slash-session-handlers.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { StrReplaceEditorTool, resetTextEditorInstance } from '../../src/tools/registry/text-editor-tools.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { createCheckpointManager } from '../../src/undo/checkpoint-manager.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

const repoRoot = path.resolve('.');
const providerFixture = pathToFileURL(path.join(repoRoot, 'tests/fixtures/headless-scripted-provider.mjs')).href;
const tsxLoader = pathToFileURL(path.join(repoRoot, 'node_modules/tsx/dist/loader.mjs')).href;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildChildEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue;
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)) continue;
    env[key] = value;
  }
  delete env.FORCE_COLOR;
  delete env.GROK_MODEL;
  delete env.CODEBUDDY_MODEL;
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.CODEBUDDY_PROVIDER = 'openai';
  env.CODEBUDDY_DISABLE_MCP = 'true';
  env.CODEBUDDY_CKG_ENGINE = 'ts';
  env.CODEBUDDY_HEADLESS = 'true';
  env.CODEBUDDY_PROVIDER_FALLBACK = 'false';
  env.CODEBUDDY_SESSIONS_DIR = path.join(homeDir, '.codebuddy', 'sessions');
  env.CODEBUDDY_RUNS_DIR = path.join(homeDir, '.codebuddy', 'runs');
  env.NO_COLOR = '1';
  env.LOG_LEVEL = 'error';
  env.CI = '1';
  return env;
}

async function runBuddyCli(options: {
  homeDir: string;
  workspaceDir: string;
  prompt: string;
  disableTools?: boolean;
  actions?: Array<{ name: string; input: Record<string, string> }>;
}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const cliArgs = [
    '--import', providerFixture,
    '--import', tsxLoader,
    path.join(repoRoot, 'src/index.ts'),
    '-p',
    options.prompt,
    '--api-key',
    'fixture-key',
    '--base-url',
    'https://offline.invalid/v1',
    '--model',
    'qwen/qwen3-coder',
    '--permission-mode',
    'acceptEdits',
    '--max-tool-rounds',
    '6',
    '--no-self-heal',
    '--no-cache',
    '--output-format',
    'text',
  ];
  if (options.disableTools) {
    cliArgs.push('--disabled-tools', '*');
  } else {
    cliArgs.push('--allowed-tools', 'str_replace_editor');
  }

  return runCliWithFileOutput(cliArgs, {
    cwd: options.workspaceDir,
    outputDir: options.homeDir,
    env: {
      ...buildChildEnv(options.homeDir),
      CB_TEST_TOOL_ACTIONS: JSON.stringify(options.actions ?? []),
      CB_TEST_REPLY: 'Modifications appliquées.',
    },
  });
}

describe('C005 — détection des conflits de restauration et préservation des retouches externes', () => {
  afterEach(() => {
    resetCheckpointManager();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it(
    'CLI headless : préserve les octets et le mode d’un fichier retouché par un tiers après l’agent, signale le conflit et expose le point de sécurité',
    async () => {
      const root = makeTmpDir('c005-cli-', repoScratchRoot(repoRoot));
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c005-cli-home-'));
      const workspaceDir = path.join(root, 'project');
      fs.mkdirSync(workspaceDir, { recursive: true });

      const targetFile = path.join(workspaceDir, 'deploy.sh');
      const untouchedByThirdParty = path.join(workspaceDir, 'notes.txt');
      fs.writeFileSync(targetFile, '#!/bin/sh\necho version-initiale\n', { mode: 0o644 });
      if (process.platform !== 'win32') fs.chmodSync(targetFile, 0o644);
      fs.writeFileSync(untouchedByThirdParty, 'notes-initiales\n', 'utf8');

      try {
        // 1. Prendre un snapshot initial via le CLI
        const snap = await runBuddyCli({
          homeDir,
          workspaceDir,
          prompt: '/checkpoint create avant-agent',
          disableTools: true,
        });
        expect(snap.exitCode, snap.stdout + snap.stderr).toBe(0);
        expect(snap.stdout).toContain('Checkpoint created: avant-agent');

        // 2. Faire modifier les fichiers par l'agent
        const agentRun = await runBuddyCli({
          homeDir,
          workspaceDir,
          prompt: 'Mets à jour deploy.sh et notes.txt.',
          actions: [
            {
              name: 'str_replace_editor',
              input: { path: 'deploy.sh', old_str: 'version-initiale', new_str: 'version-agent' },
            },
            {
              name: 'str_replace_editor',
              input: { path: 'notes.txt', old_str: 'notes-initiales', new_str: 'notes-agent' },
            },
          ],
        });
        expect(agentRun.exitCode, agentRun.stdout + agentRun.stderr).toBe(0);
        expect(fs.readFileSync(targetFile, 'utf8')).toBe('#!/bin/sh\necho version-agent\n');
        expect(fs.readFileSync(untouchedByThirdParty, 'utf8')).toBe('notes-agent\n');

        // 3. Retouche externe (octets + mode exécutable POSIX) par la fixture
        const externalBytes = Buffer.from('#!/bin/sh\necho retouche-externe-tiers\n', 'utf8');
        fs.writeFileSync(targetFile, externalBytes);
        if (process.platform !== 'win32') {
          fs.chmodSync(targetFile, 0o755);
        }
        const expectedExternalHash = sha256(externalBytes);

        // 4. Demander la restauration vers le snapshot initial
        const snapIdMatch = snap.stdout.match(/\(([0-9a-f]{8,})\)/i);
        expect(snapIdMatch?.[1]).toBeDefined();
        const restoreRun = await runBuddyCli({
          homeDir,
          workspaceDir,
          prompt: `/restore ${snapIdMatch![1]}`,
          disableTools: true,
        });

        // L'empreinte et le mode de la retouche externe doivent rester strictement identiques
        const actualBytes = fs.readFileSync(targetFile);
        expect(sha256(actualBytes)).toBe(expectedExternalHash);
        expect(actualBytes.equals(externalBytes)).toBe(true);
        if (process.platform !== 'win32') {
          expect(fs.statSync(targetFile).mode & 0o777).toBe(0o755);
        }

        // Le conflit doit être signalé (code de sortie non nul + mention explicite du fichier et du point de sécurité)
        expect(restoreRun.exitCode).toBe(1);
        expect(restoreRun.stdout).toMatch(/conflict/i);
        expect(restoreRun.stdout).toContain('deploy.sh');
        expect(restoreRun.stdout).toMatch(/Safety checkpoint:\s*Before restore\s*\([0-9a-f]+\)/i);

        // Le fichier non retouché par un tiers retrouve son état initial
        expect(fs.readFileSync(untouchedByThirdParty, 'utf8')).toBe('notes-initiales\n');
      } finally {
        removeTestDir(root);
        fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
    CLI_TEST_TIMEOUT_MS,
  );

  it('restaure sans conflit le contenu exact et le mode, y compris pour un fichier binaire', async () => {
    const homeDir = makeTmpDir('c005-clean-home-');
    const workspaceDir = makeTmpDir('c005-clean-work-');
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
    initializeWorkspaceIsolation({ directory: workspaceDir });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);

    const editor = new TextEditorTool();
    editor.setBaseDirectory(workspaceDir);

    try {
      const binaryPath = path.join(workspaceDir, 'icon.bin');
      const textPath = path.join(workspaceDir, 'readme.txt');
      // Octets non valides en UTF-8 pour éprouver l'intégrité binaire
      const originalBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]);
      const originalBinaryHash = sha256(originalBinary);

      fs.writeFileSync(binaryPath, originalBinary);
      if (process.platform !== 'win32') fs.chmodSync(binaryPath, 0o750);
      fs.writeFileSync(textPath, 'ligne 1\n', 'utf8');

      // Snapshot initial
      const created = await handleListCheckpoints(['create', 'propre']);
      const idMatch = created.entry?.content.match(/\(([0-9a-f]{8,})\)/i);
      expect(idMatch?.[1]).toBeDefined();

      // Modifications par l'agent uniquement (aucune retouche externe)
      expect((await editor.strReplace(textPath, 'ligne 1', 'ligne agent')).success).toBe(true);
      getCheckpointManager().checkpointBeforeEdit(binaryPath);
      fs.writeFileSync(binaryPath, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      await handleListCheckpoints(['create', 'apres-agent']);
      expect(sha256(fs.readFileSync(binaryPath))).not.toBe(originalBinaryHash);

      const restored = await handleRestoreCheckpoint([idMatch![1]!]);
      expect(restored.failed).toBeUndefined();
      expect(restored.entry?.content).toContain('Checkpoint Restored');
      expect(restored.entry?.content).toMatch(/Safety checkpoint:\s*Before restore\s*\([0-9a-f]+\)/i);

      const restoredBinary = fs.readFileSync(binaryPath);
      expect(sha256(restoredBinary)).toBe(originalBinaryHash);
      expect(restoredBinary.equals(originalBinary)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(binaryPath).mode & 0o777).toBe(0o750);
      }
      expect(fs.readFileSync(textPath, 'utf8')).toBe('ligne 1\n');
    } finally {
      editor.dispose();
      removeTestDir(workspaceDir);
      removeTestDir(homeDir);
    }
  });

  it('liste et restaure le checkpoint automatique d’une édition', async () => {
    const workspaceDir = makeTmpDir('slash-auto-restore-');
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
    initializeWorkspaceIsolation({ directory: workspaceDir });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    resetCheckpointManager();
    const editor = new TextEditorTool();
    editor.setBaseDirectory(workspaceDir);

    try {
      const file = path.join(workspaceDir, 'note.txt');
      fs.writeFileSync(file, 'original\n');
      const checkpoint = getCheckpointManager().checkpointBeforeEdit(file);
      expect((await editor.strReplace(file, 'original', 'changed')).success).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe('changed\n');
      expect((await handleListCheckpoints([])).entry?.content).toContain(checkpoint.id);

      const restored = await handleRestoreCheckpoint([checkpoint.id]);
      expect(restored.failed).toBeUndefined();
      expect(restored.entry?.content).toContain('Checkpoint Restored');
      expect(restored.entry?.content).toContain('Safety checkpoint:');
      expect(fs.readFileSync(file, 'utf8')).toBe('original\n');
    } finally {
      editor.dispose();
      if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(workspaceDir);
    }
  });

  it('détecte aussi un conflit externe sur les checkpoints d’outils (/undo et /redo) et expose le point de sécurité', async () => {
    const homeDir = makeTmpDir('c005-undo-home-');
    const workspaceDir = makeTmpDir('c005-undo-work-');
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
    initializeWorkspaceIsolation({ directory: workspaceDir });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    resetCheckpointManager();

    const editor = new TextEditorTool();
    editor.setBaseDirectory(workspaceDir);

    try {
      const file = path.join(workspaceDir, 'module.sh');
      fs.writeFileSync(file, '#!/bin/sh\necho v1\n', { mode: 0o644 });
      if (process.platform !== 'win32') fs.chmodSync(file, 0o644);

      // Snapshot outil avant édition par l'agent (comme ToolHandler)
      getCheckpointManager().checkpointBeforeEdit(file);
      expect((await editor.strReplace(file, 'echo v1', 'echo v2')).success).toBe(true);

      // Retouche externe par un tiers (contenu + mode)
      const externalContent = Buffer.from('#!/bin/sh\necho v3-externe\n', 'utf8');
      fs.writeFileSync(file, externalContent);
      if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
      const externalHash = sha256(externalContent);

      const undoConflict = await handleUndo([]);
      // Octets et mode préservés
      expect(sha256(fs.readFileSync(file))).toBe(externalHash);
      if (process.platform !== 'win32') {
        expect(fs.statSync(file).mode & 0o777).toBe(0o755);
      }
      expect(undoConflict.failed).toBe(true);
      expect(undoConflict.entry?.content).toMatch(/conflict|external/i);
      expect(undoConflict.entry?.content).toContain('module.sh');
      expect(undoConflict.entry?.content).toMatch(/Safety checkpoint:\s*\S+/i);

      const manager = getCheckpointManager();
      const safetyId = manager.getSafetyCheckpoints().at(-1)!.id;
      expect(manager.rewindTo(safetyId).success).toBe(true);
      const manual = manager.createCheckpoint('retouche', [file]);
      expect(manager.rewindTo(manual.id, { mode: 'instant' }).success).toBe(true);
      manager.deleteCheckpoint(manual.id);
      const retryUndo = await handleUndo([]);
      expect(sha256(fs.readFileSync(file))).toBe(sha256(externalContent));
      expect(retryUndo.failed).toBe(true);

      // Une fois le fichier remis à l'état laissé par l'agent, /undo réussit, puis une retouche externe bloque /redo
      fs.writeFileSync(file, '#!/bin/sh\necho v2\n');
      if (process.platform !== 'win32') fs.chmodSync(file, 0o644);
      const cleanUndo = await handleUndo([]);
      expect(cleanUndo.failed).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho v1\n');

      const externalBeforeRedo = Buffer.from('#!/bin/sh\necho externe-avant-redo\n', 'utf8');
      fs.writeFileSync(file, externalBeforeRedo);
      const redoConflict = await handleRedo([]);
      expect(redoConflict.failed).toBe(true);
      expect(redoConflict.entry?.content).toMatch(/conflict|external/i);
      expect(redoConflict.entry?.content).toContain('module.sh');
      expect(redoConflict.entry?.content).toMatch(/Safety checkpoint:\s*\S+/i);
      expect(sha256(fs.readFileSync(file))).toBe(sha256(externalBeforeRedo));
    } finally {
      editor.dispose();
      removeTestDir(workspaceDir);
      removeTestDir(homeDir);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'préserve le mode POSIX lorsqu’un tiers ne change que les permissions après l’action de l’agent',
    async () => {
      const homeDir = makeTmpDir('c005-mode-home-');
      const workspaceDir = makeTmpDir('c005-mode-work-');
      vi.stubEnv('HOME', homeDir);
      vi.stubEnv('USERPROFILE', homeDir);
      vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
      initializeWorkspaceIsolation({ directory: workspaceDir });
      ConfirmationService.getInstance().setSessionFlag('fileOperations', true);

      const editor = new TextEditorTool();
      editor.setBaseDirectory(workspaceDir);

      try {
        const scriptPath = path.join(workspaceDir, 'hook.sh');
        fs.writeFileSync(scriptPath, '#!/bin/sh\necho initial\n', { mode: 0o644 });
        fs.chmodSync(scriptPath, 0o644);

        const snap = await handleListCheckpoints(['create', 'avant-chmod']);
        const snapId = snap.entry?.content.match(/\(([0-9a-f]{8,})\)/i)?.[1];
        expect(snapId).toBeDefined();

        expect((await editor.strReplace(scriptPath, 'echo initial', 'echo agent')).success).toBe(true);
        const agentBytes = fs.readFileSync(scriptPath);
        expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o644);

        // Le tiers rend le script exécutable sans modifier un seul octet
        fs.chmodSync(scriptPath, 0o755);

        const restored = await handleRestoreCheckpoint([snapId!]);
        expect(restored.failed).toBe(true);
        expect(restored.entry?.content).toContain('hook.sh');
        expect(restored.entry?.content).toMatch(/permissions modified externally/i);
        expect(restored.entry?.content).toMatch(/Safety checkpoint:\s*Before restore\s*\([0-9a-f]+\)/i);
        expect(fs.readFileSync(scriptPath).equals(agentBytes)).toBe(true);
        expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o755);
      } finally {
        editor.dispose();
        removeTestDir(workspaceDir);
        removeTestDir(homeDir);
      }
    },
  );

  it('préserve le registre et la retouche externe sur /restore et /undo après un str_replace_editor en échec', async () => {
    const homeDir = makeTmpDir('c005-failed-edit-home-');
    const workspaceDir = makeTmpDir('c005-failed-edit-work-');
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
    initializeWorkspaceIsolation({ directory: workspaceDir });
    resetPermissionModeManager();
    getPermissionModeManager().setMode('acceptEdits');
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    resetCheckpointManager();
    resetTextEditorInstance();

    const registry = getFormalToolRegistry();
    const previousEntry = registry.get('str_replace_editor');
    registry.register(new StrReplaceEditorTool(), { override: true });

    const handler = new ToolHandler({
      checkpointManager: getCheckpointManager(),
      hooksManager: { executeHooks: async () => [] } as never,
      marketplace: {} as never,
      repairCoordinator: { isRepairEnabled: () => false } as never,
    });
    handler.setWorkingDirectory(workspaceDir);

    try {
      const deployPath = path.join(workspaceDir, 'deploy.sh');
      const notesPath = path.join(workspaceDir, 'notes.txt');
      fs.writeFileSync(deployPath, '#!/bin/sh\necho version-initiale\n', { mode: 0o644 });
      if (process.platform !== 'win32') fs.chmodSync(deployPath, 0o644);
      fs.writeFileSync(notesPath, 'notes-initiales\n', 'utf8');

      // 1. Snapshot initial de session
      const snap = await handleListCheckpoints(['create', 'avant-modif']);
      const snapId = snap.entry?.content.match(/\(([0-9a-f]{8,})\)/i)?.[1];
      expect(snapId).toBeDefined();

      // 2. Écritures réussies de l'agent via ToolHandler
      const okDeploy = await handler.executeTool({
        id: 'call-ok-deploy',
        type: 'function',
        function: {
          name: 'str_replace_editor',
          arguments: JSON.stringify({
            path: 'deploy.sh',
            old_str: 'echo version-initiale',
            new_str: 'echo version-agent',
          }),
        },
      });
      expect(okDeploy.success).toBe(true);

      const okNotes = await handler.executeTool({
        id: 'call-ok-notes',
        type: 'function',
        function: {
          name: 'str_replace_editor',
          arguments: JSON.stringify({
            path: 'notes.txt',
            old_str: 'notes-initiales',
            new_str: 'notes-agent',
          }),
        },
      });
      expect(okNotes.success).toBe(true);

      // 3. Retouche externe par un tiers (contenu + mode exécutable 0755)
      const externalBytes = Buffer.from('#!/bin/sh\necho retouche-externe-tiers\n', 'utf8');
      fs.writeFileSync(deployPath, externalBytes);
      if (process.platform !== 'win32') fs.chmodSync(deployPath, 0o755);
      const expectedExternalHash = sha256(externalBytes);

      // 4. Appel d'outil en échec sur le même fichier (chaîne absente)
      const failedEdit = await handler.executeTool({
        id: 'call-failed-deploy',
        type: 'function',
        function: {
          name: 'str_replace_editor',
          arguments: JSON.stringify({
            path: 'deploy.sh',
            old_str: 'VERSION_INITIALE="1.0"',
            new_str: 'VERSION_INITIALE="2.0"',
          }),
        },
      });
      expect(failedEdit.success).toBe(false);

      // 5. /restore doit toujours détecter le conflit et préserver les octets et le mode 0755
      const restored = await handleRestoreCheckpoint([snapId!]);
      const actualAfterRestore = fs.readFileSync(deployPath);
      expect(sha256(actualAfterRestore)).toBe(expectedExternalHash);
      expect(actualAfterRestore.equals(externalBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(deployPath).mode & 0o777).toBe(0o755);
      }
      expect(restored.failed).toBe(true);
      expect(restored.entry?.content).toMatch(/Restore rejected:\s*conflict with external changes/i);
      expect(restored.entry?.content).toContain('deploy.sh');
      expect(fs.readFileSync(notesPath, 'utf8')).toBe('notes-initiales\n');

      // 6. En mémoire aussi : après annulation de notes.txt, /undo sur deploy.sh refuse d'écraser la retouche externe
      const undoNotes = await handleUndo([]);
      expect(undoNotes.failed).toBeUndefined();
      const undoDeploy = await handleUndo([]);
      expect(sha256(fs.readFileSync(deployPath))).toBe(expectedExternalHash);
      if (process.platform !== 'win32') {
        expect(fs.statSync(deployPath).mode & 0o777).toBe(0o755);
      }
      expect(undoDeploy.failed).toBe(true);
      expect(undoDeploy.entry?.content).toContain('deploy.sh');
    } finally {
      resetTextEditorInstance();
      registry.unregister('str_replace_editor');
      if (previousEntry) registry.register(previousEntry.tool, { override: true });
      ConfirmationService.getInstance().resetSession();
      resetPermissionModeManager();
      removeTestDir(workspaceDir);
      removeTestDir(homeDir);
    }
  });

  it('conserve les points de sécurité « Before restore » après /checkpoint create et un auto-checkpoint sans effacer le registre', async () => {
    const homeDir = makeTmpDir('c005-safety-keep-home-');
    const workspaceDir = makeTmpDir('c005-safety-keep-work-');
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
    initializeWorkspaceIsolation({ directory: workspaceDir });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);

    const editor = new TextEditorTool();
    editor.setBaseDirectory(workspaceDir);

    try {
      const deployPath = path.join(workspaceDir, 'deploy.sh');
      const notesPath = path.join(workspaceDir, 'notes.txt');
      fs.writeFileSync(deployPath, '#!/bin/sh\necho version-initiale\n', { mode: 0o644 });
      if (process.platform !== 'win32') fs.chmodSync(deployPath, 0o644);
      fs.writeFileSync(notesPath, 'notes-initiales\n', 'utf8');

      const snap = await handleListCheckpoints(['create', 'avant-modif']);
      const snapId = snap.entry?.content.match(/\(([0-9a-f]{8,})\)/i)?.[1];
      expect(snapId).toBeDefined();

      expect((await editor.strReplace(deployPath, 'echo version-initiale', 'echo version-agent')).success).toBe(true);
      expect((await editor.strReplace(notesPath, 'notes-initiales', 'notes-agent')).success).toBe(true);

      const externalBytes = Buffer.from('#!/bin/sh\necho retouche-externe-tiers\n', 'utf8');
      fs.writeFileSync(deployPath, externalBytes);
      if (process.platform !== 'win32') fs.chmodSync(deployPath, 0o755);
      const expectedExternalHash = sha256(externalBytes);

      const restore1 = await handleRestoreCheckpoint([snapId!]);
      expect(restore1.failed).toBe(true);
      const safetyId1 = restore1.entry?.content.match(/Safety checkpoint:\s*Before restore\s*\(([0-9a-f]+)\)/i)?.[1];
      expect(safetyId1).toBeDefined();

      const restore2 = await handleRestoreCheckpoint([snapId!]);
      expect(restore2.failed).toBe(true);
      const safetyId2 = restore2.entry?.content.match(/Safety checkpoint:\s*Before restore\s*\(([0-9a-f]+)\)/i)?.[1];
      expect(safetyId2).toBeDefined();

      // Créer un nouveau checkpoint manuel puis un auto-checkpoint (comme le minuteur de 5 min)
      const suite = await handleListCheckpoints(['create', 'suite']);
      const suiteId = suite.entry?.content.match(/\(([0-9a-f]{8,})\)/i)?.[1];
      expect(suiteId).toBeDefined();

      const autoMgr = createCheckpointManager(workspaceDir, { autoCheckpoint: false });
      try {
        await autoMgr.waitUntilReady();
        await autoMgr.createCheckpoint({ name: 'Auto checkpoint', operation: 'auto', automatic: true });
      } finally {
        autoMgr.dispose();
      }

      // Les points de sécurité « Before restore » doivent toujours être présents et inspectables
      const listed = await handleListCheckpoints([]);
      expect(listed.entry?.content).toContain(safetyId1!);
      expect(listed.entry?.content).toContain(safetyId2!);
      expect(listed.entry?.content).toContain(snapId!);
      expect(listed.entry?.content).toContain(suiteId!);
      expect(listed.entry?.content).toContain('Can Redo: No');

      // Le registre n'ayant pas été purgé par /checkpoint create ni par l'auto-checkpoint,
      // un /restore vers avant-modif protège toujours la retouche externe
      const restoreAfterSuite = await handleRestoreCheckpoint([snapId!]);
      expect(sha256(fs.readFileSync(deployPath))).toBe(expectedExternalHash);
      if (process.platform !== 'win32') {
        expect(fs.statSync(deployPath).mode & 0o777).toBe(0o755);
      }
      expect(restoreAfterSuite.failed).toBe(true);

      // Et le premier point de sécurité reste restaurable (notes.txt y valait encore 'notes-agent\n')
      const restoredSafety = await handleRestoreCheckpoint([safetyId1!]);
      expect(restoredSafety.failed).toBeUndefined();
      expect(sha256(fs.readFileSync(deployPath))).toBe(expectedExternalHash);
      expect(fs.readFileSync(notesPath, 'utf8')).toBe('notes-agent\n');

      const retry = await handleRestoreCheckpoint([snapId!]);
      expect(sha256(fs.readFileSync(deployPath))).toBe(expectedExternalHash);
      if (process.platform !== 'win32') expect(fs.statSync(deployPath).mode & 0o777).toBe(0o755);
      expect(retry.failed).toBe(true);
      expect(retry.entry?.content).toContain('deploy.sh (modified externally');
      expect(fs.readFileSync(notesPath, 'utf8')).toBe('notes-initiales\n');
      expect(restoredSafety.entry?.content).toContain('Files restored: 1');
    } finally {
      editor.dispose();
      removeTestDir(workspaceDir);
      removeTestDir(homeDir);
    }
  });
});
