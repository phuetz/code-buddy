import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOOL_LOOP_GUARDRAILS,
  loadToolLoopGuardOptions,
  resolveToolLoopGuardrails,
  ToolLoopGuard,
} from '../../../src/agent/execution/tool-loop-guard.js';

const same = { success: true, output: 'same content' };
const fail = (error: string) => ({ success: false as const, error });

describe('tool loop guardrails', () => {
  it('keeps the historical 5-then-3 sequence when nothing is configured', () => {
    expect(DEFAULT_TOOL_LOOP_GUARDRAILS.warnAfter).toEqual({
      exact_failure: 2,
      same_tool_failure: 0,
      idempotent_no_progress: 5,
    });
    expect(DEFAULT_TOOL_LOOP_GUARDRAILS.hardStopAfter.idempotent_no_progress).toBe(8);
    expect(DEFAULT_TOOL_LOOP_GUARDRAILS.hardStopEnabled).toBe(true);
    const guard = new ToolLoopGuard({ isRepeatSafe: () => false });
    const actions = Array.from({ length: 8 }, () =>
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a.ts"}', result: same }).action,
    );
    expect(actions).toEqual(['none', 'none', 'none', 'none', 'warn', 'none', 'none', 'stop']);
  });

  it('allows an explicit exact_failure opt-out and custom thresholds', () => {
    const historical = new ToolLoopGuard({ isRepeatSafe: () => false, guardrails: {
      warnAfter: { exact_failure: 0 }, hardStopAfter: { exact_failure: 0 },
    } });
    for (let i = 0; i < 6; i++) {
      expect(historical.observe({
        name: 'view_file',
        argumentsJson: '{"path":"a"}',
        result: fail(`error ${i}`),
      }).action).toBe('none');
    }

    const guard = new ToolLoopGuard({
      isRepeatSafe: () => false,
      guardrails: {
        warnAfter: { exact_failure: 2 },
        hardStopAfter: { exact_failure: 4 },
      },
    });
    expect(guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: fail('one') }).action).toBe('none');
    expect(guard.observe({ name: 'view_file', argumentsJson: '{"path":"b"}', result: fail('one') }).action).toBe('none');
    const warned = guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: fail('two') });
    expect(warned).toMatchObject({ action: 'warn', kind: 'exact_failure', repetitions: 2 });
    expect(guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: fail('three') }).action).toBe('none');
    expect(guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: fail('four') })).toMatchObject({
      action: 'stop',
      kind: 'exact_failure',
      repetitions: 4,
    });
  });

  it('counts same_tool_failure across arguments and clears that count after a success', () => {
    const guardrails = {
      warnAfter: { same_tool_failure: 3 },
      hardStopAfter: { same_tool_failure: 5 },
    };
    const guard = new ToolLoopGuard({ isRepeatSafe: () => false, guardrails });
    expect(guard.observe({ name: 'bash', argumentsJson: '{"command":"a"}', result: fail('a') }).action).toBe('none');
    expect(guard.observe({ name: 'bash', argumentsJson: '{"command":"b"}', result: fail('b') }).action).toBe('none');
    expect(guard.observe({ name: 'bash', argumentsJson: '{}', result: same }).action).toBe('none');
    expect(guard.observe({ name: 'bash', argumentsJson: '{"command":"c"}', result: fail('c') }).action).toBe('none');
    expect(guard.observe({ name: 'bash', argumentsJson: '{"command":"d"}', result: fail('d') }).action).toBe('none');
    expect(guard.observe({ name: 'bash', argumentsJson: '{"command":"e"}', result: fail('e') })).toMatchObject({
      action: 'warn',
      kind: 'same_tool_failure',
      repetitions: 3,
    });
  });

  it('moves the historical identical-result guard when idempotent_no_progress changes', () => {
    const guard = new ToolLoopGuard({
      isRepeatSafe: () => false,
      guardrails: {
        warnAfter: { idempotent_no_progress: 2 },
        hardStopAfter: { idempotent_no_progress: 4 },
      },
    });
    const actions = Array.from({ length: 4 }, () =>
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: same }).action,
    );
    expect(actions).toEqual(['none', 'warn', 'none', 'stop']);
    expect(guard.hasStopped).toBe(true);
  });

  it('warns on a shorter identical cycle when idempotent_no_progress is lowered', () => {
    const guard = new ToolLoopGuard({
      isRepeatSafe: () => false,
      guardrails: { warnAfter: { idempotent_no_progress: 2 } },
    });
    const decisions = [
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: same }),
      guard.observe({ name: 'search', argumentsJson: '{"q":"a"}', result: same }),
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: same }),
      guard.observe({ name: 'search', argumentsJson: '{"q":"a"}', result: same }),
    ];
    expect(decisions[3]).toMatchObject({ action: 'warn', kind: 'repeated_cycle' });
  });

  it('does not hard-stop when hard_stop_enabled is false', () => {
    const guard = new ToolLoopGuard({
      isRepeatSafe: () => false,
      guardrails: { hardStopEnabled: false },
    });
    const actions = Array.from({ length: 12 }, () =>
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: same }).action,
    );
    expect(actions.filter((action) => action === 'warn')).toEqual(['warn']);
    expect(actions).not.toContain('stop');
    expect(guard.hasStopped).toBe(false);
  });

  it('hard-stops a pure streak without a warning when warnings are disabled', () => {
    const guard = new ToolLoopGuard({
      isRepeatSafe: () => false,
      guardrails: { warningsEnabled: false },
    });
    const actions = Array.from({ length: 8 }, () =>
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: same }).action,
    );
    expect(actions).toEqual(['none', 'none', 'none', 'none', 'none', 'none', 'none', 'stop']);
  });

  it('still ignores repeat-safe tools when failure counters are enabled', () => {
    const guard = new ToolLoopGuard({
      guardrails: { warnAfter: { same_tool_failure: 1 }, hardStopAfter: { same_tool_failure: 2 } },
    });
    for (let i = 0; i < 5; i++) {
      expect(guard.observe({ name: 'process', argumentsJson: '{"action":"list"}', result: fail('busy') }).action).toBe('none');
    }
  });

  it('keeps the historical warn at 5 when idempotent_no_progress is explicitly 0', () => {
    const resolved = resolveToolLoopGuardrails({
      warn_after: { idempotent_no_progress: 0 },
      hard_stop_after: { idempotent_no_progress: 0 },
    });
    expect(resolved.warnAfter.idempotent_no_progress).toBe(5);
    expect(resolved.hardStopAfter.idempotent_no_progress).toBeGreaterThan(resolved.warnAfter.idempotent_no_progress);
    const guard = new ToolLoopGuard({ isRepeatSafe: () => false, guardrails: resolved });
    const actions = Array.from({ length: 8 }, () =>
      guard.observe({ name: 'view_file', argumentsJson: '{"path":"a"}', result: same }).action,
    );
    expect(actions).toEqual(['none', 'none', 'none', 'none', 'warn', 'none', 'none', 'stop']);
  });

  it('rejects non-integers and keeps idempotent_no_progress at least 2', () => {
    const resolved = resolveToolLoopGuardrails({
      warn_after: { exact_failure: 1.5, same_tool_failure: -1, idempotent_no_progress: 0 },
      hard_stop_after: { exact_failure: '4', idempotent_no_progress: 2 },
    });
    expect(resolved.warnAfter).toEqual(DEFAULT_TOOL_LOOP_GUARDRAILS.warnAfter);
    expect(resolved.hardStopAfter.exact_failure).toBe(3);
    expect(resolved.hardStopAfter.idempotent_no_progress).toBeGreaterThan(resolved.warnAfter.idempotent_no_progress);
  });

  it('reads tool_loop_guardrails from config.toml text', () => {
    const options = loadToolLoopGuardOptions(() => `
[tool_loop_guardrails]
hard_stop_enabled = false

[tool_loop_guardrails.warn_after]
exact_failure = 2
same_tool_failure = 3
idempotent_no_progress = 4

[tool_loop_guardrails.hard_stop_after]
exact_failure = 5
same_tool_failure = 6
idempotent_no_progress = 7
`);
    expect(options.guardrails).toMatchObject({
      hardStopEnabled: false,
      warnAfter: { exact_failure: 2, same_tool_failure: 3, idempotent_no_progress: 4 },
      hardStopAfter: { exact_failure: 5, same_tool_failure: 6, idempotent_no_progress: 7 },
    });
    expect(loadToolLoopGuardOptions(() => 'model = "demo"\n')).toEqual({});
    expect(loadToolLoopGuardOptions(() => 'tool_loop_guardrails = "nope"\n').guardrails?.warnAfter?.idempotent_no_progress).toBe(5);
  });

  it('reports hasWarned after an exact_failure warning', () => {
    const guard = new ToolLoopGuard({
      isRepeatSafe: () => false,
      guardrails: { warnAfter: { exact_failure: 2 }, hardStopAfter: { exact_failure: 4 } },
    });
    const actions: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      actions.push(guard.observe({
        name: 'view_file',
        argumentsJson: '{"path":"x"}',
        result: { success: false, error: `error ${index}` },
      }).action);
    }
    expect(actions[1]).toBe('warn');
    expect(guard.hasWarned, 'exact_failure warning left hasWarned false').toBe(true);
    expect(guard.hasStopped).toBe(false);
  });

  it('reads a regular config.toml from CODEBUDDY_HOME', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'loop-guard-toml-'));
    const previous = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = root;
    try {
      writeFileSync(path.join(root, 'config.toml'), '[tool_loop_guardrails]\nwarnings_enabled = false\n', { mode: 0o600 });
      expect(loadToolLoopGuardOptions().guardrails?.warningsEnabled).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CODEBUDDY_HOME;
      else process.env.CODEBUDDY_HOME = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not apply a config.toml larger than the read bound', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'loop-guard-toml-'));
    const previous = process.env.CODEBUDDY_HOME;
    process.env.CODEBUDDY_HOME = root;
    try {
      const body = `[tool_loop_guardrails]\nwarnings_enabled = false\n${' '.repeat(512 * 1024)}`;
      writeFileSync(path.join(root, 'config.toml'), body, { mode: 0o600 });
      const enabled = loadToolLoopGuardOptions().guardrails?.warningsEnabled ?? true;
      expect(enabled, 'oversized config.toml was applied').toBe(true);
    } finally {
      if (previous === undefined) delete process.env.CODEBUDDY_HOME;
      else process.env.CODEBUDDY_HOME = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('does not block when config.toml is a fifo', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'loop-guard-fifo-'));
    const made = spawnSync('mkfifo', ['-m', '600', path.join(root, 'config.toml')], { timeout: 2000, encoding: 'utf8' });
    expect(made.status, made.stderr ?? '').toBe(0);
    const guardModule = pathToFileURL(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'), 'src/agent/execution/tool-loop-guard.ts')).href;
    const ran = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { loadToolLoopGuardOptions } from ${JSON.stringify(guardModule)};
      const options = loadToolLoopGuardOptions();
      console.log('GUARD_RESULT ' + JSON.stringify({ applied: options.guardrails !== undefined }));
    `], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: root,
        CODEBUDDY_HOME: root,
        NO_COLOR: '1',
        CI: '1',
        LANG: 'C',
      },
      encoding: 'utf8',
      timeout: 10_000,
      killSignal: 'SIGKILL',
    });
    rmSync(root, { recursive: true, force: true });
    const timedOut = (ran.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || ran.signal != null;
    if (timedOut) throw new Error('config.toml fifo blocked loadToolLoopGuardOptions');
    expect(ran.status, ran.stderr ?? '').toBe(0);
    expect(ran.stdout ?? '').toContain('GUARD_RESULT {"applied":false}');
  }, 20_000);
});

describe('the same command after the code has changed', () => {
  const run = (error: string) => ({ name: 'bash', argumentsJson: '{"command":"npm test"}', result: fail(error) });
  const edit = (n: number, success = true) => ({
    name: 'str_replace_editor', argumentsJson: JSON.stringify({ command: 'str_replace', path: 'a.ts', old_str: `${n}`, new_str: 'x' }),
    result: success ? { success: true, output: `edit ${n}` } : fail(`edit ${n}`),
  });

  it('fix, run again, fix, run again: the normal work goes on', () => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 12; i++) {
      expect(guard.observe(run(`failure number ${i}`)).action, `run ${i}`).toBe('none');
      expect(guard.observe(edit(i)).action, `edit ${i}`).toBe('none');
    }
  });

  it('a change made by a shell command counts too', () => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 5; i++) {
      expect(guard.observe(run(`failure number ${i}`)).action).toBe('none');
      expect(guard.observe({ name: 'bash', argumentsJson: JSON.stringify({ command: `sed -i s/${i}/x/ a.ts` }), result: { success: true, output: `${i}` } }).action).toBe('none');
    }
  });

  it.each([
    ['nothing in between', () => []],
    ['a failed edit', (i: number) => [edit(i, false)]],
    ['a read', (i: number) => [{ name: 'view_file', argumentsJson: `{"path":"${i}.ts"}`, result: { success: true, output: `${i}` } }]],
    ['a view of the editor', (i: number) => [{ name: 'str_replace_editor', argumentsJson: `{"command":"view","path":"${i}.ts"}`, result: { success: true, output: `${i}` } }]],
  ] as const)('still stops at the third failure with %s', (_name, between) => {
    const guard = new ToolLoopGuard();
    const actions = [0, 1, 2].map((i) => {
      const { action } = guard.observe(run(`failure ${i}`));
      for (const step of between(i)) guard.observe(step);
      return action;
    });
    expect(actions).toEqual(['none', 'warn', 'stop']);
  });

  it('stops when the edits change nothing to the error', () => {
    const guard = new ToolLoopGuard();
    const actions: string[] = [];
    for (let i = 0; i < 8; i++) {
      actions.push(guard.observe(run('always the same')).action);
      guard.observe(edit(i));
    }
    // Warned first, at the usual threshold, then stopped.
    expect(actions).toEqual(['none', 'none', 'none', 'none', 'warn', 'none', 'none', 'stop']);
  });

  it.each([
    ['Vitest', (i: number) => `FAIL a.test.ts\nexpected 1 to be 2\n   Start at  09:41:${10 + i}\n   Duration  1.${i}3s (transform ${20 + i}ms)`],
    ['node --test', (i: number) => `not ok 1 - add\n  duration_ms: ${40 + i}.${i}25\n  error: 'expected 1'\n# duration_ms ${50 + i}.5`],
    ['pytest', (i: number) => `E  assert 1 == 2\n1 failed in 0.${i}4s`],
    ['a log', (i: number) => `2026-12-22T09:41:${10 + i}.${100 + i}Z error: expected 1`],
  ])('a clock or a duration in the output does not make another error (%s)', (_name, text) => {
    const guard = new ToolLoopGuard();
    const actions = Array.from({ length: 8 }, (_unused, i) => {
      const { action } = guard.observe(run(text(i)));
      guard.observe(edit(i));
      return action;
    });
    expect(actions).toEqual(['none', 'none', 'none', 'none', 'warn', 'none', 'none', 'stop']);
  });

  it('warns again in a new series, after the command has succeeded', () => {
    const guard = new ToolLoopGuard();
    const series = (length: number) => Array.from({ length }, (_unused, i) => {
      const { action } = guard.observe(run('always the same'));
      guard.observe(edit(i));
      return action;
    });
    expect(series(5).at(-1)).toBe('warn');
    guard.observe({ ...run(''), result: { success: true, output: 'ok' } });
    expect(series(8)).toEqual(['none', 'none', 'none', 'none', 'warn', 'none', 'none', 'stop']);
  });

  it('two errors that take turns are bounded too, and a new one is progress', () => {
    const turns = new ToolLoopGuard();
    const actions = Array.from({ length: 15 }, (_unused, i) => {
      const { action } = turns.observe(run(i % 2 ? 'error B' : 'error A'));
      turns.observe(edit(i));
      return action;
    });
    expect(actions.indexOf('warn')).toBe(8);
    expect(actions.indexOf('stop')).toBe(14);
    const progress = new ToolLoopGuard();
    for (let i = 0; i < 12; i++) {
      expect(progress.observe(run(`${12 - i} tests failed in 1.${i}s`)).action).toBe('none');
      progress.observe(edit(i));
    }
  });

  it('warns again, then stops, when the retries resume without any change', () => {
    const guard = new ToolLoopGuard();
    expect([0, 1].map((i) => guard.observe(run(`a${i}`)).action)).toEqual(['none', 'warn']);
    guard.observe(edit(1));
    expect(guard.hasWarned).toBe(true);
    expect([0, 1, 2].map((i) => guard.observe(run(`b${i}`)).action)).toEqual(['none', 'warn', 'stop']);
  });
});
