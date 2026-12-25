/**
 * E1-23: saved sessions grew forever — `cleanupOldSessions()` and the
 * `pruneAfterDays` field of the daily maintenance had no caller.
 * CODEBUDDY_SESSION_RETENTION_DAYS (unset = keep everything) now deletes, at
 * each start, the sessions unused for longer than that, never the current one.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { SessionStore } from '../../src/persistence/session-store.js';
import { applySessionRetention, getSessionRetentionDays } from '../../src/persistence/session-retention.js';
import { startFakeOpenAIServer } from '../helpers/fake-openai-server.js';
import { removeTestDir } from '../helpers/tmp.js';

const DAY = 24 * 60 * 60 * 1000;
const repo = path.resolve('.');

async function seedSession(sessionsDir: string, name: string, lastAccessedAt: Date): Promise<string> {
  vi.stubEnv('CODEBUDDY_SESSIONS_DIR', sessionsDir);
  const store = new SessionStore({ useSQLite: false });
  const session = await store.createSession(name, 'qwen/qwen3-coder');
  const file = path.join(sessionsDir, `${session.id}.json`);
  const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
  data.lastAccessedAt = lastAccessedAt.toISOString();
  fs.writeFileSync(file, JSON.stringify(data));
  return session.id;
}

describe('session retention', () => {
  let root: string;
  let sessionsDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-session-retention-'));
    sessionsDir = path.join(root, 'sessions');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTestDir(root);
  });

  it('reads only a whole number of days ≥ 1', () => {
    expect(getSessionRetentionDays({})).toBeNull();
    expect(getSessionRetentionDays({ CODEBUDDY_SESSION_RETENTION_DAYS: '30' })).toBe(30);
    for (const bad of ['0', '-3', '1.5', 'thirty', '30d']) {
      expect(getSessionRetentionDays({ CODEBUDDY_SESSION_RETENTION_DAYS: bad })).toBeNull();
    }
  });

  it('deletes sessions unused past the threshold, keeps recent and current ones', async () => {
    const old = await seedSession(sessionsDir, 'old', new Date(Date.now() - 40 * DAY));
    const recent = await seedSession(sessionsDir, 'recent', new Date(Date.now() - 2 * DAY));
    const current = await seedSession(sessionsDir, 'current but old', new Date(Date.now() - 90 * DAY));
    const store = new SessionStore({ useSQLite: false });
    (store as unknown as { currentSessionId: string }).currentSessionId = current;

    const pruned = await applySessionRetention(store, { CODEBUDDY_SESSION_RETENTION_DAYS: '30' });

    expect(pruned).toEqual([old]);
    expect(fs.existsSync(path.join(sessionsDir, `${old}.json`))).toBe(false);
    expect(fs.existsSync(path.join(sessionsDir, `${recent}.json`))).toBe(true);
    expect(fs.existsSync(path.join(sessionsDir, `${current}.json`))).toBe(true);
  });

  it('unset or invalid deletes nothing', async () => {
    const old = await seedSession(sessionsDir, 'old', new Date(Date.now() - 400 * DAY));
    const store = new SessionStore({ useSQLite: false });
    expect(await applySessionRetention(store, {})).toEqual([]);
    expect(await applySessionRetention(store, { CODEBUDDY_SESSION_RETENTION_DAYS: '0' })).toEqual([]);
    expect(fs.existsSync(path.join(sessionsDir, `${old}.json`))).toBe(true);
  });

  async function runHeadless(extraEnv: Record<string, string>): Promise<number | null> {
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'project');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    const fake = await startFakeOpenAIServer(() => ({ text: 'ok' }));
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, LANG: 'C.UTF-8', NO_COLOR: '1', LOG_LEVEL: 'error',
      CODEBUDDY_PROVIDER: 'grok', CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts',
      CODEBUDDY_SESSIONS_DIR: sessionsDir, ...extraEnv,
    };
    const child = spawn(process.execPath, [path.join(repo, 'node_modules/tsx/dist/cli.mjs'), path.join(repo, 'src/index.ts'),
      '-p', 'Dis ok.', '--api-key', 'fixture', '--base-url', fake.baseURL, '--model', 'qwen/qwen3-coder',
      '--max-tool-rounds', '1', '--no-self-heal', '--no-cache', '--output-format', 'text'],
    { cwd: workspace, env, stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 50_000);
    const [status] = await once(child, 'exit') as [number | null];
    clearTimeout(timer);
    await fake.close();
    return status;
  }

  it('a real `buddy -p` start applies the retention', async () => {
    const old = await seedSession(sessionsDir, 'old', new Date(Date.now() - 40 * DAY));
    const recent = await seedSession(sessionsDir, 'recent', new Date(Date.now() - 2 * DAY));

    expect(await runHeadless({})).toBe(0);
    expect(fs.existsSync(path.join(sessionsDir, `${old}.json`))).toBe(true);

    expect(await runHeadless({ CODEBUDDY_SESSION_RETENTION_DAYS: '30' })).toBe(0);
    const left = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    expect(left).not.toContain(`${old}.json`);
    expect(left).toContain(`${recent}.json`);
    // the two headless runs each saved their own session
    expect(left).toHaveLength(3);
  }, 120_000);
});
