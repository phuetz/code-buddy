import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SQLAgent } from '../../src/agent/specialized/sql-agent.js';
let root: string; let cwd: string; let agent: SQLAgent;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-native-')); fs.mkdirSync(path.join(root, 'ws')); fs.mkdirSync(path.join(root, 'outside'));
  cwd = process.cwd(); process.chdir(path.join(root, 'ws')); fs.mkdirSync('.git/hooks', { recursive: true });
  agent = new SQLAgent(); await agent.initialize();
});
afterEach(async () => { await agent.cleanup(); process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
describe('SQL read-only allowlist — contre-revue Argon N-01', () => {
  const attempts = [
    ['ATTACH commentaire CR apostrophe exact', (f: string) => `--\r'\nATTACH DATABASE "${f}" AS pwn --'`],
    ['VACUUM commentaire CR crochet exact', (f: string) => `--\r[\nVACUUM INTO '${f}' --]`],
    ['VACUUM crochet vers crochet Git exact', (f: string) => `--\r[\nVACUUM INTO '${f}' --]`],
    ['ATTACH commentaire CR crochet', (f: string) => `--\r[\nATTACH DATABASE '${f}' AS pwn --]`],
    ['ATTACH commentaire CR guillemet', (f: string) => `--\r"\nATTACH DATABASE '${f}' AS "pwn" --"`],
    ['ATTACH commentaire CR accent grave', (f: string) => `--\r\u0060\nATTACH DATABASE '${f}' AS pwn --\u0060`],
    ['VACUUM syntaxe directe', (f: string) => `VACUUM INTO '${f}'`],
    ['ATTACH syntaxe directe', (f: string) => `ATTACH DATABASE '${f}' AS pwn`],
    ['instructions multiples', (f: string) => `SELECT 1; ATTACH DATABASE '${f}' AS pwn`],
    ['PRAGMA écriture', () => 'PRAGMA journal_mode=WAL'],
    ['WITH écriture RETURNING', () => 'WITH x AS (SELECT 1) DELETE FROM input RETURNING value'],
  ] as const;
  for (const [name, sql] of attempts) {
    it(`refuses ${name}`, async () => {
      const file = name.includes('Git') ? path.resolve('.git/hooks/post-checkout') : path.join(root, 'outside', 'result.db');
      const result = await agent.execute({ action: 'query', data: [{ value: 'private fixture' }], params: { tableName: 'input', query: sql(file) } });
      expect(fs.existsSync(file)).toBe(false); expect(result.success, result.error).toBe(false);
    });
  }
  for (const query of ["--\r[\nSELECT * FROM input", '/* hello */ WITH x AS (SELECT * FROM input) SELECT * FROM x', "SELECT 'ATTACH VACUUM PRAGMA' AS text FROM input"]) {
    it(`allows read query ${JSON.stringify(query)}`, async () => {
      const result = await agent.execute({ action: 'query', data: [{ value: 'ok' }], params: { tableName: 'input', query } });
      expect(result.success, result.error).toBe(true);
    });
  }
});
