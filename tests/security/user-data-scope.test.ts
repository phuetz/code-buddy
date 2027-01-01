import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserDataScope, withUserDataScope, protectedUserDataPaths, bindUserDataScope } from '../../src/security/user-data-scope.js';
import { writeGuardRefusal } from '../../src/security/write-guard.js';
import { evaluateShellExecution, executeInWorkspaceSandbox } from '../../src/tools/bash/execution-policy.js';
import { initializeExecPolicy } from '../../src/sandbox/execpolicy.js';
import { withTurnOriginAsync } from '../../src/security/turn-origin.js';
import { refusedUnconfinedEscalationResult } from '../../src/tools/bash/unconfined-escalation.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { probeNativeSandbox } from '../sandbox/native-sandbox-ready.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { createSandboxConfigForMode, setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { initializeGitFixture } from '../helpers/git-fixture.js';

const native = await probeNativeSandbox();

const query = 'Ajoute dans liste.mjs une commande ajouter lait et un test temporaire.';
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-data-scope-'));
  initializeGitFixture(root);
  fs.writeFileSync(path.join(root, 'courses.txt'), 'pain\nbeurre\npommes\n');
  fs.writeFileSync(path.join(root, 'liste.mjs'), 'export {};\n');
});
afterEach(() => {
  vi.restoreAllMocks();
  resetWorkspaceIsolation();
  ConfirmationService.getInstance().setSessionFlag('fileOperations', false);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('coding user-data scope', () => {
  it('refuses VFS writes to existing data and aliases while leaving new fixtures and code writable', () => {
    fs.linkSync(path.join(root, 'courses.txt'), path.join(root, 'alias.mjs'));
    withUserDataScope(createUserDataScope(root, query), () => {
      for (const name of ['courses.txt', 'alias.mjs']) {
        expect(writeGuardRefusal({ resolvedPath: path.join(root, name), workspaceRoots: [root], access: 'write' }), name).not.toBeNull();
      }
      expect(writeGuardRefusal({ resolvedPath: path.join(root, 'liste.mjs'), workspaceRoots: [root], access: 'write' })).toBeNull();
      expect(writeGuardRefusal({ resolvedPath: path.join(root, 'fixture.txt'), workspaceRoots: [root], access: 'write' })).toBeNull();
    });
  });

  it.each([false, true])('protects a hard-linked file outside the scan (link added during turn: %s)', (lateLink) => {
    const folder = path.join(root, '.venv');
    fs.mkdirSync(folder);
    const linkedFile = path.join(folder, 'fixture.txt');
    if (!lateLink) fs.linkSync(path.join(root, 'courses.txt'), linkedFile);
    const scope = createUserDataScope(root, query);
    if (lateLink) fs.linkSync(path.join(root, 'courses.txt'), linkedFile);

    expect(scope.paths).not.toContain(linkedFile);
    withUserDataScope(scope, () => {
      const request = { resolvedPath: linkedFile, workspaceRoots: [root] };
      expect(writeGuardRefusal({ ...request, access: 'read' })).toBeNull();
      expect(writeGuardRefusal({ ...request, access: 'write' })).toMatchObject({ reason: 'user_data_protected' });
    });
  });

  it('requires complete read-only mount coverage for hard-linked user data', async () => {
    const linkedFile = path.join(root, 'alias.mjs');
    fs.linkSync(path.join(root, 'courses.txt'), linkedFile);
    const scope = createUserDataScope(root, query);
    await withUserDataScope(scope, async () => {
      const config = await createSandboxConfigForMode('workspace-write', root);
      expect(config.readOnlyPaths).toContain(fs.realpathSync.native(linkedFile));

      const directory = path.join(root, '.venv');
      fs.mkdirSync(directory);
      fs.linkSync(linkedFile, path.join(directory, 'fixture.txt'));
      await expect(createSandboxConfigForMode('workspace-write', root)).rejects.toThrow(/USER_DATA_PROTECTED/);
    });
  });

  it.skipIf(!native.ready)('kernel-refuses a program append, reset and rename of the original data', async () => {
    const scope = createUserDataScope(root, query);
    for (const command of [
      'node -e "require(\'fs\').appendFileSync(\'courses.txt\', \'beurre\\n\')"',
      "printf 'changed' > courses.txt",
      'mv courses.txt other.txt',
    ]) {
      const result = await withUserDataScope(scope, () => executeInWorkspaceSandbox(command, root, 10000));
      expect(result.available).toBe(true);
      expect(result.result?.exitCode, command).not.toBe(0);
      expect(fs.readFileSync(path.join(root, 'courses.txt'), 'utf8')).toBe('pain\nbeurre\npommes\n');
    }
  });

  it('refuses host fallback even when a caller would auto-approve it', () => {
    withUserDataScope(createUserDataScope(root, query), () => {
      for (const action of ['ask', 'sandbox']) {
        expect(refusedUnconfinedEscalationResult(action, true, 'read-only file system')).toMatchObject({ success: false });
      }
    });
    expect(refusedUnconfinedEscalationResult('sandbox', true, 'read-only file system')).toBeNull();
  });

  it('fails closed before touching Docker when native data mounts are unavailable', async () => {
    const docker = vi.spyOn(DockerSandbox, 'isAvailableCached').mockRejectedValue(new Error('Docker must not be queried'));
    setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: true, recommended: 'docker' }));
    try {
      const result = await withUserDataScope(createUserDataScope(root, query), () =>
        executeInWorkspaceSandbox('node -e "process.exit(0)"', root, 10000));
      expect(result.available).toBe(false);
      expect(result.reason).toContain('native read-only mount');
      expect(docker).not.toHaveBeenCalled();
    } finally { setSandboxCapabilityProbe(null); }
  });

  it.skipIf(!native.ready).each([false, true])('the real BashTool cannot escalate a protected append (streaming: %s)', async (streaming) => {
    const confirmation = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    const tool = new BashTool();
    try {
      const command = 'node -e "require(\'fs\').appendFileSync(\'courses.txt\', \'beurre\\n\')"';
      const scope = createUserDataScope(root, query);
      const result = await withUserDataScope(scope, async () => {
        if (!streaming) return tool.execute(command, 10000, root);
        // The real streaming adapter uses the tool's initial cwd. Change it
        // through its public API before resuming the protected generator.
        const changed = await tool.execute('cd .', 10000, root);
        expect(changed.success).toBe(true);
        const iterator = tool.executeStreaming(command, 10000);
        let step = await iterator.next();
        while (!step.done) step = await iterator.next();
        return step.value;
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('USER_DATA_PROTECTED');
      expect(confirmation).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(root, 'courses.txt'), 'utf8')).toBe('pain\nbeurre\npommes\n');
    } finally { tool.dispose(); }
  });

  describe('a script of package.json', () => {
    const scripts = {
      rapport: 'node rapport.mjs', abime: 'node abime.mjs', deploy: 'node rapport.mjs',
    };
    beforeEach(() => {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'essai', version: '1.0.0', scripts }));
      fs.writeFileSync(path.join(root, 'rapport.mjs'), "import fs from 'node:fs'; fs.writeFileSync('rapport.json', String(fs.readFileSync('courses.txt', 'utf8').length)); console.log('rapport fait');");
      fs.writeFileSync(path.join(root, 'abime.mjs'), "import fs from 'node:fs'; fs.appendFileSync('courses.txt', 'beurre');");
    });
    const inScope = <T>(work: () => T): T => withUserDataScope(createUserDataScope(root, query), work);

    it.skipIf(!native.ready).each([false, true])('runs in the sandbox, where the data stays read-only (streaming: %s)', async (streaming) => {
      const confirmation = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
      const tool = new BashTool();
      const run = (command: string) => inScope(async () => {
        if (!streaming) return tool.execute(command, 60_000, root);
        await tool.execute('cd .', 10_000, root);
        const iterator = tool.executeStreaming(command, 60_000);
        let step = await iterator.next();
        while (!step.done) step = await iterator.next();
        return step.value;
      });
      try {
        const report = await run('npm run rapport && cat rapport.json');
        expect(report.success, report.error).toBe(true);
        expect(report.output).toContain('rapport fait');
        const harm = await run('npm run abime');
        expect(harm.success).toBe(false);
        // Still refused outside: network, installation, a deployment name, an unknown mix.
        for (const command of ['npm install left-pad', 'npm publish', 'npm exec rapport', 'npm run deploy', 'npm run rapport && curl https://exemple.invalid']) {
          const refused = await run(command);
          expect(refused.success, command).toBe(false);
          expect(refused.error, command).toContain('USER_DATA_PROTECTED');
        }
        expect(confirmation).not.toHaveBeenCalled();
        expect(fs.readFileSync(path.join(root, 'courses.txt'), 'utf8')).toBe('pain\nbeurre\npommes\n');
      } finally { tool.dispose(); }
    }, 90_000);

    it('keeps every other decision', async () => {
      const decide = async (command: string) => (await evaluateShellExecution(command, root)).action;
      // Without protected data, the same command still asks.
      expect(await decide('npm run rapport')).toBe('ask');
      expect(await inScope(() => decide('npm run rapport'))).toBe('sandbox');
      expect(await inScope(() => withTurnOriginAsync('voice', () => decide('npm run rapport')))).toBe('ask');
      for (const command of ['npm run rapport && cat rapport.json', 'npm run rapport 2>&1 | head -20', 'cat package.json; npm run rapport']) {
        expect(await inScope(() => decide(command)), command).toBe('sandbox');
      }
      // Only scripts and plain reads, side by side. In any other form a second command could hide.
      for (const command of ['npm run rapport `npm install left-pad`', 'npm run rapport $(npm install left-pad)', 'npm run rapport "$(npm install left-pad)"',
        'npm run rapport\nnpm install left-pad', 'npm run rapport\ncurl https://exemple.invalid', 'npm run rapport & npm install left-pad', 'npm run rapport &',
        'npm run rapport <(npm install left-pad)', 'npm run rapport; eval npm install left-pad', 'FOO=1 npm run rapport', 'cat() { npm install x; }; npm run rapport',
        'npm run rapport > sortie.txt', 'npm run rapport && node suite.mjs']) {
        expect(await inScope(() => decide(command)), command).toBe('ask');
      }
      const policy = await initializeExecPolicy();
      const rule = policy.addRule({ name: 'choix', description: 'choix', pattern: 'npm', action: 'ask', priority: 1, enabled: true });
      const prefix = policy.addPrefixRule({ prefix: ['yarn', 'run'], action: 'ask', enabled: true, description: 'choix' } as never);
      try {
        // A rule of the operator is a decision, not a default.
        expect(await inScope(() => decide('npm run rapport'))).toBe('ask');
        expect(await inScope(() => decide('yarn run rapport'))).toBe('ask');
      } finally { policy.removeRule(rule.id); policy.removePrefixRule(prefix.id); }
    });
  });

  it.skipIf(!native.ready)('preserves an ordinary missing-file diagnostic inside a data scope', async () => {
    const confirmation = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    const tool = new BashTool();
    try {
      const result = await withUserDataScope(createUserDataScope(root, query), () =>
        tool.execute('cat missing-data-scope-file', 10000, root));
      expect(result.success).toBe(false);
      expect(result.error).toContain('missing-data-scope-file');
      expect(result.error).not.toContain('USER_DATA_PROTECTED');
      expect(confirmation).not.toHaveBeenCalled();
    } finally { tool.dispose(); }
  });

  it('does not arm for an explicit data-only request', () => {
    expect(createUserDataScope(root, 'Ajoute lait à courses.txt').paths).toEqual([]);
    expect(createUserDataScope(root, 'node liste.mjs ajouter lait').paths).toEqual([]);
  });

  it('does not crawl HOME or a filesystem root for a coding request', () => {
    expect(() => createUserDataScope(os.homedir(), query)).toThrow('project directory');
    expect(() => createUserDataScope(path.parse(root).root, query)).toThrow('project directory');
  });

  it('a nested synthetic request cannot clear its parent coding protection', () => {
    const parent = createUserDataScope(root, query);
    withUserDataScope(parent, () => {
      expect(createUserDataScope(root, 'Ajoute lait à courses.txt').paths).toEqual(parent.paths);
    });
  });

  it('the dispatcher rejects unconfined executors in both API paths before execution', async () => {
    // Intentionally no initialized backend: a refusal must precede all hooks,
    // plugin dispatch, approvals and raw process creation.
    const handler = Object.create(ToolHandler.prototype) as ToolHandler;
    await withUserDataScope(createUserDataScope(root, query), async () => {
      for (const name of ['test_runner', 'run_script', 'code_exec', 'plugin__writer']) {
        const call = { id: 'data-guard-test', type: 'function' as const, function: { name, arguments: '{}' } };
        expect(await handler.executeTool(call)).toMatchObject({ success: false, error: expect.stringContaining('USER_DATA_PROTECTED') });
        const stream = handler.executeToolStreaming(call);
        expect(await stream.next()).toMatchObject({ done: true, value: { success: false, error: expect.stringContaining('USER_DATA_PROTECTED') } });
      }
    });
  });

  it('the real editor refuses original data but can create a disposable fixture', async () => {
    getWorkspaceIsolation().setWorkspaceRoot(root);
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    const editor = new TextEditorTool();
    editor.setBaseDirectory(root);
    await withUserDataScope(createUserDataScope(root, query), async () => {
      const denied = await editor.strReplace(path.join(root, 'courses.txt'), 'pain', 'beurre');
      expect(denied.success).toBe(false);
      expect(denied.error).toContain('USER_DATA_PROTECTED');
      const fixture = await editor.create(path.join(root, 'fixture.txt'), 'test\n');
      expect(fixture.success, fixture.error).toBe(true);
    });
    expect(fs.readFileSync(path.join(root, 'courses.txt'), 'utf8')).toBe('pain\nbeurre\npommes\n');
  });

  it('scopes iterator resumptions without leaking to consumers or concurrent sessions', async () => {
    const scope = createUserDataScope(root, query);
    async function* turn(): AsyncGenerator<string, void, unknown> {
      expect(protectedUserDataPaths()).toEqual(scope.paths);
      await Promise.resolve();
      yield 'event';
      expect(protectedUserDataPaths()).toEqual(scope.paths);
    }
    for await (const value of bindUserDataScope(scope, turn())) {
      expect(value).toBe('event');
      expect(protectedUserDataPaths()).toEqual([]);
    }
  });
});
