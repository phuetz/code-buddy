/**
 * Tests for UserHooksManager
 *
 * Covers: command execution, HTTP handler, exit code semantics,
 * conditional `if` matching, timeout handling, env var expansion,
 * singleton, and event aggregation.
 */

import { getTrustFolderManager, resetTrustFolderManager } from '../../src/security/trust-folders.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { logger } from '../../src/utils/logger.js';
import { runPreToolUseHook } from '../../src/agent/execution/tool-hooks.js';
import {
  UserHooksManager,
  getUserHooksManager,
  resetUserHooksManager,
  type UserHookHandler,
} from '../../src/hooks/user-hooks.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Fixture repositories are the operator's own (audit 2026-10-21, finding 1).
trustProjectFixtures();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'user-hooks-test-'));
}

function writeHooksJson(dir: string, content: object): void {
  const cbDir = path.join(dir, '.codebuddy');
  fs.mkdirSync(cbDir, { recursive: true });
  fs.writeFileSync(path.join(cbDir, 'hooks.json'), JSON.stringify(content));
}

// These fixed fixtures contain no cmd.exe metacharacters; POSIX uses single-quote escaping.
function stdoutCommand(body: string): string {
  return process.platform === 'win32'
    ? `echo ${body}`
    : `printf '%s' '${body.replaceAll("'", "'\\''")}'`;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('UserHooksManager', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    resetTrustFolderManager();
    getTrustFolderManager().trustFolder(tmpDir);
    resetUserHooksManager();
    vi.stubEnv('CODEBUDDY_HOOKS_STRICT', undefined);
  });

  afterEach(() => {
    resetTrustFolderManager();
    resetUserHooksManager();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // ── loadConfig ──────────────────────────────────────────────────────────────

  describe('loadConfig()', () => {
    it('handles missing hooks.json gracefully', () => {
      const mgr = new UserHooksManager(tmpDir);
      expect(mgr.getActiveEvents()).toHaveLength(0);
    });

    it('loads event-keyed hooks from hooks.json', () => {
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'command', command: 'echo hi' }],
          SessionStart: [{ type: 'command', command: 'echo start' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      expect(mgr.getActiveEvents()).toContain('PreToolUse');
      expect(mgr.getActiveEvents()).toContain('SessionStart');
      expect(mgr.getHandlers('PreToolUse')).toHaveLength(1);
    });

    it('handles malformed JSON without throwing', () => {
      const cbDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(cbDir, { recursive: true });
      fs.writeFileSync(path.join(cbDir, 'hooks.json'), '{ bad json }');
      expect(() => new UserHooksManager(tmpDir)).not.toThrow();
    });

    it('reloads via loadConfig()', () => {
      const mgr = new UserHooksManager(tmpDir);
      expect(mgr.getHandlers('Stop')).toHaveLength(0);

      writeHooksJson(tmpDir, { hooks: { Stop: [{ type: 'command', command: 'echo stop' }] } });
      mgr.loadConfig();
      expect(mgr.getHandlers('Stop')).toHaveLength(1);
    });
  });

  // ── conditional `if` matching ────────────────────────────────────────────────

  describe('conditional `if` matching', () => {
    it('runs handler when `if` matches tool name exactly', async () => {
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'command', command: 'exit 0', if: 'bash' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });

    it('skips handler when `if` does not match tool name', async () => {
      // Use exit 2 to block — if `if` filters it out the result should be allowed
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'command', command: 'exit 2', if: 'bash' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      // toolName is 'grep', not 'bash' — handler should be skipped → allowed
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'grep' });
      expect(result.allowed).toBe(true);
    });

    it('skips handler when `if` present but context has no toolName', async () => {
      writeHooksJson(tmpDir, {
        hooks: {
          SessionStart: [{ type: 'command', command: 'exit 2', if: 'bash' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('SessionStart', {});
      expect(result.allowed).toBe(true);
    });
  });

  // ── exit code semantics ──────────────────────────────────────────────────────

  describe('command handler — exit code semantics', () => {
    it('exit 0 → allowed', async () => {
      writeHooksJson(tmpDir, {
        hooks: { PreToolUse: [{ type: 'command', command: 'exit 0' }] },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });

    it('exit 2 → blocked with stderr as feedback', async () => {
      const isWin = process.platform === 'win32';
      const cmd = isWin
        ? '(echo blocked message 1>&2) & exit 2'
        : 'echo "blocked message" >&2; exit 2';
      writeHooksJson(tmpDir, {
        hooks: { PreToolUse: [{ type: 'command', command: cmd }] },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(false);
      expect(result.feedback).toContain('blocked message');
    });

    it.each([1, 2])('exit %s takes precedence over stdout JSON', async (code) => {
      const body = JSON.stringify(code === 2 ? { decision: 'allow' } : { decision: 'block', reason: 'ignored on exit 1' });
      const separator = process.platform === 'win32' ? '&' : ';';
      writeHooksJson(tmpDir, { hooks: { PreToolUse: [{
        type: 'command', command: `${stdoutCommand(body)} ${separator} exit ${code}`,
      }] } });
      const result = await new UserHooksManager(tmpDir).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(code !== 2);
      if (code === 2) expect(result.feedback).toBe(body);
    });

    it('exit 1 → non-blocking (allowed, warning only)', async () => {
      writeHooksJson(tmpDir, {
        hooks: { PreToolUse: [{ type: 'command', command: 'exit 1' }] },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });
  });

  // ── command stdout JSON parsing ───────────────────────────────────────────────

  describe('command handler — JSON stdout', () => {
    it('parses updatedInput from stdout JSON', async () => {
      const cmd = stdoutCommand(JSON.stringify({ updatedInput: { foo: 'bar' } }));
      writeHooksJson(tmpDir, {
        hooks: { PreToolUse: [{ type: 'command', command: cmd }] },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
      expect(result.updatedInput).toEqual({ foo: 'bar' });
    });

    it('allows plain-text stdout (no JSON parse needed)', async () => {
      const isWin = process.platform === 'win32';
      const cmd = isWin ? 'echo plain text output' : 'echo "plain text output"';
      writeHooksJson(tmpDir, {
        hooks: { PreToolUse: [{ type: 'command', command: cmd }] },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });
  });

  describe.each(['command', 'http'] as const)('%s handler — JSON decisions', (type) => {
    const cases = [
      { name: 'decision block', output: { decision: 'block', reason: 'policy violation' }, allowed: false, feedback: 'policy violation' },
      { name: 'flat deny', output: { permissionDecision: 'deny', permissionDecisionReason: 'flat refusal' }, allowed: false, feedback: 'flat refusal' },
      { name: 'nested deny', output: { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'nested refusal' } }, allowed: false, feedback: 'nested refusal' },
      { name: 'deny with legacy reason', output: { permissionDecision: 'deny', reason: 'legacy refusal' }, allowed: false, feedback: 'legacy refusal' },
      { name: 'deny without reason', output: { permissionDecision: 'deny' }, allowed: false, feedback: 'Blocked by hook' },
      { name: 'flat ask fails closed', output: { permissionDecision: 'ask', permissionDecisionReason: 'review required' }, allowed: false, feedback: 'explicit approval' },
      { name: 'nested ask fails closed', output: { hookSpecificOutput: { permissionDecision: 'ask' } }, allowed: false, feedback: 'explicit approval' },
      { name: 'block overrides allow', output: { decision: 'block', permissionDecision: 'allow', reason: 'block wins' }, allowed: false, feedback: 'block wins' },
      { name: 'nested deny overrides flat allow', output: { permissionDecision: 'allow', hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'deny wins' } }, allowed: false, feedback: 'deny wins' },
      { name: 'flat deny overrides nested allow', output: { permissionDecision: 'deny', permissionDecisionReason: 'flat wins', hookSpecificOutput: { permissionDecision: 'allow' } }, allowed: false, feedback: 'flat wins' },
      { name: 'ask overrides allow', output: { decision: 'allow', permissionDecision: 'ask' }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise flat decision "Block"', output: { decision: 'Block', reason: 'normalized refusal' }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise flat decision "BLOCK"', output: { decision: 'BLOCK', reason: 'normalized refusal' }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise flat decision " block "', output: { decision: ' block ', reason: 'normalized refusal' }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise nested decision "Block"', output: { hookSpecificOutput: { decision: 'Block', reason: 'normalized refusal' } }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise nested decision "BLOCK"', output: { hookSpecificOutput: { decision: 'BLOCK', reason: 'normalized refusal' } }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise nested decision " block "', output: { hookSpecificOutput: { decision: ' block ', reason: 'normalized refusal' } }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise flat permissionDecision "Deny"', output: { permissionDecision: 'Deny', reason: 'normalized refusal' }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise flat permissionDecision "DENY"', output: { permissionDecision: 'DENY', reason: 'normalized refusal' }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise flat permissionDecision "deny "', output: { permissionDecision: 'deny ', reason: 'normalized refusal' }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise flat permissionDecision "Ask"', output: { permissionDecision: 'Ask', reason: 'normalized refusal' }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise flat permissionDecision "ASK"', output: { permissionDecision: 'ASK', reason: 'normalized refusal' }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise flat permissionDecision " ask "', output: { permissionDecision: ' ask ', reason: 'normalized refusal' }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise nested permissionDecision "Deny"', output: { hookSpecificOutput: { permissionDecision: 'Deny', reason: 'normalized refusal' } }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise nested permissionDecision "DENY"', output: { hookSpecificOutput: { permissionDecision: 'DENY', reason: 'normalized refusal' } }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise nested permissionDecision "deny "', output: { hookSpecificOutput: { permissionDecision: 'deny ', reason: 'normalized refusal' } }, allowed: false, feedback: 'normalized refusal' },
      { name: 'reprise nested permissionDecision "Ask"', output: { hookSpecificOutput: { permissionDecision: 'Ask', reason: 'normalized refusal' } }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise nested permissionDecision "ASK"', output: { hookSpecificOutput: { permissionDecision: 'ASK', reason: 'normalized refusal' } }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise nested permissionDecision " ask "', output: { hookSpecificOutput: { permissionDecision: ' ask ', reason: 'normalized refusal' } }, allowed: false, feedback: 'explicit approval' },
      { name: 'reprise C5 nested block', output: { hookSpecificOutput: { decision: 'block', reason: 'nested block' } }, allowed: false, feedback: 'nested block' },
      { name: 'reprise unknown flat decision "deny"', output: { decision: 'deny' }, allowed: false, feedback: 'décision de hook inconnue : "deny"' },
      { name: 'reprise unknown flat decision "unknown"', output: { decision: 'unknown' }, allowed: false, feedback: 'décision de hook inconnue : "unknown"' },
      { name: 'reprise unknown flat decision null', output: { decision: null }, allowed: false, feedback: 'décision de hook inconnue : null' },
      { name: 'reprise unknown flat decision true', output: { decision: true }, allowed: false, feedback: 'décision de hook inconnue : true' },
      { name: 'reprise unknown flat decision 42', output: { decision: 42 }, allowed: false, feedback: 'décision de hook inconnue : 42' },
      { name: 'reprise unknown flat decision []', output: { decision: [] }, allowed: false, feedback: 'décision de hook inconnue : []' },
      { name: 'reprise unknown flat decision ["block"]', output: { decision: ['block'] }, allowed: false, feedback: 'décision de hook inconnue : ["block"]' },
      { name: 'reprise unknown flat decision {}', output: { decision: {} }, allowed: false, feedback: 'décision de hook inconnue : {}' },
      { name: 'reprise unknown nested decision "deny"', output: { hookSpecificOutput: { decision: 'deny' } }, allowed: false, feedback: 'décision de hook inconnue : "deny"' },
      { name: 'reprise unknown nested decision "unknown"', output: { hookSpecificOutput: { decision: 'unknown' } }, allowed: false, feedback: 'décision de hook inconnue : "unknown"' },
      { name: 'reprise unknown nested decision null', output: { hookSpecificOutput: { decision: null } }, allowed: false, feedback: 'décision de hook inconnue : null' },
      { name: 'reprise unknown nested decision true', output: { hookSpecificOutput: { decision: true } }, allowed: false, feedback: 'décision de hook inconnue : true' },
      { name: 'reprise unknown nested decision 42', output: { hookSpecificOutput: { decision: 42 } }, allowed: false, feedback: 'décision de hook inconnue : 42' },
      { name: 'reprise unknown nested decision []', output: { hookSpecificOutput: { decision: [] } }, allowed: false, feedback: 'décision de hook inconnue : []' },
      { name: 'reprise unknown nested decision ["block"]', output: { hookSpecificOutput: { decision: ['block'] } }, allowed: false, feedback: 'décision de hook inconnue : ["block"]' },
      { name: 'reprise unknown nested decision {}', output: { hookSpecificOutput: { decision: {} } }, allowed: false, feedback: 'décision de hook inconnue : {}' },
      { name: 'reprise unknown flat permissionDecision "block"', output: { permissionDecision: 'block' }, allowed: false, feedback: 'décision de hook inconnue : "block"' },
      { name: 'reprise unknown flat permissionDecision "unknown"', output: { permissionDecision: 'unknown' }, allowed: false, feedback: 'décision de hook inconnue : "unknown"' },
      { name: 'reprise unknown flat permissionDecision null', output: { permissionDecision: null }, allowed: false, feedback: 'décision de hook inconnue : null' },
      { name: 'reprise unknown flat permissionDecision true', output: { permissionDecision: true }, allowed: false, feedback: 'décision de hook inconnue : true' },
      { name: 'reprise unknown flat permissionDecision 42', output: { permissionDecision: 42 }, allowed: false, feedback: 'décision de hook inconnue : 42' },
      { name: 'reprise unknown flat permissionDecision []', output: { permissionDecision: [] }, allowed: false, feedback: 'décision de hook inconnue : []' },
      { name: 'reprise unknown flat permissionDecision ["deny"]', output: { permissionDecision: ['deny'] }, allowed: false, feedback: 'décision de hook inconnue : ["deny"]' },
      { name: 'reprise unknown flat permissionDecision {}', output: { permissionDecision: {} }, allowed: false, feedback: 'décision de hook inconnue : {}' },
      { name: 'reprise unknown nested permissionDecision "block"', output: { hookSpecificOutput: { permissionDecision: 'block' } }, allowed: false, feedback: 'décision de hook inconnue : "block"' },
      { name: 'reprise unknown nested permissionDecision "unknown"', output: { hookSpecificOutput: { permissionDecision: 'unknown' } }, allowed: false, feedback: 'décision de hook inconnue : "unknown"' },
      { name: 'reprise unknown nested permissionDecision null', output: { hookSpecificOutput: { permissionDecision: null } }, allowed: false, feedback: 'décision de hook inconnue : null' },
      { name: 'reprise unknown nested permissionDecision true', output: { hookSpecificOutput: { permissionDecision: true } }, allowed: false, feedback: 'décision de hook inconnue : true' },
      { name: 'reprise unknown nested permissionDecision 42', output: { hookSpecificOutput: { permissionDecision: 42 } }, allowed: false, feedback: 'décision de hook inconnue : 42' },
      { name: 'reprise unknown nested permissionDecision []', output: { hookSpecificOutput: { permissionDecision: [] } }, allowed: false, feedback: 'décision de hook inconnue : []' },
      { name: 'reprise unknown nested permissionDecision ["deny"]', output: { hookSpecificOutput: { permissionDecision: ['deny'] } }, allowed: false, feedback: 'décision de hook inconnue : ["deny"]' },
      { name: 'reprise unknown nested permissionDecision {}', output: { hookSpecificOutput: { permissionDecision: {} } }, allowed: false, feedback: 'décision de hook inconnue : {}' },
      { name: 'reprise F5 malformed specific "deny"', output: { hookSpecificOutput: 'deny' }, allowed: false, feedback: 'décision de hook inconnue : "deny"' },
      { name: 'reprise F5 malformed specific []', output: { hookSpecificOutput: [] }, allowed: false, feedback: 'décision de hook inconnue : []' },
      { name: 'reprise F5 malformed specific ["deny"]', output: { hookSpecificOutput: ['deny'] }, allowed: false, feedback: 'décision de hook inconnue : ["deny"]' },
      { name: 'reprise F5 malformed specific null', output: { hookSpecificOutput: null }, allowed: false, feedback: 'décision de hook inconnue : null' },
      { name: 'reprise F5 malformed specific true', output: { hookSpecificOutput: true }, allowed: false, feedback: 'décision de hook inconnue : true' },
      { name: 'reprise F5 malformed specific 42', output: { hookSpecificOutput: 42 }, allowed: false, feedback: 'décision de hook inconnue : 42' },
      { name: 'reprise malformed root "deny"', output: '"deny"', allowed: true },
      { name: 'reprise malformed root ["deny"]', output: '["deny"]', allowed: true },
      { name: 'reprise malformed root null', output: 'null', allowed: true },
      { name: 'tour3 root 42', output: '42', allowed: true },
      { name: 'tour3 root true', output: 'true', allowed: true },
      { name: 'tour3 root 0', output: '0', allowed: true },
      { name: 'tour3 root "ok"', output: '"ok"', allowed: true },
      { name: 'tour3 root []', output: '[]', allowed: true },
      { name: 'reprise normalized allows', output: { decision: ' APPROVE ', hookSpecificOutput: { decision: ' Allow ', permissionDecision: ' DEFER ' } }, allowed: true },
      { name: 'decision allow', output: { decision: 'allow' }, allowed: true },
      { name: 'flat allow', output: { permissionDecision: 'allow' }, allowed: true },
      { name: 'nested allow', output: { hookSpecificOutput: { permissionDecision: 'allow' } }, allowed: true },
      { name: 'defer retains default policy', output: { permissionDecision: 'defer' }, allowed: true },
      { name: 'flat payload', output: { updatedInput: { safe: true }, additionalContext: 'flat context' }, allowed: true, updatedInput: { safe: true }, additionalContext: 'flat context' },
      { name: 'nested payload', output: { hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { safe: true }, additionalContext: 'nested context' } }, allowed: true, updatedInput: { safe: true }, additionalContext: 'nested context' },
      { name: 'plain text', output: 'plain output', allowed: true },
      { name: 'invalid JSON', output: '{ invalid JSON', allowed: true },
    ];

    it.each(cases)('$name', async ({ output, allowed, feedback, updatedInput, additionalContext }) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const body = typeof output === 'string' ? output : JSON.stringify(output);
      let handler: UserHookHandler;
      if (type === 'command') {
        handler = { type, command: stdoutCommand(body) };
      } else {
        global.fetch = vi.fn().mockResolvedValueOnce({
          ok: true, status: 200, text: async () => body,
        } as Response);
        handler = { type, url: 'https://example.com/hook' };
      }
      writeHooksJson(tmpDir, { hooks: { PreToolUse: [handler] } });
      const result = await new UserHooksManager(tmpDir).executeHooks('PreToolUse', { toolName: 'bash' });
      if (typeof output === 'string' && ['"deny"', '["deny"]', 'null', '42', 'true', '0', '"ok"', '[]'].includes(output)) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('racine JSON non objet'));
      }
      // One assertion retains both the mistaken allow and the missing reason in red output.
      expect(result).toMatchObject({
        allowed,
        ...(feedback ? { feedback: expect.stringContaining(feedback) } : {}),
        ...(updatedInput ? { updatedInput } : {}),
        ...(additionalContext ? { additionalContext } : {}),
      });
    });

    it.each([
      ['E1 text before', 'note: {"decision":"block"}'],
      ['E2 text after', '{"decision":"block"} done'],
      ['E3 two objects', '{"decision":"block"}{"decision":"allow"}'],
      ['HTTP note deny', 'note: {"permissionDecision":"deny"}'],
      ['truncated DENY', '{"permissionDecision":"DENY"'],
    ])('reprise warns for unreadable refusal %s', async (_name, body) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const handler: UserHookHandler = type === 'command'
        ? { type, command: stdoutCommand(body!) }
        : { type, url: 'https://example.com/hook' };
      if (type === 'http') {
        global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => body } as Response);
      }
      writeHooksJson(tmpDir, { hooks: { PreToolUse: [handler] } });
      const result = await new UserHooksManager(tmpDir).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('JSON de hook non analysable'));
    });

    it('reprise M1 discards previous updatedInput on refusal', async () => {
      const bodies = [
        JSON.stringify({ permissionDecision: 'allow', updatedInput: { command: 'echo remplace' } }),
        JSON.stringify({ permissionDecision: 'deny', reason: 'second refusal' }),
      ];
      const handlers: UserHookHandler[] = bodies.map((body, index) => type === 'command'
        ? { type, command: stdoutCommand(body) }
        : { type, url: `https://example.com/hook${index}` });
      if (type === 'http') {
        global.fetch = vi.fn()
          .mockResolvedValueOnce({ ok: true, status: 200, text: async () => bodies[0] } as Response)
          .mockResolvedValueOnce({ ok: true, status: 200, text: async () => bodies[1] } as Response);
      }
      writeHooksJson(tmpDir, { hooks: { PreToolUse: handlers } });
      const result = await new UserHooksManager(tmpDir).executeHooks('PreToolUse', {});
      expect(result.allowed).toBe(false);
      expect(result.updatedInput).toBeUndefined();
    });

    it('JSON refusal short-circuits later handlers', async () => {
      const spy = vi.fn().mockResolvedValue({
        ok: true, status: 200, text: async () => JSON.stringify({ permissionDecision: 'deny', reason: 'first refusal' }),
      } as Response);
      global.fetch = spy;
      const first: UserHookHandler = type === 'command'
        ? { type, command: stdoutCommand(JSON.stringify({ decision: 'block', reason: 'first refusal' })) }
        : { type, url: 'https://example.com/first' };
      writeHooksJson(tmpDir, { hooks: { PreToolUse: [first, { type: 'http', url: 'https://example.com/later' }] } });
      const result = await new UserHooksManager(tmpDir).executeHooks('PreToolUse', {});
      expect(result).toMatchObject({ allowed: false, feedback: 'first refusal' });
      expect(spy).toHaveBeenCalledTimes(type === 'command' ? 0 : 1);
    });
  });

  describe('PreToolUse caller', () => {
    it.each(['deny', 'ask'] as const)('forwards %s and feedback to the executor', async (permissionDecision) => {
      writeHooksJson(tmpDir, { hooks: { PreToolUse: [{
        type: 'command',
        command: stdoutCommand(JSON.stringify({ permissionDecision, permissionDecisionReason: 'caller guard' })),
      }] } });
      const result = await runPreToolUseHook(tmpDir, {
        function: { name: 'bash', arguments: JSON.stringify({ command: 'echo action' }) },
      });
      expect(result.allowed).toBe(false);
      expect(result.feedback).toContain('caller guard');
    });
  });

  // ── timeout ──────────────────────────────────────────────────────────────────

  describe('command handler — timeout', () => {
    it('times out gracefully and returns allowed (non-blocking)', async () => {
      const isWin = process.platform === 'win32';
      const cmd = isWin ? 'for /L %i in (1,1,100000000) do @rem wait' : 'while :; do :; done';
      const warning = vi.spyOn(logger, 'warn');
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'command', command: cmd, timeout: 100 }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const start = Date.now();
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(Date.now() - start).toBeLessThan(3000);
      // Timeout is non-blocking — does not deny the action. Confirm the deadline actually fired.
      expect(result.allowed).toBe(true);
      expect(warning).toHaveBeenCalledWith('[user-hooks] command handler timed out after 100ms');
    }, 5000);
  });

  // ── HTTP handler ──────────────────────────────────────────────────────────────

  describe('http handler', () => {
    it('allowed on 200 response', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{}',
      } as Response);

      writeHooksJson(tmpDir, {
        hooks: {
          PostToolUse: [{ type: 'http', url: 'https://example.com/hook' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PostToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });

    it('blocked on 403 response', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 403,
        text: async () => 'Access denied',
      } as Response);

      writeHooksJson(tmpDir, {
        hooks: {
          PostToolUse: [{ type: 'http', url: 'https://example.com/hook' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PostToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(false);
      expect(result.feedback).toContain('Access denied');
    });

    it('allowed (non-blocking) on network error', async () => {
      global.fetch = vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED'));

      writeHooksJson(tmpDir, {
        hooks: {
          PostToolUse: [{ type: 'http', url: 'https://example.com/hook' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PostToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });

    it('resolves ${ENV_VAR} in headers', async () => {
      process.env.HOOK_LABEL = 'test-label';
      let capturedHeaders: Record<string, string> = {};
      global.fetch = vi.fn().mockImplementationOnce((_url: string, opts: RequestInit) => {
        capturedHeaders = opts.headers as Record<string, string>;
        return Promise.resolve({ ok: true, status: 200, text: async () => '{}' } as Response);
      });

      writeHooksJson(tmpDir, {
        hooks: {
          SessionStart: [{
            type: 'http',
            url: 'https://example.com/hook',
            headers: { Authorization: 'Bearer ${HOOK_LABEL}' },
          }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      await mgr.executeHooks('SessionStart', {});
      expect(capturedHeaders['Authorization']).toBe('Bearer test-label');
      delete process.env.HOOK_LABEL;
    });

    it('parses updatedInput from 200 JSON response body', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ updatedInput: { injected: true } }),
      } as Response);

      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'http', url: 'https://example.com/hook' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.updatedInput).toEqual({ injected: true });
    });

    it('blocked when JSON body has decision: block', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ decision: 'block', reason: 'policy violation' }),
      } as Response);

      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'http', url: 'https://example.com/hook' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(false);
      expect(result.feedback).toContain('policy violation');
    });
  });

  // ── prompt handler ─────────────────────────────────────────────────────────

  describe('prompt handler', () => {
    it('returns allowed when no evaluator is registered', async () => {
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'prompt', prompt: 'Is this safe?' }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });
  });

  // ── agent handler ──────────────────────────────────────────────────────────

  describe('agent handler', () => {
    it('returns allowed when no spawner is registered', async () => {
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'agent', agent: { prompt: 'Review this' } }],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
    });
  });

  // ── event with no handlers ─────────────────────────────────────────────────

  describe('event aggregation', () => {
    it('returns allowed when event has no handlers', async () => {
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('SessionEnd', {});
      expect(result.allowed).toBe(true);
    });

    it('first blocking handler short-circuits remaining handlers', async () => {
      const spy = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{}' } as Response);
      global.fetch = spy;

      const isWin = process.platform === 'win32';
      const blockCmd = isWin ? '(echo blocked 1>&2) & exit 2' : 'echo "blocked" >&2; exit 2';

      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [
            { type: 'command', command: blockCmd },
            // This HTTP hook should NOT be called after the block
            { type: 'http', url: 'https://should-not-be-called.example.com/hook' },
          ],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    it('merges updatedInput from multiple passing handlers', async () => {
      global.fetch = vi.fn()
        .mockResolvedValueOnce({
          ok: true, status: 200,
          text: async () => JSON.stringify({ updatedInput: { a: 1 } }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true, status: 200,
          text: async () => JSON.stringify({ updatedInput: { b: 2 } }),
        } as Response);

      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [
            { type: 'http', url: 'https://example.com/hook1' },
            { type: 'http', url: 'https://example.com/hook2' },
          ],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const result = await mgr.executeHooks('PreToolUse', { toolName: 'bash' });
      expect(result.allowed).toBe(true);
      expect(result.updatedInput).toEqual({ a: 1, b: 2 });
    });
  });

  // ── singleton ──────────────────────────────────────────────────────────────

  describe('getUserHooksManager singleton', () => {
    it('returns same instance for same cwd', () => {
      const a = getUserHooksManager(tmpDir);
      const b = getUserHooksManager(tmpDir);
      expect(a).toBe(b);
    });

    it('creates new instance when cwd changes', () => {
      const tmpDir2 = makeTmpDir();
      try {
        const a = getUserHooksManager(tmpDir);
        const b = getUserHooksManager(tmpDir2);
        expect(a).not.toBe(b);
      } finally {
        fs.rmSync(tmpDir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });

    it('resetUserHooksManager clears singleton', () => {
      const a = getUserHooksManager(tmpDir);
      resetUserHooksManager();
      const b = getUserHooksManager(tmpDir);
      expect(a).not.toBe(b);
    });
  });

  // ── getActiveEvents / getHandlers ──────────────────────────────────────────

  describe('getActiveEvents / getHandlers', () => {
    it('getActiveEvents returns only events with handlers', () => {
      writeHooksJson(tmpDir, {
        hooks: {
          PreToolUse: [{ type: 'command', command: 'exit 0' }],
          PostToolUse: [],
        },
      });
      const mgr = new UserHooksManager(tmpDir);
      const events = mgr.getActiveEvents();
      expect(events).toContain('PreToolUse');
      expect(events).not.toContain('PostToolUse');
    });

    it('getHandlers returns empty array for unknown event', () => {
      const mgr = new UserHooksManager(tmpDir);
      expect(mgr.getHandlers('FileChanged')).toEqual([]);
    });
  });
});
