/**
 * The session file path was `path.join(sessionsDir, `${id}.json`)` with no
 * check. Channel session keys embed the sender id
 * (`${channelType}:${channelId}:${peerId}`), so an id such as
 * `email:inbox:x/../../escaped` wrote `escaped.json` OUTSIDE the sessions
 * directory, and read/delete took the same path.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../../src/persistence/session-store.js';

describe('session ids never leave the sessions directory', () => {
  let root: string;
  let sessionsDir: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-id-escape-'));
    sessionsDir = path.join(root, 'sessions');
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', sessionsDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const session = (id: string) => ({
    id,
    name: 'x',
    workingDirectory: root,
    model: 'fixture-model',
    messages: [],
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  });

  it.each(['email:inbox:x/../../escaped', '../escaped', 'a/../../escaped'])('refuses to save %j', async (id) => {
    const store = new SessionStore({ useSQLite: false });
    await expect(store.saveSession(session(id) as never)).rejects.toThrow(/session id/i);
    expect(fs.existsSync(path.join(root, 'escaped.json'))).toBe(false);
  });

  it('treats an escaping id as absent on read and delete', async () => {
    fs.writeFileSync(path.join(root, 'escaped.json'), JSON.stringify(session('escaped')));
    const store = new SessionStore({ useSQLite: false });
    expect(await store.loadSession('../escaped')).toBeNull();
    expect(await store.deleteSession('../escaped')).toBe(false);
    expect(fs.existsSync(path.join(root, 'escaped.json'))).toBe(true);
  });

  it('still saves a Nostr key whose relay URL stays inside the directory (witness)', async () => {
    const store = new SessionStore({ useSQLite: false });
    await store.saveSession(session('nostr:wss://relay.example.org/:pk123') as never);
    expect(await store.loadSession('nostr:wss://relay.example.org/:pk123')).not.toBeNull();
  });

  it('keeps encoded ids distinct from literal percent sequences in portable filenames', async () => {
    const store = new SessionStore({ useSQLite: false });
    const ids = ['telegram:42:7', 'telegram%3A42%3A7', 'CON', 'a?b*<>|', 'é'.repeat(100)];
    for (const id of ids) await store.saveSession(session(id) as never);
    const files = fs.readdirSync(sessionsDir).filter(name => name.endsWith('.json'));
    expect(files).toHaveLength(ids.length);
    expect(files.every(name => !/[<>:"/\\|?*]/.test(name))).toBe(true);
    expect(files).not.toContain('CON.json');
    expect(files.every(name => Buffer.byteLength(name) < 255)).toBe(true);
    expect(store.listSessions().map(item => item.id).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect((await store.loadSession(id))?.id).toBe(id);
      expect(await store.deleteSession(id)).toBe(true);
      expect(await store.loadSession(id)).toBeNull();
    }
  });

  it.skipIf(process.platform === 'win32')('keeps existing Linux session paths readable and writable', async () => {
    const id = 'nostr:wss://relay.example.org/:pk123';
    const legacy = path.join(sessionsDir, `${id}.json`);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify(session(id)));
    const store = new SessionStore({ useSQLite: false });
    expect((await store.loadSession(id))?.id).toBe(id);
    await store.saveSession({ ...session(id), name: 'updated' } as never);
    expect(JSON.parse(fs.readFileSync(legacy, 'utf8')).name).toBe('updated');
    expect(await store.deleteSession(id)).toBe(true);
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reports corrupt legacy channel files as unreadable', async () => {
    const id = 'telegram:42:7';
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, `${id}.json`), '{');
    const store = new SessionStore({ useSQLite: false });
    expect(await store.readSessionFileState(id)).toMatchObject({ state: 'unreadable' });
  });

  it('never overwrites a legacy literal percent id when another id encodes to its name', async () => {
    const id = 'telegram%3A42%3A7';
    const legacy = path.join(sessionsDir, `${id}.json`);
    fs.mkdirSync(sessionsDir, { recursive: true });
    const content = JSON.stringify(session(id));
    fs.writeFileSync(legacy, content);
    const store = new SessionStore({ useSQLite: false });
    expect((await store.loadSession(id))?.id).toBe(id);
    await expect(store.saveSession(session('telegram:42:7') as never)).rejects.toThrow(/conflicts/);
    expect(fs.readFileSync(legacy, 'utf8')).toBe(content);
  });

  it('still saves a channel key with colons (witness)', async () => {
    const store = new SessionStore({ useSQLite: false });
    await store.saveSession(session('telegram:42:7') as never);
    expect(await store.loadSession('telegram:42:7')).not.toBeNull();
  });
});
