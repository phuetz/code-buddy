import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HelpEntry } from '../helpers/help-inventory-walker.js';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const walker = path.join(root, 'tests/helpers/help-inventory-walker.ts');
// A bounded detector for common French wording; it does not certify arbitrary languages.
const french = /[àâçéèêëîïôùûüœ]|\b(?:afficher|affiche|ajouter|ajoute|supprimer|supprime|liste|lister|fichier|dossier|rapport|depuis|sans|avec|pour|dans|vers|toutes|aucun|aucune|veuillez|erreur|activer|choisir|serveurs|regles|derniere|courant|disponible|commandes|sortie|copier|chemin|sujet)\b/i;

function descriptionText(help: string): string {
  // These two literals refer to real content/defaults, not CLI descriptions.
  return help.replaceAll('Mémoire collective', 'Collective Memory')
    .replaceAll('(default: "français")', '(default: "French")');
}

describe('public CLI help language', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'help-inventory-'));
  mkdirSync(path.join(home, 'runtime'), { mode: 0o700 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEBUDDY_HOME: path.join(home, '.codebuddy'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_RUNTIME_DIR: path.join(home, 'runtime'),
    NO_COLOR: '1',
  };
  delete env.FORCE_COLOR;
  let entries: HelpEntry[] = [];
  let elapsedMs = Number.POSITIVE_INFINITY;

  // One CLI process walks the whole tree: one process per command took minutes.
  beforeAll(async () => {
    const out = path.join(home, 'help-inventory.json');
    const started = Date.now();
    await execFileAsync(process.execPath, [tsx, walker, out],
      { cwd: root, env, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
    elapsedMs = Date.now() - started;
    entries = JSON.parse(readFileSync(out, 'utf8')) as HelpEntry[];
  }, 60_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('checks the help of every discoverable command and subcommand', () => {
    const seen = new Set(entries.map(entry => entry.args.join(' ')));
    expect(elapsedMs).toBeLessThan(60_000);
    expect(seen.size).toBeGreaterThan(700);
    for (const command of ['policy repair', 'film from-prompt', 'assistant benchmark']) {
      expect(seen.has(command)).toBe(true);
    }
    expect(entries.filter(entry => entry.exitCode !== 0).map(entry => entry.args.join(' '))).toEqual([]);
    const failures: string[] = [];
    for (const { args, stdout } of entries) {
      for (const line of descriptionText(stdout).split('\n')) {
        if (french.test(line)) failures.push(`${args.join(' ') || 'buddy'}: ${line.trim()}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('matches the help printed by a fresh CLI process', async () => {
    const sample = [[], ['import'], ['explain'], ['policy', 'repair'], ['mcp', 'profile', 'create']];
    await Promise.all(sample.map(async (args) => {
      const { stdout } = await execFileAsync(process.execPath,
        [tsx, path.join(root, 'src/index.ts'), ...args, args.length ? '--help' : '--help-all'],
        { cwd: root, env, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
      const walked = entries.find(entry => entry.args.join(' ') === args.join(' '));
      expect(walked?.stdout, args.join(' ') || 'buddy').toBe(stdout);
      if (args.length === 0) {
        expect(stdout).toContain('Getting started:');
      } else {
        expect(stdout).not.toContain('Getting started:');
      }
    }));
  }, 60_000);

  it('uses its temporary profile for child processes', async () => {
    const { stdout } = await execFileAsync(process.execPath, ['-e',
      'process.stdout.write(JSON.stringify([process.env.HOME, process.env.USERPROFILE, process.env.CODEBUDDY_HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME, process.env.XDG_DATA_HOME, process.env.XDG_STATE_HOME, process.env.XDG_RUNTIME_DIR]))'], { env });
    expect(JSON.parse(stdout)).toEqual([
      home, home, path.join(home, '.codebuddy'), path.join(home, 'config'),
      path.join(home, 'cache'), path.join(home, 'data'), path.join(home, 'state'), path.join(home, 'runtime'),
    ]);
  });

  it('detects representative French descriptions', () => {
    for (const label of ['Afficher le rapport', 'Dossier source', 'aucune option', 'écrire les règles']) {
      expect(french.test(label)).toBe(true);
    }
  });
});
