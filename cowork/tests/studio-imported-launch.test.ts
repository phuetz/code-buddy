import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitService } from '../src/main/studio2/git-service.js';
import { GithubService } from '../src/main/studio/github-service.js';
import { SiteExportService } from '../src/main/studio/site-export-service.js';

const { probe, launch } = vi.hoisted(() => ({ probe: vi.fn(), launch: vi.fn() }));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: probe,
  execFile(file: string, args: string[], ...rest: unknown[]) {
    launch(file, args);
    const done = rest.at(-1) as (error: Error | null, result?: { stdout: string; stderr: string }) => void;
    if (args.includes('log')) {
      const options = rest[0] as { env?: NodeJS.ProcessEnv };
      const locale = options.env?.LC_ALL ?? process.env.LC_ALL;
      return done(new Error(locale === 'C'
        ? "fatal: your current branch 'main' does not have any commits yet"
        : "fatal: votre branche actuelle 'main' ne contient encore aucun commit"));
    }
    done(null, { stdout: '', stderr: '' });
  },
}));

let root: string;
const refused = { ok: false, error: expect.stringMatching(/imported skills/) };
const install = () => mkdirSync(path.join(root, 'imported-document'));

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'studio-imported-'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
  probe.mockReturnValue('');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each(['init', 'status', 'commit', 'log'] as const)('refuses Studio 2 Git %s before the filter probe', async method => {
  install();
  const git = new GitService();
  const result = method === 'commit' ? await git.commit(root, 'message') : await git[method](root);
  expect(result).toMatchObject(refused);
  expect(probe).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it('uses the project Git safety options at each Studio 2 command', async () => {
  const git = new GitService();
  expect((await git.status(root)).ok).toBe(true);
  expect((await git.commit(root, 'message')).ok).toBe(true);
  expect(launch).toHaveBeenCalledTimes(5);
  for (const [, args] of launch.mock.calls) {
    expect(args).toEqual(expect.arrayContaining(['core.fsmonitor=false', expect.stringMatching(/^core\.hooksPath=/)]));
  }
  expect(probe).toHaveBeenCalledWith('git', expect.arrayContaining(['config']), expect.objectContaining({ cwd: root }));
});

it.each(['before', 'during'])('checks imports %s project environment resolution', async phase => {
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'fixture' } }));
  if (phase === 'before') install();
  const resolveProjectEnv = vi.fn(async () => { if (phase === 'during') install(); return {}; });
  const runBuild = vi.fn(async () => ({ code: 0, output: [] }));
  const service = new SiteExportService({ chooseDirectory: async () => null, resolveProjectEnv, runBuild });
  expect(await service.exportSite({ root })).toMatchObject(refused);
  expect(resolveProjectEnv).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
  expect(runBuild).not.toHaveBeenCalled();
});

it.each(['discovery', 'auth'])('reports a late GitHub denial during %s instead of manual success', async phase => {
  launch.mockImplementation((file: string, args: string[]) => {
    if (phase === 'auth' ? file === 'gh' && args[0] === 'auth' : ['which', 'where'].includes(file)) install();
  });
  const service = new GithubService();
  expect(await service.push({ root })).toMatchObject(refused);
  expect(launch).not.toHaveBeenCalledWith('gh', expect.arrayContaining(['create']));
});

it('returns empty history on an unborn branch with a French parent locale', async () => {
  vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
  expect(await new GitService().log(root)).toEqual({ ok: true, data: [] });
  expect(process.env.LC_ALL).toBe('fr_FR.UTF-8');
});

it('stops GitHub setup when an import arrives during Git filter discovery', async () => {
  probe.mockImplementationOnce(() => { install(); return ''; });
  expect(await new GithubService().push({ root })).toMatchObject(refused);
  expect(launch).not.toHaveBeenCalledWith('git', expect.arrayContaining(['add']));
});
