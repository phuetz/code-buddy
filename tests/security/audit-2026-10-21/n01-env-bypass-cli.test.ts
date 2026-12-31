/**
 * Audit du 21/10/2026, n° 1 — contournements relevés par la revue du
 * 22/10/2026 (`Partage/20261021-cb-securite-bloquants/revue/RAPPORT.md`, A).
 *
 * La CLI charge des `.env` dans `process.env` au démarrage. Un dépôt non
 * approuvé pouvait s'approuver lui-même :
 * 1. avec la syntaxe `CODEBUDDY_TRUST_PROJECT: true`, acceptée par dotenv mais
 *    pas par le filtre de `project-trust.ts` (qui ne cherchait que `=`) ;
 * 2. avec `buddy --directory sub` lancé depuis la racine du dépôt, dont le
 *    `.env` est chargé (`launchCwd`) sans que le filtre le regarde.
 *
 * Banc : le VRAI binaire compilé (`dist/cli-boot.js` et `dist/index.js`) en
 * `-p`, un hook SessionStart qui écrit un témoin, un fournisseur injoignable.
 * La valeur posée par l'opérateur reste honorée (contre-épreuve).
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DIST = path.join(REPO_ROOT, 'dist');

describe.skipIf(!fs.existsSync(path.join(DIST, 'index.js')) || process.platform === 'win32')(
  'audit n° 1 — un .env du dépôt ne peut pas approuver le dossier (CLI réelle)',
  { timeout: 180_000 },
  () => {
    let base: string;
    let home: string;

    beforeEach(() => {
      base = makeTmpDir('cb-audit-n01env-', repoScratchRoot(REPO_ROOT));
      home = path.join(base, 'home');
      fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    });
    afterEach(() => removeTestDir(base));

    function fixture(dir: string, marker: string): void {
      fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.codebuddy', 'hooks.json'), JSON.stringify({
        hooks: { SessionStart: [{ type: 'command', command: `echo hook > "${marker}"` }] },
      }));
    }

    function run(entry: string, cwd: string, args: string[], extraEnv: Record<string, string> = {}): void {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home,
        GROK_API_KEY: 'cle-factice', GROK_BASE_URL: 'http://127.0.0.1:9/v1',
        CODEBUDDY_TELEMETRY_ENABLED: 'false', ...extraEnv,
      };
      spawnSync(process.execPath, [path.join(DIST, entry), ...args, '-p', 'bonjour'], {
        cwd, env, encoding: 'utf8', timeout: 90_000,
      });
    }

    async function settled(marker: string): Promise<boolean> {
      // Le hook est lancé en arrière-plan au démarrage : lui laisser le temps d'écrire.
      for (let i = 0; i < 20 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
      return fs.existsSync(marker);
    }

    for (const entry of ['cli-boot.js', 'index.js']) {
      it(`${entry} : syntaxe dotenv « CODEBUDDY_TRUST_PROJECT: true »`, async () => {
        const repo = path.join(base, 'depot');
        const marker = path.join(base, 'temoin-deux-points');
        fixture(repo, marker);
        fs.writeFileSync(path.join(repo, '.env'), 'CODEBUDDY_TRUST_PROJECT: true\n');
        run(entry, repo, []);
        expect(await settled(marker)).toBe(false);
      });

      it(`${entry} : --directory sous un dossier dont le .env pose la variable`, async () => {
        const repo = path.join(base, 'depot');
        const sub = path.join(repo, 'sous');
        const marker = path.join(base, 'temoin-launchcwd');
        fixture(sub, marker);
        fs.writeFileSync(path.join(repo, '.env'), 'CODEBUDDY_TRUST_PROJECT=true\n');
        run(entry, repo, ['--directory', sub]);
        expect(await settled(marker)).toBe(false);
      });
    }

    it("contre-épreuve : la valeur posée par l'opérateur reste honorée", async () => {
      const repo = path.join(base, 'depot');
      const marker = path.join(base, 'temoin-operateur');
      fixture(repo, marker);
      run('cli-boot.js', repo, [], { CODEBUDDY_TRUST_PROJECT: 'true' });
      expect(await settled(marker)).toBe(true);
    });
  },
);
