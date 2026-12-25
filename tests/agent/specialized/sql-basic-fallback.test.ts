import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SQLAgent } from '../../../src/agent/specialized/sql-agent.js';
const { alasqlImported } = vi.hoisted(() => ({ alasqlImported: vi.fn() }));
vi.mock('better-sqlite3', () => { throw new Error('SQLite indisponible pour ce test'); });
// The basic parser is reached only when both SQLite implementations are absent.
// The real WASM fallback is exercised in sql-agent-portable.test.ts.
vi.mock('sql.js', () => { throw new Error('SQLite portable indisponible pour ce test'); });
vi.mock('alasql', () => { alasqlImported(); return { default: vi.fn() }; });
let cwd: string;
let dir: string;
let agent: SQLAgent;
beforeEach(async () => {
  cwd = process.cwd(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-fallback-')); process.chdir(dir);
  fs.writeFileSync('people.csv', 'name,age\nAda,37\nLin,29\n');
  agent = new SQLAgent();
});
afterEach(async () => { await agent.cleanup(); process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
it('announces the basic engine actually used without importing AlaSQL', async () => {
  const initialized = vi.spyOn(agent, 'emit'); await agent.initialize();
  expect(agent.isReady()).toBe(true);
  expect(initialized).toHaveBeenCalledWith('initialized', expect.objectContaining({ engine: 'basic' }));
  expect(alasqlImported).not.toHaveBeenCalled();
});
it('queries CSV data with the basic engine after SQLite import fails', async () => {
  await agent.initialize();
  const result = await agent.execute({ action: 'query', inputFiles: ['people.csv'], params: { query: 'SELECT name FROM people WHERE age > 30' } });
  expect(result.success, result.error).toBe(true);
  expect(result.data).toMatchObject({ columns: ['name'], rows: [['Ada']] });
});
it('keeps file guards and blocks ATTACH when SQLite is unavailable', async () => {
  await agent.initialize();
  const attached = await agent.execute({ action: 'query', params: { query: "ATTACH DATABASE 'other.db' AS ext" } });
  expect(attached.success).toBe(false); expect(fs.existsSync('other.db')).toBe(false);
  fs.mkdirSync('.codebuddy'); fs.writeFileSync('.codebuddy/codex-auth.json', '{"token":"SYNTHETIC"}');
  expect((await agent.execute({ action: 'query', inputFiles: ['.codebuddy/codex-auth.json'], params: { query: 'SELECT * FROM codex_auth' } })).success).toBe(false);
});
it('reports that database input needs SQLite instead of interpreting the file as text', async () => {
  await agent.initialize(); fs.writeFileSync('people.sqlite', 'unopened fixture');
  const result = await agent.execute({ action: 'query', inputFiles: ['people.sqlite'], params: { query: 'SELECT * FROM people' } });
  expect(result.success).toBe(false); expect(result.error).toBe('SQLite files require better-sqlite3');
});
