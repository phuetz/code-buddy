import { withGitSafety } from '../utils/git-safety.js';
/** Read-only, evidence-based view of the code and services serving this process. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPT_INS = [
  'CODEBUDDY_COMPANION_CORE', 'CODEBUDDY_COMPANION_RELATIONAL',
  'CODEBUDDY_MOBILE_PWA', 'CODEBUDDY_FLEET_ROOMS', 'CODEBUDDY_SENSORY',
  'CODEBUDDY_SENSORY_CAMERA', 'CODEBUDDY_SENSORY_SCREEN',
  'CODEBUDDY_SENSORY_SPEAK', 'CODEBUDDY_SENSORY_RULES',
  'CODEBUDDY_REMINDERS', 'CODEBUDDY_SCHEDULE_TICKS',
  'CODEBUDDY_DOMAIN_EVENTS', 'CODEBUDDY_COMPANION_PROACTIVE',
  'CODEBUDDY_COMPANION_PRESENCE', 'CODEBUDDY_LISA_SELFIE_REFILL',
  'CODEBUDDY_PROVIDER_FALLBACK', 'CODEBUDDY_SELF_IMPROVEMENT',
  'CODEBUDDY_COLLECTIVE_MEMORY', 'CODEBUDDY_WORLD_MODEL',
  'CODEBUDDY_AI_SCIENTIST', 'CODEBUDDY_INTENTS',
] as const;

export interface EffectiveCall {
  provider: string;
  model: string | null;
  observedAt: string;
  scope: 'process' | 'profile';
}

let lastCallInProcess: EffectiveCall | null = null;

export interface RuntimePackageIdentity {
  name: string | null;
  version: string | null;
  enginesNode: string | null;
  layout: 'installed-package' | 'source-checkout' | 'unknown';
  bin: Record<string, string>;
  invokedBinPath: string | null;
  resolvedBinPath: string | null;
  binMatchesInstallation: boolean | null;
}

export interface RuntimeManifestStatus {
  path: string;
  present: boolean;
  valid: boolean;
  schemaVersion: number | null;
  packageName: string | null;
  version: string | null;
  revision: string | null;
  revisionOrigin: string | null;
  sourceDirtyAtBuild: boolean | null;
  distDigest: {
    attested: string | null;
    observed: string | null;
    matched: boolean | null;
    attestedFileCount: number | null;
    observedFileCount: number | null;
  };
  bins: {
    attested: Record<string, { path: string; sha256: string; sizeBytes: number }>;
    matched: boolean | null;
    mismatches: string[];
  };
  mismatches: string[];
}

export interface InstallGuideDivergence {
  code:
    | 'install-guide-version-mismatch'
    | 'install-guide-node-floor-mismatch'
    | 'install-guide-package-name-mismatch'
    | 'install-guide-latest-lag';
  severity: 'error' | 'warning';
  file: string;
  expected: string;
  observed: string;
  message: string;
}

export interface InstallGuideStatus {
  status: 'aligned' | 'divergent' | 'not-present';
  observedFiles: string[];
  declaredVersions: Array<{ file: string; version: string }>;
  publishedLagNotes: Array<{ file: string; publishedVersion: string; targetVersion: string | null }>;
  minNodeVersions: Array<{ file: string; version: string }>;
  divergences: InstallGuideDivergence[];
}

export interface RuntimeStatus {
  package: RuntimePackageIdentity;
  manifest: RuntimeManifestStatus;
  execution: {
    installationPath: string;
    codePath: string;
    kind: 'compiled' | 'source' | 'unknown';
    version: string | null;
    revision: string | null;
    revisionOrigin: string | null;
    sourceDirtyAtBuild: boolean | null;
    verified: boolean;
  };
  installGuide: InstallGuideStatus;
  repository: {
    path: string | null;
    revision: string | null;
    dirty: boolean | null;
    mainRef: string | null;
    mainAheadBy: number | null;
  };
  lastEffectiveCall: EffectiveCall | null;
  services: Array<{
    name: string;
    state: 'active' | 'inactive' | 'unknown';
    version: string | null;
    revision: string | null;
  }>;
  servicesObservation: 'systemd-user' | 'unavailable';
  environmentEnabled: string[];
  alerts: string[];
}

function safeJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function safeVersion(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(value) ? value : null;
}

function safeRevision(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{7,64}$/i.test(value) ? value.toLowerCase() : null;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalPath(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_GUIDE_BYTES = 128 * 1024;
const INSTALL_GUIDE_FILES = [
  'README.md',
  'README.fr.md',
  'docs/install.md',
  'docs/getting-started.md',
  'CHANGELOG.md',
  'install.sh',
] as const;

function normalizeRelativePackagePath(rawPath: unknown): string | null {
  if (typeof rawPath !== 'string') return null;
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segments = cleaned.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function normalizePackageBins(pkg: Record<string, unknown> | null): Record<string, string> {
  const bins: Record<string, string> = {};
  if (!pkg) return bins;
  const rawBin = pkg.bin;
  if (typeof rawBin === 'string') {
    const pkgName = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    const binName = pkgName.includes('/') ? (pkgName.split('/').pop() ?? '') : pkgName;
    const normalized = normalizeRelativePackagePath(rawBin);
    if (binName && normalized) bins[binName] = normalized;
    return bins;
  }
  const binRecord = record(rawBin);
  if (binRecord) {
    for (const key of Object.keys(binRecord).sort()) {
      const normalized = normalizeRelativePackagePath(binRecord[key]);
      if (key.trim() && normalized) bins[key.trim()] = normalized;
    }
  }
  return bins;
}

function hashConfinedFile(canonicalRoot: string, relPath: string): { sha256: string; sizeBytes: number } | null {
  const normalized = normalizeRelativePackagePath(relPath);
  if (!normalized) return null;
  try {
    const absolute = join(canonicalRoot, ...normalized.split('/'));
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 512 * 1024 * 1024) return null;
    const canonicalFile = realpathSync(absolute);
    if (!within(canonicalRoot, canonicalFile)) return null;
    const content = readFileSync(canonicalFile);
    if (content.length !== stat.size) return null;
    return {
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: content.length,
    };
  } catch {
    return null;
  }
}

function safeReadConfinedText(canonicalRoot: string, relPath: string, maxPrefixBytes?: number): string | null {
  try {
    const absolute = join(canonicalRoot, ...relPath.split('/'));
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const canonicalFile = realpathSync(absolute);
    if (!within(canonicalRoot, canonicalFile)) return null;
    if (maxPrefixBytes !== undefined && stat.size > maxPrefixBytes) {
      const fd = openSync(canonicalFile, 'r');
      try {
        const buffer = Buffer.alloc(maxPrefixBytes);
        const bytesRead = readSync(fd, buffer, 0, maxPrefixBytes, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        closeSync(fd);
      }
    }
    if (stat.size > MAX_GUIDE_BYTES) return null;
    return readFileSync(canonicalFile, 'utf8');
  } catch {
    return null;
  }
}

function extractNodeFloor(enginesNode: string | null): string | null {
  if (!enginesNode) return null;
  const match = enginesNode.match(/(\d+\.\d+\.\d+)/);
  return match?.[1] ?? null;
}

function inspectInstallGuides(
  root: string,
  pkgVersion: string | null,
  enginesNode: string | null,
): InstallGuideStatus {
  const canonicalRoot = canonicalPath(root);
  const observedFiles: string[] = [];
  const declaredVersions: Array<{ file: string; version: string }> = [];
  const publishedLagNotes: Array<{ file: string; publishedVersion: string; targetVersion: string | null }> = [];
  const minNodeVersions: Array<{ file: string; version: string }> = [];
  const divergences: InstallGuideDivergence[] = [];

  if (!canonicalRoot) {
    return { status: 'not-present', observedFiles, declaredVersions, publishedLagNotes, minNodeVersions, divergences };
  }

  const expectedNodeFloor = extractNodeFloor(enginesNode);

  for (const relFile of INSTALL_GUIDE_FILES) {
    const text = safeReadConfinedText(
      canonicalRoot,
      relFile,
      relFile === 'CHANGELOG.md' ? 16 * 1024 : undefined,
    );
    if (text === null) continue;
    observedFiles.push(relFile);

    let foundVersion: string | null = null;
    if (relFile === 'README.md' || relFile === 'docs/install.md') {
      foundVersion = text.match(/This source tree is \*\*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\*\*/i)?.[1] ?? null;
    } else if (relFile === 'README.fr.md') {
      foundVersion = text.match(/Ce dépôt contient la \*\*version\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\*\*/i)?.[1] ?? null;
    } else if (relFile === 'CHANGELOG.md') {
      foundVersion = text.match(/^##\s+\[([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]/m)?.[1] ?? null;
    }

    if (foundVersion) {
      declaredVersions.push({ file: relFile, version: foundVersion });
      if (pkgVersion && foundVersion !== pkgVersion) {
        divergences.push({
          code: 'install-guide-version-mismatch',
          severity: 'error',
          file: relFile,
          expected: pkgVersion,
          observed: foundVersion,
          message: `${relFile} déclare la version ${foundVersion} au lieu de ${pkgVersion}`,
        });
      }
    }

    const lagEn = text.match(/stays\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s+until\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s+is published/i);
    const lagFr = text.match(/reste\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s+tant que\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\s+n[’']est pas publiée/i);
    const lagMatch = lagEn ?? lagFr;
    if (lagMatch?.[1]) {
      const publishedVersion = lagMatch[1];
      const targetVersion = lagMatch[2] ?? null;
      publishedLagNotes.push({ file: relFile, publishedVersion, targetVersion });
      if (pkgVersion && publishedVersion !== pkgVersion) {
        divergences.push({
          code: 'install-guide-latest-lag',
          severity: 'warning',
          file: relFile,
          expected: pkgVersion,
          observed: publishedVersion,
          message: `${relFile} indique que @latest distribue encore ${publishedVersion} alors que le paquet local est en ${pkgVersion}`,
        });
      }
    }

    let foundNode: string | null = null;
    if (relFile === 'install.sh') {
      foundNode = text.match(/MIN_NODE_VERSION="([0-9]+\.[0-9]+\.[0-9]+)"/)?.[1] ?? null;
    } else if (relFile !== 'CHANGELOG.md') {
      foundNode =
        text.match(/Node\.js\s*(?:>=|≥)\s*([0-9]+\.[0-9]+\.[0-9]+)/i)?.[1] ??
        text.match(/Node\.js\s+([0-9]+\.[0-9]+\.[0-9]+)\s+or higher/i)?.[1] ??
        null;
    }

    if (foundNode) {
      minNodeVersions.push({ file: relFile, version: foundNode });
      if (expectedNodeFloor && foundNode !== expectedNodeFloor) {
        divergences.push({
          code: 'install-guide-node-floor-mismatch',
          severity: 'error',
          file: relFile,
          expected: expectedNodeFloor,
          observed: foundNode,
          message: `${relFile} indique Node.js >= ${foundNode} alors que package.json exige >= ${expectedNodeFloor}`,
        });
      }
    }

    if (relFile !== 'CHANGELOG.md' && relFile !== 'install.sh') {
      const unscopedInstall = text.match(/^\s*npm\s+(?:i|install)\s+-g\s+code-buddy(?:@[^\s]+)?(?:\s|$)/m);
      if (unscopedInstall) {
        divergences.push({
          code: 'install-guide-package-name-mismatch',
          severity: 'error',
          file: relFile,
          expected: '@phuetz/code-buddy',
          observed: 'code-buddy',
          message: `${relFile} contient une commande d’installation npm non scopée`,
        });
      }
    }
  }

  return {
    status: observedFiles.length === 0 ? 'not-present' : divergences.length > 0 ? 'divergent' : 'aligned',
    observedFiles,
    declaredVersions,
    publishedLagNotes,
    minNodeVersions,
    divergences,
  };
}

function inspectRuntimeManifest(
  root: string,
  pkgName: string | null,
  pkgVersion: string | null,
  pkgBins: Record<string, string>,
  kind: 'compiled' | 'source' | 'unknown',
): RuntimeManifestStatus {
  const manifestPath = join(root, 'codebuddy-runtime.json');
  const present = existsSync(manifestPath);
  const mismatches: string[] = [];
  const binMismatches: string[] = [];
  const attestedBins: Record<string, { path: string; sha256: string; sizeBytes: number }> = {};

  if (!present) {
    if (kind === 'compiled') mismatches.push('manifest-missing');
    const observedWithoutManifest = kind === 'compiled' ? distDigest(root) : null;
    return {
      path: manifestPath,
      present: false,
      valid: false,
      schemaVersion: null,
      packageName: null,
      version: null,
      revision: null,
      revisionOrigin: null,
      sourceDirtyAtBuild: null,
      distDigest: {
        attested: null,
        observed: observedWithoutManifest?.value ?? null,
        matched: kind === 'compiled' ? false : null,
        attestedFileCount: null,
        observedFileCount: observedWithoutManifest?.fileCount ?? null,
      },
      bins: {
        attested: attestedBins,
        matched: Object.keys(pkgBins).length > 0 && kind === 'compiled' ? false : null,
        mismatches: binMismatches,
      },
      mismatches,
    };
  }

  const manifest = record(safeJson(manifestPath));
  if (!manifest) {
    mismatches.push('manifest-unreadable');
    return {
      path: manifestPath,
      present: true,
      valid: false,
      schemaVersion: null,
      packageName: null,
      version: null,
      revision: null,
      revisionOrigin: null,
      sourceDirtyAtBuild: null,
      distDigest: {
        attested: null,
        observed: null,
        matched: false,
        attestedFileCount: null,
        observedFileCount: null,
      },
      bins: { attested: attestedBins, matched: false, mismatches: binMismatches },
      mismatches,
    };
  }

  const schemaVersion = typeof manifest.schemaVersion === 'number' ? manifest.schemaVersion : null;
  if (schemaVersion !== 2) mismatches.push('manifest-schema-unsupported');

  const core = record(manifest.corePackage);
  const manifestPkgName = typeof core?.name === 'string' && core.name.trim() ? core.name.trim() : null;
  const manifestVersion = safeVersion(core?.version);
  if (manifestPkgName !== '@phuetz/code-buddy' || (pkgName && manifestPkgName !== pkgName)) {
    mismatches.push('manifest-package-name-mismatch');
  }
  if (!manifestVersion || (pkgVersion && manifestVersion !== pkgVersion)) {
    mismatches.push('manifest-version-mismatch');
  }

  const runtime = record(manifest.runtime);
  const runtimeValid =
    runtime?.kind === 'codebuddy-core' &&
    runtime.compiled === true &&
    runtime.moduleFormat === 'esm' &&
    runtime.distPath === 'dist' &&
    runtime.entrypoint === 'dist/desktop/codebuddy-engine-adapter.js';
  if (!runtimeValid) mismatches.push('manifest-runtime-invalid');

  const rawRevision = manifest.sourceRevision;
  const manifestRevision = safeRevision(rawRevision);
  const rawOrigin = typeof manifest.sourceRevisionOrigin === 'string'
    && /^(?:git|env:[A-Z][A-Z0-9_]{0,63})$/.test(manifest.sourceRevisionOrigin)
    ? manifest.sourceRevisionOrigin
    : null;
  if (rawRevision !== null && rawRevision !== undefined && (!manifestRevision || !rawOrigin)) {
    mismatches.push('manifest-revision-invalid');
  }

  const sourceDirtyAtBuild = typeof manifest.sourceDirty === 'boolean' ? manifest.sourceDirty : null;

  const digest = record(manifest.distDigest);
  const attestedDigest = typeof digest?.value === 'string' ? digest.value : null;
  const attestedFileCount = typeof digest?.fileCount === 'number' ? digest.fileCount : null;
  const observed = kind === 'compiled' || existsSync(join(root, 'dist')) ? distDigest(root) : null;
  const digestMatched =
    digest?.algorithm === 'sha256' &&
    digest.scope === 'dist-tree-code-without-maps-v1' &&
    attestedDigest !== null &&
    observed !== null &&
    attestedDigest === observed.value &&
    attestedFileCount === observed.fileCount;
  if (!digestMatched) mismatches.push('manifest-dist-digest-mismatch');

  const canonicalRoot = canonicalPath(root);
  const distribution = record(manifest.distribution);
  const rawBins = record(distribution?.bins);
  const declaredBinNames = Object.keys(pkgBins).sort();
  let binsMatched: boolean | null = null;

  if (rawBins) {
    binsMatched = true;
    for (const name of Object.keys(rawBins).sort()) {
      const entry = record(rawBins[name]);
      const entryPath = normalizeRelativePackagePath(entry?.path);
      const entrySha = typeof entry?.sha256 === 'string' && SHA256_HEX.test(entry.sha256) ? entry.sha256 : null;
      const entrySize = typeof entry?.sizeBytes === 'number' && Number.isInteger(entry.sizeBytes) && entry.sizeBytes >= 0
        ? entry.sizeBytes : null;
      if (!entryPath || !entrySha || entrySize === null) {
        binsMatched = false;
        binMismatches.push(`${name}:invalid-entry`);
        continue;
      }
      attestedBins[name] = { path: entryPath, sha256: entrySha, sizeBytes: entrySize };
      const observedBin = canonicalRoot ? hashConfinedFile(canonicalRoot, entryPath) : null;
      if (!observedBin || observedBin.sha256 !== entrySha || observedBin.sizeBytes !== entrySize) {
        binsMatched = false;
        binMismatches.push(`${name}:sha256-mismatch`);
      }
    }
    for (const name of declaredBinNames) {
      const expectedPath = pkgBins[name];
      const attested = attestedBins[name];
      if (!attested) {
        binsMatched = false;
        binMismatches.push(`${name}:missing-in-manifest`);
      } else if (expectedPath && attested.path !== expectedPath) {
        binsMatched = false;
        binMismatches.push(`${name}:path-mismatch`);
      }
    }
    if (!binsMatched) mismatches.push('manifest-bin-mismatch');
  } else if (declaredBinNames.length > 0) {
    binsMatched = false;
    for (const name of declaredBinNames) {
      binMismatches.push(`${name}:missing-in-manifest`);
    }
    mismatches.push('manifest-bin-mismatch');
  }

  return {
    path: manifestPath,
    present: true,
    valid: mismatches.length === 0,
    schemaVersion,
    packageName: manifestPkgName,
    version: manifestVersion,
    revision: manifestRevision,
    revisionOrigin: rawOrigin ? `build-manifest:${rawOrigin}` : null,
    sourceDirtyAtBuild,
    distDigest: {
      attested: attestedDigest,
      observed: observed?.value ?? null,
      matched: digestMatched,
      attestedFileCount,
      observedFileCount: observed?.fileCount ?? null,
    },
    bins: {
      attested: attestedBins,
      matched: binsMatched,
      mismatches: binMismatches,
    },
    mismatches,
  };
}

/** Same bounded dist-tree digest as the build manifest; no symlinks or map files. */
function distDigest(root: string): { value: string; fileCount: number } | null {
  try {
    const canonicalRoot = realpathSync(root);
    const dist = join(root, 'dist');
    if (lstatSync(dist).isSymbolicLink()) return null;
    const canonicalDist = realpathSync(dist);
    if (!within(canonicalRoot, canonicalDist)) return null;
    const files: string[] = [];
    let entries = 0;
    let bytes = 0;
    const walk = (dir: string, rel = ''): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        if (++entries > 40_000 || entry.isSymbolicLink()) throw new Error('unverifiable dist');
        const name = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), name);
        else if (entry.isFile() && !entry.name.endsWith('.js.map') && name !== 'package.json') {
          if (++bytes > 512 * 1024 * 1024) throw new Error('unverifiable dist');
          files.push(name);
        }
      }
    };
    walk(canonicalDist);
    if (files.length > 20_000) return null;
    const hash = createHash('sha256');
    let total = 0;
    for (const name of files) {
      const path = join(canonicalDist, ...name.split('/'));
      const size = statSync(path).size;
      total += size;
      if (total > 512 * 1024 * 1024) return null;
      const content = readFileSync(path);
      if (content.length !== size) return null;
      hash.update(name).update('\0').update(content).update('\0');
    }
    return { value: hash.digest('hex'), fileCount: files.length };
  } catch { return null; }
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', withGitSafety(['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], cwd), {
      cwd, encoding: 'utf8', timeout: 1_500, maxBuffer: 1024 * 1024,
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return null; }
}

type GitReader = (cwd: string, args: string[]) => string | null;

function repositoryAt(path: string, runGit: GitReader): boolean {
  if (record(safeJson(join(path, 'package.json')))?.name !== '@phuetz/code-buddy') return false;
  const topLevel = runGit(path, ['rev-parse', '--show-toplevel']);
  const canonicalRoot = canonicalPath(path);
  return topLevel !== null && canonicalRoot !== null && canonicalPath(topLevel) === canonicalRoot;
}

function profilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEBUDDY_HOME?.trim() || env.GROK_HOME?.trim() || join(homedir(), '.codebuddy');
}

/** Called only after a provider returns a successful response or a stream chunk. */
function safeModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160
    && /^[a-z0-9][a-z0-9._/+:-]*$/i.test(value) && !value.includes('://')
    && !value.toLowerCase().startsWith('sk-');
}

export function recordEffectiveCall(call: { provider: string; model: string | null }, profile = profilePath()): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(call.provider)) return;
  const observed: EffectiveCall = { provider: call.provider,
    model: safeModel(call.model) ? call.model : null, observedAt: new Date().toISOString(), scope: 'process' };
  lastCallInProcess = observed;
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const target = join(profile, 'runtime-last-call.json');
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ provider: observed.provider, model: observed.model,
      observedAt: observed.observedAt }), { mode: 0o600 });
    renameSync(temporary, target);
  } catch { /* Observability must never fail a completed LLM call. */ }
}

export function getLastEffectiveCall(profile = profilePath()): EffectiveCall | null {
  try {
    const file = join(profile, 'runtime-last-call.json');
    if (statSync(file).size > 1_024) return null;
    const value = record(safeJson(file));
    if (!value || typeof value.provider !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value.provider) ||
      (value.model !== null && !safeModel(value.model)) ||
      typeof value.observedAt !== 'string' || !Number.isFinite(Date.parse(value.observedAt))) return null;
    return { provider: value.provider, model: value.model as string | null,
      observedAt: value.observedAt, scope: 'profile' };
  } catch { return null; }
}

export function getCurrentProcessEffectiveCall(): EffectiveCall | null {
  return lastCallInProcess;
}

function knownServices(): Pick<RuntimeStatus, 'services' | 'servicesObservation'> {
  if (process.platform !== 'linux') return { services: [], servicesObservation: 'unavailable' };
  try {
    const output = execFileSync('systemctl', [
      '--user', 'list-units', '--all', '--type=service', '--type=timer',
      '--plain', '--no-legend', '--no-pager',
    ], { encoding: 'utf8', timeout: 1_500, maxBuffer: 256 * 1024, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'] });
    const services = output.split(/\r?\n/).map((line) => line.trim().split(/\s+/))
      .filter((cols) => /^(?:codebuddy|lisa|buddy-sense|buddy-vision|buddy-memory)(?:-[a-z0-9-]+)?\.(?:service|timer)$/.test(cols[0] ?? ''))
      .map((cols) => ({
        name: cols[0]!, state: cols[3] === 'running' || cols[3] === 'waiting' ? 'active' as const
          : cols[2] === 'active' ? 'active' as const : 'inactive' as const,
        version: null as string | null, revision: null as string | null,
      }));
    const active = services.filter((unit) => unit.state === 'active' && unit.name.endsWith('.service')).slice(0, 8);
    if (active.length > 0) {
      try {
        const details = execFileSync('systemctl', [
          '--user', 'show', ...active.map((unit) => unit.name),
          '--property=Id', '--property=MainPID', '--no-pager',
        ], { encoding: 'utf8', timeout: 1_000, maxBuffer: 8 * 1024,
          windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        const pids = new Map<string, string>();
        for (const block of details.split(/\r?\n\s*\r?\n/)) {
          const name = block.match(/^Id=([^\r\n]+)$/m)?.[1];
          const pid = block.match(/^MainPID=([^\r\n]+)$/m)?.[1];
          if (name && pid) pids.set(name, pid);
        }
        for (const service of active) {
          const identity = activeServiceIdentity(pids.get(service.name));
          service.version = identity?.version ?? null;
          service.revision = identity?.revision ?? null;
        }
      } catch { /* unit list remains observed, versions remain unknown */ }
    }
    return { services, servicesObservation: 'systemd-user' };
  } catch { return { services: [], servicesObservation: 'unavailable' }; }
}

function activeServiceIdentity(rawPid: string | undefined): Pick<RuntimeStatus['execution'], 'version' | 'revision'> | null {
  try {
    if (!rawPid || !/^[1-9]\d{0,9}$/.test(rawPid)) return null;
    const proc = `/proc/${rawPid}`;
    const args = readFileSync(join(proc, 'cmdline')).toString('utf8').split('\0');
    const cwd = readlinkSync(join(proc, 'cwd'));
    const codeArg = args.find((arg) => /(?:^|\/)(?:dist\/index\.js|src\/index\.ts)$/.test(arg));
    if (!codeArg) return null;
    const codePath = resolve(cwd, codeArg);
    const root = resolve(dirname(codePath), '..');
    if (record(safeJson(join(root, 'package.json')))?.name !== '@phuetz/code-buddy') return null;
    const execution = collectRuntimeStatus({ root, codePath, includeServices: false, repositoryRoot: root }).execution;
    return { version: execution.version, revision: execution.revision };
  } catch { return null; }
}

export function collectRuntimeStatus(options: {
  root?: string; codePath?: string; repositoryRoot?: string; argv1?: string;
  expectedVersion?: string; expectedRevision?: string;
  env?: NodeJS.ProcessEnv; includeServices?: boolean; selfServer?: boolean;
  runGit?: GitReader;
  observeServices?: () => Pick<RuntimeStatus, 'services' | 'servicesObservation'>;
} = {}): RuntimeStatus {
  const codePath = options.codePath ?? fileURLToPath(import.meta.url);
  const root = resolve(options.root ?? join(dirname(codePath), '..', '..'));
  const env = options.env ?? process.env;
  const runGit = options.runGit ?? git;
  const pkg = record(safeJson(join(root, 'package.json')));
  const pkgName = typeof pkg?.name === 'string' && pkg.name.trim() ? pkg.name.trim() : null;
  const version = pkgName === '@phuetz/code-buddy' ? safeVersion(pkg?.version) : null;
  const enginesRecord = record(pkg?.engines);
  const enginesNode = typeof enginesRecord?.node === 'string' && enginesRecord.node.trim()
    ? enginesRecord.node.trim() : null;
  const pkgBins = normalizePackageBins(pkg);
  const kind = within(join(root, 'dist'), codePath) ? 'compiled'
    : within(join(root, 'src'), codePath) ? 'source' : 'unknown';

  const hasSourceMarkers = existsSync(join(root, 'src', 'cli-boot.ts'))
    || existsSync(join(root, 'src', 'agent', 'codebuddy-agent.ts'));
  const layout: RuntimePackageIdentity['layout'] = hasSourceMarkers
    ? 'source-checkout'
    : kind === 'compiled' && pkgName === '@phuetz/code-buddy'
      ? 'installed-package'
      : 'unknown';

  const shouldInspectProcessArgv = options.argv1 !== undefined
    || (options.root === undefined && options.codePath === undefined);
  const invokedBinPath = shouldInspectProcessArgv
    ? (options.argv1 ?? process.argv[1] ?? null)
    : null;
  const resolvedBinPath = invokedBinPath ? canonicalPath(invokedBinPath) : null;
  const canonicalRoot = canonicalPath(root);
  const binMatchesInstallation = invokedBinPath !== null && canonicalRoot !== null && resolvedBinPath !== null
    ? within(canonicalRoot, resolvedBinPath)
    : null;

  const packageIdentity: RuntimePackageIdentity = {
    name: pkgName,
    version,
    enginesNode,
    layout,
    bin: pkgBins,
    invokedBinPath,
    resolvedBinPath,
    binMatchesInstallation,
  };

  const manifestStatus = inspectRuntimeManifest(root, pkgName, version, pkgBins, kind);
  const execution: RuntimeStatus['execution'] = {
    installationPath: root, codePath, kind, version,
    revision: null, revisionOrigin: null, sourceDirtyAtBuild: null, verified: false,
  };
  const alerts: string[] = [];
  const pushAlert = (alert: string): void => {
    if (!alerts.includes(alert)) alerts.push(alert);
  };

  if (kind === 'compiled') {
    if (manifestStatus.valid) {
      execution.verified = true;
      execution.revision = manifestStatus.revision;
      execution.revisionOrigin = manifestStatus.revisionOrigin;
      execution.sourceDirtyAtBuild = manifestStatus.sourceDirtyAtBuild;
    } else {
      pushAlert('compiled-code-unverified');
      for (const mismatch of manifestStatus.mismatches) pushAlert(mismatch);
    }
  } else if (kind === 'source' && version) {
    execution.revision = safeRevision(runGit(root, ['rev-parse', 'HEAD']));
    execution.revisionOrigin = execution.revision ? 'repository-head' : null;
    execution.verified = execution.revision !== null;
    if (manifestStatus.present) {
      if (execution.revision && manifestStatus.revision && manifestStatus.revision !== execution.revision) {
        if (!manifestStatus.mismatches.includes('manifest-revision-mismatch')) {
          manifestStatus.mismatches.push('manifest-revision-mismatch');
          manifestStatus.valid = false;
        }
      }
      for (const mismatch of manifestStatus.mismatches) pushAlert(mismatch);
    }
  }

  if (binMatchesInstallation === false) {
    pushAlert('bin-outside-installation');
  }

  const installGuide = inspectInstallGuides(root, version, enginesNode);
  for (const divergence of installGuide.divergences) {
    pushAlert(divergence.code);
  }

  let repositoryPath: string | null = null;
  for (const candidate of [options.repositoryRoot, process.cwd(), root]) {
    if (!candidate) continue;
    try { if (repositoryAt(candidate, runGit)) { repositoryPath = realpathSync(candidate); break; } } catch { /* unknown */ }
  }
  const repository: RuntimeStatus['repository'] = {
    path: repositoryPath, revision: null, dirty: null, mainRef: null, mainAheadBy: null,
  };
  if (repositoryPath) {
    repository.revision = safeRevision(runGit(repositoryPath, ['rev-parse', 'HEAD']));
    const state = runGit(repositoryPath, ['status', '--porcelain=v1', '--untracked-files=normal']);
    repository.dirty = state === null ? null : state.length > 0;
    if (kind === 'source' && repositoryPath === canonicalPath(root) && repository.dirty !== false) {
      execution.verified = false;
    }
    if (execution.revision && repository.revision && execution.revision !== repository.revision) {
      pushAlert('execution-differs-from-repository');
    }
    if (repository.dirty) pushAlert('repository-dirty');
    repository.mainRef = runGit(repositoryPath, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main']) !== null
      ? 'origin/main'
      : runGit(repositoryPath, ['show-ref', '--verify', '--quiet', 'refs/heads/main']) !== null ? 'main' : null;
    if (execution.revision && repository.mainRef) {
      const count = runGit(repositoryPath, ['rev-list', '--count', `${execution.revision}..${repository.mainRef}`]);
      repository.mainAheadBy = count !== null && /^\d+$/.test(count) ? Number(count) : null;
      if (repository.mainAheadBy && runGit(repositoryPath, ['merge-base', '--is-ancestor', execution.revision, repository.mainRef]) !== null) {
        pushAlert('execution-behind-main');
      }
    }
  }
  if (execution.sourceDirtyAtBuild) pushAlert('source-dirty-at-build');

  if (options.expectedVersion) {
    const expectedVersion = options.expectedVersion.trim();
    if (execution.version !== expectedVersion || (manifestStatus.present && manifestStatus.version !== expectedVersion)) {
      pushAlert('expected-version-mismatch');
    }
  }
  if (options.expectedRevision) {
    const expectedRevision = safeRevision(options.expectedRevision);
    if (!expectedRevision || execution.revision !== expectedRevision || (manifestStatus.present && manifestStatus.revision !== expectedRevision)) {
      pushAlert('expected-revision-mismatch');
    }
  }

  const serviceEvidence = options.includeServices === false
    ? { services: [], servicesObservation: 'unavailable' as const }
    : options.observeServices?.() ?? knownServices();
  for (const service of serviceEvidence.services) {
    if (service.state === 'active' && service.revision && repository.revision && service.revision !== repository.revision) {
      pushAlert(`service-revision-mismatch:${service.name}`);
    }
  }
  if (options.selfServer) serviceEvidence.services.unshift({
    name: 'server (this process)', state: 'active', version: execution.version, revision: execution.revision,
  });
  return {
    package: packageIdentity,
    manifest: manifestStatus,
    execution,
    installGuide,
    repository,
    lastEffectiveCall: getLastEffectiveCall(profilePath(env)),
    ...serviceEvidence,
    environmentEnabled: OPT_INS.filter((key) => env[key] === 'true'),
    alerts,
  };
}

let cachedServerStatus: { at: number; value: RuntimeStatus } | null = null;
/** A short cache keeps the unauthenticated health route bounded under polling. */
export function getServerRuntimeStatus(): RuntimeStatus {
  if (cachedServerStatus && Date.now() - cachedServerStatus.at < 5_000) {
    return { ...cachedServerStatus.value, lastEffectiveCall: getCurrentProcessEffectiveCall() };
  }
  const value = collectRuntimeStatus({ selfServer: true });
  value.lastEffectiveCall = getCurrentProcessEffectiveCall();
  cachedServerStatus = { at: Date.now(), value };
  return value;
}
