import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
// Résolu depuis le dépôt : le cwd de l'enfant est sous os.tmpdir(), où 'tsx' n'existe pas.
const tsxLoader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
let dir: string; let home: string; let project: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-')); home = path.join(dir, 'home'); project = path.join(dir, 'project'); fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true }); fs.mkdirSync(project); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const content of ['{corrupted settings json', 'null', '[]']) {
  it(`reports invalid home settings ${content} without changing the file`, () => {
    const file = path.join(home, '.codebuddy/settings.json'); fs.writeFileSync(file, content);
    const result = spawnSync(process.execPath, ['--import', tsxLoader, cli, 'doctor', '--offline', '--json'], { cwd: project, env: { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_HOME: path.join(home, '.codebuddy') }, encoding: 'utf8', timeout: 20000 });
    expect(result.error?.message).toBeUndefined();
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    expect(report.summary.errors).toBeGreaterThan(0);
    expect(JSON.stringify(report)).toMatch(/settings\.json/); expect(fs.readFileSync(file, 'utf8')).toBe(content); expect(fs.existsSync(file + '.bak')).toBe(false);
  }, 30000);
}
