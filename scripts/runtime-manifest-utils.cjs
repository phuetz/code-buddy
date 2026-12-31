'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CODE_BUDDY_PACKAGE_NAME = /^@phuetz\/code-buddy$/;
const DIST_DIGEST_SCOPE = 'dist-tree-code-without-maps-v1';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_DIST_FILES = 20_000;
const MAX_DIST_ENTRIES = 40_000;
const MAX_DIST_BYTES = 512 * 1024 * 1024;

function normalizeRelativePackagePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segments = cleaned.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function normalizePackageBins(packageJson) {
  const bins = {};
  const rawBin = packageJson?.bin;
  if (typeof rawBin === 'string') {
    const pkgName = typeof packageJson?.name === 'string' ? packageJson.name.trim() : '';
    const binName = pkgName.includes('/') ? pkgName.split('/').pop() : pkgName;
    const normalized = normalizeRelativePackagePath(rawBin);
    if (binName && normalized) bins[binName] = normalized;
    return bins;
  }
  if (rawBin && typeof rawBin === 'object' && !Array.isArray(rawBin)) {
    for (const key of Object.keys(rawBin).sort()) {
      const normalized = normalizeRelativePackagePath(rawBin[key]);
      if (key.trim() && normalized) bins[key.trim()] = normalized;
    }
  }
  return bins;
}

function hashConfinedFile(canonicalRoot, relPath) {
  const normalized = normalizeRelativePackagePath(relPath);
  if (!normalized) {
    throw new Error(`Invalid relative binary path in package manifest: ${String(relPath)}`);
  }
  const absolute = path.join(canonicalRoot, ...normalized.split('/'));
  let fileStat;
  try {
    fileStat = fs.lstatSync(absolute);
  } catch {
    throw new Error(`Code Buddy distribution binary is missing: ${normalized}`);
  }
  if (fileStat.isSymbolicLink()) {
    throw new Error(`Code Buddy distribution binary must not be a symlink: ${normalized}`);
  }
  if (!fileStat.isFile()) {
    throw new Error(`Code Buddy distribution binary is not a regular file: ${normalized}`);
  }
  const canonicalFile = fs.realpathSync(absolute);
  if (!isWithinRoot(canonicalRoot, canonicalFile)) {
    throw new Error(`Code Buddy distribution binary escapes the project root: ${normalized}`);
  }
  if (fileStat.size > MAX_DIST_BYTES) {
    throw new Error(`Code Buddy distribution binary exceeds size limit: ${normalized}`);
  }
  const content = fs.readFileSync(canonicalFile);
  if (content.length !== fileStat.size) {
    throw new Error(`Code Buddy distribution binary changed while being attested: ${normalized}`);
  }
  return {
    path: normalized,
    sha256: createHash('sha256').update(content).digest('hex'),
    sizeBytes: content.length,
  };
}

function computeDistributionBins(root, binMap) {
  const canonicalRoot = fs.realpathSync(root);
  const attested = {};
  for (const name of Object.keys(binMap).sort()) {
    attested[name] = hashConfinedFile(canonicalRoot, binMap[name]);
  }
  return attested;
}

function validateDistributionBins(root, manifest, expectedBinMap = null) {
  const canonicalRoot = fs.realpathSync(root);
  const distribution = manifest?.distribution;
  const expectedNames = expectedBinMap ? Object.keys(expectedBinMap).sort() : [];

  if (distribution === undefined) {
    if (expectedNames.length > 0) {
      throw new Error(
        `Code Buddy runtime manifest is missing distribution.bins for declared bin(s): ${expectedNames.join(', ')}; run npm run build`,
      );
    }
    return null;
  }

  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution)) {
    throw new Error('Code Buddy runtime manifest distribution must be an object');
  }
  const bins = distribution.bins;
  if (!bins || typeof bins !== 'object' || Array.isArray(bins)) {
    throw new Error('Code Buddy runtime manifest distribution.bins must be an object');
  }

  const verified = {};
  for (const name of Object.keys(bins).sort()) {
    const entry = bins[name];
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_HEX.test(entry.sha256) ||
      !Number.isInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0
    ) {
      throw new Error(`Code Buddy runtime manifest has an invalid distribution.bins entry: ${name}`);
    }
    const observed = hashConfinedFile(canonicalRoot, entry.path);
    if (observed.path !== entry.path) {
      throw new Error(`Code Buddy runtime manifest distribution.bins.${name} path is not normalized`);
    }
    if (observed.sha256 !== entry.sha256 || observed.sizeBytes !== entry.sizeBytes) {
      throw new Error(
        `Code Buddy distribution binary '${name}' (${entry.path}) does not match attested sha256; run npm run build`,
      );
    }
    verified[name] = observed;
  }

  if (expectedBinMap) {
    for (const name of expectedNames) {
      const expectedPath = normalizeRelativePackagePath(expectedBinMap[name]);
      const attested = verified[name];
      if (!attested) {
        throw new Error(
          `Code Buddy runtime manifest is missing attested bin '${name}' (${expectedPath}); run npm run build`,
        );
      }
      if (attested.path !== expectedPath) {
        throw new Error(
          `Code Buddy runtime manifest bin '${name}' path (${attested.path}) does not match package.json (${expectedPath}); run npm run build`,
        );
      }
    }
  }

  return verified;
}

function isWithinRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function collectDistFiles(directory, relative = '', state = { entries: 0, files: 0, bytes: 0 }) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const files = [];
  for (const entry of entries) {
    state.entries += 1;
    if (state.entries > MAX_DIST_ENTRIES) {
      throw new Error(`Compiled runtime exceeds the attestation entry limit (${MAX_DIST_ENTRIES})`);
    }
    const relPath = relative ? `${relative}/${entry.name}` : entry.name;
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Compiled runtime contains an unattested symlink: dist/${relPath}`);
    }
    if (entry.isDirectory()) files.push(...collectDistFiles(absolute, relPath, state));
    else if (
      entry.isFile() &&
      !entry.name.endsWith('.js.map') &&
      relPath !== 'package.json'
    ) {
      state.files += 1;
      if (state.files > MAX_DIST_FILES) {
        throw new Error(`Compiled runtime exceeds the attestation file limit (${MAX_DIST_FILES})`);
      }
      const fileStat = fs.lstatSync(absolute);
      if (!fileStat.isFile()) {
        throw new Error(`Compiled runtime entry changed while being attested: dist/${relPath}`);
      }
      state.bytes += fileStat.size;
      if (state.bytes > MAX_DIST_BYTES) {
        throw new Error(`Compiled runtime exceeds the attestation byte limit (${MAX_DIST_BYTES})`);
      }
      files.push({ relPath, size: fileStat.size });
    }
  }
  return files;
}

function computeDistDigest(root) {
  const dist = path.join(root, 'dist');
  const canonicalRoot = fs.realpathSync(root);
  const distStat = fs.lstatSync(dist);
  if (distStat.isSymbolicLink()) {
    throw new Error(`Compiled runtime directory must not be a symlink: ${dist}`);
  }
  if (!distStat.isDirectory()) {
    throw new Error(`Compiled runtime directory is missing: ${dist}`);
  }
  const canonicalDist = fs.realpathSync(dist);
  if (!isWithinRoot(canonicalRoot, canonicalDist)) {
    throw new Error(`Compiled runtime directory escapes the project root: ${dist}`);
  }
  const files = collectDistFiles(canonicalDist);
  const hash = createHash('sha256');
  let totalBytes = 0;
  for (const { relPath, size } of files) {
    const content = fs.readFileSync(path.join(canonicalDist, ...relPath.split('/')));
    if (content.length !== size) {
      throw new Error(`Compiled runtime entry changed while being attested: dist/${relPath}`);
    }
    totalBytes += content.length;
    if (totalBytes > MAX_DIST_BYTES) {
      throw new Error(`Compiled runtime exceeds the attestation byte limit (${MAX_DIST_BYTES})`);
    }
    hash.update(relPath, 'utf8');
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return {
    algorithm: 'sha256',
    scope: DIST_DIGEST_SCOPE,
    value: hash.digest('hex'),
    fileCount: files.length,
  };
}

function validateRuntimeManifest(root, manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Code Buddy runtime manifest must be a JSON object');
  }
  if (manifest.schemaVersion !== 2) {
    throw new Error(`Unsupported Code Buddy runtime manifest schema: ${String(manifest.schemaVersion)}`);
  }
  const core = manifest.corePackage;
  for (const field of ['name', 'version', 'description']) {
    if (typeof core?.[field] !== 'string' || !core[field].trim()) {
      throw new Error(`Code Buddy runtime manifest is missing corePackage.${field}`);
    }
  }
  if (!CODE_BUDDY_PACKAGE_NAME.test(core.name)) {
    throw new Error(`Unexpected Code Buddy core package name: ${core.name}`);
  }
  const runtime = manifest.runtime;
  if (
    runtime?.kind !== 'codebuddy-core' ||
    runtime.compiled !== true ||
    runtime.moduleFormat !== 'esm' ||
    runtime.distPath !== 'dist' ||
    runtime.entrypoint !== 'dist/desktop/codebuddy-engine-adapter.js'
  ) {
    throw new Error('Code Buddy runtime manifest does not attest the compiled ESM core');
  }
  if (
    manifest.sourceRevision !== null &&
    (typeof manifest.sourceRevision !== 'string' || !/^[a-f0-9]{7,64}$/i.test(manifest.sourceRevision))
  ) {
    throw new Error('Code Buddy runtime manifest has an invalid sourceRevision');
  }
  if (
    manifest.sourceRevision !== null &&
    (typeof manifest.sourceRevisionOrigin !== 'string' || !manifest.sourceRevisionOrigin.trim())
  ) {
    throw new Error('Code Buddy runtime manifest has no sourceRevisionOrigin');
  }
  if (
    manifest.sourceDirty !== null &&
    manifest.sourceDirty !== undefined &&
    typeof manifest.sourceDirty !== 'boolean'
  ) {
    throw new Error('Code Buddy runtime manifest has an invalid sourceDirty');
  }
  const observed = computeDistDigest(root);
  const attested = manifest.distDigest;
  if (
    attested?.algorithm !== observed.algorithm ||
    attested?.scope !== observed.scope ||
    attested?.value !== observed.value ||
    attested?.fileCount !== observed.fileCount
  ) {
    throw new Error(
      'Code Buddy compiled runtime does not match its build-time distDigest; run npm run build',
    );
  }
  if (manifest.distribution !== undefined) {
    validateDistributionBins(root, manifest);
  }
  return observed;
}

module.exports = {
  CODE_BUDDY_PACKAGE_NAME,
  DIST_DIGEST_SCOPE,
  computeDistDigest,
  computeDistributionBins,
  normalizePackageBins,
  normalizeRelativePackagePath,
  validateDistributionBins,
  validateRuntimeManifest,
};
