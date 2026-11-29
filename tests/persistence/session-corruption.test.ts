import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../../src/persistence/session-store.js';
const entry = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
let dir: string;
const session = { id: 'session_bad', name: 'Altered fixture', model: 'none', workingDirectory: '.', createdAt: '2026-10-25T00:00:00Z', lastAccessedAt: '2026-10-25T00:00:00Z', messages: [] };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-corrupt-'));
  fs.mkdirSync(path.join(dir, 'sessions')); vi.stubEnv('CODEBUDDY_SESSIONS_DIR', path.join(dir, 'sessions'));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });
for (const [name, corruption] of Object.entries({ string: { messages: 'not-an-array' }, nullEntry: { messages: [null] }, content: { messages: [{ type: 'user', content: 42 }] }, dates: { lastAccessedAt: 'invalid' } })) {
  it(`omits a session with ${name} corruption without changing its bytes`, async () => {
    const file = path.join(dir, 'sessions/session_bad.json'); const raw = JSON.stringify({ ...session, ...corruption }); fs.writeFileSync(file, raw);
    const store = new SessionStore({ useSQLite: false });
    expect(store.listSessions()).toEqual([]);
    expect(await store.loadSession('session_bad')).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });
}
it('reports a malformed session through the real CLI without an unhandled rejection', () => {
  fs.writeFileSync(path.join(dir, 'sessions/session_bad.json'), JSON.stringify({ ...session, messages: 'not-an-array' }));
  const child = spawnSync(process.execPath, ['--import', 'tsx', entry, 'session', 'resume', 'session_bad'], {
    env: { ...process.env, NODE_ENV: 'development', LOG_LEVEL: 'warn', HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), CODEBUDDY_HOME: path.join(dir, '.codebuddy') },
    encoding: 'utf8', timeout: 15000,
  });
  const output = child.stdout + child.stderr;
  expect(child.error?.message).toBeUndefined();
  expect(output).not.toMatch(/Unhandled promise rejection|\.filter is not a function|Invalid Date/);
  expect(child.status, output.slice(-2000)).toBe(1);
  expect(output).toMatch(/invalid session|corrupt|altér|not an array/i);
}, 20000);
