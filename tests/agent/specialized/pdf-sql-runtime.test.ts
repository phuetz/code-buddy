import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { PDFAgent } from '../../../src/agent/specialized/pdf-agent.js';
import { SQLAgent } from '../../../src/agent/specialized/sql-agent.js';
import { makePDF } from '../../helpers/pdf-fixture.js';
let cwd: string;
let dir: string;
beforeEach(() => { cwd = process.cwd(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-sql-')); process.chdir(dir); });
afterEach(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
it('extracts a real two-page PDF with pdf-parse 2.x and preserves page boundaries', async () => {
  fs.writeFileSync('document.pdf', makePDF());
  const agent = new PDFAgent(); await agent.initialize();
  try {
    const result = await agent.execute({ action: 'extract', inputFiles: ['document.pdf'] });
    expect(result.success, result.error).toBe(true);
    expect(result.data).toMatchObject({ metadata: { pageCount: 2 }, pages: [
      { pageNumber: 1, text: expect.stringContaining('Audit PDF first page') },
      { pageNumber: 2, text: expect.stringContaining('Second page with a different length') },
    ] });
  } finally { await agent.cleanup(); }
});
for (const extension of ['sqlite', 'db']) {
  it(`queries a real .${extension} database without modifying it`, async () => {
    const file = `input.${extension}`; const db = new Database(file);
    db.exec('CREATE TABLE people (name TEXT, age INTEGER); INSERT INTO people VALUES (\'Ada\', 37), (\'Lin\', 29)'); db.close();
    const before = fs.readFileSync(file);
    const agent = new SQLAgent(); await agent.initialize();
    try {
      const result = await agent.execute({ action: 'query', inputFiles: [file], params: { query: 'SELECT name, age FROM people ORDER BY age DESC' } });
      expect(result.success, result.error).toBe(true);
      expect(result.data).toMatchObject({ columns: ['name', 'age'], rows: [['Ada', 37], ['Lin', 29]] });
      const write = await agent.execute({ action: 'query', inputFiles: [file], params: { query: "DELETE FROM people" } });
      expect(write.success).toBe(false);
      const tables = await agent.execute({ action: 'tables', inputFiles: [file] });
      expect(tables.success, tables.error).toBe(true);
      expect(tables.data).toMatchObject([{ name: 'people', rowCount: 2 }]);
      const schema = await agent.execute({ action: 'schema', inputFiles: [file], params: { table: 'people' } });
      expect(schema.success, schema.error).toBe(true);
      expect(schema.data).toMatchObject({ name: 'people', columns: [{ name: 'name', type: 'TEXT' }, { name: 'age', type: 'INTEGER' }] });
      expect(fs.readFileSync(file)).toEqual(before);
    } finally { await agent.cleanup(); }
  });
}
