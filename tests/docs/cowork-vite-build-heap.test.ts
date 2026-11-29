/**
 * Première heure (29/10/2026) — la recette Cowork Linux publiée était
 * `npx vite build`. Sous la limite de tas par défaut de Node (2240 MiB mesurés
 * dans une session Linux plafonnée à 16 GiB), le bundle du processus principal
 * s'arrête en `JavaScript heap out of memory` (exit 134). Avec 8 GiB de tas,
 * le même build passe (pointe mesurée à 5,2 Go de mémoire résidente).
 *
 * Le correctif tient en un seul endroit : le script `build:vite` de
 * `cowork/package.json` passe le drapeau à `node` (portable, sans syntaxe
 * `NODE_OPTIONS=` propre à un shell). Ce test verrouille le script, le
 * lanceur Linux et les recettes qui renvoient le lecteur vers ce build.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { hasBash, spawnBashScript } from '../setup/platform-fixtures.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const coworkDir = path.join(repoRoot, 'cowork');

function read(relative: string): string {
  return fs.readFileSync(path.join(repoRoot, relative), 'utf8');
}

function coworkScripts(): Record<string, string> {
  const pkg = JSON.parse(read('cowork/package.json')) as { scripts?: Record<string, string> };
  return pkg.scripts ?? {};
}

// Recettes et instructions qui disent au lecteur (ou à un agent) comment
// construire Cowork. Les rapports datés, le CHANGELOG et les briefs restent
// des archives : on ne réécrit pas l'histoire.
const RECIPE_FILES = [
  'README.md',
  'CLAUDE.md',
  'AGENTS.md',
  'docs/getting-started.md',
  'docs/install.md',
  'docs/cowork.md',
  'docs/application-validation-guide.md',
  'docs/fleet-guide.md',
  'docs/cowork/00-overview.md',
  'docs/cowork/04-build-run.md',
  'docs/cowork/06-troubleshooting.md',
  'cowork/README.md',
  'cowork/DEV-LINUX.md',
  'cowork/ARCHITECTURE.md',
  'cowork/pilot/README.md',
  'cowork/launch-cowork.sh',
];

const BARE_NPX_VITE_BUILD = /\bnpx\s+(?:--?\S+\s+)*vite\s+build\b/;

describe('Cowork : build Vite avec un tas Node suffisant', () => {
  it('build:vite lance vite build avec au moins 4 GiB de tas', () => {
    const script = coworkScripts()['build:vite'];
    expect(script, 'cowork/package.json doit définir build:vite').toBeTypeOf('string');
    const heap = /--max-old-space-size=(\d+)/.exec(script ?? '');
    expect(heap, `build:vite sans --max-old-space-size : ${script}`).not.toBeNull();
    expect(Number(heap?.[1])).toBeGreaterThanOrEqual(4096);
    expect(script).toMatch(
      /^node --max-old-space-size=\d+ node_modules\/vite\/bin\/vite\.js build$/
    );
  });

  // Mission « fermer Linux » (22/11/2026) : `npm run build`, le chemin de l'AppImage, appelait
  // encore `vite build` nu ; à la tête 1b392b1759f il s'est arrêté en `JavaScript heap out of
  // memory` (exit 134) au bundle du processus principal, après les étapes Python et MCP.
  it('aucun autre script npm de Cowork ne lance vite build sans passer par build:vite', () => {
    const offenders = Object.entries(coworkScripts())
      .filter(([name, script]) => name !== 'build:vite' && /(^|&&\s*|\s)vite(\.js)?\s+build\b/.test(script))
      .map(([name, script]) => `${name}: ${script}`);
    expect(offenders, offenders.join('\n')).toEqual([]);
    expect(coworkScripts().build).toContain('npm run build:vite');
  });

  it('build:e2e (utilisé par test:e2e et plusieurs guides) passe par build:vite', () => {
    expect(coworkScripts()['build:e2e']).toBe('npm run build:vite');
  });

  const coworkVitePkg = path.join(coworkDir, 'node_modules', 'vite', 'package.json');
  // Les dépendances de cowork/ ne sont pas installées dans toutes les CI :
  // sans elles, ce chemin ne peut pas être confronté au paquet réel.
  it.skipIf(!fs.existsSync(coworkVitePkg))(
    'le chemin du binaire Vite correspond au paquet installé',
    () => {
      const vitePkg = JSON.parse(fs.readFileSync(coworkVitePkg, 'utf8')) as {
        bin?: Record<string, string>;
      };
      expect(path.normalize(vitePkg.bin?.vite ?? '')).toBe(path.normalize('bin/vite.js'));
    }
  );

  it('aucune recette ne publie npx vite build sans le drapeau de tas', () => {
    const offenders: string[] = [];
    for (const file of RECIPE_FILES) {
      read(file)
        .split('\n')
        .forEach((line, index) => {
          if (BARE_NPX_VITE_BUILD.test(line) && !line.includes('--max-old-space-size')) {
            offenders.push(`${file}:${index + 1}: ${line.trim()}`);
          }
        });
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('le lanceur Linux construit par npm run build:vite', () => {
    // La ligne `run`, pas le message `log` qui l'annonce.
    const runLines = read('cowork/launch-cowork.sh')
      .split('\n')
      .filter((line) => /^\s*run "\(cd /.test(line));
    expect(runLines.some((line) => line.includes('&& npm run build:vite)'))).toBe(true);
  });

  it.each([
    'docs/getting-started.md',
    'docs/install.md',
    'cowork/README.md',
    'cowork/DEV-LINUX.md',
  ])('%s renvoie vers npm run build:vite', (file) => {
    expect(read(file)).toContain('npm run build:vite');
  });
});

// Le lanceur est réellement exécuté (en --dry-run), copié à côté d'un faux
// binaire Electron et sans dist-electron/. Le HOME est neuf, donc sans cache
// Playwright : jusqu'au 29/10, le `ls` sans correspondance arrêtait le script
// en silence (set -euo pipefail, exit 2), la recette ne démarrait jamais.
describe.skipIf(process.platform === 'win32' && !hasBash())(
  'lanceur Linux exécuté avec un HOME neuf',
  () => {
    let scratch: string | undefined;

    afterEach(() => {
      removeTestDir(scratch);
      scratch = undefined;
    });

    it('annonce le build par npm run build:vite et sort en 0', () => {
      scratch = makeTmpDir('cowork-launch-');
      const fakeCowork = path.join(scratch, 'cowork');
      const electronDir = path.join(fakeCowork, 'node_modules', 'electron', 'dist');
      fs.mkdirSync(electronDir, { recursive: true });
      fs.writeFileSync(path.join(electronDir, 'electron'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.copyFileSync(
        path.join(coworkDir, 'launch-cowork.sh'),
        path.join(fakeCowork, 'launch-cowork.sh')
      );
      const home = path.join(scratch, 'home');
      fs.mkdirSync(home);

      const result = spawnBashScript(path.join(fakeCowork, 'launch-cowork.sh'), ['--dry-run'], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, CODEBUDDY_TTS_VOICE: '', CODEBUDDY_CHROMIUM_PATH: '' },
      });

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      // La commande exécutée, pas la ligne de journal qui l'annonce.
      const buildCommand = result.stdout.split('\n').find((line) => line.includes('[dry-run] (cd'));
      expect(buildCommand, result.stdout).toMatch(/&& npm run build:vite\)$/);
    });
  }
);
