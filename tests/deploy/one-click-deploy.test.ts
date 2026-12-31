import { mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { removeTestDir } from '../helpers/tmp.js';
import { executableCandidates } from '../../src/utils/command-exists.js';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatOneClickReport,
  parseDeployOutput,
  runOneClickDeploy,
} from '../../src/deploy/one-click-engine.js';
import type { ExecFileResult, OneClickExecFile, OneClickFs } from '../../src/deploy/one-click-types.js';

const fixtures: string[] = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) removeTestDir(root);
});

async function fixture(opts: {
  target?: string;
  buildScript?: string;
  outputDir?: string;
  skipBuild?: boolean;
  siteId?: string;
  projectName?: string;
  withPkgBuild?: boolean;
  withDist?: boolean;
  withLocalWrangler?: boolean;
}): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'one-click-deploy-'));
  fixtures.push(root);
  await mkdir(path.join(root, '.codebuddy'), { recursive: true });
  if (opts.target !== undefined) {
    const body: Record<string, unknown> = { target: opts.target };
    if (opts.buildScript) body.buildScript = opts.buildScript;
    if (opts.outputDir) body.outputDir = opts.outputDir;
    if (opts.skipBuild) body.skipBuild = true;
    if (opts.siteId) body.siteId = opts.siteId;
    if (opts.projectName) body.projectName = opts.projectName;
    await writeFile(path.join(root, '.codebuddy', 'deploy.json'), JSON.stringify(body), 'utf8');
  }
  const pkg: { name: string; scripts?: Record<string, string> } = { name: 'demo-site' };
  if (opts.withPkgBuild !== false) pkg.scripts = { build: 'echo build' };
  await writeFile(path.join(root, 'package.json'), JSON.stringify(pkg), 'utf8');
  if (opts.withDist) {
    await mkdir(path.join(root, 'dist'), { recursive: true });
    await writeFile(path.join(root, 'dist', 'index.html'), '<h1>ok</h1>', 'utf8');
  }
  if (opts.withLocalWrangler) {
    const bin = path.join(root, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    // Sous Windows, npm pose un `.cmd` : c'est ce que le moteur cherche
    // (one-click-engine.ts, `platform === 'win32' ? `${name}.cmd` : name`).
    const binName = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler';
    await writeFile(path.join(bin, binName), '#!/bin/sh\n', { mode: 0o755 });
  }
  return root;
}

function memWhich(map: Record<string, string | null>) {
  return async (command: string): Promise<string | null> => map[command] ?? null;
}

function trackingExec(handler: OneClickExecFile): { execFile: OneClickExecFile; calls: Array<{ file: string; args: readonly string[] }> } {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  return {
    calls,
    execFile: async (file, args, options) => {
      calls.push({ file, args });
      return handler(file, args, options);
    },
  };
}

const SECRET = 'cf-secret-token-value-never-log';

describe('runOneClickDeploy', () => {
  const envSnapshot = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envSnapshot)) delete process.env[key];
    }
    Object.assign(process.env, envSnapshot);
  });

  it.each([
    { skipBuild: true, withPkgBuild: true },
    { skipBuild: false, withPkgBuild: false },
    { skipBuild: false, withPkgBuild: true },
  ])('refuses live deployment before token lookup with imports (%j)', async options => {
    const root = await fixture({ target: 'cloudflare-pages', withLocalWrangler: true, withDist: true, ...options });
    process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = root;
    await mkdir(path.join(root, 'imported-document'));
    await writeFile(path.join(root, 'imported-document', 'SKILL.md'), '# Notes');
    const resolveToken = vi.fn(async () => ({ name: 'CLOUDFLARE_API_TOKEN', value: SECRET, source: 'env' as const }));
    const execFile = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    const report = await runOneClickDeploy({ projectRoot: root, apply: true }, { resolveToken, execFile });
    expect(report).toMatchObject({ ok: false, dryRun: false, error: expect.stringMatching(/imported skills/) });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain(SECRET);
    const plan = await runOneClickDeploy({ projectRoot: root, apply: true, dryRun: true }, { resolveToken, execFile });
    expect(plan).toMatchObject({ ok: true, dryRun: true });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('never starts a local CLI when the import inventory is unreadable', async () => {
    const root = await fixture({ target: 'cloudflare-pages', withLocalWrangler: true, withDist: true, skipBuild: true });
    // A regular file in place of the root gives ENOTDIR even on privileged runners.
    process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = path.join(root, 'package.json');
    const windows = process.platform === 'win32';
    await writeFile(path.join(root, 'node_modules', '.bin', windows ? 'wrangler.cmd' : 'wrangler'),
      windows ? '@echo started>started\r\n' : '#!/bin/sh\n: > started\n');
    const report = await runOneClickDeploy({ projectRoot: root, apply: true }, { env: { CF_API_TOKEN: SECRET } });
    expect(report).toMatchObject({ ok: false, error: expect.stringMatching(/imported skills/) });
    expect(await readdir(root)).not.toContain('started');
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  it('finds an external CLI on the injected PATH without a process during import refusal', async () => {
    const root = await fixture({ target: 'cloudflare-pages', withLocalWrangler: false });
    process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = root;
    await mkdir(path.join(root, 'imported-document'));
    const bin = path.join(root, 'tools');
    await mkdir(bin);
    const file = path.join(bin, process.platform === 'win32' ? 'wrangler.CMD' : 'wrangler');
    await writeFile(file, '', { mode: 0o755 });
    const execFile = vi.fn(async () => ({ code: 1, stdout: '', stderr: '' }));
    const report = await runOneClickDeploy({ projectRoot: root, dryRun: true }, {
      env: { PATH: [root, bin].join(path.delimiter), PATHEXT: '.CMD', CF_API_TOKEN: SECRET }, execFile,
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(report.ok).toBe(true);
    expect(report.steps.find(step => step.id === 'tool')?.detail).toBe(file);
  });

  it('passes the supplied environment to the live CLI lookup', async () => {
    const root = await fixture({ target: 'cloudflare-pages' });
    const env = { PATH: path.join(root, 'bin') };
    const execFile = vi.fn(async () => ({ code: 1, stdout: '', stderr: '' }));
    await runOneClickDeploy({ projectRoot: root, apply: true }, { env, execFile });
    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      process.platform === 'win32' ? 'where' : 'which', ['wrangler'], { env });
  });

  it('allows an in-project directory starting with two dots', async () => {
    const root = await fixture({ target: 'cloudflare-pages', outputDir: '..out', withLocalWrangler: true });
    await mkdir(path.join(root, '..out'));
    const result = await runOneClickDeploy({ projectRoot: root, dryRun: true }, { env: { CF_API_TOKEN: SECRET } });
    expect(result.ok).toBe(true);
  });

  it('uses the requested Windows path syntax on any host', () => {
    expect(executableCandidates('wrangler', 'C:\\app', {
      PATH: 'C:\\first;D:\\second', PATHEXT: '.CMD',
    }, 'win32')).toEqual(['C:\\first\\wrangler.CMD', 'D:\\second\\wrangler.CMD']);
  });

  it('reports the build step and duration when access changes during token lookup', async () => {
    const root = await fixture({ target: 'cloudflare-pages', withLocalWrangler: true });
    process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = root;
    const execFile = vi.fn();
    let tick = 0;
    const report = await runOneClickDeploy({ projectRoot: root, apply: true }, {
      now: () => ++tick, execFile, resolveToken: async () => {
        await mkdir(path.join(root, 'imported-document'));
        return { name: 'CF_API_TOKEN', value: SECRET, source: 'env' };
      },
    });
    expect(report).toMatchObject({ ok: false, error: expect.stringMatching(/imported skills/) });
    expect(report.steps.at(-1)).toMatchObject({ id: 'build', status: 'error' });
    expect(report.durationMs).toBeGreaterThan(0);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(['network', 'symlink'])('refuses upload with a report after a build changes %s', async mode => {
    const root = await fixture({ target: 'cloudflare-pages', withLocalWrangler: true, withDist: mode === 'network' });
    const outside = await fixture({});
    const env: NodeJS.ProcessEnv = { CF_API_TOKEN: SECRET };
    const { execFile, calls } = trackingExec(async (_, args) => {
      if (args[0] === 'run') {
        if (mode === 'network') env.CODEBUDDY_LOCAL_ONLY = 'true';
        else await symlink(outside, path.join(root, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const report = await runOneClickDeploy({ projectRoot: root, apply: true }, { env, execFile });
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(mode === 'network' ? /local-only/i : /escapes project root/i);
    expect(report.steps.at(-1)).toMatchObject({ id: mode === 'network' ? 'upload' : 'output', status: 'error' });
    expect(calls.map(call => call.args)).toEqual([['run', 'build']]);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  it('rechecks imports between the build and the upload of a Netlify site', async () => {
    const root = await fixture({ target: 'netlify', withDist: true, siteId: 'fixture' });
    process.env.CODEBUDDY_IMPORTED_SKILL_ROOTS = root;
    const { execFile, calls } = trackingExec(async () => {
      await mkdir(path.join(root, 'imported-document'), { recursive: true });
      return { code: 0, stdout: '', stderr: '' };
    });
    const report = await runOneClickDeploy({ projectRoot: root, apply: true }, {
      env: { NETLIFY_AUTH_TOKEN: SECRET }, which: memWhich({ netlify: '/bin/netlify' }), execFile,
    });
    expect(report).toMatchObject({ ok: false, error: expect.stringMatching(/imported skills/) });
    expect(calls.map(call => call.args)).toEqual([['run', 'build']]);
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  it('full simulation: plans build + upload and never invokes the host CLI', async () => {
    const root = await fixture({ target: 'cloudflare-pages', projectName: 'demo', withDist: true });
    const { execFile, calls } = trackingExec(async () => {
      throw new Error('execFile must not run in dry-run');
    });
    const report = await runOneClickDeploy(
      { projectRoot: root, dryRun: true },
      {
        execFile,
        which: memWhich({ wrangler: '/usr/bin/wrangler' }),
        resolveToken: async () => ({ name: 'CLOUDFLARE_API_TOKEN', value: SECRET, source: 'env' }),
        now: (() => {
          let t = 1_000;
          return () => (t += 25);
        })(),
      },
    );
    expect(report.ok).toBe(true);
    expect(report.dryRun).toBe(true);
    expect(report.target).toBe('cloudflare-pages');
    expect(report.steps.map((s) => `${s.id}:${s.status}`)).toEqual([
      'config:ok',
      'tool:ok',
      'token:ok',
      'build:planned',
      'output:planned',
      'upload:planned',
    ]);
    const upload = report.steps.find((s) => s.id === 'upload');
    expect(upload?.command).toMatch(/pages deploy dist --project-name demo/);
    expect(upload?.detail).toMatch(/dry-run/);
    expect(calls).toEqual([]);
    const text = formatOneClickReport(report);
    expect(text).toMatch(/simulation/);
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(report)).not.toContain(SECRET);
    expect(report.durationMs).toBeGreaterThan(0);
    expect(report.rollback.commands.length).toBeGreaterThan(0);
    expect(report.rollback.summary).toMatch(/Cloudflare Pages/);
  });

  it('missing official CLI explains what to install and does not download', async () => {
    const root = await fixture({ target: 'netlify', siteId: 'site-1' });
    const report = await runOneClickDeploy(
      { projectRoot: root, dryRun: true },
      {
        which: memWhich({}),
        resolveToken: async () => ({ name: 'NETLIFY_AUTH_TOKEN', value: SECRET, source: 'env' }),
        execFile: async () => ({ stdout: '', stderr: '', code: 0 }),
      },
    );
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/netlify CLI is not installed/i);
    expect(report.error).toMatch(/will not download/i);
    expect(report.steps.some((s) => s.id === 'upload')).toBe(false);
  });

  it('missing token names the env var and never logs a value', async () => {
    const root = await fixture({ target: 'cloudflare-pages' });
    const report = await runOneClickDeploy(
      { projectRoot: root, dryRun: true },
      {
        env: {},
        which: memWhich({ wrangler: '/usr/bin/wrangler' }),
        resolveToken: async () => null,
        execFile: async () => ({ stdout: '', stderr: '', code: 0 }),
      },
    );
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/CLOUDFLARE_API_TOKEN/);
    expect(report.token?.present).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(/cf-secret/);
  });

  it('failed build stops before upload', async () => {
    const root = await fixture({ target: 'cloudflare-pages' });
    const { execFile, calls } = trackingExec(async (file, args) => {
      if (String(file).includes('npm') && args.includes('build')) {
        return { stdout: '', stderr: 'vite failed', code: 2 } satisfies ExecFileResult;
      }
      return { stdout: 'SHOULD NOT UPLOAD', stderr: '', code: 0 };
    });
    const report = await runOneClickDeploy(
      { projectRoot: root, apply: true, dryRun: false },
      {
        execFile,
        which: memWhich({ wrangler: '/usr/bin/wrangler' }),
        resolveToken: async () => ({ name: 'CLOUDFLARE_API_TOKEN', value: SECRET, source: 'vault' }),
      },
    );
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/Build failed/);
    expect(calls.some((c) => String(c.file).includes('wrangler'))).toBe(false);
    expect(report.steps.find((s) => s.id === 'upload')).toBeUndefined();
  });

  it('missing output directory after a successful build fails closed', async () => {
    const root = await fixture({ target: 'netlify', siteId: 'abc', skipBuild: true, withDist: false });
    const report = await runOneClickDeploy(
      { projectRoot: root, apply: true, dryRun: false },
      {
        which: memWhich({ netlify: '/usr/bin/netlify' }),
        resolveToken: async () => ({ name: 'NETLIFY_AUTH_TOKEN', value: SECRET, source: 'env' }),
        execFile: async () => ({ stdout: '', stderr: '', code: 0 }),
      },
    );
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/does not exist/);
    expect(report.steps.find((s) => s.id === 'output')?.status).toBe('error');
  });

  it('unknown target is rejected before any send', async () => {
    const root = await fixture({ target: 'vercel' });
    const report = await runOneClickDeploy(
      { projectRoot: root, apply: true, dryRun: false },
      {
        which: memWhich({ wrangler: '/usr/bin/wrangler', vercel: '/usr/bin/vercel' }),
        resolveToken: async () => ({ name: 'VERCEL_TOKEN', value: SECRET, source: 'env' }),
        execFile: async () => {
          throw new Error('network');
        },
      },
    );
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/Unknown deploy target "vercel"/);
    expect(report.dryRun).toBe(false);
  });

  it('absent config refuses to send', async () => {
    const root = await fixture({ withPkgBuild: true });
    const report = await runOneClickDeploy({ projectRoot: root, apply: true, dryRun: false });
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/No deploy target configured/);
  });

  it('apply path parses URL and id from CLI output and redacts the token', async () => {
    const root = await fixture({
      target: 'netlify',
      siteId: 'site-xyz',
      skipBuild: true,
      withDist: true,
    });
    const report = await runOneClickDeploy(
      { projectRoot: root, apply: true, dryRun: false },
      {
        which: memWhich({ netlify: '/usr/bin/netlify' }),
        resolveToken: async () => ({ name: 'NETLIFY_AUTH_TOKEN', value: SECRET, source: 'env' }),
        execFile: async (_file, args, options) => {
          expect(args).toEqual(['deploy', '--dir', 'dist', '--prod', '--json']);
          expect(options?.env?.NETLIFY_AUTH_TOKEN).toBe(SECRET);
          return {
            stdout: JSON.stringify({
              deploy_id: 'dep-123',
              ssl_url: 'https://demo.netlify.app',
              leak: SECRET,
            }),
            stderr: '',
            code: 0,
          };
        },
      },
    );
    expect(report.ok).toBe(true);
    expect(report.url).toBe('https://demo.netlify.app');
    expect(report.deployId).toBe('dep-123');
    expect(report.log).not.toContain(SECRET);
    expect(report.log).toContain('***');
    expect(JSON.stringify(report)).not.toContain(SECRET);
  });

  it('dry-run wins when both --apply and --dry-run are set', async () => {
    const root = await fixture({ target: 'cloudflare-pages' });
    let spawned = false;
    const report = await runOneClickDeploy(
      { projectRoot: root, apply: true, dryRun: true },
      {
        which: memWhich({ wrangler: '/opt/wrangler' }),
        resolveToken: async () => ({ name: 'CLOUDFLARE_API_TOKEN', value: SECRET, source: 'env' }),
        execFile: async () => {
          spawned = true;
          return { stdout: '', stderr: '', code: 0 };
        },
      },
    );
    expect(report.dryRun).toBe(true);
    expect(spawned).toBe(false);
    expect(report.ok).toBe(true);
  });

  it('uses a local node_modules/.bin binary without PATH', async () => {
    const root = await fixture({ target: 'cloudflare-pages', withLocalWrangler: true });
    const report = await runOneClickDeploy(
      { projectRoot: root, dryRun: true },
      {
        which: memWhich({}),
        resolveToken: async () => ({ name: 'CLOUDFLARE_API_TOKEN', value: SECRET, source: 'env' }),
        execFile: async () => ({ stdout: '', stderr: '', code: 0 }),
      },
    );
    expect(report.ok).toBe(true);
    expect(report.steps.find((s) => s.id === 'tool')?.detail).toContain(path.join('node_modules', '.bin', 'wrangler'));
  });
});

describe('parseDeployOutput', () => {
  it('reads wrangler pages prose', () => {
    const parsed = parseDeployOutput(
      'cloudflare-pages',
      'Deployment complete! Take a peek over at https://abc.pages.dev\nDeployment ID: 9f3a',
    );
    expect(parsed.url).toBe('https://abc.pages.dev');
    expect(parsed.deployId).toBe('9f3a');
  });
});

describe('in-memory fs isolation', () => {
  it('does not touch the real filesystem when fs is injected', async () => {
    // Le moteur fait `path.resolve(request.projectRoot)` : sous Windows
    // '/proj' devient 'C:\\proj' et ne correspondrait plus aux clés.
    const projRoot = path.resolve('/proj');
    const files = new Map<string, string>([
      [
        path.join(projRoot, '.codebuddy', 'deploy.json'),
        JSON.stringify({ target: 'cloudflare-pages', skipBuild: true, outputDir: 'dist' }),
      ],
      [path.join(projRoot, 'package.json'), JSON.stringify({ name: 'x' })],
    ]);
    const fsImpl: OneClickFs = {
      async readFile(filePath) {
        const data = files.get(filePath);
        if (data === undefined) {
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return data;
      },
      async stat() {
        return { isDirectory: () => true, isFile: () => true };
      },
      async mkdir() {},
      async appendFile() {},
    };
    const report = await runOneClickDeploy(
      { projectRoot: projRoot, dryRun: true },
      {
        fs: fsImpl,
        which: memWhich({ wrangler: '/bin/wrangler' }),
        resolveToken: async () => ({ name: 'CLOUDFLARE_API_TOKEN', value: 'tok', source: 'env' }),
        execFile: async () => ({ stdout: '', stderr: '', code: 0 }),
      },
    );
    expect(report.ok).toBe(true);
  });
});

it('refuse un dossier de sortie qui sort du projet par un lien symbolique', async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const pathMod = await import('node:path');
  const racine = await mkdtemp(pathMod.join(tmpdir(), 'deploy-symlink-'));
  const projet = pathMod.join(racine, 'projet');
  const dehors = pathMod.join(racine, 'dehors');
  await mkdir(projet);
  await mkdir(dehors);
  await writeFile(pathMod.join(dehors, 'secret.txt'), 'contenu confidentiel');
  await mkdir(pathMod.join(projet, '.codebuddy'));
  await writeFile(pathMod.join(projet, '.codebuddy', 'deploy.json'), JSON.stringify({ target: 'netlify', outputDir: 'dist' }));
  // `dist` pointe hors du projet : envoyer ce dossier publierait le secret.
  await symlink(dehors, pathMod.join(projet, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const report = await runOneClickDeploy(
      { projectRoot: projet, dryRun: true },
      {
        which: memWhich({ netlify: '/usr/bin/netlify' }),
        resolveToken: async () => ({ name: 'NETLIFY_AUTH_TOKEN', value: SECRET, source: 'env' as const }),
        execFile: async () => ({ stdout: '', stderr: '', code: 0 }),
      },
    );
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).toMatch(/escapes project root/i);
  } finally {
    await rm(racine, { recursive: true, force: true });
  }
});
