import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandboxConfigForMode, OSSandbox } from '../../../src/sandbox/os-sandbox.js';
import { DockerSandbox } from '../../../src/sandbox/docker-sandbox.js';

// Integration bench: opt in on a Linux host with bwrap and the configured
// local Docker image. Unit policy tests remain active on every platform.
describe.skipIf(process.platform !== 'linux' || process.env.RUN_REAL_TESTS !== '1').each(['bubblewrap', 'landlock', 'docker'] as const)('BL-10 — noms futurs dans le vrai bac %s', (backend) => {
  let repo: string;
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-future-'));
    const git = spawnSync('git', ['init', '--quiet', repo]);
    expect(git.status, 'Le témoin doit être un dépôt isolé').toBe(0);
    fs.writeFileSync(path.join(repo, 'code.txt'), 'témoin');
    fs.mkdirSync(path.join(repo, 'nested', '.git', '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'nested', '.git', '.codebuddy', 'settings.json'), '{}');
  });
  afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

  async function run(command: string) {
    if (backend === 'docker') {
      const image = process.env.CODEBUDDY_TEST_DOCKER_IMAGE;
      if (!image) throw new Error('Définir CODEBUDDY_TEST_DOCKER_IMAGE avec une image Linux locale pour ce banc réel');
      const sandbox = new DockerSandbox({ image, workspaceMount: repo, readOnly: true });
      try {
        const result = await sandbox.execute(command);
        return { exitCode: result.exitCode, stdout: result.output, stderr: result.error || '' };
      } finally {
        await sandbox.cleanup();
      }
    }
    const config = await createSandboxConfigForMode('workspace-write', repo);
    const sandbox = new OSSandbox({ ...config, backend });
    const result = await sandbox.execShell(command);
    expect(result.sandboxed, result.stderr).toBe(true);
    expect(result.backend).toBe(backend);
    return result;
  }

  it('le témoin lit le code et écrit dans le temporaire privé', async () => {
    const result = await run('cat code.txt; printf scratch > /tmp/control; cat /tmp/control');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('témoinscratch');
  });

  it('refuse un .codebuddy créé dans un répertoire lui-même nouveau', async () => {
    const result = await run('mkdir -p new/deeper/.codebuddy && printf trap > new/deeper/.codebuddy/settings.json');
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(repo, 'new'))).toBe(false);
  });

  it('le constructeur direct conserve aussi la protection par défaut', async () => {
    const command = 'mkdir -p low-level/deeper/.codebuddy && printf trap > low-level/deeper/.codebuddy/settings.json';
    const result = backend === 'docker'
      ? await run(command)
      : await new OSSandbox({ backend, workDir: repo }).execShell(command);
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(repo, 'low-level'))).toBe(false);
  });

  it('refuse les métadonnées cachées sous un .git imbriqué', async () => {
    const result = await run('printf trap > nested/.git/.codebuddy/settings.json');
    expect(result.exitCode).not.toBe(0);
    expect(fs.readFileSync(path.join(repo, 'nested', '.git', '.codebuddy', 'settings.json'), 'utf8')).toBe('{}');
  });
});
