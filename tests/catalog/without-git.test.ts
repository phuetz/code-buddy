import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { generateCatalog } from '../../src/catalog/generate.js';
const cli = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
// Résolu depuis le dépôt : le cwd de l'enfant est sous os.tmpdir(), où 'tsx' n'existe pas.
const tsxLoader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-no-git-')); fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/index.ts'), "program.command('fixture');\n");
  vi.stubEnv('GIT_CEILING_DIRECTORIES', path.dirname(dir));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });
it('scans declarations without inventing a Git revision', () => {
  const catalog = generateCatalog(dir); expect(catalog.commit).toBe('unknown'); expect(catalog.entries).toContainEqual(expect.objectContaining({ name: 'fixture' }));
  expect(catalog.entries.every(entry => entry.sources.every(source => source.commit === 'unknown'))).toBe(true);
});
for (const command of ['generate', 'coverage']) {
  it(`runs catalog ${command} outside Git via the real CLI`, () => {
    const result = spawnSync(process.execPath, ['--import', tsxLoader, cli, 'catalog', command, '--json'], { cwd: dir, env: process.env, encoding: 'utf8', timeout: 15000 });
    expect(result.error?.message).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow(); expect(result.stderr).not.toMatch(/fatal: not a git repository|Unhandled promise rejection/);
  }, 20000);
}
