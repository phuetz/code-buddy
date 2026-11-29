#!/usr/bin/env node
/** Same HEAD archive policy as CI. Linux bootstraps the pinned binary;
 * other platforms require gitleaks 8.30.1 on PATH and fail if it is unavailable.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
if (process.platform === 'linux' && process.arch === 'x64') {
  const result = spawnSync('bash', ['scripts/ci/gitleaks.sh'], { cwd: root, stdio: 'inherit' });
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exitCode = result.error ? 1 : result.status ?? 1;
} else {
  const version = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0 || version.stdout.trim() !== '8.30.1') {
    process.stderr.write('Install gitleaks 8.30.1 on PATH before running validate on this platform.\n');
    process.exitCode = 1;
  } else {
    const scratch = mkdtempSync(path.join(tmpdir(), 'codebuddy-secrets-'));
    try {
      const { x } = await import('tar');
      const archive = path.join(scratch, 'head.tar');
      const source = path.join(scratch, 'source');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(source);
      if (lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })) {
        execFileSync('git', ['archive', '--format=tar', '--output', archive, 'HEAD'], { cwd: root });
        await x({ file: archive, cwd: source, sync: true });
      } else {
        const relative = path.relative(root, scratch);
        if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
          throw new Error('TMPDIR must be outside the exported tree.');
        }
        cpSync(root, source, { recursive: true, dereference: false, verbatimSymlinks: true });
      }
      const result = spawnSync('gitleaks', ['detect', '--no-git', '--source', '.',
        '--gitleaks-ignore-path', '.gitleaksignore', '--redact', '--no-banner', '--exit-code', '1'],
      { cwd: source, stdio: 'inherit' });
      if (result.error) process.stderr.write(`${result.error.message}\n`);
      process.exitCode = result.error ? 1 : result.status ?? 1;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
