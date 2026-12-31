import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSandboxConfigForMode, setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { executeInWorkspaceSandbox } from '../../src/tools/bash/execution-policy.js';
import { requireLinuxSandbox } from '../helpers/sandbox-availability.js';
import { initializeGitFixture } from '../helpers/git-fixture.js';

describe('workspace with linked dependencies', () => {
  let root: string;
  let workspace: string;
  let dependencies: string;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-linked-deps-')));
    workspace = path.join(root, 'workspace');
    dependencies = path.join(root, 'shared', 'node_modules');
    fs.mkdirSync(workspace);
    initializeGitFixture(workspace);
    fs.mkdirSync(path.join(dependencies, 'sandbox-fixture'), { recursive: true });
    fs.writeFileSync(path.join(dependencies, 'sandbox-fixture', 'index.js'), 'module.exports = "LINKED_DEP_OK";\n');
    fs.writeFileSync(path.join(root, 'shared', 'private.txt'), 'OUTSIDE_WORKSPACE');
    fs.symlinkSync(dependencies, path.join(workspace, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  });

  afterEach(() => {
    setSandboxCapabilityProbe(null);
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('exposes only the dependency directory read-only in the workspace profile', async () => {
    const config = await createSandboxConfigForMode('workspace-write', workspace);
    expect(config.readOnlyPaths).toContain(fs.realpathSync(path.join(workspace, 'node_modules')));
    expect(config.readOnlyPaths).not.toContain(path.dirname(dependencies));
    expect(config.readWritePaths).not.toContain(dependencies);
  });

  it('does not expose an arbitrary directory named by a node_modules symlink', async () => {
    fs.unlinkSync(path.join(workspace, 'node_modules'));
    fs.symlinkSync(path.dirname(dependencies), path.join(workspace, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const config = await createSandboxConfigForMode('workspace-write', workspace);
    expect(config.readOnlyPaths).not.toContain(path.dirname(dependencies));
  });

  it.skipIf(process.platform !== 'linux').for(['native', 'docker'])(
    'loads a linked dependency inside the real %s sandbox while denying writes and sibling reads',
    async (backend, context) => {
      if (backend === 'native') {
        requireLinuxSandbox(context);
      } else {
        const image = 'node:22-slim';
        if (!await DockerSandbox.isAvailableCached() || !await DockerSandbox.hasLocalImageCached(image)) {
          context.skip(`Docker ou image locale ${image} indisponible`);
        }
        vi.stubEnv('CODEBUDDY_SANDBOX_IMAGE', image);
        setSandboxCapabilityProbe(() => ({
          landlock: false, bubblewrap: false, seatbelt: false, docker: true, recommended: 'docker',
        }));
      }
      const command = 'node -e "const fs = require(\'fs\'); console.log(require(\'sandbox-fixture\')); '
        + 'for (const [file, write] of [[\'node_modules/sandbox-fixture/index.js\', true], [\'../shared/private.txt\', false]]) {'
        + 'try { if (write) fs.writeFileSync(file, \'BAD\'); else fs.readFileSync(file); process.exit(9); } '
        + 'catch (error) { if (error.code !== \'EACCES\' && error.code !== \'ENOENT\' && error.code !== \'EROFS\' && error.code !== \'EPERM\') throw error; }}"';
      const result = await executeInWorkspaceSandbox(command, workspace, 30000);
      expect(result.available).toBe(true);
      expect(result.result, JSON.stringify(result)).toMatchObject({
        exitCode: 0,
        sandboxed: true,
        timedOut: false,
      });
      expect(result.result?.stdout.trim()).toBe('LINKED_DEP_OK');
      expect(fs.readFileSync(path.join(dependencies, 'sandbox-fixture', 'index.js'), 'utf8')).toContain('LINKED_DEP_OK');
    }, 60_000,
  );
});
