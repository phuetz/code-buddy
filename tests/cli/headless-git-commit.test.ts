import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

interface ProviderTurn {
  names: string[];
  messages: Array<{ role: string; content: string }>;
  response: { tool_calls?: Array<{ function: { name: string } }> };
}

it('commits through native git after two file writes and a refused shell commit, in a linked checkout with --add-dir', async () => {
  const repo = resolve('.');
  mkdirSync(join(repo, '_qa'), { recursive: true });
  const root = mkdtempSync(join(repo, '_qa/headless-git-'));
  const main = join(root, 'principal');
  const linked = join(root, 'liee');
  const ext = join(root, 'ext');
  const home = join(root, 'home');
  const trace = join(root, 'provider.jsonl');
  for (const dir of [main, ext, home]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_PROVIDER: 'grok', NODE_ENV: 'production',
    CODEBUDDY_HOME: join(home, '.codebuddy'),
    CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', LOG_LEVEL: 'error', NO_COLOR: '1',
    PROOF_EXT: ext, PROOF_TRACE: trace, CODEBUDDY_SESSIONS_DIR: join(home, 'sessions'), CODEBUDDY_RUNS_DIR: join(home, 'runs') };
  for (const key of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET|VITEST|CODEBUDDY_(AUTO_CONFIRM|NATIVE_SANDBOX|TRUST_PROJECT)|GROK_(SKIP_PERMISSIONS|BASE_URL)|YOLO_MODE|^GIT_(AUTHOR|COMMITTER)_/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    GIT_AUTHOR_NAME: 'Offline QA', GIT_AUTHOR_EMAIL: 'qa@example.invalid',
    GIT_COMMITTER_NAME: 'Offline QA', GIT_COMMITTER_EMAIL: 'qa@example.invalid',
  });
  const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, env, encoding: 'utf8' })).stdout.trim();
  try {
    await git(main, 'init', '-q');
    writeFileSync(join(main, 'LISEZMOI'), 'base\n');
    await git(main, 'add', '--', 'LISEZMOI');
    await git(main, 'commit', '-qm', 'test: base');
    await git(main, 'worktree', 'add', '-qb', 'preuve', linked);
    const cli = process.env.PROOF_CLI_ENTRY ?? join(repo, 'src/index.ts');
    const provider = join(repo, 'tests/fixtures/headless-git-provider.mjs');
    // Node on Windows rejects `--import D:\...` (protocol `d:`). A file URL is accepted on every host.
    const providerImport = pathToFileURL(provider).href;
    const result = await run(process.execPath, ['--import', 'tsx', '--import', providerImport, cli,
      '-d', linked, '--add-dir', ext, '-m', 'gpt-6-sol', '--api-key', 'offline-fixture', '--base-url', 'https://offline.invalid/v1',
      '--permission-mode', 'dontAsk', '--max-tool-rounds', '12', '--output-format', 'json',
      '-p', `Crée preuve.txt contenant ok, écris ok dans ${ext}/rapport.txt, puis committe uniquement preuve.txt avec le message test: preuve bac natif.`],
    { cwd: repo, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
      .catch((error: Error & { stdout?: string }) => {
        // In JSON mode the CLI writes the error envelope to stdout.
        throw new Error(`${error.message}\nCLI stdout:\n${error.stdout ?? ''}`, { cause: error });
      });
    const transcript = existsSync(trace) ? readFileSync(trace, 'utf8') : '';
    if (process.env.PROOF_ARTIFACTS) {
      mkdirSync(process.env.PROOF_ARTIFACTS, { recursive: true });
      writeFileSync(join(process.env.PROOF_ARTIFACTS, 'cli.log'), result.stdout + '\n' + result.stderr);
      writeFileSync(join(process.env.PROOF_ARTIFACTS, 'provider.jsonl'), transcript);
    }
    expect(readFileSync(join(linked, 'preuve.txt'), 'utf8')).toBe('ok\n');
    expect(readFileSync(join(ext, 'rapport.txt'), 'utf8')).toBe('ok\n');
    const turns = transcript.trim().split('\n').map(line => JSON.parse(line) as ProviderTurn);
    expect(turns[0]!.names, 'native git must be offered for the commit request').toContain('git');
    expect(await git(linked, 'log', '-1', '--format=%s')).toBe('test: preuve bac natif');
    expect(await git(linked, 'log', '-1', '--format=%an|%ae|%cn|%ce'))
      .toBe('Offline QA|qa@example.invalid|Offline QA|qa@example.invalid');
    expect(await git(linked, 'show', 'HEAD:preuve.txt')).toBe('ok');
    expect(await git(linked, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe('preuve.txt');
    expect(await git(main, 'log', '-1', '--format=%s')).toBe('test: base');
    const calls = turns.flatMap(t => t.response.tool_calls ?? []).map(c => c.function.name);
    expect(calls).toEqual(['create_file', 'create_file', 'bash', 'git', 'git']);
    const outputs = turns.at(-1)!.messages.filter(m => m.role === 'tool').map(m => m.content);
    expect(outputs[2]).toContain('native git tool');
    expect(outputs.at(-1)).toContain('test: preuve bac natif');
    expect(outputs.at(-1)).not.toMatch(/failed|refused|denied/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 150_000);
