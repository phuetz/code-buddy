/**
 * Mission « fermer Linux » (22/11/2026), rejeu depuis l'archive `npm pack` de 4e6f747b305 :
 * `self_describe` répondait « Code Buddy implementation root is not attested. » dans toute
 * installation npm. Le manifeste attestait 6 529 fichiers de dist/, l'archive en livrait 6 521 :
 * bf9a255e165 avait retiré de l'archive les tests historiques compilés (`*.test.js`,
 * `*.test.d.ts`), mais `prepack` les laissait dans dist/ au moment de calculer l'empreinte.
 *
 * Ce test rejoue la vraie chaîne : les scripts que `prepack` lance entre le build et
 * l'écriture du manifeste, sur un dist/ factice, puis l'empreinte, puis les exclusions de
 * `files` (ce que npm n'emporte pas). L'empreinte attestée doit être celle du dist installé.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const { computeDistDigest } = require(path.join(repoRoot, 'scripts', 'runtime-manifest-utils.cjs')) as {
  computeDistDigest: (root: string) => { value: string; fileCount: number };
};

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  files: string[];
  scripts: Record<string, string>;
};

/** `node scripts/x.mjs` lancés par prepack après `npm run build` et avant le premier manifeste. */
function prepackStepsBeforeManifest(): string[] {
  const steps = (packageJson.scripts.prepack ?? '').split('&&').map((step) => step.trim());
  const build = steps.indexOf('npm run build');
  const manifest = steps.findIndex((step) => step.includes('scripts/write-runtime-manifest.mjs'));
  expect(build, 'prepack doit construire').toBeGreaterThanOrEqual(0);
  expect(manifest, 'prepack doit écrire le manifeste').toBeGreaterThan(build);
  return steps.slice(build + 1, manifest).map((step) => {
    const match = /^node (scripts\/[\w.-]+\.mjs)$/.exec(step);
    expect(match, `étape de prepack inattendue : ${step}`).not.toBeNull();
    return match?.[1] ?? '';
  });
}

/** Les exclusions `!dist/**\/*.<suffixe>` de `files`, comme npm les applique. */
function packExcludedSuffixes(): string[] {
  return packageJson.files
    .map((entry) => /^!dist\/\*\*\/\*(\.[\w.]+)$/.exec(entry)?.[1])
    .filter((suffix): suffix is string => Boolean(suffix));
}

function listFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(absolute) : [absolute];
  });
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('prepack : empreinte du manifeste = dist réellement livré', () => {
  let scratch: string | undefined;

  afterEach(() => {
    removeTestDir(scratch);
    scratch = undefined;
  });

  it('les exclusions de l’archive couvrent les tests compilés (prémisse du cas)', () => {
    expect(packExcludedSuffixes()).toEqual(expect.arrayContaining(['.test.js', '.test.d.ts']));
  });

  it('un test historique compilé sous dist/ ne fausse pas l’attestation de l’installation', () => {
    scratch = makeTmpDir('pack-digest-');
    const dist = path.join(scratch, 'dist');
    write(path.join(dist, 'desktop', 'codebuddy-engine-adapter.js'), 'export {};\n');
    write(path.join(dist, 'memory', 'memory-reviver.js'), 'export const a = 1;\n');
    write(path.join(dist, 'memory', 'memory-reviver.js.map'), '{}\n');
    write(path.join(dist, 'memory', 'memory-reviver.test.js'), 'export {};\n');
    write(path.join(dist, 'memory', 'memory-reviver.test.d.ts'), 'export {};\n');
    write(path.join(dist, 'memory', 'memory-reviver.d.ts'), 'export declare const a: number;\n');
    // Les scripts de prepack lisent le package.json voisin de scripts/.
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(scratch, 'package.json'));

    for (const script of prepackStepsBeforeManifest()) {
      const copy = path.join(scratch, script);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, script), copy);
      const run = spawnSync(process.execPath, [copy], { cwd: scratch, encoding: 'utf8' });
      expect(run.status, `${script}\n${run.stdout}\n${run.stderr}`).toBe(0);
    }

    const attested = computeDistDigest(scratch);

    // Ce que npm n'emporte pas n'existe pas dans l'installation.
    const excluded = packExcludedSuffixes();
    for (const file of listFiles(dist)) {
      if (excluded.some((suffix) => file.endsWith(suffix))) fs.unlinkSync(file);
    }
    const installed = computeDistDigest(scratch);

    expect(installed.fileCount).toBe(attested.fileCount);
    expect(installed.value).toBe(attested.value);
    // Le code et les déclarations publiques restent livrés.
    expect(fs.existsSync(path.join(dist, 'memory', 'memory-reviver.js'))).toBe(true);
    expect(fs.existsSync(path.join(dist, 'memory', 'memory-reviver.d.ts'))).toBe(true);
  });
});
