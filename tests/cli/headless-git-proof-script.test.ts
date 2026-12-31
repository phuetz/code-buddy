import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { hasBash, spawnBashScript } from '../setup/platform-fixtures.js';

// The script needs a native Bash (Git Bash on Windows).
it.skipIf(process.platform === 'win32' && !hasBash())('runs the pilot script with the offline provider and refuses to overwrite an existing proof', () => {
  const repo = resolve('.');
  mkdirSync(join(repo, '_qa'), { recursive: true });
  const root = mkdtempSync(join(repo, '_qa/git-script-'));
  const proof = join(root, 'preuve avec espace');
  const home = join(root, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home,
    CODEBUDDY_HOME: join(home, '.codebuddy'), NODE_ENV: 'production', CODEBUDDY_PROVIDER: 'grok',
    CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', LOG_LEVEL: 'error', NO_COLOR: '1',
    CODEBUDDY_SESSIONS_DIR: join(home, 'sessions'), CODEBUDDY_RUNS_DIR: join(home, 'runs'),
    PROOF_EXT: join(proof, 'ext'), PROOF_TRACE: join(root, 'provider.jsonl'),
    NODE_OPTIONS: `--import ${pathToFileURL(join(repo, 'tests/fixtures/headless-git-provider.mjs')).href}` };
  for (const key of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET|VITEST|CODEBUDDY_(AUTO_CONFIRM|NATIVE_SANDBOX|TRUST_PROJECT)|GROK_(SKIP_PERMISSIONS|BASE_URL)|YOLO_MODE|^GIT_(AUTHOR|COMMITTER)_/i.test(key)) delete env[key];
  }
  env.GROK_API_KEY = 'offline-fixture';
  env.GROK_BASE_URL = 'https://offline.invalid/v1';
  const script = join(repo, 'scripts/preuve-commit-sans-ecran.sh');
  const run = (...args: string[]) => spawnBashScript(script, args, {
    cwd: repo, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
  });
  try {
    const result = run(proof);
    if (result.status !== 0) {
      const traces = ['preuve-out.json', 'preuve-err.log'].flatMap(name => {
        const file = join(proof, name);
        return existsSync(file) ? [`${name}:\n${readFileSync(file, 'utf8')}`] : [];
      });
      throw new Error([result.error?.message, result.stdout, result.stderr, ...traces].filter(Boolean).join('\n'));
    }
    expect(result.stdout).toContain('PREUVE VALIDÉE');
    expect(result.stdout).toContain('test: preuve bac natif');
    const identity = execFileSync('git', ['log', '-1', '--format=%an|%ae|%cn|%ce'], {
      cwd: join(proof, 'liee'), env, encoding: 'utf8',
    });
    expect(identity.trim()).toBe('Code Buddy QA|qa@example.invalid|Code Buddy QA|qa@example.invalid');
    const original = readFileSync(join(proof, 'preuve-out.json'), 'utf8');
    expect(run(proof).status).toBe(1);
    expect(readFileSync(join(proof, 'preuve-out.json'), 'utf8')).toBe(original);
    expect(run().status).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 150_000);
