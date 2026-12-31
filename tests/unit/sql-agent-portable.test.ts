import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLAgent } from '../../src/agent/specialized/sql-agent.js';
import type { SQLQueryResult } from '../../src/agent/specialized/types.js';

// Exercise the real WASM engine when the native module cannot load.
vi.mock('better-sqlite3', () => { throw new Error('native binding unavailable'); });

let root: string | undefined;
const originalCwd = process.cwd();
afterEach(async () => {
  process.chdir(originalCwd);
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function portableAgent() {
  const agent = new SQLAgent();
  const initialized = vi.spyOn(agent, 'emit');
  await agent.initialize();
  expect(initialized).toHaveBeenCalledWith('initialized', { engine: 'sql.js' });
  return agent;
}

describe('SQLAgent portable SQLite fallback', () => {
  it('runs real grouping, numeric aggregates and nulls without native bindings', async () => {
    const agent = await portableAgent();
    const result = await agent.execute({
      action: 'query',
      params: { tableName: 'sales', query: 'SELECT region, SUM(amount) AS total FROM sales GROUP BY region ORDER BY total DESC' },
      data: [{ region: 'north', amount: 10 }, { region: 'north', amount: 2 }, { region: 'south', amount: 3 }, { region: 'south', amount: null }],
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ columns: ['region', 'total'], rows: [['north', 12], ['south', 3]], rowCount: 2 });
    await agent.cleanup();
  });

  it('joins JSON files and exports CSV through the agent actions', async () => {
    root = await mkdtemp(join(tmpdir(), 'cb-portable-sql-'));
    const users = join(root, 'users.json');
    const orders = join(root, 'orders.json');
    await writeFile(users, JSON.stringify([{ id: 1, name: 'Ada' }, { id: 2, name: 'Bob' }]));
    await writeFile(orders, JSON.stringify([{ user_id: 1, amount: 4 }, { user_id: 1, amount: 6 }]));
    // File operations are confined to the workspace captured by the agent.
    process.chdir(root);
    const agent = await portableAgent();
    const result = await agent.execute({ action: 'query', inputFiles: [users, orders], params: {
      query: 'SELECT u.name, SUM(o.amount) AS total FROM users u JOIN orders o ON u.id = o.user_id GROUP BY u.name',
    } });
    expect(result.success).toBe(true);
    expect((result.data as SQLQueryResult).rows).toEqual([['Ada', 10]]);
    const exported = await agent.execute({ action: 'export', inputFiles: [users], outputFile: join(root, 'out.csv'), params: { query: 'SELECT name FROM users ORDER BY id' } });
    expect(exported.success).toBe(true);
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(root, 'out.csv'), 'utf8')).toBe('name\nAda\nBob');
    await agent.cleanup();
  });

  it('preserves empty result columns and discards each query’s transient tables', async () => {
    const agent = await portableAgent();
    const first = await agent.execute({ action: 'query', data: [{ id: 1 }], params: { tableName: 'items', query: 'SELECT id FROM items WHERE id > 3' } });
    expect(first.data).toMatchObject({ columns: ['id'], rows: [], rowCount: 0 });
    const second = await agent.execute({ action: 'query', params: { query: 'SELECT * FROM items' } });
    expect(second.success).toBe(false);
    expect(second.error).toContain('no such table');
    await agent.cleanup();
  });

  it('requires a single statement while allowing a semicolon in a value', async () => {
    const agent = await portableAgent();
    const query = (sql: string) => agent.execute({ action: 'query', data: [{ id: 1 }], params: { query: sql } });
    try {
      expect((await query('SELECT 1; SELECT 2')).success).toBe(false);
      expect((await query("SELECT 'a;b'; -- done")).success).toBe(true);
    } finally {
      await agent.cleanup();
    }
  });

  it('keeps the portable engine read-only even for a WITH-prefixed mutation', async () => {
    const agent = await portableAgent();
    const result = await agent.execute({ action: 'query', data: [{ id: 1 }], params: {
      tableName: 'items', query: 'WITH selected AS (SELECT 1) DELETE FROM items RETURNING id',
    } });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/readonly|read-only/i);
    await agent.cleanup();
  });
});
