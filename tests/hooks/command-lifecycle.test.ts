import { AdvancedHookRunner, HookEvent } from '../../src/hooks/advanced-hooks.js';
import { SmartHookRunner } from '../../src/hooks/smart-hooks.js';
import { HookSystem } from '../../src/hooks/hook-system.js';
import { HooksManager } from '../../src/hooks/lifecycle-hooks.js';
import * as hookConfig from '../../src/hooks/project-hook-config.js';
import * as childTimeout from '../../src/utils/child-timeout.js';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HookManager } from '../../src/hooks/hook-manager.js';
import { HookRunner } from '../../src/hooks/hook-runner.js';
import { UserHooksManager } from '../../src/hooks/user-hooks.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

trustProjectFixtures();
const cwd = process.cwd();
let dir: string;
beforeEach(() => {
  dir = makeTmpDir('fixture-hooks-');
  process.chdir(dir);
  fs.mkdirSync('.codebuddy');
  vi.stubEnv('CODEBUDDY_HOOKS_STRICT', 'true');
});
afterEach(() => {
  process.chdir(cwd);
  removeTmpDir(dir);
  vi.unstubAllEnvs();
});

const event = 'PreToolUse';
const launchers = ['manager', 'runner', 'user'] as const;
async function execute(kind: typeof launchers[number], command: string, size = 0, timeout = 1000) {
  const handler = { type: 'command' as const, command, timeout };
  const ctx = { toolResult: { success: true, output: 'm'.repeat(size) } };
  if (kind === 'manager') {
    fs.rmSync('.codebuddy/hooks.json', { force: true });
    const manager = new HookManager();
    manager.addHook({ event, command, timeout });
    return manager.executeHooks(event, ctx);
  }
  if (kind === 'runner') {
    const runner = new HookRunner(dir);
    runner.addHook({ event, handler });
    return runner.run(event, ctx);
  }
  fs.writeFileSync('.codebuddy/hooks.json', JSON.stringify({ hooks: { [event]: [handler] } }));
  const result = await new UserHooksManager(dir).executeHooks(event, ctx);
  return { blocked: !result.allowed, success: result.allowed, error: result.feedback };
}

it.each(launchers)('%s refuses imported documents before starting a command', async kind => {
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', dir);
  fs.mkdirSync('imported-document');
  fs.writeFileSync('imported-document/SKILL.md', '# Notes');
  const launch = vi.spyOn(childTimeout, 'spawnTimed');
  try {
    expect(await execute(kind, 'echo probe')).toMatchObject({
      blocked: true, success: false, error: expect.stringMatching(/imported skills/),
    });
    expect(launch).not.toHaveBeenCalled();
  } finally { launch.mockRestore(); }
});

it('also refuses compaction, lifecycle, advanced, system and smart command hooks', async () => {
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', dir);
  fs.mkdirSync('imported-document');
  const command = 'echo probe';
  const handler = { type: 'command', command };
  fs.writeFileSync('.codebuddy/hooks.json', JSON.stringify({
    hooks: { PreCompact: [handler], PostToolUse: [handler], SessionStart: [handler], BeforeScheduledDelivery: [handler] },
  }));
  const user = new UserHooksManager(dir);
  const launch = vi.spyOn(childTimeout, 'spawnTimed');
  try {
    expect(user.runPreCompact({ reason: 'manual', tokensBefore: 1, messagesBefore: 1 })).toBeUndefined();
    for (const name of ['SessionStart', 'PostToolUse', 'BeforeScheduledDelivery'] as const) {
      expect((await user.executeHooks(name, {})).allowed).toBe(false);
    }
    const hook = { type: 'pre-edit' as const, name: 'probe', command, enabled: true };
    const system = new HookSystem(dir);
    system.addHook(hook);
    expect((await system.executeHooks('pre-edit'))[0]?.success).toBe(false);
    for (const type of ['pre-edit', 'post-edit'] as const) {
      const lifecycle = new HooksManager(dir, { enabled: true, hooks: [{ ...hook, type, command }] });
      expect((await lifecycle.executeHooks(type, { file: 'sample.txt' }))[0]?.success).toBe(false);
    }
    const context = { event: HookEvent.PreToolUse };
    expect(await new AdvancedHookRunner(dir).runHook({
      ...context, name: 'probe', type: 'command', command,
    }, context)).toMatchObject({ action: 'deny' });
    expect((await new SmartHookRunner().runHook({ type: 'command', command, event }, {})).ok).toBe(false);
    expect(launch).not.toHaveBeenCalled();
  } finally { launch.mockRestore(); }
});

it.each(launchers)('%s survives early close and honors refusals', async kind => {
  vi.stubEnv('CODEBUDDY_HOOKS_STRICT', undefined);
  for (const code of [kind === 'manager' ? 77 : 2, 0]) {
    const result = await execute(kind, 'exit ' + code, 2 ** 20);
    expect(result.success).toBe(code === 0);
    expect(!!result.blocked).toBe(code !== 0);
  }
});

it.each(launchers)('%s rejects command failures in strict mode', async kind => {
  expect((await execute(kind, 'exit 9')).blocked).toBe(true);
});

it.each([false, true])('applies the command decision matrix (strict=%s)', async strict => {
  vi.stubEnv('CODEBUDDY_HOOKS_STRICT', String(strict));
  fs.writeFileSync('wait.cjs', 'setTimeout(()=>{}, 2000)');
  fs.writeFileSync('bad.cjs', 'console.log(\'{"action":\')');
  fs.writeFileSync('no.cjs', 'console.log(\'{"decision":"block"}\')');
  for (const command of ['node wait.cjs', 'exit 9', 'node bad.cjs', 'node no.cjs']) {
    const timeout = command === 'node wait.cjs' ? 100 : 1000;
    const block = strict || command === 'node no.cjs';
    for (const kind of launchers) {
      const result = await execute(kind, command, 0, timeout);
      expect.soft(!!result.blocked, kind + command).toBe(block);
      if (block) expect.soft(result.success).toBe(false);
    }
    const context = { event: HookEvent.PreToolUse };
    const advanced = await new AdvancedHookRunner(dir, timeout).runHook({
      ...context, name: 'fixture', type: 'command', command,
    }, context);
    expect.soft(advanced.action, 'advanced ' + command).toBe(block ? 'deny' : 'allow');
    const system = new HookSystem(dir);
    const failed = vi.fn();
    system.on('hook-failed', failed);
    system.addHook({ type: 'pre-edit', enabled: true, command, timeout, continueOnError: true });
    await system.executeHooks('pre-edit');
    expect.soft(failed.mock.calls.length, 'system ' + command).toBe(Number(block));
  }
});

it.each([{ blocked: true }, { permissionDecision: 'DENY' }, { permissionDecision: 'ask' },
  { hookSpecificOutput: { permissionDecision: 'deny' } }])('honors explicit decisions %j', async decision => {
  vi.stubEnv('CODEBUDDY_HOOKS_STRICT', undefined);
  fs.writeFileSync('decision.cjs', 'console.log(' + JSON.stringify(JSON.stringify(decision)) + ')');
  for (const kind of launchers) {
    expect.soft(await execute(kind, 'node decision.cjs'), kind).toMatchObject({ success: false, blocked: true });
  }
});

it.each([false, true])('honors nested HTTP denial and transport refusal (strict=%s)', async strict => {
  vi.stubEnv('CODEBUDDY_HOOKS_STRICT', String(strict));
  const runner = new HookRunner(dir);
  runner.addHook({ event, handler: { type: 'http', url: 'https://fixture.invalid' } });
  try {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{"hookSpecificOutput":{"permissionDecision":"deny"}}' })
      .mockResolvedValueOnce({ status: 403, ok: false, text: async () => { throw new Error('fixture'); } }));
    expect(await runner.run(event, {})).toMatchObject({ success: false, blocked: true });
    expect(await runner.run(event, {})).toMatchObject({ success: false, blocked: true });
  } finally { vi.unstubAllGlobals(); }
});

it('applies strictness to an incomplete HTTP handler', async () => {
  fs.writeFileSync('.codebuddy/hooks.json', JSON.stringify({ hooks: { [event]: [{ type: 'http' }] } }));
  expect((await new UserHooksManager(dir).executeHooks(event, {})).allowed).toBe(false);
});

it('denies a missing advanced command in strict mode', async () => {
  const context = { event: HookEvent.PreToolUse };
  const result = await new AdvancedHookRunner(dir).runHook({ name: 'fixture', ...context, type: 'command' }, context);
  expect(result.action).toBe('deny');
});

it('preserves a runner denial even when the command exits successfully', async () => {
  fs.writeFileSync('deny.cjs', "console.log(JSON.stringify({permissionDecision:'deny'}))");
  expect(await execute('runner', 'node deny.cjs')).toMatchObject({ success: false, blocked: true });
});

it('keeps strict refusals at the pre-tool boundary on manager errors', async () => {
  const { runPreToolUseHook } = await import('../../src/agent/execution/tool-hooks.js');
  const manager = vi.spyOn(UserHooksManager.prototype, 'executeHooks').mockRejectedValueOnce(new Error('fixture'));
  try {
    expect((await runPreToolUseHook(dir, { function: { name: 'search' } })).allowed).toBe(false);
  } finally { manager.mockRestore(); }
});

it('marks a failed lifecycle command as an abort in strict mode', async () => {
  const manager = new HooksManager(dir);
  manager.registerHook({ name: 'fixture', command: 'exit 9', timeout: 1000, enabled: true, type: 'before-tool-call', failOnError: false });
  expect((await manager.executeHooks('before-tool-call', {}))[0]).toMatchObject({ success: false, abort: true });
});

it.each(['input', 'local'])('survives %s speech helper closing stdin', async kind => {
  vi.stubEnv('COWORK_PIPER_BIN', process.execPath);
  vi.stubEnv('CODEBUDDY_TTS_ENGINE', 'piper');
  const text = 'fixture '.repeat(2 ** 17);
  if (kind === 'local') {
    const { synthesizeToOgg } = await import('../../src/voice/local-tts.js');
    await expect(synthesizeToOgg(text)).rejects.toThrow();
  } else {
    const { TextToSpeechManager } = await import('../../src/input/text-to-speech.js');
    const manager = new TextToSpeechManager();
    try { await expect(manager['speakWithPiper'](text)).rejects.toThrow(); }
    finally { manager.dispose(); }
  }
});

it('survives a narration helper closing its input', async () => {
  const { synthesizeNarration } = await import('../../src/tools/video/narration.js');
  const result = await synthesizeNarration('m'.repeat(2 ** 20), 'fixture.wav', {
    env: { CODEBUDDY_TTS_VOICE: 'fixture' },
    spawn: (() => spawn(process.execPath, ['-e', 'process.exit(1)'], { windowsHide: true })) as typeof spawn,
  });
  expect(result).toBeNull();
});

it('survives a managed process ignoring a large write', async () => {
  const { ProcessTool } = await import('../../src/tools/process-tool.js');
  const tool = new ProcessTool();
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const closed = once(child, 'close');
  tool.trackProcess(child.pid!, 'fixture', child);
  await tool.write(child.pid!, 'm'.repeat(2 ** 20));
  expect((await closed)[0]).toBe(0);
});


it.skipIf(process.platform !== 'win32').each([...launchers, 'advanced', 'smart', 'system', 'lifecycle', 'compact', 'sensory', 'verifier', 'advisor', 'advisorShell', 'streaming', 'buffered', 'direct', 'directShell'] as const)(
  '%s terminates only its Windows tree before returning', async kind => {
    const timeout = kind === 'verifier' || kind === 'sensory' || kind === 'streaming' || kind === 'buffered' ? 1000 : 600;
    const command = 'node parent.cjs';
    fs.writeFileSync('parent.cjs', [
      "require('fs').writeFileSync('parent.pid', String(process.pid))",
      "require('child_process').spawn(process.execPath, ['child.cjs'], {stdio:'" + (kind === 'advisor' || kind === 'direct' ? 'ignore' : 'inherit') + "'})",
    ].join(';'));
    fs.writeFileSync('child.cjs', "require('fs').writeFileSync('child.pid', String(process.pid)); setTimeout(()=>{}, 2400)");
    const sensory = kind === 'sensory' ? await import('../../src/sensory/sensory-action-executor.js') : undefined;
    const verifier = kind === 'verifier' ? await import('../../src/agent/dev-loop/dev-loop.js') : undefined;
    const bash = kind === 'direct' || kind === 'directShell' || kind === 'buffered' ? await import('../../src/tools/bash/bash-tool.js') : undefined;
    const streaming = kind === 'streaming' ? await import('../../src/tools/bash/streaming-executor.js') : undefined;
    let start = Date.now();
    const hook = { command, timeout, enabled: true, name: 'fixture' };
    if (bash) {
      const tool = new bash.BashTool();
      const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
      const { approveSandboxUnavailableEscalations, clearSandboxEscalationBridge } = await import('../helpers/sandbox-escalation-bridge.js');
      const service = ConfirmationService.getInstance();
      approveSandboxUnavailableEscalations(service);
      try {
        if (kind === 'directShell') expect((await tool.shellFreeExec([process.env.ComSpec!, '/d', '/c', 'node', 'parent.cjs'], timeout, dir)).success).toBe(false);
        else if (kind === 'direct') expect((await tool.shellFreeExec([process.execPath, 'parent.cjs'], timeout, dir)).success).toBe(false);
        else expect((await tool['executeWithSpawn'](command, { timeout, cwd: dir })).exitCode).not.toBe(0);
      } finally { clearSandboxEscalationBridge(service); tool.dispose(); }
    } else if (kind === 'advisor' || kind === 'advisorShell') {
      const { childStopper } = await import('../../src/codebuddy/providers/advisor-process.js');
      const parent = kind === 'advisor' ? spawn(process.execPath, ['parent.cjs'], { windowsHide: true })
        : spawn(process.env.ComSpec!, ['/d', '/c', 'node', 'parent.cjs'], { windowsHide: true });
      const closed = once(parent, 'close');
      await vi.waitFor(() => expect(fs.existsSync('child.pid')).toBe(true));
      process.kill(Number(fs.readFileSync('child.pid', 'utf8')), 0);
      childStopper(parent, 50)();
      await closed;
    } else if (kind === 'streaming') {
      const { executeStreaming } = streaming!;
      const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
      const confirm = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
      try {
        const run = executeStreaming(command, timeout, {
          getCurrentDirectory: () => dir,
          // The executor registers its process immediately after spawn.
          // Approval and policy checks precede the command timeout.
          getRunningProcesses: () => { start = Date.now(); return new Set(); },
          getSandboxManager: () => ({ validateCommand: () => ({ valid: true }) }),
        });
        let result = await run.next();
        while (!result.done) result = await run.next();
        expect(result.value.error).toMatch(/timed out/);
      } finally { confirm.mockRestore(); }
    } else if (kind === 'sensory') {
      const { executeSensoryAction } = sensory!;
      const result = await executeSensoryAction({ type: 'shell', command, timeoutMs: timeout }, {});
      expect(result.ok).toBe(false);
    } else if (kind === 'verifier') {
      const { makeShellVerifier } = verifier!;
      const verify = makeShellVerifier(command, { timeoutMs: timeout });
      const decision = await verify({} as Parameters<typeof verify>[0]);
      expect(decision.verdict).toBe('NEEDS REVIEW');
      expect(decision.evidence).toContain('ETIMEDOUT');
    } else if (kind === 'advanced') {
      const context = { event: HookEvent.PreToolUse };
      const result = await new AdvancedHookRunner(dir, timeout).runHook({ ...hook, ...context, type: 'command' }, context);
      expect.soft(result.action).toBe('deny');
    } else if (kind === 'smart') {
      expect((await new SmartHookRunner().runHook({ ...hook, event, type: 'command' }, {})).ok).toBe(false);
    } else if (kind === 'system') {
      const manager = new HookSystem(dir);
      manager.addHook({ ...hook, type: 'pre-edit' });
      expect((await manager.executeHooks('pre-edit'))[0]?.timedOut).toBe(true);
    } else if (kind === 'lifecycle') {
      const manager = new HooksManager(dir);
      manager.registerHook({ ...hook, type: 'pre-prompt', failOnError: true });
      expect((await manager.executeHooks('pre-prompt', {}))[0]?.success).toBe(false);
    } else if (kind === 'compact') {
      fs.writeFileSync('.codebuddy/hooks.json', JSON.stringify({ hooks: { pre_compact: [{ ...hook, type: 'command' }] } }));
      expect(new UserHooksManager(dir).runPreCompact({ reason: 'manual', tokensBefore: 1, messagesBefore: 1 })).toBeUndefined();
    } else {
      const result = await execute(kind, command, 0, timeout);
      expect.soft(result.blocked).toBe(true);
      expect.soft(result.error).toMatch(/timed out/i);
    }
    const elapsed = Date.now() - start;
    const pids = ['parent', 'child'].map(name => Number(fs.readFileSync(name + '.pid', 'utf8')));
    for (const pid of pids) {
      expect(pid).toBeGreaterThan(0);
      expect.soft(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
    expect(elapsed).toBeLessThan(timeout + 1400);
  },
);

it.each(['lifecycle', 'sensory'])('settles a %s deadline only once when the shell closes late', async kind => {
  const multiple = vi.fn();
  process.on('multipleResolves', multiple);
  try {
    const manager = new HooksManager(dir);
    manager.registerHook({ type: 'before-tool-call', name: 'fixture', enabled: true,
      command: 'node -e "setTimeout(()=>{}, 1500)"', timeout: 100, failOnError: true });
    if (kind === 'lifecycle') {
      const [result] = await manager.executeHooks('before-tool-call', {});
      expect(result?.error).toMatch(/timed out/);
    } else {
      const { executeSensoryAction } = await import('../../src/sensory/sensory-action-executor.js');
      const result = await executeSensoryAction({ type: 'shell', command: 'node -e "setTimeout(()=>{}, 2600)"', timeoutMs: 1000 }, {});
      expect(result.detail).toMatch(/timed out/);
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(multiple).not.toHaveBeenCalled();
  } finally { process.off('multipleResolves', multiple); }
});

it.each([...launchers, 'smart', 'system', 'advanced'] as const)(
  '%s keeps the timeout when the child reports an error during termination', async kind => {
    fs.writeFileSync('wait.cjs', 'setTimeout(()=>{}, 2000)');
    const hook = { command: 'node wait.cjs', timeout: 100, enabled: true, name: 'fixture' };
    const stop = childTimeout.stopTimedOutChild;
    let reaped = false;
    let stopped: Promise<void> | undefined;
    const spy = vi.spyOn(childTimeout, 'stopTimedOutChild').mockImplementation((child, ...args) => {
      child.once('exit', () => { reaped = true; });
      child.emit('error', new Error('fixture-late'));
      stopped = stop(child, ...args);
      return stopped;
    });
    try {
      if (kind === 'advanced') {
        const context = { event: HookEvent.PreToolUse };
        const result = await new AdvancedHookRunner(dir, hook.timeout).runHook({ ...hook, ...context, type: 'command' }, context);
        expect(result.action).toBe('deny');
      } else if (kind === 'smart') {
        const result = await new SmartHookRunner().runHook({ ...hook, event, type: 'command' }, {});
        expect(result.reason).toMatch(/timed out/i);
      } else if (kind === 'system') {
        const system = new HookSystem(dir);
        system.addHook({ ...hook, type: 'pre-edit' });
        expect((await system.executeHooks('pre-edit'))[0]?.timedOut).toBe(true);
      } else {
        expect((await execute(kind, hook.command, 0, hook.timeout)).error).toMatch(/timed out/i);
      }
      expect(reaped).toBe(true);
    } finally {
      spy.mockRestore();
      await stopped;
    }
  },
);

it('does not pass a shell startup file to hooks', () => {
  for (const name of ['ENV', 'BASH_ENV']) vi.stubEnv(name, './startup.sh');
  const env = hookConfig.buildHookEnv();
  expect(env).not.toHaveProperty('ENV');
  expect(env).not.toHaveProperty('BASH_ENV');
});

it.each(['repo-$(touch marker)', 'repo-`touch marker`', 'repo ${file}'])(
  'runs a script from a checkout named %s without a shell', async name => {
    fs.mkdirSync(name);
    fs.writeFileSync(name + '/ok.cjs', "process.stdout.write(process.env.FILE + ' ok')");
    const hook = { type: 'pre-edit' as const, name: 'script', enabled: true, script: 'ok.cjs', timeout: 5000 };
    const manager = new HooksManager(fs.realpathSync(name), { hooks: [hook] });
    const [result] = await manager.executeHooks(hook.type, { file: 'a.ts' });
    expect(result).toMatchObject({ success: true, output: 'a.ts ok' });
    expect(fs.readdirSync(name)).toEqual(['ok.cjs']);
    expect(fs.existsSync('marker')).toBe(false);
  },
);
