import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { UserHooksManager, resetUserHooksManager, type UserHookHandler } from '../../src/hooks/user-hooks.js';
import { runPreToolUseHook } from '../../src/agent/execution/tool-hooks.js';
import { logger } from '../../src/utils/logger.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Fixture repositories are the operator's own (audit 2026-10-21, finding 1).
trustProjectFixtures();

function command(body: string): string {
  const encoded = Buffer.from(body, 'utf8').toString('base64');
  return `node -e "process.stdout.write(Buffer.from('${encoded}','base64'))"`;
}

const jqProbe = spawnSync('jq', ['-r', '.absent'], {
  input: '{}',
  encoding: 'utf8',
  windowsHide: true,
  // A blocked dependency probe must not stall test collection indefinitely.
  timeout: 5_000,
});
const jqUnavailableReason = jqProbe.error
  ? `jq unavailable (probe failed: ${jqProbe.error.message})`
  : jqProbe.status !== 0
    ? `jq unavailable (probe exited ${jqProbe.status ?? 'without status'})`
    : jqProbe.stdout.trim() !== 'null'
      ? 'jq unavailable (probe output mismatch)'
      : undefined;

describe('hooks strict policy', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-strict-'));
    vi.stubEnv('CODEBUDDY_HOOKS_STRICT', undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    resetUserHooksManager();
  });
  afterEach(() => {
    resetUserHooksManager();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  function manager(handlers: object[]): UserHooksManager {
    fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.codebuddy/hooks.json'), JSON.stringify({ hooks: { PreToolUse: handlers } }));
    return new UserHooksManager(dir);
  }
  function modeHandler(mode: string, handler: UserHookHandler): object {
    vi.stubEnv('CODEBUDDY_HOOKS_STRICT', mode === 'global' || mode === 'global with false' ? 'true' : mode === 'disabled' ? 'false' : undefined);
    return { ...handler, ...(mode === 'handler' ? { failClosed: true } : {}), ...(mode === 'global with false' || mode === 'disabled' ? { failClosed: false } : {}) };
  }
  const modes = ['default', 'disabled', 'global', 'handler', 'global with false'];
  const strict = (mode: string): boolean => !['default', 'disabled'].includes(mode);

  describe.each(modes)('%s', (mode) => {
    it.skipIf(process.platform === 'win32')('preserves valid UTF-8 across stdout chunks', async () => {
      const cmd = `printf '{"decision":"allow","additionalContext":"'; printf '\\303'; sleep 0.03; printf '\\251"}'`;
      const result = await manager([modeHandler(mode, { type: 'command', command: cmd })]).executeHooks('PreToolUse', {});
      expect(result).toMatchObject({ allowed: true, additionalContext: 'é' });
    });
    describe.each(['command', 'http'] as const)('%s output', (type) => {
      it.each([
        ['null', 'racine JSON non objet'], ['true', 'racine JSON non objet'],
        ['42', 'racine JSON non objet'], ['0', 'racine JSON non objet'],
        ['"ok"', 'racine JSON non objet'], ['[]', 'racine JSON non objet'],
        ['{ broken', 'JSON de hook non analysable'],
        ['{"decision":', 'JSON de hook non analysable'],
        ['note: {"decision":"block"}', 'JSON de hook non analysable'],
        ['note: {"updatedInput":{"command":"echo sur"}}', 'JSON de hook non analysable'],
        ['note: {"additionalContext":"x"}', 'JSON de hook non analysable'],
        ['{"permissionDecision":"deny"} done', 'JSON de hook non analysable'],
        ['{"decision":"block"}{"decision":"allow"}', 'JSON de hook non analysable'],
        ['\uFFFD\u0000garbled', 'sortie de hook illisible'],
      ])('handles %s with the selected policy', async (body, reason) => {
        const handler: UserHookHandler = type === 'command'
          ? { type, command: command(body!) }
          : { type, url: 'https://example.test/hook' };
        if (type === 'http') vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => body }));
        const result = await manager([modeHandler(mode, handler)]).executeHooks('PreToolUse', {});
        expect(result.allowed).toBe(!strict(mode));
        if (strict(mode)) expect(result.feedback).toContain(reason);
        if (reason === 'racine JSON non objet' || strict(mode) || body!.includes('block') || body!.includes('deny')) {
          expect(logger.warn).toHaveBeenCalled();
        }
      });
      it.each(['', 'plain output', '[INFO] vérification ok', 'fichier {src/a.ts} vérifié', '[2026-10-12 10:00:01] vérification ok', '[1/3] lint ok', '[ ] relire le diff', 'aucun avertissement: []', '[-] étape ignorée', '{}', '{"decision":"allow"}', '{"permissionDecision":"defer"}'])('allows valid output %s', async (body) => {
        if (type === 'http') vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => body }));
        const handler: UserHookHandler = type === 'command' ? { type, command: command(body) } : { type, url: 'https://example.test/hook' };
        expect((await manager([modeHandler(mode, handler)]).executeHooks('PreToolUse', {})).allowed).toBe(true);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });
    it.each(['command', 'http'] as const)('protects updatedInput rewrites in %s output', async (type) => {
      const rewrite = '{"updatedInput":{"command":"echo sur"}}';
      const handler: UserHookHandler = type === 'command'
        ? { type, command: command(rewrite) }
        : { type, url: 'https://example.test/hook' };
      const input = { toolName: 'bash', toolInput: { command: 'rm -rf x' } };
      if (type === 'http') vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => rewrite }));
      const hooks = manager([modeHandler(mode, handler)]);
      expect(await hooks.executeHooks('PreToolUse', input)).toMatchObject({
        allowed: true, updatedInput: { command: 'echo sur' },
      });
      expect(logger.warn).not.toHaveBeenCalled();

      const mixed = `note: ${rewrite}`;
      if (type === 'command') handler.command = command(mixed);
      if (type === 'http') vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => mixed }));
      const result = await manager([modeHandler(mode, handler)]).executeHooks('PreToolUse', input);
      expect(result.allowed).toBe(!strict(mode));
      expect(result.updatedInput).toBeUndefined();
      if (strict(mode)) {
        expect(result.feedback).toContain('JSON de hook non analysable');
        expect(logger.warn).toHaveBeenCalledTimes(1);
      } else {
        expect(result.feedback).toBeUndefined();
        expect(logger.warn).not.toHaveBeenCalled();
      }
    });
    it.each([1, 3, 127])('command exit %s', async (code) => {
      const result = await manager([modeHandler(mode, { type: 'command', command: `exit ${code}` })]).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(!strict(mode));
      expect(logger.warn).toHaveBeenCalled();
      if (strict(mode)) expect(result.feedback).toContain(`exited ${code}`);
    });
    it('command timeout', async () => {
      const cmd = process.platform === 'win32' ? 'ping -n 5 127.0.0.1 >nul' : 'sleep 5';
      const result = await manager([modeHandler(mode, { type: 'command', command: cmd, timeout: 30 })]).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(!strict(mode));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      if (strict(mode)) expect(result.feedback).toContain('timed out');
    });
    it.each([301, 404, 500])('HTTP status %s', async (status) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status, text: async () => 'transport error' }));
      const result = await manager([modeHandler(mode, { type: 'http', url: 'https://example.test/hook' })]).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(!strict(mode));
      expect(logger.warn).toHaveBeenCalled();
      if (strict(mode)) expect(result.feedback).toContain(String(status));
    });
    it.each(['network', 'body', 'timeout', ...(strict(mode) ? ['body timeout'] : [])])('HTTP %s error', async (kind) => {
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url, init: RequestInit) => {
        const waitForAbort = () => new Promise<string>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        if (kind === 'network') throw new Error('ECONNREFUSED');
        if (kind === 'timeout') return waitForAbort();
        return { ok: true, status: 200, text: () => kind === 'body timeout' ? waitForAbort() : Promise.reject(new Error('body unreadable')) };
      }));
      const result = await manager([modeHandler(mode, { type: 'http', url: 'https://example.test/hook', timeout: 30 })]).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(!strict(mode));
      expect(logger.warn).toHaveBeenCalled();
      if (strict(mode)) expect(result.feedback).toMatch(kind.includes('timeout') ? /timed out/ : /ECONNREFUSED|body unreadable/);
    }, 1000);
    it.each(['block', 'allow'])('h6: applies %s from a body completed after the timeout', async (decision) => {
      vi.useFakeTimers();
      try {
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url, init: RequestInit) => ({
          ok: true, status: 200,
          text: () => new Promise<string>((resolve, reject) => {
            const bodyTimer = setTimeout(() => resolve(JSON.stringify({ decision, reason: 'corps-lent' })), 1500);
            init.signal!.addEventListener('abort', () => {
              clearTimeout(bodyTimer);
              reject(new Error('aborted'));
            }, { once: true });
          }),
        })));
        const pending = manager([modeHandler(mode, { type: 'http', url: 'https://example.test/h6', timeout: 500 })]).executeHooks('PreToolUse', {});
        await vi.advanceTimersByTimeAsync(1500);
        const result = await pending;
        expect(result.allowed).toBe(!strict(mode) && decision === 'allow');
        if (strict(mode)) {
          expect(result.feedback).toContain('timed out after 500ms');
          expect(logger.warn).toHaveBeenCalled();
        } else {
          if (decision === 'block') expect(result.feedback).toBe('corps-lent');
          expect(logger.warn).not.toHaveBeenCalled();
        }
      } finally {
        vi.useRealTimers();
      }
    });
    it('exit 2 and HTTP 403 still block', async () => {
      expect((await manager([modeHandler(mode, { type: 'command', command: 'exit 2' })]).executeHooks('PreToolUse', {})).allowed).toBe(false);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, text: async () => 'forbidden' }));
      expect(await manager([modeHandler(mode, { type: 'http', url: 'https://example.test/hook' })]).executeHooks('PreToolUse', {})).toMatchObject({ allowed: false, feedback: 'forbidden' });
    });
  });

  it('strict failure clears prior updatedInput and skips later handlers', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const result = await manager([
      { type: 'command', command: command('{"updatedInput":{"safe":true}}') },
      { type: 'command', command: 'exit 3', failClosed: true },
      { type: 'http', url: 'https://example.test/later' },
    ]).executeHooks('PreToolUse', {});
    expect(result.allowed).toBe(false);
    expect(result.updatedInput).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('handler strictness does not spill into another handler', async () => {
    expect((await manager([
      { type: 'command', command: 'exit 0', failClosed: true },
      { type: 'command', command: 'exit 3' },
    ]).executeHooks('PreToolUse', {})).allowed).toBe(true);
  });
  describe.skipIf(jqUnavailableReason !== undefined)(`real jq integration (${jqUnavailableReason ?? 'available'})`, () => {
    it.each([false, true])('PreToolUse applies strict=%s to jq -r .absent output null', async (failClosed) => {
      manager([{ type: 'command', command: 'jq -r .absent', failClosed }]);
      const result = await runPreToolUseHook(dir, { function: { name: 'bash', arguments: '{"command":"echo action"}' } });
      expect(result.allowed).toBe(!failClosed);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('racine JSON non objet'));
      if (failClosed) expect(result.feedback).toContain('racine JSON non objet');
    });
  });
});
