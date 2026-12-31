import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SQLAgent } from '../../src/agent/specialized/sql-agent.js';
let root: string;
let cwd: string;
let work: string;
let agent: SQLAgent;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-boundary-'));
  work = path.join(root, 'work'); fs.mkdirSync(work);
  cwd = process.cwd(); process.chdir(work);
  agent = new SQLAgent(); await agent.initialize();
});
afterEach(async () => { await agent.cleanup(); process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
function query(sql: string, inputFiles?: string[]) { return agent.execute({ action: 'query', inputFiles, params: { query: sql } }); }
describe('SQLAgent boundaries with real SQLite', () => {
  for (const ext of ['json', 'csv']) {
    it(`treats ${ext} column names as identifiers without executing instructions`, async () => {
      const output = path.join(root, 'injected.db');
      const key = `a" TEXT); ATTACH DATABASE '${output}' AS pwn; CREATE TABLE pwn.t(x TEXT); --`;
      const input = `input.${ext}`;
      fs.writeFileSync(input, ext === 'json' ? JSON.stringify([{ [key]: 'safe' }]) : `"${key.replace(/"/g, '""')}"\nsafe\n`);
      const result = await query('SELECT * FROM input', [input]);
      expect(fs.existsSync(output)).toBe(false);
      expect(result.success, result.error).toBe(true);
      expect(result.data).toMatchObject({ columns: [key], rows: [['safe']] });
    });
  }
  it('quotes in-memory table identifiers', async () => {
    const table = 'odd"table';
    const result = await agent.execute({ action: 'query', params: { query: 'SELECT * FROM "odd""table"', tableName: table }, data: [{ a: 'ok' }] });
    expect(result.success, result.error).toBe(true);
  });
  for (const prefix of ['', '/* harmless */ ', '-- harmless\n']) {
    it(`rejects ATTACH even after ${JSON.stringify(prefix)}`, async () => {
      const output = path.join(root, 'attached.db');
      const result = await query(`${prefix}ATTACH/**/DATABASE '${output}' AS ext`);
      expect(result.success).toBe(false);
      expect(fs.existsSync(output)).toBe(false);
    });
  }
  it('refuses reading a classified credential file inside the workspace', async () => {
    fs.mkdirSync('.codebuddy'); fs.writeFileSync('.codebuddy/codex-auth.json', '{"access_token":"SYNTHETIC_FIXTURE"}');
    expect((await query('SELECT * FROM codex_auth', ['.codebuddy/codex-auth.json'])).success).toBe(false);
  });
  it('refuses loading an ordinary file outside the workspace', async () => {
    const file = path.join(root, 'outside.json'); fs.writeFileSync(file, '[{"value":42}]');
    expect((await query('SELECT * FROM outside', [file])).success).toBe(false);
  });
  it.skipIf(!canCreateSymlink())('refuses reading through a symlink outside the workspace', async () => {
    const file = path.join(root, 'outside.json'); fs.writeFileSync(file, '[{"value":42}]'); fs.symlinkSync(file, 'alias.json');
    expect((await query('SELECT * FROM alias', ['alias.json'])).success).toBe(false);
  });
  for (const target of ['.git/hooks/probe.json', '.codebuddy/settings.json', '../outside.json']) {
    it(`refuses exporting to ${target}`, async () => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const result = await agent.execute({ action: 'export', outputFile: target, params: { query: 'SELECT 1 AS value' } });
      expect(result.success).toBe(false); expect(fs.existsSync(target)).toBe(false);
    });
  }
  it('exports a normal query within the workspace', async () => {
    const result = await agent.execute({ action: 'export', outputFile: 'safe.json', params: { query: 'SELECT 1 AS value' } });
    expect(result.success, result.error).toBe(true); expect(JSON.parse(fs.readFileSync('safe.json', 'utf8'))).toEqual([{ value: 1 }]);
  });
});
