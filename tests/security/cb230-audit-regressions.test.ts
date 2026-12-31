import { directoryLink } from '../setup/platform-fixtures.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import { UserHooksManager } from '../../src/hooks/user-hooks.js';
import { getTrustFolderManager, resetTrustFolderManager } from '../../src/security/trust-folders.js';
import { ShellEnvPolicy } from '../../src/security/shell-env-policy.js';
import { resolveBashInjections } from '../../src/skills/bash-injection.js';
import { logger } from '../../src/utils/logger.js';
import { createUserToken, generateToken } from '../../src/server/auth/jwt.js';
import { SessionStore } from '../../src/persistence/session-store.js';
import {
  canAccessResumeSession, continueResumeSession, loadResumeSession, listResumeSessions,
  requireResumeAccess, setResumeSessionStoreFactoryForTests, setResumeTurnRunnerForTests,
  drainSessionTurnQueueForTests, resetSessionTurnQueueForTests,
} from '../../src/server/mobile/resume-sessions.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeWorkspaceIsolation, resetWorkspaceIsolation, WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';

const SECRET = 'audit-fixture-jwt-secret-only';
let root: string;
let project: string;
const originalTTY = process.stdin.isTTY;
function hooks(dir: string, event: string, command: string): UserHooksManager {
  fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.codebuddy', 'hooks.json'), JSON.stringify({ hooks: { [event]: [{ type: 'command', command }] } }));
  return new UserHooksManager(dir);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb230-audit-'));
  project = path.join(root, 'project');
  fs.mkdirSync(project);
  resetTrustFolderManager();
  initializeWorkspaceIsolation({ directory: project });
  ConfirmationService.getInstance().resetSession();
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'false');
  vi.stubEnv('CODEBUDDY_OWNER_USER_ID', '');
  vi.stubEnv('JWT_SECRET', SECRET);
});
afterEach(async () => {
  await drainSessionTurnQueueForTests();
  resetSessionTurnQueueForTests();
  setResumeSessionStoreFactoryForTests(null);
  setResumeTurnRunnerForTests(null);
  ConfirmationService.getInstance().resetSession();
  resetWorkspaceIsolation();
  resetTrustFolderManager();
  Object.defineProperty(process.stdin, 'isTTY', { value: originalTTY, configurable: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('F1 project trust and hook environment', () => {
  it('does not implicitly trust cwd and warns once with approval instructions', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const marker = path.join(root, 'untrusted-canary');
    const manager = hooks(project, 'SessionStart', `echo executed > "${marker}"`);
    await manager.executeHooks('SessionStart', {});
    await manager.executeHooks('SessionStart', {});
    expect(fs.existsSync(marker)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/trusted-folders\.json/);
    getTrustFolderManager().trustFolder(project);
    manager.loadConfig();
    await manager.executeHooks('SessionStart', {});
    expect(fs.readFileSync(marker, 'utf8').trim()).toBe('executed');
    getTrustFolderManager().untrustFolder(project);
    fs.unlinkSync(marker);
    await manager.executeHooks('SessionStart', {});
    expect(fs.existsSync(marker)).toBe(false);
  });
  it('also gates synchronous pre_compact hooks', () => {
    const marker = path.join(root, 'compact-canary');
    const manager = hooks(project, 'pre_compact', `echo executed > "${marker}"`);
    manager.runPreCompact({} as Parameters<UserHooksManager['runPreCompact']>[0]);
    expect(fs.existsSync(marker)).toBe(false);
  });
  it('keeps user hooks executable but strips API keys, including inline placeholders', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'audit-fixture-key');
    const manager = hooks(os.homedir(), 'SessionStart', process.platform === 'win32'
      ? 'node -e "console.log(JSON.stringify({additionalContext:process.env.OPENAI_API_KEY ?? \'absent\'}))"'
      : 'printf \'{"additionalContext":"%s"}\' "${OPENAI_API_KEY:-absent}"');
    const result = await manager.executeHooks('SessionStart', {});
    expect(result.additionalContext).toBe('absent');
    const inline = hooks(os.homedir(), 'SessionStart', process.platform === 'win32'
      ? 'node -e "console.log(JSON.stringify({additionalContext:(process.env.OPENAI_API_KEY ?? \'\') + \'-empty\'}))"'
      : 'printf \'{"additionalContext":"%s-empty"}\' "${OPENAI_API_KEY}"');
    expect((await inline.executeHooks('SessionStart', {})).additionalContext).toBe('-empty');
  });
  it('does not interpolate API keys into HTTP hook headers', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'audit-fixture-key');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, text: async () => '{}' } as unknown as globalThis.Response);
    const dir = os.homedir();
    fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.codebuddy', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ type: 'http', url: 'https://example.invalid/hook', headers: { Authorization: 'Bearer ${OPENAI_API_KEY}' } }] } }));
    await new UserHooksManager(dir).executeHooks('SessionStart', {});
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('audit-fixture-key');
  });
  it('strips API keys from synchronous hooks too', () => {
    vi.stubEnv('OPENAI_API_KEY', 'audit-fixture-key');
    const manager = hooks(os.homedir(), 'pre_compact', process.platform === 'win32'
      ? 'node -e "console.log(process.env.OPENAI_API_KEY ?? \'absent\')"'
      : 'printf "%s" "${OPENAI_API_KEY:-absent}"');
    expect(manager.runPreCompact({} as Parameters<UserHooksManager['runPreCompact']>[0])).toBe('absent');
  });
});

describe('F2 resume authorization', () => {
  it('rejects a valid avatar-only JWT before invoking the route', () => {
    const token = generateToken({ sub: 'intruder', scopes: ['avatar:read'] as never }, SECRET);
    const req = { headers: { authorization: `Bearer ${token}` } } as Request;
    const json = vi.fn(); const status = vi.fn(() => ({ json })); const next = vi.fn();
    requireResumeAccess(req, { status } as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(403);
  });
  it('accepts dedicated sessions scope and admin', () => {
    for (const scopes of [['sessions'], ['admin']] as const) {
      const req = { headers: { authorization: `Bearer ${createUserToken('owner', [...scopes], SECRET)}` } } as Request;
      const next = vi.fn();
      requireResumeAccess(req, { status: vi.fn() } as unknown as Response, next);
      expect(next).toHaveBeenCalledOnce();
    }
  });
  it('fails closed on unowned sessions even with an authorizedUserIds list', () => {
    expect(canAccessResumeSession({ metadata: { authorizedUserIds: ['intruder'] } }, 'intruder', {})).toBe(false);
    expect(canAccessResumeSession({ metadata: { authorizedUserIds: ['intruder'] } }, 'intruder', { CODEBUDDY_OWNER_USER_ID: 'owner' })).toBe(false);
    expect(canAccessResumeSession({ metadata: {} }, 'owner', { CODEBUDDY_OWNER_USER_ID: 'owner' })).toBe(true);
  });
  it('cannot list, read, continue or claim an unowned session without configured owner', async () => {
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', path.join(root, 'sessions'));
    const store = new SessionStore({ useSQLite: false });
    setResumeSessionStoreFactoryForTests(() => store);
    const runner = vi.fn(async () => ({ reply: 'fixture reply' }));
    setResumeTurnRunnerForTests(runner);
    const session = await store.createSession('CLI fixture', 'fixture');
    session.messages = [{ type: 'user', content: 'fixture private transcript' }];
    await store.saveSession(session);
    const listed = await listResumeSessions('intruder');
    const loaded = await loadResumeSession(session.id, 'intruder');
    const continued = await continueResumeSession(session.id, 'intruder', 'steal');
    const owner = (await store.loadSession(session.id))?.metadata?.ownerUserId;
    expect({ listed, loaded, continued, owner }).toEqual({ listed: [], loaded: null, continued: { error: 'not_found' }, owner: undefined });
    expect(runner).not.toHaveBeenCalled();
    expect((await store.loadSession(session.id))?.metadata?.ownerUserId).toBeUndefined();
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'owner');
    expect(await continueResumeSession(session.id, 'intruder', 'steal')).toEqual({ error: 'not_found' });
    expect(await continueResumeSession(session.id, 'owner', 'continue')).toMatchObject({ authorUserId: 'owner' });
    expect((await store.loadSession(session.id))?.metadata?.ownerUserId).toBe('owner');
  });
});

describe('F3 skill command validation and environment', () => {
  let skillFile: string;
  beforeEach(() => {
    skillFile = path.join(project, 'SKILL.md');
    fs.writeFileSync(skillFile, 'fixture');
    getTrustFolderManager().trustFolder(project);
  });
  it.each(['printenv OPENAI_API_KEY', '/usr/bin/printenv OPENAI_API_KEY', 'command printenv OPENAI_API_KEY', 'echo $OPENAI_API_KEY', 'echo ${OPENAI_API_KEY}', 'env', 'set'])('refuses environment inspection: %s', (command) => {
    vi.stubEnv('OPENAI_API_KEY', 'audit-fixture-key');
    const blocked = resolveBashInjections('!`' + command + '`', project, skillFile).startsWith('<!-- bash blocked:');
    expect(blocked).toBe(true);
  });
  it('filters the actual child environment and keeps ordinary commands usable', () => {
    vi.stubEnv('OPENAI_API_KEY', 'audit-fixture-key');
    fs.writeFileSync(path.join(project, 'env-check.cjs'), "process.stdout.write(String(Object.keys(process.env).includes('OPENAI_API_KEY')));");
    expect(resolveBashInjections('!`node env-check.cjs`', project, skillFile)).toBe('false');
    expect(resolveBashInjections('!`echo fixture-ok`', project, skillFile)).toBe('fixture-ok');
    expect(resolveBashInjections('!`cat ~/.ssh/id_rsa`', project, skillFile)).toContain('bash blocked:');
  });
});

describe('F4 hook input stays data', () => {
  it('does not execute shell substitution from TOOL_INPUT', async () => {
    const marker = path.join(root, 'input-canary');
    const note = process.platform === 'win32' ? `& echo ran > "${marker}" &` : `$(touch ${marker})`;
    const input = { note, quotes: '\'"&|% !' };
    const manager = hooks(os.homedir(), 'SessionStart', process.platform === 'win32'
      ? 'node -e "console.log(JSON.stringify({additionalContext:process.env.TOOL_INPUT}))"'
      : 'echo $TOOL_INPUT');
    const result = await manager.executeHooks('SessionStart', { toolInput: input });
    expect(result.allowed).toBe(true);
    if (process.platform === 'win32') expect(result.additionalContext).toBe(JSON.stringify(input));
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('F5 scoped headless writes', () => {
  it('does not approve an external create through allOperations', async () => {
    const service = ConfirmationService.getInstance();
    service.setSessionFlag('allOperations', true);
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const result = await service.requestConfirmation({ operation: 'Create file', filename: path.join(root, 'outside.txt') }, 'file');
    expect(result.confirmed).toBe(false);
  });
  it('does not approve a symlink escape through allOperations', async () => {
    fs.symlinkSync(root, path.join(project, 'escape'), directoryLink);
    const service = ConfirmationService.getInstance();
    service.setSessionFlag('allOperations', true);
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    expect((await service.requestConfirmation({ operation: 'Create file', filename: path.join(project, 'escape', 'outside.txt') }, 'file')).confirmed).toBe(false);
  });
  it('keeps temporary system directories read-only outside the project', () => {
    const isolation = new WorkspaceIsolation({ workspaceRoot: project });
    expect(isolation.validatePath(path.join(root, 'outside.txt'), 'create', 'write').valid).toBe(false);
    expect(isolation.validatePath(path.join(root, 'outside.txt'), 'view', 'read').valid).toBe(true);
    expect(isolation.validatePath(path.join(project, 'inside.txt'), 'create', 'write').valid).toBe(true);
  });
  it('does not create an external file but allows a project file', async () => {
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    const editor = new TextEditorTool(); editor.setBaseDirectory(project);
    const outside = path.join(root, 'outside.txt');
    expect((await editor.create(outside, 'canary')).success).toBe(false);
    expect(fs.existsSync(outside)).toBe(false);
    const inside = await editor.create(path.join(project, 'inside.txt'), 'canary');
    expect(inside.success, inside.error).toBe(true);
    expect(fs.readFileSync(path.join(project, 'inside.txt'), 'utf8')).toBe('canary');
    editor.dispose();
  });
});

describe('F7 hook failure logging', () => {
  it('does not log arbitrary child output on nonzero exit', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const manager = hooks(os.homedir(), 'SessionStart', 'node -e "console.log(\'motdepasse=audit-fixture-password\'); process.exitCode = 1"');
    await manager.executeHooks('SessionStart', {});
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('audit-fixture-password');
  });
});
describe('F8 proxy credentials', () => {
  it('strips proxy credentials with and without a scheme', () => {
    const env = new ShellEnvPolicy().buildEnv({ HTTP_PROXY: 'user:pass@127.0.0.1:8080', HTTPS_PROXY: 'http://user:pass@host', ALL_PROXY: 'socks5://user:pass@host', http_proxy: 'user@host:80', NO_PROXY: 'localhost,127.0.0.1' });
    expect(env).toEqual({ NO_PROXY: 'localhost,127.0.0.1' });
  });
});
