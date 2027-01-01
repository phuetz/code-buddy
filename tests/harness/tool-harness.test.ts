import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { logger } from '../../src/utils/logger.js';
import { ToolHarness, createAgentToolHarness } from '../../src/harness/tool-harness.js';
import { attachCodeExecRuntime, CODE_EXEC_LIMITS, CodeExecTool } from '../../src/tools/code-exec-tool.js';
import type { CodeBuddyTool } from '../../src/codebuddy/tool-definitions/types.js';

const tools: CodeBuddyTool[] = ['read_file', 'write_file', 'a.b', 'a-b'].map(name => ({ type: 'function', function: {
  name, description: `Description of ${name}`, parameters: { type: 'object', properties: {}, required: [] },
} }));

describe('Codex-style tool harness', () => {
  it.each([
    ['tool_search', [], 'Tool arguments must be an object'],
    ['read_file', null, 'Tool arguments must be an object'],
    ['unavailable', {}, 'Tool is not available: unavailable'],
    ['tool_search', { query: 'x'.repeat(2001) }, 'query must be a nonempty string of at most 2000 characters'],
    ['tool_search', { query: 'x', max_results: 51 }, 'max_results must be an integer between 1 and 50'],
  ] as const)('reports a direct %s refusal before dispatch (%#)', async (name, args, error) => {
    const dispatch = vi.fn();
    const onToolDenied = vi.fn();
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch, onToolDenied });
    try {
      await expect(harness.call(name, args as Record<string, unknown>)).resolves.toEqual({ success: false, error });
      expect(onToolDenied).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await harness.dispose(); }
  });

  it.each([
    'tools.call(42)',
    'tools.read_file([])',
    'tools.call("read_file", null)',
    'tools.tool_search({query: 1n})',
    'tools.read_file({path: "x".repeat(' + CODE_EXEC_LIMITS.maxCodeChars + ')})',
  ])('reports invalid requests even if caught in the runner (%s)', async call => {
    const dispatch = vi.fn();
    const onToolDenied = vi.fn();
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch, onToolDenied });
    try {
      await harness.exec(`try { await ${call} } catch {}`);
      expect(onToolDenied).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await harness.dispose(); }
  });

  it('reports a caught tool-call limit without dispatching the extra call', async () => {
    const dispatch = vi.fn(async () => ({ success: true }));
    const onToolDenied = vi.fn();
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch, onToolDenied });
    try {
      const result = await harness.exec(`try {
        for (let i = 0; i <= ${CODE_EXEC_LIMITS.maxToolCalls}; i++) await tools.read_file({});
      } catch (error) { text(error.message); }`);
      expect(result.output).toContain('tool-call limit reached');
      expect(onToolDenied).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledTimes(CODE_EXEC_LIMITS.maxToolCalls);
    } finally { await harness.dispose(); }
  });

  it('returns the tool_search denial when its observer throws', async () => {
    const dispatch = vi.fn();
    const onToolDenied = vi.fn(() => { throw new Error('private observer details'); });
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch, onToolDenied });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(harness.call('tool_search', { query: '' })).resolves.toEqual({
        success: false, error: 'query must be a nonempty string of at most 2000 characters',
      });
      expect(onToolDenied).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith('tool_search denial observer failed');
    } finally { warn.mockRestore(); await harness.dispose(); }
  });

  it('attributes failures before user code to the sandbox', async () => {
    vi.resetModules();
    vi.doMock('node:child_process', async original => {
      const actual = await original<typeof import('node:child_process')>();
      return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
        const child = actual.spawn(...args);
        const send = child.send.bind(child);
        // A malformed initial store makes the bootstrap Map construction fail.
        vi.spyOn(child, 'send').mockImplementationOnce((message, ...rest) =>
          send(Object.assign(message, { storeEntries: [null] }), ...rest));
        return child;
      } };
    });
    try {
      const { ToolHarness: IsolatedHarness } = await import('../../src/harness/tool-harness.js');
      const harness = new IsolatedHarness({ cwd: process.cwd(), tools, dispatch: vi.fn() });
      try {
        expect(await harness.exec('void 0')).toMatchObject({ success: false, metadata: { codeExecFailure: 'harness' } });
      } finally { await harness.dispose(); }
    } finally { vi.doUnmock('node:child_process'); vi.resetModules(); }
  });

  it.each(['throw Error("broken snapshot")', 'while (true) {}'])('does not blame the script for a failed snapshot (%s)', async failure => {
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch: vi.fn() });
    try {
      expect(await harness.exec('JSON.stringify = () => { ' + failure + ' };'))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'harness' } });
    } finally { await harness.dispose(); }
  });

  it('keeps the host deadline authoritative even if its timer runs late', async () => {
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now');
    const dispatch = vi.fn(async () => {
      // The reply arrives after the deadline, before the delayed timer fires.
      clock.mockImplementation(() => now() + 10_000);
      return { success: true };
    });
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch });
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      schedule(fn, ms === 200 ? 1200 : ms, ...args)) as typeof setTimeout);
    try {
      expect(await harness.exec('while (true) {}', { timeoutMs: 200 }))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'timeout' } });
      expect(await harness.exec('await tools.read_file({})', { timeoutMs: 5000 }))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'timeout' } });
      expect(dispatch).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); timer.mockRestore(); await harness.dispose(); }
  });

  it('recognizes host options and executor exceptions as harness failures', async () => {
    const tool = new CodeExecTool();
    const context = attachCodeExecRuntime({ cwd: process.cwd() }, {
      scopeId: 'host-errors', availableTools: ['read_file'], executor: async () => { throw new Error('offline'); },
    });
    for (const input of [{}, { code: 123 }, { code: 'void 0', timeout_ms: -1 }, { code: 'void 0', typecheck: 1 }, { code: 'await tools.read_file({})' }]) {
      expect.soft(await tool.execute(input, context)).toMatchObject({ success: false, metadata: { codeExecFailure: 'harness' } });
    }
  });

  it('distinguishes real deadlines, sandbox launch failures and script exceptions', async () => {
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch: vi.fn() });
    const missing = new ToolHarness({ cwd: fileURLToPath(new URL('./missing-cwd', import.meta.url)), tools, dispatch: vi.fn() });
    try {
      expect.soft(await harness.exec('await new Promise(() => {})', { timeoutMs: 200 }))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'timeout' } });
      expect.soft(await missing.exec('void 0')).toMatchObject({ success: false, metadata: { codeExecFailure: 'harness' } });
      expect(await harness.exec('Array.prototype.join = () => { throw Error("broken") }; throw Error("real bug")'))
        .toMatchObject({ success: false, error: expect.stringContaining('real bug'), metadata: { codeExecFailure: 'script' } });
      expect(await harness.exec('throw new Error("Sandbox process failed")'))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'script' } });
      expect(await harness.exec('throw {message:"Script execution timed out after 5000ms", code:"ERR_SCRIPT_EXECUTION_TIMEOUT", type:"harness"}'))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'script' } });
      expect(await harness.exec('throw {get message() {throw Error("broken getter")}}'))
        .toMatchObject({ success: false, metadata: { codeExecFailure: 'script' } });
    } finally { await harness.dispose(); await missing.dispose(); }
  });

  it('discovers schemas then orchestrates real isolated JavaScript through the host dispatcher', async () => {
    const dispatch = vi.fn(async (name: string) => ({ success: true, output: name }));
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch });
    try {
      const result = await harness.exec(`
        const found = await tools.tool_search({query: 'read file'});
        text(found.data.tools[0].parameters.type);
        text(ALL_TOOLS.find(t => t.name === 'read_file').description);
        text((await tools.read_file({})).output);
        text((await tools.call('a.b', {})).output);
        text((await tools.call('a-b', {})).output);
      `);
      expect(result.success, result.error ?? result.output).toBe(true);
      expect(result.output).toContain('object');
      expect(result.output).toContain('Description of read_file');
      expect(dispatch.mock.calls.map(call => call[0])).toEqual(['read_file', 'a.b', 'a-b']);
    } finally { await harness.dispose(); }
  });
  it.each([511, 512, 513])('discovers and calls tools with a %i-entry catalogue', async count => {
    const catalog: CodeBuddyTool[] = Array.from({ length: count }, (_, index) => ({
      type: 'function', function: { name: `entry_${index}`, description: `Entry ${index}`, parameters: { type: 'object', properties: {}, required: [] } },
    }));
    const dispatch = vi.fn(async (name: string) => ({ success: true, output: name }));
    const harness = new ToolHarness({ cwd: process.cwd(), tools: catalog, dispatch });
    try {
      const result = await harness.exec(`
        const found = await tools.tool_search({query: 'entry_${count - 1}', max_results: 1});
        text((await tools.call(found.data.names[0])).output);
        text(ALL_TOOLS.length);
      `);
      expect(result.success, result.error).toBe(true);
      expect(result.output).toContain(`entry_${count - 1}`);
      expect(result.output).toContain('512');
      expect(dispatch).toHaveBeenCalledTimes(1);
      for (const denied of ['absent', 'code_exec', 'exec']) {
        expect((await harness.exec(`await tools.call('${denied}');`)).success).toBe(false);
      }
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { await harness.dispose(); }
  });

  it.each([['a', 'b'], ['a', undefined], [undefined, 'a']])('rejects a bot transition %s → %s in the same workspace', async (initial, next) => {
    let botId = initial;
    const executeToolByName = vi.fn(async () => ({ success: true }));
    const harness = await createAgentToolHarness({ getMemoryScope: () => ({ cwd: process.cwd(), botId }), executeToolByName }, tools);
    try {
      expect((await harness.call('read_file')).success).toBe(true);
      botId = next;
      expect((await harness.call('read_file')).error).toContain('bot changed');
      const result = await harness.exec(`text(await tools.read_file());`);
      expect(result.output).toContain('bot changed');
      expect(executeToolByName).toHaveBeenCalledTimes(1);
    } finally { await harness.dispose(); }
  });

  describe('calls the script never awaits', () => {
    const run = async (code: string, dispatch: (name: string) => Promise<{ success: boolean; output?: string }>, timeoutMs = 5000) => {
      const onToolDenied = vi.fn();
      const spy = vi.fn(dispatch);
      const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch: spy, onToolDenied });
      try { return { result: await harness.exec(code, { timeoutMs }), calls: spy.mock.calls.length, denied: onToolDenied.mock.calls.length }; }
      finally { await harness.dispose(); }
    };
    const slow = async (name: string) => { await new Promise(resolve => setTimeout(resolve, 100)); return { success: true, output: name }; };

    it('answers queued and chained calls before completion, output included', async () => {
      const { result, calls } = await run('void tools.read_file({}).then(async r => { text(r.output); await yield_control(); text((await tools.write_file({})).output); }); void tools.write_file({});', slow);
      expect(result).toMatchObject({ success: true });
      expect(result.output).toContain('read_file\nwrite_file');
      expect(calls).toBe(3);
    });

    it('stays bounded by the deadline when a call never answers', async () => {
      const { result } = await run('void tools.read_file({});', () => new Promise(() => {}), 1000);
      expect(result).toMatchObject({ success: false, metadata: { codeExecFailure: 'timeout' } });
    });

    it('fails the script when a refused call is neither awaited nor caught', async () => {
      const refused = await run('void tools.call("code_exec", {});', slow);
      expect(refused).toMatchObject({ result: { success: false, metadata: { codeExecFailure: 'script' } }, denied: 1, calls: 0 });
      expect(refused.result.error).toContain('not available');
      const caught = await run('const late = tools.call("code_exec", {}); await tools.read_file({}); await late.catch(() => {}); text("ok");', slow);
      expect(caught).toMatchObject({ result: { success: true }, denied: 1, calls: 1 });
    });

    it('reports every call past the limit', async () => {
      const { result, calls, denied } = await run('for (let i = 0; i < 66; i++) tools.read_file({}).catch(() => {});', async name => ({ success: true, output: name }));
      expect(result.success).toBe(true);
      expect({ calls, denied }).toEqual({ calls: 64, denied: 2 });
    });

    it('starts no queued call once the script itself failed', async () => {
      const { result, calls } = await run('void tools.read_file({}); void tools.write_file({}); await yield_control(); throw new Error("stop");', slow);
      expect(result).toMatchObject({ success: false, metadata: { codeExecFailure: 'script' } });
      expect(calls).toBe(1);
    });
  });

  it('runs safe reads concurrently with write barriers and preserves same-session state', async () => {
    let active = 0;
    let peak = 0;
    const events: string[] = [];
    const harness = new ToolHarness({ cwd: process.cwd(), tools, parallelTools: ['read_file'], dispatch: async name => {
      active++; peak = Math.max(peak, active); events.push(name + ':start');
      if (name === 'write_file') expect(active).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 20));
      events.push(name + ':end'); active--;
      return { success: true };
    } });
    try {
      const result = await harness.exec(`await Promise.all([tools.read_file({}), tools.read_file({}), tools.write_file({}), tools.read_file({})]); store('count', 0);`);
      expect(result.success, result.error ?? result.output).toBe(true);
      expect(peak).toBe(2);
      expect(events.indexOf('write_file:start')).toBeGreaterThan(events.indexOf('read_file:end'));
      const results = await Promise.all([harness.exec(`store('count', load('count') + 1);`), harness.exec(`store('count', load('count') + 1); text(load('count'));`)]);
      expect(results[1]?.output).toContain('2');
    } finally { await harness.dispose(); }
  });
  it('yields early output, cancels nested effects, and never starts queued writes afterwards', async () => {
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    let nestedSignal: AbortSignal | undefined;
    const dispatch = vi.fn(async (_name: string, _args: unknown, signal: AbortSignal) => {
      nestedSignal = signal; entered();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { success: false, error: 'cancelled' };
    });
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch });
    try {
      const id = harness.start(`text('READY'); await yield_control(); await Promise.all([tools.read_file({}), tools.write_file({})]);`);
      await ready;
      const first = await harness.wait(id, 0);
      expect(first.status).toBe('running'); expect(first.output).toBe('READY');
      expect((await harness.wait(id, 0)).output).toBe('');
      harness.cancel(id);
      const final = await harness.wait(id, 1000);
      expect(final.result?.success).toBe(false);
      expect(nestedSignal?.aborted).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { await harness.dispose(); }
  });
  it('keeps catalog/state private and enforces the agent project and dispatch boundary', async () => {
    let cwd = process.cwd();
    const executeToolByName = vi.fn(async () => ({ success: false, error: 'Permission denied' }));
    const agent = { getMemoryScope: () => ({ cwd }), executeToolByName };
    const harness = await createAgentToolHarness(agent, tools);
    try {
      expect((await harness.call('write_file')).error).toBe('Permission denied');
      expect((await harness.call('not_exposed')).success).toBe(false);
      cwd += '/other';
      expect((await harness.call('read_file')).error).toContain('workspace changed');
      expect(executeToolByName).toHaveBeenCalledTimes(1);
    } finally { await harness.dispose(); }
  });
  it('cancels queued cells promptly and keeps failed-cell state transactional', async () => {
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch: async (_name, _args, signal) => {
      entered();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { success: false, error: 'cancelled' };
    } });
    try {
      const active = harness.start('await tools.read_file({});');
      await ready;
      const queued = harness.start('store("value", "should not run");');
      harness.cancel(queued);
      expect((await harness.wait(queued, 1000)).result?.success).toBe(false);
      harness.cancel(active);
      await harness.wait(active, 1000);
      expect((await harness.exec('store("value", "rollback"); throw new Error("stop");')).success).toBe(false);
      expect((await harness.exec('text(load("value"));')).output).toContain('undefined');
    } finally { await harness.dispose(); }
  });

  it('preserves structured errors, data and repeated object references across the IPC boundary', async () => {
    const shared = { value: 42 };
    const harness = new ToolHarness({ cwd: process.cwd(), tools, dispatch: async () => ({
      success: false, output: 'partial result', error: 'expected failure', data: { first: shared, second: shared },
    }) });
    try {
      const result = await harness.exec(`const r = await tools.read_file({}); text([r.success, r.error, r.output, r.data.first.value, r.data.second.value]);`);
      expect(result.success).toBe(true);
      expect(result.output).toContain('[false,"expected failure","partial result",42,42]');
    } finally { await harness.dispose(); }
  });

});


it('typechecks against the actual private harness schema before any dispatch', async () => {
  const dispatch = vi.fn(async () => ({ success: true, output: 'ok' }));
  const harness = new ToolHarness({ cwd: process.cwd(), tools: [{ type: 'function', function: {
    name: 'private.read', description: 'Read a path', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  } }], dispatch });
  try {
    const bad = await harness.exec('await tools.call("private.read", {path: 42});', { typecheck: true });
    expect(bad.success).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    const good = await harness.exec('const p: string = "a.txt"; text((await tools.call("private.read", {path:p})).output);', { typecheck: true });
    expect(good.success, good.error).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally { await harness.dispose(); }
});
