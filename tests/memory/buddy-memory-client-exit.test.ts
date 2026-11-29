/**
 * Le sidecar ne doit jamais empêcher la sortie du processus (défaut 04/10/2026 :
 * `buddy research ingest` ne se terminait jamais, enfant buddy-memory vivant).
 * Tests sur de VRAIS processus Node, avec un faux sidecar JSON-RPC.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bashExecutable, hasBash } from '../setup/platform-fixtures.js';
import { removeTestDir } from '../helpers/tmp.js';

const root = resolve(__dirname, '..', '..');
const runner = join(root, 'tests', 'memory', 'fixtures', 'client-runner.mjs');
const fake = join(root, 'tests', 'memory', 'fixtures', 'fake-sidecar.mjs');
// Resolve from this test, then use a file URL for Windows ESM imports.
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) removeTestDir(directory);
});

function makeBin(): { command: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), 'bm-exit-'));
  temporaryDirectories.push(dir);
  // The client passes "serve" as its first argument. Git Bash interprets that
  // fixture explicitly on Windows, where a shebang cannot be spawned directly.
  const bin = join(dir, process.platform === 'win32' ? 'serve' : 'buddy-memory');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, '/')}" "${fake.replace(/\\/g, '/')}" "$@"\n`);
  if (process.platform !== 'win32') chmodSync(bin, 0o755);
  return { command: process.platform === 'win32' ? bashExecutable() : bin, cwd: dir };
}

function run(env: Record<string, string>, limitMs: number) {
  return new Promise<{ code: number | null; out: string; timedOut: boolean; ms: number }>((res) => {
    const t0 = Date.now();
    const bin = makeBin();
    const p = spawn(process.execPath, ['--import', tsxLoader, runner], {
      cwd: bin.cwd,
      env: { ...process.env, LEDGER: join(bin.cwd, 'ledger.jsonl'), CODEBUDDY_BUDDY_MEMORY_BIN: bin.command, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill('SIGKILL');
    }, limitMs);
    p.on('close', (code) => {
      clearTimeout(timer);
      res({ code, out, timedOut, ms: Date.now() - t0 });
    });
  });
}

// These real-process sidecars need a POSIX interpreter for their fixture script.
describe.skipIf(process.platform === 'win32' && !hasBash())('BuddyMemoryClient : sortie du processus', () => {
  it('sort seul (sans close) après un appel', async () => {
    const r = await run({}, 15_000);
    expect(r.out).toContain('RESULT {"ok":true');
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
  }, 20_000);

  it('une requête lente en cours n\'est pas coupée par le unref', async () => {
    const r = await run({ FAKE_DELAY_MS: '1500' }, 15_000);
    expect(r.out).toContain('RESULT {"ok":true');
    expect(r.code).toBe(0);
    expect(r.ms).toBeGreaterThanOrEqual(1500);
  }, 20_000);

  it('close() explicite sort aussi', async () => {
    const r = await run({ CLOSE: '1' }, 15_000);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
  }, 20_000);
});
