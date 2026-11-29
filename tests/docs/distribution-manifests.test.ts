import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
  it.each(['builder', 'development'])('can run preinstall before npm ci in the Docker %s stage', stage => {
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
        scripts: { preinstall: string };
      };
      const [interpreter, ...args] = manifest.scripts.preinstall.split(/\s+/);
      expect(interpreter).toBe('node');
      const result = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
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
    expect(docker).toContain(`ARG CODEBUDDY_VERSION=${version}`);
    expect(docker).toMatch(/COPY --from=builder[^\n]+\/app\/codebuddy-runtime\.json/);
    expect(docker).toMatch(/COPY --from=builder[^\n]+\/app\/docs\/catalog/);
    expect(read('.dockerignore')).toContain('!docs/catalog/inventory.json');
    expect(read('src/cli-boot.ts')).toContain("split('.')[0]) < 22");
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
  it('makes the Windows preview installer refuse Node below engines.node', () => {
    const script = read('scripts/qa/install-windows-preview.ps1');
    const floor = script.match(/\[version\]\$Version -lt \[version\]'([^']+)'/)?.[1];
    expect(parseVersion(floor)).toEqual(enginesMinimum());
  });
});
