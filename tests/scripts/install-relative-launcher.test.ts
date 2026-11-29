import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { spawnBashScript } from '../setup/platform-fixtures.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const installerPath = path.join(repoRoot, 'install.sh');
const preinstallGatePath = path.join(repoRoot, 'check-node-version.cjs');
const scratchRoots: string[] = [];

function detectInstallerTarget(): { nodeOs: string; nodeArch: string } {
  const nodeOs = process.platform === 'darwin' ? 'darwin' : 'linux';
  const nodeArch =
    process.arch === 'arm64' ? 'arm64' : process.arch === 'arm' ? 'armv7l' : 'x64';
  return { nodeOs, nodeArch };
}

function writeFakeNodeBinary(binDir: string, version: string, scratchRoot: string, tag: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  const overridePath = path.join(scratchRoot, `node-version-${tag}-${version}.cjs`).replace(/\\/g, '/');
  fs.writeFileSync(
    overridePath,
    `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)}, configurable: true });\n` +
      `Object.defineProperty(process, 'version', { value: ${JSON.stringify(`v${version}`)}, configurable: true });\n`
  );
  const execPathPosix = process.execPath.replace(/\\/g, '/');
  const nodeScript = path.join(binDir, 'node');
  fs.writeFileSync(
    nodeScript,
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
  printf 'v%s\\n' '${version}'
  exit 0
fi
exec "${execPathPosix}" --require "${overridePath}" "$@"
`,
    { mode: 0o755 }
  );
}

function writeFakeNpmBinary(binDir: string, enforcePreinstallGate = true): void {
  fs.mkdirSync(binDir, { recursive: true });
  const gatePosix = preinstallGatePath.replace(/\\/g, '/');
  const npmScript = path.join(binDir, 'npm');
  fs.writeFileSync(
    npmScript,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '11.17.0'
  exit 0
fi
if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then
  printf '%s\\n' "$FAKE_NPM_PREFIX"
  exit 0
fi
if [ "$1" = "install" ]; then
  ${enforcePreinstallGate ? `node "${gatePosix}" || exit $?` : ':'}
  exit 0
fi
exit 1
`,
    { mode: 0o755 }
  );
}

function createFakeNodeDist(scratchRoot: string, version: string): string {
  const { nodeOs, nodeArch } = detectInstallerTarget();
  const distRoot = path.join(scratchRoot, 'node-dist');
  const versionDir = path.join(distRoot, `v${version}`);
  const folderName = `node-v${version}-${nodeOs}-${nodeArch}`;
  const stageRoot = path.join(scratchRoot, `stage-${version}`);
  const extractedBin = path.join(stageRoot, folderName, 'bin');

  fs.mkdirSync(versionDir, { recursive: true });
  writeFakeNodeBinary(extractedBin, version, scratchRoot, `dist-${version}`);
  writeFakeNpmBinary(extractedBin, true);

  const tarballName = `${folderName}.tar.gz`;
  const tarballPath = path.join(versionDir, tarballName);
  const tarResult = spawnSync('tar', ['-czf', tarballPath, '-C', stageRoot, folderName], {
    encoding: 'utf8',
  });
  expect(tarResult.status, tarResult.stderr).toBe(0);

  const digest = crypto.createHash('sha256').update(fs.readFileSync(tarballPath)).digest('hex');
  fs.writeFileSync(path.join(versionDir, 'SHASUMS256.txt'), `${digest}  ${tarballName}\n`);

  return `file://${distRoot.replace(/\\/g, '/')}`;
}

function prepareDummyInstalledPackage(scratchRoot: string): {
  home: string;
  prefix: string;
} {
  const home = path.join(scratchRoot, 'home');
  const prefix = path.join(scratchRoot, 'npm-prefix');
  const packageRoot = path.join(prefix, 'lib', 'node_modules', '@phuetz', 'code-buddy');
  const packageEntry = path.join(packageRoot, 'dist', 'index.js');
  const npmLauncher = path.join(prefix, 'bin', 'buddy');

  fs.mkdirSync(path.dirname(packageEntry), { recursive: true });
  fs.mkdirSync(path.dirname(npmLauncher), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(
    packageEntry,
    "#!/usr/bin/env node\nprocess.stdout.write('2.0.0-test\\n');\n",
    { mode: 0o755 }
  );
  fs.symlinkSync('../lib/node_modules/@phuetz/code-buddy/dist/index.js', npmLauncher);
  return { home, prefix };
}

afterEach(() => {
  for (const root of scratchRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// The installer is a Bash script; Windows requires a working Git Bash.
// install.sh refuses MINGW/MSYS by design (Windows users install via WSL2 or npm), so even with
// Git Bash present the installer cannot be exercised on a Windows runner.
describe.skipIf(process.platform === 'win32')('one-command installer launcher', () => {
  it('provisions Node 22 instead of accepting Node 20', () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'installer-node-floor-'));
    scratchRoots.push(root);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\necho v20.19.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho 10.0.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\necho "fake download: $*" >&2\nexit 1\n', { mode: 0o755 });
    const result = spawnBashScript(installerPath, [], {
      cwd: repoRoot, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, HOME: root, CODEBUDDY_HOME: path.join(root, '.codebuddy'),
        PATH: [bin, process.env.PATH ?? ''].join(path.delimiter) },
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('needs >= 22');
    expect(result.stdout + result.stderr).toContain('node-v22.23.4-');
  });

  it.each(['index.js', 'cli-boot.js'].flatMap(entry => [false, true].map(windowsNodePaths => ({ entry, windowsNodePaths }))))('creates a package-relative launcher for $entry (Windows Node paths=$windowsNodePaths)', ({ entry, windowsNodePaths }) => {
    const scratchRoot = fs.mkdtempSync(
      path.join(process.env.TMPDIR || os.tmpdir(), 'e17-installer-')
    );
    scratchRoots.push(scratchRoot);
    const fakeBin = path.join(scratchRoot, 'fake-bin');
    const home = path.join(scratchRoot, 'home');
    const prefix = path.join(scratchRoot, 'npm-prefix');
    const packageRoot = path.join(prefix, 'lib', 'node_modules', '@phuetz', 'code-buddy');
    const packageEntry = path.join(packageRoot, 'dist', entry);
    const npmLauncher = path.join(prefix, 'bin', 'buddy');

    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(path.dirname(packageEntry), { recursive: true });
    fs.mkdirSync(path.dirname(npmLauncher), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(
      packageEntry,
      "#!/usr/bin/env node\nprocess.stdout.write('2.0.0-test\\n');\n",
      { mode: 0o755 }
    );
    fs.symlinkSync(`../lib/node_modules/@phuetz/code-buddy/dist/${entry}`, npmLauncher);
    fs.writeFileSync(
      path.join(home, '.local', 'bin', 'buddy'),
      '#!/bin/sh\nCODEBUDDY_ROOT=/old/checkout\nexit 99\n',
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(home, '.profile'),
      'export PATH="$HOME/.local/bin:$PATH"\n'
    );

    const fakeNpm = path.join(fakeBin, 'npm');
    fs.writeFileSync(
      fakeNpm,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '11.17.0'
  exit 0
fi
if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then
  printf '%s\\n' "$FAKE_NPM_PREFIX"
  exit 0
fi
if [ "$1" = "install" ]; then
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );

    // Exercise the real installer with Node's Windows-style path outputs even
    // on Linux. Only its two path-printing subprocesses are affected.
    const pathProbe = path.join(scratchRoot, 'windows-node-paths.cjs');
    fs.writeFileSync(pathProbe, `
if (process._eval?.includes('fs.realpathSync')) {
  if (process._eval.includes('path.relative')) {
    const path = require('node:path');
    const relative = path.relative;
    path.relative = (...args) => relative(...args).replace(/\\//g, '\\\\');
  } else {
    const fs = require('node:fs');
    const realpath = fs.realpathSync;
    fs.realpathSync = (...args) => realpath(...args).replace(/\\//g, '\\\\');
  }
}
`);

    const runInstaller = () =>
      spawnBashScript(installerPath, [], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          ...(windowsNodePaths ? { NODE_OPTIONS: `--require "${pathProbe.replace(/\\/g, '/')}"` } : {}),
          HOME: home.replace(/\\/g, '/'),
          CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
          FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
          MSYS: 'winsymlinks:nativestrict',
          OLLAMA_HOST: 'http://127.0.0.1:1',
          PATH: [fakeBin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
        },
      });

    const result = runInstaller();

    expect(result.status, result.stderr).toBe(0);
    const managedBin = path.join(home, '.codebuddy', 'bin');
    const managedLauncher = path.join(managedBin, 'buddy');
    const packageLink = path.join(managedBin, '.code-buddy-package');
    expect(fs.existsSync(managedLauncher)).toBe(true);
    expect(fs.lstatSync(packageLink).isSymbolicLink()).toBe(true);
    expect(path.isAbsolute(fs.readlinkSync(packageLink))).toBe(false);

    const launcherSource = fs.readFileSync(managedLauncher, 'utf8');
    expect(launcherSource).toContain(`$BUDDY_BIN_DIR/.code-buddy-package/dist/${entry}`);
    expect(launcherSource).not.toContain(scratchRoot);
    expect(launcherSource).not.toContain('CODEBUDDY_ROOT');

    const version = spawnBashScript(managedLauncher, ['--version'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter) },
    });
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout).toBe('2.0.0-test\n');
    const profileEntry = `export PATH="${managedBin.replace(/\\/g, '/')}:$PATH"`;
    expect(fs.readFileSync(path.join(home, '.profile'), 'utf8')).toContain(profileEntry);

    const secondRun = runInstaller();
    expect(secondRun.status, secondRun.stderr).toBe(0);
    expect(fs.readFileSync(path.join(home, '.profile'), 'utf8').split(profileEntry)).toHaveLength(2);
  });

  it.each(['20.20.2', '22.0.0', '22.23.2', '22.23.3'])(
    'provisions a private Node >=22.23.4 when system Node %s is below the full 22.23.4 minimum',
    (systemNodeVersion) => {
      const scratchRoot = fs.mkdtempSync(
        path.join(process.env.TMPDIR || os.tmpdir(), `installer-sys-${systemNodeVersion}-`)
      );
      scratchRoots.push(scratchRoot);
      const fakeBin = path.join(scratchRoot, 'fake-bin');
      const { home, prefix } = prepareDummyInstalledPackage(scratchRoot);

      writeFakeNodeBinary(fakeBin, systemNodeVersion, scratchRoot, 'sys');
      writeFakeNpmBinary(fakeBin, true);
      const distUrl = createFakeNodeDist(scratchRoot, '22.23.4');

      const result = spawnBashScript(installerPath, [], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          HOME: home.replace(/\\/g, '/'),
          CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
          CODEBUDDY_NODE_DIST: distUrl,
          FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
          OLLAMA_HOST: 'http://127.0.0.1:1',
          PATH: [fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
        },
      });

      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(result.stderr).toContain('>= 22.23.4');
      expect(result.stdout).toContain('Node.js v22.23.4 installed');

      const privateNode = path.join(home, '.codebuddy', 'node', 'bin', 'node');
      expect(fs.existsSync(privateNode)).toBe(true);
      const versionCheck = spawnBashScript(privateNode, ['--version'], { encoding: 'utf8' });
      expect(versionCheck.status).toBe(0);
      expect(versionCheck.stdout.trim()).toBe('v22.23.4');
    }
  );

  it.each(['22.23.4', '22.24.0', '23.0.0', '24.14.1', '24.22.1'])(
    'accepts system Node %s at or above 22.23.4 without downloading a private copy',
    (systemNodeVersion) => {
      const scratchRoot = fs.mkdtempSync(
        path.join(process.env.TMPDIR || os.tmpdir(), `installer-ok-${systemNodeVersion}-`)
      );
      scratchRoots.push(scratchRoot);
      const fakeBin = path.join(scratchRoot, 'fake-bin');
      const { home, prefix } = prepareDummyInstalledPackage(scratchRoot);

      writeFakeNodeBinary(fakeBin, systemNodeVersion, scratchRoot, 'sys-ok');
      writeFakeNpmBinary(fakeBin, true);

      const result = spawnBashScript(installerPath, [], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          HOME: home.replace(/\\/g, '/'),
          CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
          CODEBUDDY_NODE_DIST: 'file:///nonexistent-node-dist-should-not-be-called',
          FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
          OLLAMA_HOST: 'http://127.0.0.1:1',
          PATH: [fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
        },
      });

      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(`Node.js v${systemNodeVersion} and npm 11.17.0 found`);
      expect(fs.existsSync(path.join(home, '.codebuddy', 'node', 'bin', 'node'))).toBe(false);
    }
  );

  it('replaces an outdated private copy in ~/.codebuddy/node (22.23.3) instead of reusing it, then reuses 22.23.4', () => {
    const scratchRoot = fs.mkdtempSync(
      path.join(process.env.TMPDIR || os.tmpdir(), 'installer-private-copy-')
    );
    scratchRoots.push(scratchRoot);
    const fakeBin = path.join(scratchRoot, 'fake-bin');
    const { home, prefix } = prepareDummyInstalledPackage(scratchRoot);
    const privateBin = path.join(home, '.codebuddy', 'node', 'bin');

    // System node is 22.23.2 AND existing private copy in ~/.codebuddy/node is 22.23.3 (both < 22.23.4)
    writeFakeNodeBinary(fakeBin, '22.23.2', scratchRoot, 'sys-old');
    writeFakeNpmBinary(fakeBin, true);
    writeFakeNodeBinary(privateBin, '22.23.3', scratchRoot, 'priv-old');
    writeFakeNpmBinary(privateBin, true);
    const distUrl = createFakeNodeDist(scratchRoot, '22.23.4');

    const firstRun = spawnBashScript(installerPath, [], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        HOME: home.replace(/\\/g, '/'),
        CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
        CODEBUDDY_NODE_DIST: distUrl,
        FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
        OLLAMA_HOST: 'http://127.0.0.1:1',
        PATH: [fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
      },
    });

    expect(firstRun.status, `stdout:\n${firstRun.stdout}\nstderr:\n${firstRun.stderr}`).toBe(0);
    expect(firstRun.stdout).not.toContain('Reusing existing');
    expect(firstRun.stdout).toContain('Node.js v22.23.4 installed');

    const privateNode = path.join(privateBin, 'node');
    const upgradedVersion = spawnBashScript(privateNode, ['--version'], { encoding: 'utf8' });
    expect(upgradedVersion.stdout.trim()).toBe('v22.23.4');

    // Second run with unreachable dist must reuse the upgraded 22.23.4 private copy without downloading
    const secondRun = spawnBashScript(installerPath, [], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        HOME: home.replace(/\\/g, '/'),
        CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
        CODEBUDDY_NODE_DIST: 'file:///nonexistent-node-dist-should-not-be-called',
        FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
        OLLAMA_HOST: 'http://127.0.0.1:1',
        PATH: [fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
      },
    });

    expect(secondRun.status, `stdout:\n${secondRun.stdout}\nstderr:\n${secondRun.stderr}`).toBe(0);
    expect(secondRun.stdout).toContain('v22.23.4');
  });

  it('honours CODEBUDDY_MIN_NODE_VERSION and CODEBUDDY_MIN_NODE_MAJOR configuration overrides', () => {
    const scratchRoot = fs.mkdtempSync(
      path.join(process.env.TMPDIR || os.tmpdir(), 'installer-config-override-')
    );
    scratchRoots.push(scratchRoot);
    const fakeBin = path.join(scratchRoot, 'fake-bin');
    const { home, prefix } = prepareDummyInstalledPackage(scratchRoot);

    writeFakeNodeBinary(fakeBin, '22.23.4', scratchRoot, 'sys-22-23-4');
    writeFakeNpmBinary(fakeBin, true);
    const distUrl = createFakeNodeDist(scratchRoot, '24.22.1');

    const byFullVersion = spawnBashScript(installerPath, [], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        HOME: home.replace(/\\/g, '/'),
        CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
        CODEBUDDY_MIN_NODE_VERSION: '24.22.1',
        CODEBUDDY_NODE_VERSION: '24.22.1',
        CODEBUDDY_NODE_DIST: distUrl,
        FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
        OLLAMA_HOST: 'http://127.0.0.1:1',
        PATH: [fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
      },
    });

    expect(byFullVersion.status, `stdout:\n${byFullVersion.stdout}\nstderr:\n${byFullVersion.stderr}`).toBe(0);
    expect(byFullVersion.stderr).toContain('>= 24.22.1');
    expect(byFullVersion.stdout).toContain('Node.js v24.22.1 installed');

    // Clean private node and test CODEBUDDY_MIN_NODE_MAJOR=24 override
    fs.rmSync(path.join(home, '.codebuddy', 'node'), { recursive: true, force: true });

    const byMajorOverride = spawnBashScript(installerPath, [], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        HOME: home.replace(/\\/g, '/'),
        CODEBUDDY_HOME: path.join(home, '.codebuddy').replace(/\\/g, '/'),
        CODEBUDDY_MIN_NODE_MAJOR: '24',
        CODEBUDDY_NODE_VERSION: '24.22.1',
        CODEBUDDY_NODE_DIST: distUrl,
        FAKE_NPM_PREFIX: prefix.replace(/\\/g, '/'),
        OLLAMA_HOST: 'http://127.0.0.1:1',
        PATH: [fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
      },
    });

    expect(byMajorOverride.status, `stdout:\n${byMajorOverride.stdout}\nstderr:\n${byMajorOverride.stderr}`).toBe(0);
    expect(byMajorOverride.stderr).toContain('>= 24.0.0');
    expect(byMajorOverride.stdout).toContain('Node.js v24.22.1 installed');
  });
});
