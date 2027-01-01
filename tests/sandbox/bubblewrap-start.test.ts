import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveExecutable } from '../../src/utils/command-exists.js';
import { OSSandbox, setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const bwrap = resolveExecutable('bwrap');
const linux = process.platform === 'linux' && process.arch === 'x64';
const roots: string[] = [];
afterEach(() => {
  setSandboxCapabilityProbe(null);
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) removeTestDir(root);
});

// These local commands exercise mounts and PID isolation only. No network I/O.
describe.skipIf(!linux).each(['bubblewrap', 'landlock'] as const)('launch evidence in %s', backend => {
  it.each(['child', 'mount', 'persistent', 'legacy', 'silent', 'malformed'])('counts real effects on %s failure', async (scenario, context) => {
    if (!bwrap) return context.skip('bwrap missing from PATH');
    const probe = spawnSync(bwrap, ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '/bin/true'], { timeout: 5000 });
    if (probe.status !== 0) context.skip(probe.error?.message ?? probe.stderr.toString());
    const help = spawnSync(bwrap, ['--help'], { encoding: 'utf8' }).stdout;
    if (scenario !== 'legacy' && (!help.includes('--block-fd') || !help.includes('--info-fd'))) {
      context.skip('Bubblewrap launch descriptors unavailable');
    }
    const root = makeTmpDir('bwrap-start-');
    roots.push(root);
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir);
    const attempts = path.join(root, 'attempts');
    fs.symlinkSync(path.resolve(bwrap), path.join(root, 'real-bwrap'));
    // Insert one genuinely missing bind before the real mount sequence.
    // The launcher alone sees the attempt counter outside the writable root.
    fs.writeFileSync(path.join(root, 'bwrap'), `#!/bin/sh
real="$(dirname "$0")/real-bwrap"
if [ "$1" = --help ]; then
  ${scenario === 'legacy' ? 'echo "usage: bwrap"; exit 0' : 'exec "$real" --help'}
fi
counter="$(dirname "$0")/attempts"
printf x >> "$counter"
case ${scenario} in
  mount) [ "$(cat "$counter")" != x ] || set -- --ro-bind "$counter.absent" /absent "$@" ;;
  persistent) set -- --ro-bind "$counter.absent" /absent "$@" ;;
  legacy) [ "$1" != --info-fd ] || exit 98 ;;
  malformed) if [ "$1" = --info-fd ]; then printf '{' >&4; shift 2; exec 4>&-; fi ;;
  silent) if [ "$1" = --info-fd ]; then shift 2; exec 4>&-; fi ;;
esac
exec "$real" "$@"
`, { mode: 0o755 });
    vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
    setSandboxCapabilityProbe(() => ({ landlock: true, bubblewrap: true, recommended: backend, seatbelt: false, docker: false }));
    const box = new OSSandbox({ backend, workDir, readWritePaths: [workDir], allowNetwork: true, timeout: 5000 });
    const result = await box.exec('/bin/sh', ['-c', `
      for fd in 3 4 5 9; do [ ! -e "/proc/self/fd/$fd" ] || exit 97; done
      printf x >> effects
      echo "bwrap: Can't stat /missing: No such file or directory" >&2
      exit 1
    `]);
    expect(result.backend).toBe(backend);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode, result.stderr).toBe(1);
    const effects = path.join(workDir, 'effects');
    if (scenario !== 'persistent') expect(fs.readFileSync(effects, 'utf8')).toBe('x');
    expect(fs.readFileSync(attempts, 'utf8')).toBe(scenario === 'persistent' ? 'xxx' : scenario === 'mount' ? 'xx' : 'x');
    if (scenario === 'persistent') {
      expect(result.stderr).toContain('attempts.absent');
      expect(fs.existsSync(effects)).toBe(false);
      expect(result.setupCompleted).toBe(false);
    } else {
      expect(result.stderr).toContain("Can't stat /missing");
      expect(result.setupCompleted).toBe(['legacy', 'silent', 'malformed'].includes(scenario) ? undefined : true);
    }
  });
});
