#!/usr/bin/env node
/** Run every validation stage sequentially; always retain failures and test filters. */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveSourceRevision, verifyRuntimeManifest } from './write-runtime-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function validationSteps(testArguments = []) {
  return [
    ['run', 'lint'],
    ['run', 'typecheck'],
    ['run', 'check:lock:npm10'],
    ['run', 'build'],
    ['run', 'check:pack'],
    ['run', 'check:package'],
    ['test', '--', ...testArguments],
    ['run', 'check:secrets'],
    ['run', 'check:personal-data'],
    ['run', 'check:no-hardcoded-models'],
  ];
}

/** Absolute path of the built command, once its files and its commit are verified. */
export function builtEntry(root = ROOT) {
  const { manifest } = verifyRuntimeManifest(root);
  const current = resolveSourceRevision(root, {});
  if (!current) throw new Error('Source archive without Git HEAD: build provenance cannot be verified');
  if (!manifest.sourceRevision) throw new Error('Missing build revision');
  if (current.dirty !== false || manifest.sourceDirty !== false) {
    throw new Error('A clean checkout and a clean build are required (dirty or unknown state)');
  }
  if (manifest.sourceRevision !== current.revision) {
    throw new Error(`dist was built from another commit: ${manifest.sourceRevision}, current ${current.revision}`);
  }
  return path.join(root, 'dist', 'cli-boot.js');
}

// A matching prefix alone is not proof of ownership. Leave legacy, incomplete,
// symlinked and manually created directories alone.
function retainLatest(tmp, latest) {
  const marker = '.codebuddy-validation';
  writeFileSync(path.join(latest, marker), path.basename(latest), { flag: 'wx', mode: 0o600 });
  for (const dir of readdirSync(tmp, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^previous-build-[a-zA-Z0-9]{6}$/.test(dir.name)) continue;
    const previous = path.join(tmp, dir.name);
    const stamp = path.join(previous, marker);
    if (previous === latest || !lstatSync(stamp, { throwIfNoEntry: false })?.isFile()) continue;
    if (readFileSync(stamp, 'utf8') !== dir.name) continue;
    if (readdirSync(previous).some(name => ![marker, 'dist', 'codebuddy-runtime.json'].includes(name))) continue;
    rmSync(previous, { recursive: true });
  }
}

// Keep the receipt outside the published package. An existing installation,
// a replaced directory or an edited tree is not ours to clean.
function companionInventory(dist) {
  const entries = [];
  function visit(file) {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isDirectory() && !stat.isFile()) return false;
    entries.push([path.relative(dist, file), String(stat.dev), String(stat.ino), String(stat.ctimeNs), String(stat.size)]);
    return !stat.isDirectory() || readdirSync(file).sort().every(name => visit(path.join(file, name)));
  }
  return visit(dist) ? JSON.stringify(entries) : undefined;
}

function prepareCompanion(root, tmp) {
  const packages = path.join(root, 'packages');
  const core = path.join(packages, 'companion-core');
  const dist = path.join(core, 'dist');
  const receipt = path.join(tmp, 'validation-companion.json');
  const info = file => lstatSync(file, { throwIfNoEntry: false });
  const skipped = () => {
    process.stderr.write('[validate] packages/companion-core/dist not cleaned. After checking for your own files, ' +
      'manually move aside packages/companion-core/dist and tmp/validation-companion.json if present, then rerun validate.\n');
  };
  if (!info(packages)?.isDirectory() || !info(core)?.isDirectory()) return;
  if (info(receipt)) {
    if (!info(receipt).isFile() || !info(dist)?.isDirectory() ||
        readFileSync(receipt, 'utf8') !== companionInventory(dist)) return skipped();
    rmSync(dist, { recursive: true });
    rmSync(receipt);
  }
  if (info(dist) && (!info(dist).isDirectory() || readdirSync(dist).length)) return skipped();
  return () => {
    if (!info(packages)?.isDirectory() || !info(core)?.isDirectory() || !info(dist)?.isDirectory()) return;
    const inventory = companionInventory(dist);
    if (inventory) writeFileSync(receipt, inventory, { flag: 'wx', mode: 0o600 });
  };
}

/** Keep exclusive ownership from the first build through the last consumer. */
export function validateCheckout(testArguments, { root = ROOT, ...options } = {}) {
  const tmp = path.join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const lock = path.join(tmp, 'validation-product.lock');
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Validation product in use. Check for an active validation before removing ${lock}`);
  }
  let result;
  try {
    let source;
    result = runValidation(testArguments, {
      entry: () => {
        const file = builtEntry(root);
        const current = resolveSourceRevision(root, {});
        if (!source || source.dirty !== false || current?.revision !== source.revision || current.dirty !== false) {
          throw new Error('Source revision changed or was dirty during the build');
        }
        return file;
      },
      ...options,
      prepareBuild: () => {
        source = resolveSourceRevision(root, {});
        const dist = path.join(root, 'dist');
        const manifest = path.join(root, 'codebuddy-runtime.json');
        if (existsSync(dist) || existsSync(manifest)) {
          const previous = mkdtempSync(path.join(tmp, 'previous-build-'));
          if (existsSync(dist)) renameSync(dist, path.join(previous, 'dist'));
          if (existsSync(manifest)) renameSync(manifest, path.join(previous, 'codebuddy-runtime.json'));
          retainLatest(tmp, previous);
          process.stdout.write(`[validate] previous product kept in ${previous}\n`);
        }
        mkdirSync(dist);
        return prepareCompanion(root, tmp);
      },
    });
  } finally {
    if (!(result instanceof Promise)) rmdirSync(lock);
  }
  return result instanceof Promise ? result.finally(() => rmdirSync(lock)) : result;
}

// Keep the synchronous API for callers injecting a synchronous spawn. The CLI
// awaits each child so SIGINT can be handled even while npm is still running.
export function runValidation(testArguments, options = {}) {
  const steps = validationRun(testArguments, options);
  function advance(result) {
    const next = steps.next(result);
    if (next.done) return next.value;
    return next.value instanceof Promise ? next.value.then(advance) : advance(next.value);
  }
  return advance();
}

function* validationRun(testArguments, { npmPath, spawn = spawnSync, entry = builtEntry, prepareBuild }) {
  if (!npmPath) {
    process.stderr.write('Lancer la validation avec npm run validate.\n');
    return 2;
  }
  let failure = 0;
  // Set only by a build that succeeded here: an older product is never tested in its place.
  const { CODEBUDDY_TEST_CLI_ENTRY: _older, ...env } = process.env;
  for (const args of validationSteps(testArguments)) {
    process.stdout.write(`\n[validate] npm ${args.join(' ')}\n`);
    let recordBuild;
    if (args[1] === 'build') {
      try {
        recordBuild = prepareBuild?.();
      } catch (error) {
        process.stderr.write(`[validate] cannot prepare empty dist: ${error.message}\n`);
        failure ||= 1;
        continue;
      }
    }
    const result = yield spawn(process.execPath, [npmPath, ...args], { stdio: 'inherit', env });
    if (result.signal === 'SIGINT') return 130;
    if (result.error) process.stderr.write(`${result.error.message}\n`);
    if (result.status !== 0 || result.error) failure = failure || result.status || 1;
    else if (args[1] === 'build') {
      try {
        recordBuild?.();
        env.CODEBUDDY_TEST_CLI_ENTRY = entry();
        process.stdout.write(`[validate] built product verified: ${env.CODEBUDDY_TEST_CLI_ENTRY}\n`);
      } catch (error) {
        process.stderr.write(`[validate] built product refused: ${error.message}\n`);
        failure = failure || 1;
      }
    }
  }
  return failure;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let active;
  let interrupted = false;
  process.on('SIGINT', () => {
    interrupted = true;
    active?.kill('SIGINT');
  });
  const run = (...args) => new Promise(resolve => {
    if (interrupted) return resolve({ signal: 'SIGINT' });
    active = spawn(...args);
    let error;
    active.once('error', cause => { error = cause; });
    active.once('close', (status, signal) => {
      active = undefined;
      resolve({ status, signal: interrupted ? 'SIGINT' : signal, error });
    });
  });
  process.exitCode = await validateCheckout(process.argv.slice(2), { npmPath: process.env.npm_execpath, spawn: run });
}
