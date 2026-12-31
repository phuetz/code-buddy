/** An interrupted or concurrent migration never leaves the database unusable. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '../../src/database/database-manager.js';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/database/schema.js';
import { makeTmpDir, removeTestDirAsync, repoScratchRoot } from '../helpers/tmp.js';

describe('database migrations', () => {
  let dir: string;
  let dbPath: string;
  const original = { ...MIGRATIONS };

  beforeEach(() => {
    dir = makeTmpDir('migration-', repoScratchRoot(process.cwd()));
    dbPath = path.join(dir, 'state.db');
  });
  afterEach(async () => {
    Object.assign(MIGRATIONS, original);
    await removeTestDirAsync(dir);
  });

  const start = async (): Promise<number> => {
    const manager = new DatabaseManager({ dbPath });
    manager.on('error', () => undefined);
    try {
      await manager.initialize();
      return manager.getDatabaseStats().version;
    } finally {
      manager.close();
    }
  };
  /** Files of this database that the process still holds open (Linux only). */
  const openHandles = (): string[] => process.platform !== 'linux' ? [] : fs.readdirSync('/proc/self/fd').flatMap((fd) => {
    try {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      return target.startsWith(dbPath) ? [target] : [];
    } catch {
      return [];
    }
  });
  const columns = (): string[] => {
    const db = new Database(dbPath);
    try {
      return (db.pragma('table_info(sessions)') as Array<{ name: string }>).map((column) => column.name);
    } finally {
      db.close();
    }
  };

  it('undoes a migration that fails halfway, then succeeds at the next start', async () => {
    MIGRATIONS[2] = `${original[2]}\nINSERT INTO table_that_does_not_exist VALUES (1);`;
    await expect(start()).rejects.toThrow(/table_that_does_not_exist/);
    expect(columns()).not.toContain('parent_session_id');
    Object.assign(MIGRATIONS, original);
    expect(await start()).toBe(SCHEMA_VERSION);
    expect(columns()).toContain('parent_session_id');
  });

  it('repairs a database left with the column but not the version', async () => {
    const db = new Database(dbPath);
    db.exec(original[1]!);
    db.exec('INSERT INTO schema_version (version) VALUES (1)');
    db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL');
    db.close();
    expect(await start()).toBe(SCHEMA_VERSION);
    expect(await start()).toBe(SCHEMA_VERSION);
  });

  it('opens one connection when two components start together', async () => {
    const manager = new DatabaseManager({ dbPath });
    manager.on('error', () => undefined);
    const opened = new Set<unknown>();
    let current: unknown = null;
    Object.defineProperty(manager, 'db', {
      get: () => current,
      set: (value: unknown) => { current = value; if (value) opened.add(value); },
    });
    await Promise.all([manager.initialize(), manager.initialize()]);
    expect(opened.size).toBe(1);
    manager.close();
    await manager.initialize();
    expect(manager.isInitialized()).toBe(true);
    manager.close();
  });

  it('gives no connection before the start is finished', async () => {
    const manager = new DatabaseManager({ dbPath });
    const seen: boolean[] = [];
    const look = () => { try { manager.getDatabase(); seen.push(!manager.isInitialized()); } catch { seen.push(false); } };
    manager.on('db:migration', look);
    const opening = manager.initialize();
    let pending = true;
    const poll = (async () => { while (pending) { look(); await Promise.resolve(); } })();
    try {
      await opening;
    } finally {
      pending = false;
      await poll;
    }
    expect(seen).not.toContain(true);
    expect(seen.length).toBeGreaterThan(SCHEMA_VERSION);
    expect(manager.getDatabase().pragma('foreign_keys', { simple: true })).toBe(1);
    manager.close();
  });

  it('stays closed when it is closed at any moment of the start, and can start again', async () => {
    for (let steps = 0; steps < 12; steps++) {
      const manager = new DatabaseManager({ dbPath });
      manager.on('error', () => undefined);
      const opening = manager.initialize().then(() => 'open', (error: Error) => error.message);
      for (let i = 0; i < steps; i++) await Promise.resolve();
      const finished = manager.isInitialized();
      manager.close();
      const outcome = await opening;
      if (!finished) expect(outcome, `after ${steps} steps`).toMatch(/closed/);
      expect(manager.isInitialized(), `after ${steps} steps`).toBe(false);
      expect(() => manager.getDatabase()).toThrow(/not initialized/);
      expect(openHandles(), `after ${steps} steps`).toEqual([]);
      await manager.initialize();
      expect(manager.getDatabaseStats().version).toBe(SCHEMA_VERSION);
      manager.close();
    }
  });

  it('keeps a usable connection when a listener of the start fails', async () => {
    const manager = new DatabaseManager({ dbPath });
    manager.on('error', () => undefined);
    manager.once('db:initialized', () => { throw new Error('listener'); });
    await manager.initialize();
    expect(manager.getDatabase().open).toBe(true);
    manager.close();
    expect(openHandles()).toEqual([]);
  });

  it('stops waiting for another process as soon as it is closed', async () => {
    const holder = new Database(dbPath);
    holder.exec('CREATE TABLE held (x); BEGIN EXCLUSIVE');
    const manager = new DatabaseManager({ dbPath });
    manager.on('error', () => undefined);
    const opening = manager.initialize().then(() => 'open', (error: Error) => error.message);
    try {
      await new Promise((done) => setTimeout(done, 100));
      const closedAt = Date.now();
      manager.close();
      expect(await opening).toMatch(/closed before/);
      expect(Date.now() - closedAt).toBeLessThan(2_000);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
  }, 20_000);

  it('gives no connection after a failed start, and can start again', async () => {
    MIGRATIONS[2] = 'INSERT INTO table_that_does_not_exist VALUES (1);';
    const manager = new DatabaseManager({ dbPath });
    manager.on('error', () => undefined);
    await expect(manager.initialize()).rejects.toThrow(/table_that_does_not_exist/);
    expect(() => manager.getDatabase()).toThrow(/not initialized/);
    Object.assign(MIGRATIONS, original);
    await manager.initialize();
    expect(manager.getDatabaseStats().version).toBe(SCHEMA_VERSION);
    manager.close();
  });

  it('lets several processes open a new database together', async () => {
    const module = pathToFileURL(path.resolve('src/database/database-manager.ts')).href;
    const at = Date.now() + 4_000;
    // Same instant for all, so that they read the same starting version.
    const script = `const {DatabaseManager}=await import(${JSON.stringify(module)});`
      + `const m=new DatabaseManager({dbPath:${JSON.stringify(dbPath)}});m.on('error',()=>{});`
      + `while(Date.now()<${at});await m.initialize();console.log('version '+m.getDatabaseStats().version);m.close();`;
    const run = () => new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: process.cwd() });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.on('close', () => resolve(output));
    });
    for (const output of await Promise.all(Array.from({ length: 6 }, run))) {
      expect(output).toContain(`version ${SCHEMA_VERSION}`);
    }
  }, 60_000);
});
