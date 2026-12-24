#!/usr/bin/env node
/**
 * verify-candidate-package.mjs — Recette d'attestation multiplateforme d'une candidate npm.
 *
 * Vérifie de bout en bout, sans dépendances tierces (Node.js stdlib + runtime-manifest-utils.cjs) :
 *   1. Provenance du tarball (.tgz) : SHA-256, intégrité SRI sha512, contenu dépaqueté,
 *      absence de fichiers interdits, manifeste `codebuddy-runtime.json`, `distDigest`
 *      et empreintes SHA-256 des binaires `distribution.bins` (`dist/cli-boot.js`).
 *   2. Installation locale de la candidate dans un préfixe et un HOME isolés :
 *      vérification que le binaire installé correspond à l'empreinte du manifeste,
 *      exécution de `buddy --version`, `buddy runtime status --json` et `--check`.
 *   3. Fixture de manifeste divergent (copie isolée dont `codebuddy-runtime.json`
 *      porte une version/révision altérée) : confirme que `runtime status --json`
 *      détecte l'écart (`verified: false`, `manifest-version-mismatch`, `compiled-code-unverified`)
 *      et que `--check` sort en code non nul avec `ÉCARTS :`.
 *
 * Usage :
 *   node scripts/verify-candidate-package.mjs --tarball <fichier.tgz>
 *   node scripts/verify-candidate-package.mjs --pack
 * `--pack` lance npm pack et vérifie l’archive produite avec la même recette.
 * Options communes
 *     [--expected-version <semver>] [--expected-revision <sha>]
 *     [--work-dir <dir>] [--keep-work-dir]
 *     [--omit-optional] [--ignore-scripts] [--offline] [--npm-cache <dir>]
 *     [--write-checksum <fichier.sha256>] [--report <rapport.json>] [--json]
 */

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const require = createRequire(import.meta.url);
const {
  CODE_BUDDY_PACKAGE_NAME,
  normalizePackageBins,
  validateDistributionBins,
  validateRuntimeManifest,
} = require('./runtime-manifest-utils.cjs');

const FORBIDDEN_TARBALL_RULES = [
  { rule: 'forbidden-extension: *.map', test: (f) => /\.map$/i.test(f) },
  { rule: 'forbidden-pattern: .env*', test: (f) => /(^|\/)[^/]*\.env(?:rc|\.|$)/i.test(f) },
  { rule: 'forbidden-file: *.private.json', test: (f) => /\.private\.json$/i.test(f) },
  { rule: 'forbidden-file: auth.json', test: (f) => /(^|\/)\.?auth\.json$/i.test(f) },
  { rule: 'forbidden-directory: _qa/', test: (f) => /(^|\/)_qa(\/|$)/i.test(f) },
  { rule: 'forbidden-file: compiled test', test: (f) => /\.(?:test|spec)\.(?:[cm]?js|d\.[cm]?ts)$/i.test(f) },
];

function sha256File(filePath) {
  const content = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(content).digest('hex'),
    integritySha512: `sha512-${createHash('sha512').update(content).digest('base64')}`,
    sizeBytes: content.length,
  };
}

function listRelativeFiles(rootDir, rel = '') {
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const out = [];
  for (const entry of entries) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(full, nextRel));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(nextRel);
    }
  }
  return out;
}

function buildIsolatedEnv(homeDir, tmpDir, extra = {}) {
  const onWindows = process.platform === 'win32';
  const nodeDir = dirname(process.execPath);
  const inheritedPath = process.env.PATH || process.env.Path || '';
  const basePath = onWindows
    ? inheritedPath
    : [nodeDir, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(delimiter);

  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEBUDDY_HOME: join(homeDir, '.codebuddy'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: basePath,
    CI: 'true',
    TERM: 'dumb',
    NO_COLOR: '1',
    ONNXRUNTIME_NODE_INSTALL: 'skip',
    ...extra,
  };

  if (onWindows) {
    for (const key of ['SystemRoot', 'ComSpec', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const appData = join(homeDir, 'AppData', 'Roaming');
    const localAppData = join(homeDir, 'AppData', 'Local');
    mkdirSync(appData, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    env.APPDATA = appData;
    env.LOCALAPPDATA = localAppData;
  }

  return env;
}

function runNpm(args, options) {
  const onWindows = process.platform === 'win32';
  if (onWindows) {
    return spawnSync(
      process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
      ['/d', '/s', '/c', 'npm.cmd', ...args],
      {
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: options.timeoutMs ?? 300_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  }
  return spawnSync('npm', args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 300_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function packCandidateTarball({ repoRoot, workDir, env }) {
  const packDir = mkdtempSync(join(workDir, 'pack-'));
  const packRes = runNpm(['pack', '--pack-destination', packDir, '--loglevel=warn'], {
    cwd: repoRoot ?? REPO_ROOT,
    env,
  });
  if (packRes.status !== 0 || packRes.error) {
    const detail = packRes.error?.message ?? (packRes.stderr || packRes.stdout);
    throw new Error(`npm pack a échoué (code ${packRes.status}) : ${detail}`);
  }

  const archives = readdirSync(packDir, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith('.tgz'),
  );
  if (archives.length !== 1) {
    throw new Error(
      `npm pack a produit ${archives.length} archives .tgz. Relancer avec --tarball <fichier.tgz>.`,
    );
  }
  return join(packDir, archives[0].name);
}

function runInstalledBuddy(launcherPath, args, options) {
  const onWindows = process.platform === 'win32';
  const common = {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: options.timeoutMs ?? 60_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  if (onWindows && /\.(?:cmd|bat)$/i.test(launcherPath)) {
    return spawnSync(
      process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
      ['/d', '/s', '/c', launcherPath, ...args],
      common,
    );
  }
  if (/\.m?js$/i.test(launcherPath)) {
    return spawnSync(process.execPath, [launcherPath, ...args], common);
  }
  return spawnSync(launcherPath, args, common);
}

function extractTarball(tarballPath, destDir) {
  mkdirSync(destDir, { recursive: true });
  const tarBin = process.platform === 'win32' ? 'tar.exe' : 'tar';
  execFileSync(tarBin, ['-xzf', tarballPath, '-C', destDir], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function npmVersion(env) {
  const res = runNpm(['--version'], { cwd: REPO_ROOT, env, timeoutMs: 15_000 });
  return res.status === 0 ? String(res.stdout || '').trim() : null;
}

export function inspectTarballProvenance(tarballPath, options = {}) {
  const absTarball = resolve(tarballPath);
  if (!existsSync(absTarball) || !statSync(absTarball).isFile()) {
    throw new Error(`Tarball introuvable : ${absTarball}`);
  }
  const hashes = sha256File(absTarball);
  const unpackDir = options.unpackDir ?? mkdtempSync(join(tmpdir(), 'cb-tarball-check-'));
  const ownsUnpackDir = !options.unpackDir;

  try {
    extractTarball(absTarball, unpackDir);
    const pkgDir = join(unpackDir, 'package');
    if (!existsSync(pkgDir) || !statSync(pkgDir).isDirectory()) {
      throw new Error(`Structure npm inattendue dans ${absTarball} (dossier package/ absent)`);
    }

    const files = listRelativeFiles(pkgDir);
    const forbiddenViolations = [];
    for (const file of files) {
      for (const { rule, test } of FORBIDDEN_TARBALL_RULES) {
        if (test(file)) forbiddenViolations.push({ file, rule });
      }
    }

    const pkgPath = join(pkgDir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (!CODE_BUDDY_PACKAGE_NAME.test(String(pkg.name ?? ''))) {
      throw new Error(`Nom de paquet inattendu dans le tarball : ${String(pkg.name)}`);
    }
    const bins = normalizePackageBins(pkg);

    const manifestPath = join(pkgDir, 'codebuddy-runtime.json');
    if (!existsSync(manifestPath)) {
      throw new Error('Manifeste codebuddy-runtime.json absent du tarball');
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const observedDist = validateRuntimeManifest(pkgDir, manifest);
    const verifiedBins = validateDistributionBins(pkgDir, manifest, bins);

    const errors = [];
    if (forbiddenViolations.length > 0) {
      errors.push(
        `Fichiers interdits dans le tarball : ${forbiddenViolations.map((v) => `${v.file} (${v.rule})`).join(', ')}`,
      );
    }
    for (const field of ['name', 'version', 'description']) {
      if (manifest.corePackage?.[field] !== pkg[field]) {
        errors.push(`manifest.corePackage.${field} (${manifest.corePackage?.[field]}) != package.json.${field} (${pkg[field]})`);
      }
    }
    const unpackedDistFiles = files.filter(
      (f) => f.startsWith('dist/') && !f.endsWith('.js.map') && f !== 'dist/package.json',
    );
    if (unpackedDistFiles.length !== observedDist.fileCount) {
      errors.push(`Décompte dist/ dépaqueté (${unpackedDistFiles.length}) != distDigest.fileCount (${observedDist.fileCount})`);
    }
    if (options.expectedVersion && pkg.version !== options.expectedVersion) {
      errors.push(`Version du tarball (${pkg.version}) != attendue (${options.expectedVersion})`);
    }
    if (options.expectedRevision) {
      const normalizedExpected = options.expectedRevision.trim().toLowerCase();
      if (manifest.sourceRevision !== normalizedExpected) {
        errors.push(`Révision du manifeste (${manifest.sourceRevision}) != attendue (${normalizedExpected})`);
      }
    }

    return {
      ok: errors.length === 0,
      errors,
      forbiddenViolations,
      tarball: {
        filename: basename(absTarball),
        ...hashes,
        fileCount: files.length,
        distFileCount: unpackedDistFiles.length,
      },
      package: {
        name: pkg.name,
        version: pkg.version,
        enginesNode: pkg.engines?.node ?? null,
        bins,
      },
      manifest: {
        schemaVersion: manifest.schemaVersion,
        version: manifest.corePackage?.version ?? null,
        revision: manifest.sourceRevision ?? null,
        revisionOrigin: manifest.sourceRevisionOrigin ?? null,
        sourceDirty: manifest.sourceDirty ?? null,
        distDigest: manifest.distDigest,
        bins: verifiedBins ?? {},
      },
    };
  } finally {
    if (ownsUnpackDir) {
      rmSync(unpackDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

function resolveInstalledLayout(prefixDir) {
  const onWindows = process.platform === 'win32';
  const launcherCandidates = onWindows
    ? [join(prefixDir, 'buddy.cmd'), join(prefixDir, 'bin', 'buddy.cmd')]
    : [join(prefixDir, 'bin', 'buddy')];
  const pkgDirCandidates = onWindows
    ? [
        join(prefixDir, 'node_modules', '@phuetz', 'code-buddy'),
        join(prefixDir, 'lib', 'node_modules', '@phuetz', 'code-buddy'),
      ]
    : [join(prefixDir, 'lib', 'node_modules', '@phuetz', 'code-buddy')];

  const launcherPath = launcherCandidates.find((p) => existsSync(p)) ?? null;
  const installedPackageDir = pkgDirCandidates.find((p) => existsSync(p)) ?? null;
  const installedNodeModulesDir = installedPackageDir ? resolve(installedPackageDir, '..', '..') : null;
  return { launcherPath, installedPackageDir, installedNodeModulesDir };
}

function parseJsonFromStdout(stdout) {
  const trimmed = String(stdout || '').trim();
  const start = trimmed.indexOf('{');
  if (start < 0) return null;
  try {
    return JSON.parse(trimmed.slice(start));
  } catch {
    return null;
  }
}

export function verifyDivergentManifestFixture(installedPackageDir, installedNodeModulesDir, options) {
  const { workDir, homeDir, tmpDir, cwd, env } = options;
  const fixtureRoot = join(workDir, 'divergent-fixture');
  const fixturePkgDir = join(fixtureRoot, 'node_modules', '@phuetz', 'code-buddy');
  mkdirSync(fixturePkgDir, { recursive: true });

  // Copier uniquement les fichiers du paquet (sans recopier tout node_modules).
  for (const entry of readdirSync(installedPackageDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const src = join(installedPackageDir, entry.name);
    const dst = join(fixturePkgDir, entry.name);
    if (entry.isDirectory()) {
      cpSync(src, dst, { recursive: true });
    } else if (entry.isFile()) {
      copyFileSync(src, dst);
    }
  }

  // Relier les dépendances du préfixe installé (junction sous Windows, symlink POSIX).
  const parentNodeModules = join(fixtureRoot, 'node_modules');
  for (const entry of readdirSync(installedNodeModulesDir, { withFileTypes: true })) {
    if (entry.name === '@phuetz') continue;
    const target = join(installedNodeModulesDir, entry.name);
    const link = join(parentNodeModules, entry.name);
    if (!existsSync(link)) {
      symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    }
  }
  const installedScopedNodeModules = join(installedPackageDir, 'node_modules');
  if (existsSync(installedScopedNodeModules)) {
    symlinkSync(
      installedScopedNodeModules,
      join(fixturePkgDir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }
  const phuetzScopeDir = join(installedNodeModulesDir, '@phuetz');
  if (existsSync(phuetzScopeDir)) {
    for (const entry of readdirSync(phuetzScopeDir, { withFileTypes: true })) {
      if (entry.name === 'code-buddy') continue;
      const target = join(phuetzScopeDir, entry.name);
      const link = join(parentNodeModules, '@phuetz', entry.name);
      if (!existsSync(link)) {
        symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      }
    }
  }

  // Rendre le manifeste volontairement divergent (version + révision altérées).
  const manifestPath = join(fixturePkgDir, 'codebuddy-runtime.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.corePackage.version = '0.0.0-divergent';
  manifest.sourceRevision = '0'.repeat(40);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const cliBoot = join(fixturePkgDir, 'dist', 'cli-boot.js');
  const runJson = runInstalledBuddy(cliBoot, ['runtime', 'status', '--json'], { cwd, env });
  const parsed = parseJsonFromStdout(runJson.stdout);

  const runCheck = runInstalledBuddy(cliBoot, ['runtime', 'status', '--check'], { cwd, env });
  const checkOutput = String(runCheck.stdout || '');

  const alerts = Array.isArray(parsed?.alerts) ? parsed.alerts : [];
  const mismatches = Array.isArray(parsed?.manifest?.mismatches) ? parsed.manifest.mismatches : [];

  const detected =
    runJson.status === 0 &&
    parsed !== null &&
    parsed.execution?.verified === false &&
    parsed.manifest?.valid === false &&
    parsed.manifest?.version === '0.0.0-divergent' &&
    mismatches.includes('manifest-version-mismatch') &&
    alerts.includes('compiled-code-unverified') &&
    alerts.includes('manifest-version-mismatch') &&
    runCheck.status === 1 &&
    /^ÉCARTS :/m.test(checkOutput);

  return {
    detected,
    jsonExitCode: runJson.status,
    checkExitCode: runCheck.status,
    manifestVersion: parsed?.manifest?.version ?? null,
    executionVerified: parsed?.execution?.verified ?? null,
    mismatches,
    alerts,
    checkFirstLine: checkOutput.split(/\r?\n/)[0] ?? '',
    stderr: (runJson.stderr || runCheck.stderr || '').slice(0, 500),
    homeDir,
    tmpDir,
  };
}

export function verifyCandidatePackage(options) {
  const ownsWorkDir = !options.workDir;
  const workDir = options.workDir
    ? resolve(options.workDir)
    : mkdtempSync(join(tmpdir(), 'codebuddy-candidate-verify-'));
  mkdirSync(workDir, { recursive: true });

  const homeDir = join(workDir, 'home');
  const tmpDir = join(workDir, 'tmp');
  const prefixDir = join(workDir, 'prefix');
  const cwdDir = join(workDir, 'cwd');
  const unpackDir = join(workDir, 'unpacked');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(prefixDir, { recursive: true });
  mkdirSync(cwdDir, { recursive: true });

  const env = buildIsolatedEnv(homeDir, tmpDir);
  const errors = [];

  try {
    let tarballPath = options.tarball ? resolve(options.tarball) : null;
    if (!tarballPath && options.pack) {
      tarballPath = packCandidateTarball({ repoRoot: options.repoRoot, workDir, env });
    }
    if (!tarballPath) {
      throw new Error('Spécifier --tarball <fichier.tgz> ou --pack');
    }

    const provenance = inspectTarballProvenance(tarballPath, {
      unpackDir,
      expectedVersion: options.expectedVersion,
      expectedRevision: options.expectedRevision,
    });
    if (!provenance.ok) errors.push(...provenance.errors);

    if (options.writeChecksum) {
      const checksumPath = resolve(options.writeChecksum);
      mkdirSync(dirname(checksumPath), { recursive: true });
      writeFileSync(checksumPath, `${provenance.tarball.sha256}  ${provenance.tarball.filename}\n`);
    }

    // Installation isolée du tarball local dans <workDir>/prefix
    const installArgs = ['install', '--global', '--prefix', prefixDir, '--no-audit', '--no-fund'];
    if (options.omitOptional) installArgs.push('--omit=optional');
    if (options.ignoreScripts) installArgs.push('--ignore-scripts');
    if (options.offline) installArgs.push('--offline');
    if (options.npmCache) installArgs.push('--cache', resolve(options.npmCache));
    installArgs.push(tarballPath);

    const installStart = Date.now();
    const installRes = runNpm(installArgs, { cwd: cwdDir, env, timeoutMs: 420_000 });
    const installDurationMs = Date.now() - installStart;

    if (installRes.status !== 0) {
      errors.push(`npm install du tarball a échoué (code ${installRes.status}) : ${(installRes.stderr || installRes.stdout || '').slice(-1000)}`);
    }

    const { launcherPath, installedPackageDir, installedNodeModulesDir } = resolveInstalledLayout(prefixDir);
    if (!launcherPath || !installedPackageDir || !installedNodeModulesDir) {
      errors.push(`Installation incomplète dans ${prefixDir} (launcher=${String(launcherPath)}, pkg=${String(installedPackageDir)})`);
    }

    let installedCli = null;
    let divergentFixture = null;

    if (launcherPath && installedPackageDir && installedNodeModulesDir) {
      const installedBootPath = join(installedPackageDir, 'dist', 'cli-boot.js');
      const installedBootHash = existsSync(installedBootPath) ? sha256File(installedBootPath) : null;
      const attestedBootSha = provenance.manifest.bins?.buddy?.sha256 ?? null;
      const binShaMatchesManifest = Boolean(
        installedBootHash && attestedBootSha && installedBootHash.sha256 === attestedBootSha,
      );
      if (!binShaMatchesManifest) {
        errors.push(`Empreinte SHA-256 du binaire installé (${installedBootHash?.sha256}) != manifeste (${attestedBootSha})`);
      }

      const canonicalPrefix = realpathSync(prefixDir);
      const canonicalLauncherTarget = (() => {
        try {
          const stat = lstatSync(launcherPath);
          return stat.isSymbolicLink() ? realpathSync(launcherPath) : realpathSync(installedBootPath);
        } catch {
          return null;
        }
      })();
      const launcherInsidePrefix = Boolean(
        canonicalLauncherTarget && canonicalLauncherTarget.startsWith(canonicalPrefix),
      );
      if (!launcherInsidePrefix) {
        errors.push(`Le binaire résolu (${canonicalLauncherTarget}) sort du préfixe isolé (${canonicalPrefix})`);
      }

      const versionRes = runInstalledBuddy(launcherPath, ['--version'], { cwd: cwdDir, env });
      const versionOutput = String(versionRes.stdout || '').trim();
      const versionMatches = versionRes.status === 0 && versionOutput === provenance.manifest.version;
      if (!versionMatches) {
        errors.push(`buddy --version (${versionOutput}, exit ${versionRes.status}) != manifest.version (${provenance.manifest.version})`);
      }

      const statusArgs = ['runtime', 'status', '--json'];
      if (options.expectedVersion) statusArgs.push('--expected-version', options.expectedVersion);
      if (options.expectedRevision) statusArgs.push('--expected-revision', options.expectedRevision);
      const statusRes = runInstalledBuddy(launcherPath, statusArgs, { cwd: cwdDir, env });
      const statusJson = parseJsonFromStdout(statusRes.stdout);

      const checkArgs = ['runtime', 'status', '--check'];
      if (options.expectedVersion) checkArgs.push('--expected-version', options.expectedVersion);
      if (options.expectedRevision) checkArgs.push('--expected-revision', options.expectedRevision);
      const checkRes = runInstalledBuddy(launcherPath, checkArgs, { cwd: cwdDir, env });

      const statusMatchesManifest = Boolean(
        statusRes.status === 0 &&
        statusJson &&
        statusJson.package?.name === '@phuetz/code-buddy' &&
        statusJson.package?.version === provenance.manifest.version &&
        statusJson.package?.layout === 'installed-package' &&
        statusJson.package?.binMatchesInstallation === true &&
        statusJson.execution?.kind === 'compiled' &&
        statusJson.execution?.verified === true &&
        statusJson.execution?.version === provenance.manifest.version &&
        statusJson.execution?.revision === provenance.manifest.revision &&
        statusJson.manifest?.valid === true &&
        statusJson.manifest?.distDigest?.matched === true &&
        statusJson.manifest?.bins?.matched === true &&
        Array.isArray(statusJson.manifest?.mismatches) &&
        statusJson.manifest.mismatches.length === 0 &&
        checkRes.status === 0,
      );
      if (!statusMatchesManifest) {
        errors.push(
          `buddy runtime status --json / --check non conforme (statusExit=${statusRes.status}, checkExit=${checkRes.status}, alerts=${JSON.stringify(statusJson?.alerts ?? [])})`,
        );
      }

      installedCli = {
        installArgs: installArgs.slice(0, -1),
        installDurationMs,
        launcherPath,
        installedBootPath,
        launcherInsidePrefix,
        binShaMatchesManifest,
        versionExitCode: versionRes.status,
        versionOutput,
        versionMatches,
        runtimeStatusExitCode: statusRes.status,
        runtimeCheckExitCode: checkRes.status,
        statusMatchesManifest,
        runtimeStatus: statusJson
          ? {
              package: statusJson.package,
              manifest: statusJson.manifest,
              execution: statusJson.execution,
              installGuide: statusJson.installGuide,
              alerts: statusJson.alerts,
            }
          : null,
        runtimeTextSample: String(checkRes.stdout || '').trim(),
      };

      divergentFixture = verifyDivergentManifestFixture(
        installedPackageDir,
        installedNodeModulesDir,
        { workDir, homeDir, tmpDir, cwd: cwdDir, env },
      );
      if (!divergentFixture.detected) {
        errors.push(
          `La fixture de manifeste divergent n'a pas signalé l'écart attendu (jsonExit=${divergentFixture.jsonExitCode}, checkExit=${divergentFixture.checkExitCode}, alerts=${JSON.stringify(divergentFixture.alerts)})`,
        );
      }
    }

    const report = {
      schemaVersion: 1,
      verifiedAt: new Date().toISOString(),
      platform: {
        os: process.platform,
        arch: process.arch,
        node: process.version,
        npm: npmVersion(env),
      },
      passed: errors.length === 0,
      errors,
      provenance,
      installedCli,
      divergentFixture,
    };

    if (options.report) {
      const reportPath = resolve(options.report);
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    }

    return report;
  } finally {
    if (ownsWorkDir && !options.keepWorkDir) {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

function parseArgs(argv) {
  const args = {
    tarball: null,
    pack: false,
    expectedVersion: null,
    expectedRevision: null,
    workDir: null,
    keepWorkDir: false,
    omitOptional: false,
    ignoreScripts: false,
    offline: false,
    npmCache: null,
    writeChecksum: null,
    report: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tarball') args.tarball = argv[++i];
    else if (a === '--pack') args.pack = true;
    else if (a === '--expected-version') args.expectedVersion = argv[++i];
    else if (a === '--expected-revision') args.expectedRevision = argv[++i];
    else if (a === '--work-dir') args.workDir = argv[++i];
    else if (a === '--keep-work-dir') args.keepWorkDir = true;
    else if (a === '--omit-optional') args.omitOptional = true;
    else if (a === '--ignore-scripts') args.ignoreScripts = true;
    else if (a === '--offline') args.offline = true;
    else if (a === '--npm-cache') args.npmCache = argv[++i];
    else if (a === '--write-checksum') args.writeChecksum = argv[++i];
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--json') args.json = true;
  }
  return args;
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const report = verifyCandidatePackage(args);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (report.passed) {
      const rev = report.provenance.manifest.revision?.slice(0, 10) ?? 'inconnue';
      process.stdout.write(
        `[verify-candidate] OK (${report.platform.os}/${report.platform.arch}, Node ${report.platform.node}) — ${report.provenance.tarball.filename} sha256:${report.provenance.tarball.sha256.slice(0, 16)} (${report.provenance.package.version} / ${rev}), CLI installé vérifié, fixture divergente détectée.\n`,
      );
    } else {
      process.stderr.write(`[verify-candidate] ÉCHEC (${report.errors.length} erreur(s)) :\n`);
      for (const err of report.errors) process.stderr.write(`  ✗ ${err}\n`);
    }
    process.exit(report.passed ? 0 : 1);
  } catch (err) {
    process.stderr.write(`[verify-candidate] ERREUR : ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}
