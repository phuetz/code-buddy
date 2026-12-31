import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeployService } from '../src/main/studio2/deploy-service.js';

const probe = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (file: string, args: string[], ...rest: unknown[]) => {
    probe(file, args);
    const done = rest.at(-1) as (error: null, result: { stdout: string; stderr: string }) => void;
    done(null, { stdout: '', stderr: '' });
  },
}));

describe('DeployService', () => {
  const roots: string[] = [];
  async function fixture(prefix: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    roots.push(dir);
    return dir;
  }

  afterEach(async () => {
    probe.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('refuses CLI discovery and deployment but allows local ZIP exports with imports', async () => {
    const root = await fixture('studio2-import-');
    await mkdir(path.join(root, 'dist'));
    await mkdir(path.join(root, 'imported-document'));
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
    const service = new DeployService();
    expect(await service.detectCli('surge')).toBeNull();
    expect(await service.deploy({ projectRoot: root, target: 'netlify' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/imported skills/) });
    expect(probe).not.toHaveBeenCalled();
    expect(await service.deploy({ projectRoot: root, target: 'zip' })).toMatchObject({ ok: true, data: { mode: 'zip' } });
  });

  it('checks again when an import arrives during discovery', async () => {
    const root = await fixture('studio2-late-import-');
    await mkdir(path.join(root, 'dist'));
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
    const service = new DeployService();
    vi.spyOn(service, 'detectCli').mockImplementation(async () => {
      await mkdir(path.join(root, 'imported-document'));
      return 'vercel';
    });
    expect(await service.deploy({ projectRoot: root, target: 'vercel' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/imported skills/) });
    expect(probe).not.toHaveBeenCalled();
  });

  it('falls back to a local zip when deploy CLIs are absent', async () => {
    const root = await fixture('studio2-deploy-');
    const buildDir = path.join(root, 'dist');
    await mkdir(buildDir, { recursive: true });
    await writeFile(path.join(buildDir, 'index.html'), '<h1>Hello</h1>');
    class NoCliDeployService extends DeployService { override detectCli(): Promise<string | null> { return Promise.resolve(null); } }
    const result = await new NoCliDeployService().deploy({ projectRoot: root, buildDir: 'dist', target: 'surge' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.mode).toBe('zip');
    expect(await readFile(result.data.outputPath!)).toBeInstanceOf(Buffer);
  });
});
