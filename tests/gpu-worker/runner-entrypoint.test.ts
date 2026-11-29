import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const python = process.platform === 'win32' ? 'py' : 'python3';
const prefix = process.platform === 'win32' ? ['-3'] : [];
const hasPython = spawnSync(python, [...prefix, '--version'], { stdio: 'ignore' }).status === 0;

it.skipIf(!hasPython)('propagates the runner exit status and arguments through the stable entry point', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'gpu-entrypoint-'));
  try {
    const entry = path.join(root, 'codebuddy_runner.py');
    copyFileSync(path.resolve('scripts/gpu-runners/codebuddy_runner.py'), entry);
    writeFileSync(path.join(root, 'panoworld-runner.py'),
      'import json, sys\nprint(json.dumps(sys.argv[1:]), flush=True)\nsys.exit(23)\n');
    const result = spawnSync(python, [...prefix, entry, 'argument with spaces'], {
      encoding: 'utf8', timeout: 15_000,
    });
    expect(result.status, result.stderr).toBe(23);
    expect(JSON.parse(result.stdout)).toEqual(['argument with spaces']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
