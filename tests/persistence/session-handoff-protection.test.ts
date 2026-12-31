import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadBetterSqlite3Sync } from '../../src/database/optional-sqlite.js';
import { decryptSessionContent } from '../../src/persistence/session-content.js';
import { writeHandoffSession } from '../../src/persistence/session-handoff.js';
import { listUnifiedSessions, materializeUnifiedSession } from '../../src/persistence/unified-session-index.js';

const turns = [{ role: 'user', text: 'plainmarker sentence' }];
const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('handoff keeps the protections of the session', () => {
  it('encrypts the messages when session encryption is on, and stays encrypted afterwards', async () => {
    vi.stubEnv('SESSION_ENCRYPTION', 'true');
    const dir = tmp();
    const input = { source: 'cowork' as const, sourceId: 'abc', turns };
    const result = await writeHandoffSession(input, { dir });
    const read = () => fs.readFileSync(result.path, 'utf8');
    expect(read()).not.toContain('plainmarker');
    expect(JSON.parse(read()).encrypted).toBe(true);
    expect(decryptSessionContent(JSON.parse(read()).messages)[0]!.content).toBe('plainmarker sentence');
    expect(result.messageCount).toBe(1);
    vi.unstubAllEnvs();
    await writeHandoffSession(input, { dir });
    expect(read()).not.toContain('plainmarker');
  });

  it('keeps the Cowork profile on the materialized session', async () => {
    const dir = tmp();
    const dbPath = path.join(dir, 'cowork.db');
    const db = new (loadBetterSqlite3Sync())(dbPath);
    db.exec('CREATE TABLE sessions(id TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, intelligence TEXT, archived INTEGER); CREATE TABLE messages(session_id TEXT, role TEXT, content TEXT, timestamp INTEGER)');
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,0)').run('xyz', 't', 1, 1, 'cowork', JSON.stringify({ profileId: 'work' }));
    db.prepare('INSERT INTO messages VALUES (?,?,?,?)').run('xyz', 'user', 'hello', 1);
    db.close();
    const options = { sessionsDir: path.join(dir, 'sessions'), coworkDbPath: dbPath };
    expect(await materializeUnifiedSession('cowork-xyz', { ...options, profile: 'work' })).not.toBeNull();
    expect(listUnifiedSessions({ ...options, coworkDbPath: null, profile: 'other' })).toEqual([]);
  });
});
