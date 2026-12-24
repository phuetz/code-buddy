/**
 * C001 — Attestation de la candidate installable :
 * - provenance des binaires CLI dans codebuddy-runtime.json (`distribution.bins`) ;
 * - garde `check-npm-package.mjs` vérifiant le manifeste, les binaires et le décompte dist/ ;
 * - `runtime status` exposant l'identité paquet / manifeste / code exécuté / guide d'installation
 *   et les écarts explicites sur fixture divergente ;
 * - recette vérifiable `scripts/verify-candidate-package.mjs` et alignement de `release.yml` / `Dockerfile`.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { collectRuntimeStatus } from '../../src/runtime/runtime-status.js';
import { formatRuntimeStatus, hasRuntimeIdentityFailure } from '../../src/commands/runtime.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WRITE_MANIFEST_SCRIPT = join(REPO_ROOT, 'scripts', 'write-runtime-manifest.mjs');
const VERIFY_CANDIDATE_SCRIPT = join(REPO_ROOT, 'scripts', 'verify-candidate-package.mjs');

const createdDirs: string[] = [];
function scratchDir(prefix: string): string {
  const dir = makeTmpDir(prefix);
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    removeTestDir(dir);
  }
});

function sha256Of(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function buildAttestedPackageFixture(options: {
  version?: string;
  revision?: string;
  readme?: string;
  changelog?: string;
  enginesNode?: string;
} = {}): {
  root: string;
  version: string;
  revision: string;
  cliBootPath: string;
  runtimeStatusPath: string;
} {
  const root = scratchDir('cb-c001-pkg-');
  const version = options.version ?? '2.4.0';
  const revision = options.revision ?? 'a'.repeat(40);
  const enginesNode = options.enginesNode ?? '>=22.23.4';

  mkdirSync(join(root, 'dist', 'desktop'), { recursive: true });
  mkdirSync(join(root, 'dist', 'runtime'), { recursive: true });

  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: '@phuetz/code-buddy',
        version,
        description: 'C001 fixture package',
        bin: {
          buddy: 'dist/cli-boot.js',
          'code-buddy': 'dist/cli-boot.js',
        },
        engines: {
          node: enginesNode,
        },
      },
      null,
      2,
    ),
  );

  const cliBootPath = join(root, 'dist', 'cli-boot.js');
  const runtimeStatusPath = join(root, 'dist', 'runtime', 'runtime-status.js');
  writeFileSync(cliBootPath, '#!/usr/bin/env node\nconsole.log("fixture-cli");\n');
  writeFileSync(
    join(root, 'dist', 'desktop', 'codebuddy-engine-adapter.js'),
    'export const adapter = true;\n',
  );
  writeFileSync(runtimeStatusPath, 'export const status = true;\n');

  if (options.readme !== undefined) {
    writeFileSync(join(root, 'README.md'), options.readme);
  }
  if (options.changelog !== undefined) {
    writeFileSync(join(root, 'CHANGELOG.md'), options.changelog);
  }

  execFileSync(process.execPath, [WRITE_MANIFEST_SCRIPT, '--root', root], {
    env: {
      ...process.env,
      CODEBUDDY_SOURCE_REVISION: revision,
      CODEBUDDY_SOURCE_DIRTY: 'false',
    },
    stdio: 'pipe',
  });

  return { root, version, revision, cliBootPath, runtimeStatusPath };
}

describe('C001 — attestation de la candidate installable', () => {
  it('atteste les binaires CLI déclarés dans codebuddy-runtime.json et rejette toute altération', () => {
    const fixture = buildAttestedPackageFixture();
    const manifest = JSON.parse(
      readFileSync(join(fixture.root, 'codebuddy-runtime.json'), 'utf8'),
    ) as Record<string, unknown>;

    const expectedBootSha = sha256Of(readFileSync(fixture.cliBootPath, 'utf8'));
    const distribution = manifest.distribution as
      | { bins?: Record<string, { path: string; sha256: string; sizeBytes: number }> }
      | undefined;

    expect(distribution).toBeDefined();
    expect(distribution?.bins?.buddy).toMatchObject({
      path: 'dist/cli-boot.js',
      sha256: expectedBootSha,
    });
    expect(distribution?.bins?.['code-buddy']).toMatchObject({
      path: 'dist/cli-boot.js',
      sha256: expectedBootSha,
    });

    // Vérification nominale passe
    expect(() =>
      execFileSync(process.execPath, [WRITE_MANIFEST_SCRIPT, '--verify', '--root', fixture.root], {
        stdio: 'pipe',
      }),
    ).not.toThrow();

    // Altération du binaire CLI détectée
    writeFileSync(fixture.cliBootPath, '#!/usr/bin/env node\nconsole.log("tampered");\n');
    expect(() =>
      execFileSync(process.execPath, [WRITE_MANIFEST_SCRIPT, '--verify', '--root', fixture.root], {
        stdio: 'pipe',
      }),
    ).toThrow(/distDigest|bin|sha256/i);
  });

  it('expose identité paquet, manifeste, binaire et écarts explicites dans runtime status', () => {
    const fixture = buildAttestedPackageFixture({
      version: '2.4.0',
      revision: 'b'.repeat(40),
      readme: [
        '## Install',
        'This source tree is **2.4.0**. The installer and `npm i -g` install the latest',
        'published package, which stays 2.2.0 until 2.4.0 is published.',
        'Node.js >= 22.23.4 required.',
        'npm i -g @phuetz/code-buddy',
      ].join('\n'),
      changelog: '## [2.4.0] — à publier\n',
    });

    const healthy = collectRuntimeStatus({
      root: fixture.root,
      codePath: fixture.runtimeStatusPath,
      argv1: fixture.cliBootPath,
      env: {},
      includeServices: false,
    });

    expect(healthy.package).toMatchObject({
      name: '@phuetz/code-buddy',
      version: '2.4.0',
      layout: 'installed-package',
      binMatchesInstallation: true,
    });
    expect(healthy.manifest).toMatchObject({
      present: true,
      valid: true,
      version: '2.4.0',
      revision: 'b'.repeat(40),
      mismatches: [],
    });
    expect(healthy.manifest.bins).toMatchObject({
      matched: true,
      mismatches: [],
    });
    expect(healthy.installGuide).toMatchObject({
      status: 'divergent',
      observedFiles: expect.arrayContaining(['README.md', 'CHANGELOG.md']),
      publishedLagNotes: expect.arrayContaining([
        expect.objectContaining({ file: 'README.md', publishedVersion: '2.2.0', targetVersion: '2.4.0' }),
      ]),
    });
    expect(healthy.alerts).toContain('install-guide-latest-lag');

    const renderedHealthy = formatRuntimeStatus(healthy);
    expect(renderedHealthy).toContain('Paquet : @phuetz/code-buddy@2.4.0');
    expect(renderedHealthy).toContain('Manifeste :');
    expect(renderedHealthy).toContain('Guide d’installation :');

    // Fixture divergente : version de manifeste différente de package.json
    const manifestPath = join(fixture.root, 'codebuddy-runtime.json');
    const tampered = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      corePackage: { version: string };
      sourceRevision: string;
    };
    tampered.corePackage.version = '2.2.0';
    tampered.sourceRevision = 'c'.repeat(40);
    writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));

    const divergent = collectRuntimeStatus({
      root: fixture.root,
      codePath: fixture.runtimeStatusPath,
      argv1: fixture.cliBootPath,
      env: {},
      includeServices: false,
    });

    expect(divergent.execution.verified).toBe(false);
    expect(divergent.manifest).toMatchObject({
      present: true,
      valid: false,
      version: '2.2.0',
      revision: 'c'.repeat(40),
    });
    expect(divergent.manifest.mismatches).toContain('manifest-version-mismatch');
    expect(divergent.alerts).toContain('compiled-code-unverified');
    expect(divergent.alerts).toContain('manifest-version-mismatch');

    const renderedDivergent = formatRuntimeStatus(divergent);
    expect(renderedDivergent).toMatch(/^ÉCARTS :/);
    expect(renderedDivergent).toContain('manifest-version-mismatch');
  });

  it('signale un écart de version ou de plancher Node dans le guide d’installation', () => {
    const fixture = buildAttestedPackageFixture({
      version: '2.4.0',
      revision: 'd'.repeat(40),
      readme: [
        '## Install',
        'This source tree is **2.3.0**.',
        'Node.js >= 20.18.0 required.',
        'npm i -g @phuetz/code-buddy',
      ].join('\n'),
      changelog: '## [2.3.0] — publié\n',
    });

    const status = collectRuntimeStatus({
      root: fixture.root,
      codePath: fixture.runtimeStatusPath,
      argv1: fixture.cliBootPath,
      env: {},
      includeServices: false,
    });

    expect(status.installGuide.status).toBe('divergent');
    expect(status.installGuide.divergences.map((d) => d.code)).toEqual(
      expect.arrayContaining(['install-guide-version-mismatch', 'install-guide-node-floor-mismatch']),
    );
    expect(status.alerts).toContain('install-guide-version-mismatch');
    expect(status.alerts).toContain('install-guide-node-floor-mismatch');
  });

  it('check-npm-package contrôle la provenance du manifeste, des binaires et du décompte dist/', async () => {
    const mod = (await import('../../scripts/check-npm-package.mjs')) as Record<string, unknown>;
    expect(typeof mod.auditPackageProvenance).toBe('function');
    const auditPackageProvenance = mod.auditPackageProvenance as (
      files: string[],
      options: { cwd: string; requireManifest?: boolean; strictDistCount?: boolean },
    ) => { ok: boolean; violations: Array<{ file: string; rule: string }> };

    const fixture = buildAttestedPackageFixture();
    const files = [
      'package.json',
      'codebuddy-runtime.json',
      'dist/cli-boot.js',
      'dist/desktop/codebuddy-engine-adapter.js',
      'dist/runtime/runtime-status.js',
    ];

    const okResult = auditPackageProvenance(files, {
      cwd: fixture.root,
      requireManifest: true,
      strictDistCount: true,
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.violations).toEqual([]);

    // Sans le binaire CLI dans l'archive -> refus
    const missingBin = auditPackageProvenance(
      files.filter((f) => f !== 'dist/cli-boot.js'),
      { cwd: fixture.root, requireManifest: true, strictDistCount: true },
    );
    expect(missingBin.ok).toBe(false);
    expect(missingBin.violations.some((v) => v.file === 'dist/cli-boot.js')).toBe(true);

    // Sans manifeste -> refus
    const missingManifest = auditPackageProvenance(
      files.filter((f) => f !== 'codebuddy-runtime.json'),
      { cwd: fixture.root, requireManifest: true, strictDistCount: true },
    );
    expect(missingManifest.ok).toBe(false);
    expect(missingManifest.violations.some((v) => v.file === 'codebuddy-runtime.json')).toBe(true);

    // Manifeste divergent -> refus
    const manifestPath = join(fixture.root, 'codebuddy-runtime.json');
    const broken = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      corePackage: { version: string };
    };
    broken.corePackage.version = '0.0.1';
    writeFileSync(manifestPath, JSON.stringify(broken));
    const mismatched = auditPackageProvenance(files, {
      cwd: fixture.root,
      requireManifest: true,
      strictDistCount: true,
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.violations.some((v) => v.rule.includes('runtime-manifest'))).toBe(true);
  });

  it('fournit la recette vérifiable et aligne release.yml et Dockerfile sur la candidate', () => {
    expect(existsSync(VERIFY_CANDIDATE_SCRIPT)).toBe(true);

    const releaseYml = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    expect(releaseYml).toContain('npm run check:pack');
    expect(releaseYml).toContain('scripts/verify-candidate-package.mjs');
    expect(releaseYml).toContain('--provenance');
    expect(releaseYml).toContain('.tgz.sha256');
    // Le tarball doit être empaqueté et vérifié AVANT npm publish
    expect(releaseYml.indexOf('npm pack')).toBeGreaterThan(-1);
    expect(releaseYml.indexOf('npm publish')).toBeGreaterThan(-1);
    expect(releaseYml.indexOf('npm pack')).toBeLessThan(releaseYml.indexOf('npm publish'));
    expect(releaseYml.indexOf('scripts/verify-candidate-package.mjs')).toBeLessThan(
      releaseYml.indexOf('npm publish'),
    );

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['verify:candidate']).toContain('scripts/verify-candidate-package.mjs');

    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
    const escapedVersion = pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(dockerfile).toMatch(new RegExp(`^ARG CODEBUDDY_VERSION=${escapedVersion}\\s*$`, 'm'));
  });

  it('atteste le tarball créé par --pack même si prepack écrit sur stdout', async () => {
    const mod = (await import('../../scripts/verify-candidate-package.mjs')) as {
      packCandidateTarball: (options: {
        repoRoot: string;
        workDir: string;
        env: NodeJS.ProcessEnv;
      }) => string;
      inspectTarballProvenance: (
        tarballPath: string,
        options?: { expectedVersion?: string; expectedRevision?: string },
      ) => {
        ok: boolean;
        errors: string[];
        tarball: { sha256: string; integritySha512: string; fileCount: number };
        manifest: { version: string; revision: string; bins: Record<string, { sha256: string }> };
      };
    };

    const fixture = buildAttestedPackageFixture({
      version: '2.4.0',
      revision: 'e'.repeat(40),
    });
    const packDir = scratchDir('cb-c001-tar-');
    const packagePath = join(fixture.root, 'package.json');
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as Record<string, unknown>;
    pkg.scripts = { prepack: 'node prepack.cjs' };
    writeFileSync(packagePath, JSON.stringify(pkg));
    writeFileSync(join(fixture.root, 'prepack.cjs'), 'console.log("[prepack] fixture");\n');
    const tarballPath = mod.packCandidateTarball({
      repoRoot: fixture.root,
      workDir: packDir,
      env: process.env,
    });

    const ok = mod.inspectTarballProvenance(tarballPath, {
      expectedVersion: '2.4.0',
      expectedRevision: 'e'.repeat(40),
    });
    expect(ok.ok).toBe(true);
    expect(ok.errors).toEqual([]);
    expect(ok.tarball.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ok.tarball.integritySha512).toMatch(/^sha512-/);
    expect(ok.manifest.version).toBe('2.4.0');
    expect(ok.manifest.revision).toBe('e'.repeat(40));
    expect(ok.manifest.bins.buddy?.sha256).toBe(sha256Of(readFileSync(fixture.cliBootPath, 'utf8')));

    // Attendre une autre révision fait échouer la provenance
    const wrongRev = mod.inspectTarballProvenance(tarballPath, {
      expectedVersion: '2.4.0',
      expectedRevision: 'f'.repeat(40),
    });
    expect(wrongRev.ok).toBe(false);
    expect(wrongRev.errors.some((e) => e.includes('Révision du manifeste'))).toBe(true);
  });

  it('distingue avertissement @latest et échec d’identité avec --expected-* et bin-outside-installation', () => {
    const fixture = buildAttestedPackageFixture({
      version: '2.4.0',
      revision: 'a'.repeat(40),
      readme: [
        '## Install',
        'This source tree is **2.4.0**. The installer and `npm i -g` install the latest',
        'published package, which stays 2.2.0 until 2.4.0 is published.',
        'Node.js >= 22.23.4 required.',
      ].join('\n'),
      changelog: '## [2.4.0] — à publier\n',
    });

    // Sain + simple avertissement @latest : --check doit passer
    const aligned = collectRuntimeStatus({
      root: fixture.root,
      codePath: fixture.runtimeStatusPath,
      argv1: fixture.cliBootPath,
      expectedVersion: '2.4.0',
      expectedRevision: 'a'.repeat(40),
      env: {},
      includeServices: false,
    });
    expect(aligned.alerts).toContain('install-guide-latest-lag');
    expect(hasRuntimeIdentityFailure(aligned)).toBe(false);

    // Révision attendue différente : --check doit échouer
    const wrongRev = collectRuntimeStatus({
      root: fixture.root,
      codePath: fixture.runtimeStatusPath,
      argv1: fixture.cliBootPath,
      expectedVersion: '2.4.0',
      expectedRevision: '9'.repeat(40),
      env: {},
      includeServices: false,
    });
    expect(wrongRev.alerts).toContain('expected-revision-mismatch');
    expect(hasRuntimeIdentityFailure(wrongRev)).toBe(true);

    // Binaire invoqué hors du dossier d'installation : écart signalé
    const outsideDir = scratchDir('cb-c001-outside-bin-');
    const outsideBin = join(outsideDir, 'stale-buddy.js');
    writeFileSync(outsideBin, 'console.log("stale");\n');
    const outsideStatus = collectRuntimeStatus({
      root: fixture.root,
      codePath: fixture.runtimeStatusPath,
      argv1: outsideBin,
      env: {},
      includeServices: false,
    });
    expect(outsideStatus.package.binMatchesInstallation).toBe(false);
    expect(outsideStatus.alerts).toContain('bin-outside-installation');
    expect(hasRuntimeIdentityFailure(outsideStatus)).toBe(true);
  });
});
