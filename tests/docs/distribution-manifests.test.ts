import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

function parseVersion(raw: string | undefined): [number, number, number] {
  const match = raw?.match(/^(\d+)\.(\d+)\.(\d+)$/);
  expect(match, `not a X.Y.Z version: ${raw}`).not.toBeNull();
  return [Number(match![1]), Number(match![2]), Number(match![3])];
}

function isAtLeast(have: [number, number, number], min: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (have[i]! !== min[i]!) return have[i]! > min[i]!;
  }
  return true;
}

const enginesMinimum = () =>
  parseVersion((JSON.parse(read('package.json')).engines.node as string).replace(/^>=/, ''));

describe('distribution manifests', () => {
  it.each(['builder', 'development'])('can run both install hooks with the Docker %s stage inputs', stage => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const docker = read('Dockerfile');
    const section = docker.split(new RegExp(`^FROM .* AS ${stage}\\s*$`, 'm'))[1]?.split(/^FROM /m)[0];
    expect(section).toBeDefined();
    const beforeInstall = section!.split('RUN npm ci')[0]!;
    const workspace = mkdtempSync(join(tmpdir(), 'docker-preinstall-'));
    try {
      for (const match of beforeInstall.matchAll(/^COPY (.+) \.\/$/gm)) {
        for (const source of match[1]!.split(/\s+/)) {
          const files = source === 'package*.json'
            ? readdirSync(root).filter(name => /^package.*\.json$/.test(name))
            : [source];
          for (const file of files) copyFileSync(join(root, file), join(workspace, basename(file)));
        }
      }
      const manifest = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')) as {
        scripts: { preinstall: string; postinstall: string };
      };
      for (const hook of [manifest.scripts.preinstall, manifest.scripts.postinstall]) {
        const [interpreter, ...args] = hook.split(/\s+/);
        expect(interpreter).toBe('node');
        const result = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('pins Homebrew to a published archive with a real checksum and supported Node', () => {
    const formula = read('homebrew/code-buddy.rb');
    expect(formula).toMatch(/code-buddy-2\.2\.0\.tgz/);
    expect(formula).toMatch(/sha256 "[a-f0-9]{64}"/);
    expect(formula).toContain('depends_on "node@22"');
    expect(formula).toContain('#{bin}/buddy --version');
    expect(formula).toContain('version.to_s');
  });

  it('ships the runtime manifest and catalogue on Node 22 in Docker', () => {
    const docker = read('Dockerfile');
    const version = JSON.parse(read('package.json')).version;
    expect(docker).not.toMatch(/FROM node:20/);
    const escapedVersion = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(docker).toMatch(new RegExp(`^ARG CODEBUDDY_VERSION=${escapedVersion}\\s*$`, 'm'));
    expect(docker).toMatch(/COPY --from=builder[^\n]+\/app\/codebuddy-runtime\.json/);
    expect(docker).toMatch(/COPY --from=builder[^\n]+\/app\/docs\/catalog/);
    expect(read('.dockerignore')).toContain('!docs/catalog/inventory.json');
    expect(read('src/cli-boot.ts')).toContain("split('.')[0]) < 22");
  });

  it('keeps every Dockerfile runtime notice and static copy input admitted by .dockerignore', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const docker = read('Dockerfile');
    const dockerignore = read('.dockerignore');

    const dockerPatternToRegExp = (pattern: string): RegExp => {
      let regex = '^';
      let i = 0;
      while (i < pattern.length) {
        if (pattern.startsWith('**/', i)) {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        if (pattern.startsWith('/**', i) && i + 3 === pattern.length) {
          regex += '(?:/.*)?';
          i += 3;
          continue;
        }
        if (pattern.startsWith('**', i)) {
          regex += '.*';
          i += 2;
          continue;
        }
        const ch = pattern[i]!;
        if (ch === '*') {
          regex += '[^/]*';
        } else if (ch === '?') {
          regex += '[^/]';
        } else {
          regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
        i += 1;
      }
      regex += '$';
      return new RegExp(regex);
    };

    const isDockerIgnored = (relPath: string): boolean => {
      const normalized = relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '');
      const parts = normalized.split('/');
      const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
      let excluded = false;
      for (const rawLine of dockerignore.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        if (rawLine.startsWith('#')) continue;
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const isException = trimmed.startsWith('!');
        const rawPattern = (isException ? trimmed.slice(1) : trimmed)
          .trim()
          .replace(/\\/g, '/')
          .replace(/^(?:\.\/|\/)+/, '')
          .replace(/\/+$/, '');
        if (!rawPattern) continue;
        const regex = dockerPatternToRegExp(rawPattern);
        if (prefixes.some(prefix => regex.test(prefix))) {
          excluded = !isException;
        }
      }
      return excluded;
    };

    const productionSection = docker.split(/^FROM .* AS production\s*$/m)[1]?.split(/^FROM /m)[0];
    expect(productionSection).toBeDefined();
    expect(productionSection).toMatch(/COPY --from=builder[^\n]+\/app\/LICENSE\s+\.\/$/m);
    expect(productionSection).toMatch(/COPY --from=builder[^\n]+\/app\/NOTICE\s+\.\/$/m);
    expect(productionSection).toMatch(/COPY --from=builder[^\n]+\/app\/THIRD_PARTY_NOTICES\.md\s+\.\/$/m);

    const builderGenerated = new Set(['dist', 'node_modules', 'codebuddy-runtime.json']);
    const dirProbes: Record<string, string> = {
      packages: 'packages/companion-core/package.json',
      'docs/catalog': 'docs/catalog/inventory.json',
    };

    for (const match of productionSection!.matchAll(/^COPY --from=builder\b[^\n]*?\s+\/app\/(\S+)\s+\S+\s*$/gm)) {
      const source = match[1]!.replace(/\/+$/, '');
      if (builderGenerated.has(source)) continue;
      const diskPath = join(root, source);
      expect(existsSync(diskPath), `missing Dockerfile COPY source on disk: ${source}`).toBe(true);
      const probe = statSync(diskPath).isDirectory() ? (dirProbes[source] ?? source) : source;
      expect(existsSync(join(root, probe)), `missing directory probe on disk: ${probe}`).toBe(true);
      expect(isDockerIgnored(probe), `.dockerignore excludes Dockerfile COPY source: ${probe}`).toBe(false);
    }

    for (const buildInput of [
      'package.json',
      'package-lock.json',
      'check-node-version.cjs',
      'fix-pty-helper.cjs',
      'tsconfig.json',
      'README.md',
      'LICENSE',
      'NOTICE',
      'THIRD_PARTY_NOTICES.md',
      'docs/catalog/inventory.json',
      'src/skills/bundled/git-commit.skill.md',
      'assets/design-systems/catalog.json',
      'assets/design-systems/NOTICE.md',
      '.claude/skills/code-buddy/SKILL.md',
      'src/sandbox/protected-create-broker.py',
      'src/server/mobile/assets/app.js',
      'src/server/mobile/lisa-3d/LICENSES.txt',
    ]) {
      expect(existsSync(join(root, buildInput)), `missing build input: ${buildInput}`).toBe(true);
      expect(isDockerIgnored(buildInput), `.dockerignore excludes build input: ${buildInput}`).toBe(false);
    }

    for (const excludedPath of [
      'CHANGELOG.md',
      'docs/environment-variables.md',
      'docs/catalog/README.md',
      'tests/docs/distribution-manifests.test.ts',
      '.git/HEAD',
      'node_modules/vitest/package.json',
      'dist/index.js',
      'cowork/package.json',
    ]) {
      expect(isDockerIgnored(excludedPath), `.dockerignore should still exclude: ${excludedPath}`).toBe(true);
    }
  });

  // The snap's npm plugin downloads this exact Node and runs the package's
  // preinstall gate with it: below engines.node the snap cannot build.
  it('bundles a Node in the snap that satisfies engines.node', () => {
    const bundled = read('packaging/snap/snapcraft.yaml').match(/^\s*npm-node-version:\s*"([^"]+)"/m)?.[1];
    expect(isAtLeast(parseVersion(bundled), enginesMinimum()), `snap bundles Node ${bundled}`).toBe(true);
  });

  // The Windows installer ships this Node next to the current dist/ and installs
  // with --ignore-scripts, so the preinstall gate never sees it.
  it('bundles a Node in the Windows installer that satisfies engines.node', () => {
    const bundled = read('packaging/windows/build-installer.ps1').match(/\[string\]\$NodeVersion = "([^"]+)"/)?.[1];
    expect(isAtLeast(parseVersion(bundled), enginesMinimum()), `installer bundles Node ${bundled}`).toBe(true);
  });

  // pwsh is not available on the Linux runners: check the script's own floor
  // statically against engines.node instead of executing it.
  // The published tree leaves out scripts/qa.
  it.skipIf(!existsSync(new URL('../../scripts/qa/', import.meta.url)))('makes the Windows preview installer refuse Node below engines.node', () => {
    const script = read('scripts/qa/install-windows-preview.ps1');
    const floor = script.match(/\[version\]\$Version -lt \[version\]'([^']+)'/)?.[1];
    expect(parseVersion(floor)).toEqual(enginesMinimum());
  });
});
