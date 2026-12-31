import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SQLAgent } from '../../src/agent/specialized/sql-agent.js';
import { ExcelAgent } from '../../src/agent/specialized/excel-agent.js';
import { DataAnalysisAgent } from '../../src/agent/specialized/data-analysis-agent.js';
let root: string; let cwd: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-alias-')); fs.mkdirSync(path.join(root, 'ws')); cwd = process.cwd(); process.chdir(path.join(root, 'ws')); });
afterEach(() => { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
describe('workspace aliases cannot reach external files', () => {
  it.skipIf(!canCreateSymlink())('SQL export refuses a dangling symlink before creating its external target', async () => {
    const target = path.join(root, 'outside.json'); fs.symlinkSync(target, 'export.json');
    const sql = new SQLAgent(); await sql.initialize();
    try {
      const result = await sql.execute({ action: 'export', outputFile: 'export.json', params: { query: 'SELECT 1 AS value' } });
      expect(fs.existsSync(target)).toBe(false); expect(result.success).toBe(false);
    } finally { await sql.cleanup(); }
  });
  it('SQL export refuses overwriting an external inode through a hardlink', async () => {
    const target = path.join(root, 'outside.json'); fs.writeFileSync(target, 'original'); fs.linkSync(target, 'export.json');
    const sql = new SQLAgent(); await sql.initialize();
    try {
      const result = await sql.execute({ action: 'export', outputFile: 'export.json', params: { query: 'SELECT 1 AS value' } });
      expect(fs.readFileSync(target, 'utf8')).toBe('original'); expect(result.success).toBe(false);
    } finally { await sql.cleanup(); }
  });
  for (const Agent of [SQLAgent, ExcelAgent, DataAnalysisAgent]) {
    it(`${Agent.name} refuses hardlinked external input`, async () => {
      const extension = Agent === ExcelAgent ? 'csv' : 'json'; const target = path.join(root, `outside.${extension}`);
      fs.writeFileSync(target, extension === 'csv' ? 'value\n42\n' : '[{"value":42}]'); fs.linkSync(target, `alias.${extension}`);
      const agent = new Agent(); await agent.initialize();
      try {
        const result = await agent.execute({ action: Agent === SQLAgent ? 'query' : Agent === ExcelAgent ? 'read' : 'describe', inputFiles: [`alias.${extension}`], params: { query: 'SELECT * FROM alias' } });
        expect(result.success).toBe(false);
      } finally { await agent.cleanup(); }
    });
  }
});
