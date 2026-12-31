/**
 * A key found on the machine goes to its own service and nowhere else. The real
 * CLI runs against a local server, with made-up keys; a preload records every
 * request of the process and blocks the ones that would leave this machine.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NETWORK_RECORDER } from '../helpers/network-recorder.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const repository = path.resolve('.');
const MADE_UP = 'cle-inventee-pour-l-essai';
const HOSTED = 'https://exemple.invalid/v1';
let home: string;
let project: string;
let server: http.Server;
let received: Array<{ url: string; authorization: string }>;

beforeEach(async () => {
  home = fs.realpathSync(makeTmpDir('destination-cle-'));
  project = path.join(home, 'projet');
  fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(home, 'recorder.mjs'), NETWORK_RECORDER);
  received = [];
  server = http.createServer(async (req, res) => {
    req.resume();
    const url = req.url ?? '';
    if (!url.endsWith('/chat/completions')) {
      if (req.headers.authorization) received.push({ url, authorization: req.headers.authorization });
      res.writeHead(404, { 'content-type': 'application/json' });
      return void res.end('{}');
    }
    received.push({ url, authorization: req.headers.authorization ?? '' });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'x', model: 'modele-essai', choices: [{ index: 0, delta: { role: 'assistant', content: 'Réponse locale.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await removeTmpDirAsync(home);
});

const local = () => `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
const outside = () => {
  const file = path.join(home, 'sorties.txt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
};
const profile = (name: string, value: unknown) =>
  fs.writeFileSync(path.join(home, '.codebuddy', name), typeof value === 'string' ? value : JSON.stringify(value));

async function run(args: string[], extra: Record<string, string> = {}): Promise<{ code: number; text: string }> {
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(home, 'recorder.mjs')).href}`, ESSAI_SORTIES: path.join(home, 'sorties.txt'),
    CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'error', ...extra,
  };
  const child = spawn(process.execPath, [path.join(repository, 'node_modules/tsx/dist/cli.mjs'), path.join(repository, 'src/index.ts'), ...args],
    { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', part => { text += String(part); });
  child.stderr.on('data', part => { text += String(part); });
  const [code] = await once(child, 'exit') as [number];
  return { code, text };
}
const ask = (...args: string[]) => ['-p', 'Dis bonjour.', '--max-tool-rounds', '2', ...args];
const login = () => profile('codex-auth.json', { tokens: { access_token: MADE_UP, refresh_token: MADE_UP, account_id: 'essai' } });

/** What may be found on a machine: keys of other services, saved key, subscriptions. */
const FOUND: Array<[string, Record<string, string>, (() => void)?]> = [
  ['OPENAI_API_KEY', { OPENAI_API_KEY: MADE_UP }],
  ['GROK_API_KEY', { GROK_API_KEY: MADE_UP }],
  ['a key saved for another address', {}, () => profile('user-settings.json', { apiKey: MADE_UP, baseURL: 'https://service.invalid/v1' })],
  ['a key saved without an address', {}, () => profile('user-settings.json', { apiKey: MADE_UP })],
  ['a ChatGPT login', {}, login],
  ['claude-cli', { CODEBUDDY_PROVIDER: 'claude-cli' }],
  ['agy-cli', { CODEBUDDY_PROVIDER: 'agy-cli' }],
];

describe('--base-url without -k', () => {
  it.each(FOUND)('%s stays out of the address of the command line', async (_name, env, prepare) => {
    prepare?.();
    const here = await run(ask('--base-url', local(), '-m', 'modele-essai'), env);
    expect(here.code, here.text).toBe(0);
    expect(here.text).toContain('Réponse locale.');
    expect(received.length).toBeGreaterThan(0);
    for (const request of received) expect(request.authorization).toBe('Bearer local');
    received.length = 0;
    const there = await run(ask('--base-url', HOSTED, '-m', 'modele-essai'), env);
    expect(there.code, there.text).toBe(1);
    expect(there.text).toContain(HOSTED);
    expect(there.text).toMatch(/-k/);
    expect(outside()).toEqual([]);
    expect(received).toEqual([]);
  }, 120_000);

  it('a key still reaches its own service, and -k any address (witness)', async () => {
    const own = await run(ask('--base-url', `${local()}/`, '-m', 'modele-essai'), { OPENAI_API_KEY: MADE_UP, OPENAI_BASE_URL: local() });
    expect(own.code, own.text).toBe(0);
    profile('user-settings.json', { apiKey: `${MADE_UP}-enregistree`, baseURL: local() });
    expect((await run(ask('--base-url', local(), '-m', 'modele-essai'))).code).toBe(0);
    expect((await run(ask('--base-url', local(), '-m', 'modele-essai', '-k', 'cle-donnee'), { OPENAI_API_KEY: MADE_UP })).code).toBe(0);
    const chat = received.filter(({ url }) => url.endsWith('/chat/completions')).map(({ authorization }) => authorization);
    expect(chat).toEqual([`Bearer ${MADE_UP}`, `Bearer ${MADE_UP}-enregistree`, 'Bearer cle-donnee']);
  }, 180_000);

  it('git commit-and-push follows the same rule', async () => {
    for (const args of [['init', '-q'], ['config', 'user.name', 'Essai'], ['config', 'user.email', 'essai@exemple.invalid']]) execFileSync('git', args, { cwd: project });
    fs.writeFileSync(path.join(project, 'a.txt'), 'x');
    const command = (url: string) => ['git', 'commit-and-push', '--base-url', url, '-m', 'modele-essai', '--max-tool-rounds', '2'];
    for (const [env, prepare] of [[{ OPENAI_API_KEY: MADE_UP }, undefined], [{}, login]] as const) {
      prepare?.();
      const there = await run(command(HOSTED), env);
      expect(there.code, there.text).toBe(1);
      expect(there.text).toContain(HOSTED);
      expect(received).toEqual([]);
      const here = await run(command(local()), env);
      expect(received.length, here.text).toBeGreaterThan(0);
      for (const request of received) expect(request.authorization).toBe('Bearer local');
      received.length = 0;
      expect(outside()).toEqual([]);
      fs.appendFileSync(path.join(project, 'a.txt'), 'y');
    }
  }, 240_000);

  it('/grill follows the same rule', async () => {
    const env = { OPENAI_API_KEY: MADE_UP };
    const there = await run(['-p', '/grill une idée', '--base-url', HOSTED, '-m', 'modele-essai'], env);
    expect(there.code, there.text).toBe(1);
    expect(there.text).toContain(HOSTED);
    await run(['-p', '/grill une idée', '--base-url', local(), '-m', 'modele-essai'], env);
    expect(received.length).toBeGreaterThan(0);
    for (const request of received) expect(request.authorization).toBe('Bearer local');
    expect(outside()).toEqual([]);
  }, 120_000);

  it('models refresh only sends a provider key to its configured address', async () => {
    await run(['models', 'refresh', '--force', '--base-url', local()], { GROK_API_KEY: MADE_UP });
    expect(received).toEqual([]);
    await run(['models', 'refresh', 'grok', '--force', '--base-url', local()], { GROK_API_KEY: MADE_UP });
    expect(received).toEqual([]);
    await run(['models', 'refresh', 'grok', '--force', '--base-url', local()], {
      GROK_API_KEY: MADE_UP, GROK_BASE_URL: local(),
    });
    expect(received.map(({ authorization }) => authorization)).toEqual([`Bearer ${MADE_UP}`]);
  }, 60_000);

  it('saving an address does not hand it the key of another one', async () => {
    profile('user-settings.json', { apiKey: MADE_UP, baseURL: 'https://service.invalid/v1' });
    const saved = await run(ask('--base-url', local(), '-m', 'modele-essai', '--save-settings'));
    expect(saved.code, saved.text).toBe(0);
    await run(ask('-m', 'modele-essai'));
    expect(received.map(({ authorization }) => authorization).join()).not.toContain(MADE_UP);
  }, 120_000);
});

describe('an alias of the catalogue', () => {
  const alias = (lines: string[]) => profile('config.toml', ['[models.modele-essai]', 'max_context_tokens = 32000', 'reasoning = false', '', '[model_aliases.atelier]', 'model = "modele-essai"', ...lines, ''].join('\n'));

  it('does not take a found key to the address it names', async () => {
    alias([`base_url = "${local()}"`]);
    const here = await run(ask('-m', 'atelier'), { OPENAI_API_KEY: MADE_UP });
    expect(here.code, here.text).toBe(0);
    expect(received.length).toBeGreaterThan(0);
    for (const request of received) expect(request.authorization).toBe('Bearer local');
    alias([`base_url = "${HOSTED}"`]);
    const there = await run(ask('-m', 'atelier'), { OPENAI_API_KEY: MADE_UP });
    expect(there.code, there.text).toBe(1);
    expect(outside()).toEqual([]);
  }, 120_000);

  it('does not take the key of its provider to the address of the command line', async () => {
    alias(['provider = "openai"']);
    const here = await run(ask('-m', 'atelier', '--base-url', local()), { OPENAI_API_KEY: MADE_UP });
    expect(here.code, here.text).toBe(0);
    for (const request of received) expect(request.authorization).toBe('Bearer local');
    const there = await run(ask('-m', 'atelier', '--base-url', HOSTED), { OPENAI_API_KEY: MADE_UP });
    expect(there.code, there.text).toBe(1);
    expect(outside()).toEqual([]);
  }, 120_000);

  it('uses the key of the provider written next to its address (witness)', async () => {
    alias(['provider = "openai"', `base_url = "${local()}"`]);
    const declared = await run(ask('-m', 'atelier'), { OPENAI_API_KEY: MADE_UP });
    expect(declared.code, declared.text).toBe(0);
    expect(received.at(-1)?.authorization).toBe(`Bearer ${MADE_UP}`);
  }, 60_000);
});

describe('--profile with an address', () => {
  const written = (lines: string[]) => profile('config.toml', ['[models.modele-essai]', 'max_context_tokens = 32000', 'reasoning = false', '',
    '[profiles.atelier]', 'model = "modele-essai"', 'active_model = "modele-essai"', ...lines, ''].join('\n'));

  it.each(FOUND)('%s does not follow it', async (_name, env, prepare) => {
    prepare?.();
    written([`baseURL = "${local()}"`]);
    for (const model of [[], ['-m', 'modele-essai']]) {
      const here = await run(ask('--profile', 'atelier', ...model), env);
      expect(here.code, here.text).toBe(0);
      expect(here.text).toContain('Réponse locale.');
      expect(received.length).toBeGreaterThan(0);
      for (const request of received) expect(request.authorization).toBe('Bearer local');
      received.length = 0;
    }
    written([`baseURL = "${HOSTED}"`]);
    const there = await run(ask('--profile', 'atelier'), env);
    expect(there.code, there.text).toBe(1);
    expect(there.text).toContain(HOSTED);
    expect(there.text).toMatch(/-k/);
    expect(outside()).toEqual([]);
    expect(received).toEqual([]);
  }, 180_000);

  it('git commit-and-push follows the same rule', async () => {
    for (const args of [['init', '-q'], ['config', 'user.name', 'Essai'], ['config', 'user.email', 'essai@exemple.invalid']]) execFileSync('git', args, { cwd: project });
    fs.writeFileSync(path.join(project, 'a.txt'), 'x');
    const command = ['--profile', 'atelier', 'git', 'commit-and-push', '--max-tool-rounds', '2'];
    written([`baseURL = "${HOSTED}"`]);
    const there = await run(command, { OPENAI_API_KEY: MADE_UP });
    expect(there.code, there.text).toBe(1);
    expect(there.text).toContain(HOSTED);
    written([`baseURL = "${local()}"`]);
    const here = await run(command, { OPENAI_API_KEY: MADE_UP });
    expect(received.length, here.text).toBeGreaterThan(0);
    for (const request of received) expect(request.authorization).toBe('Bearer local');
    expect(outside()).toEqual([]);
  }, 120_000);

  it('uses the key of the provider it names, -k, or the key of that very service (witness)', async () => {
    const found = { GROK_API_KEY: 'cle-d-un-autre', OPENAI_API_KEY: MADE_UP };
    written(['provider = "openai"', `baseURL = "${local()}"`]);
    const declared = await run(ask('--profile', 'atelier'), found);
    expect(declared.code, declared.text).toBe(0);
    written([`baseURL = "${local()}"`]);
    expect((await run(ask('--profile', 'atelier', '-k', 'cle-donnee'), found)).code).toBe(0);
    // The first provider found is another one: the key is chosen by its address.
    expect((await run(ask('--profile', 'atelier'), { ...found, OPENAI_BASE_URL: local() })).code).toBe(0);
    expect((await run(ask('--base-url', local(), '-m', 'modele-essai'), { ...found, OPENAI_BASE_URL: local() })).code).toBe(0);
    const chat = received.filter(({ url }) => url.endsWith('/chat/completions')).map(({ authorization }) => authorization);
    expect(chat).toEqual([`Bearer ${MADE_UP}`, 'Bearer cle-donnee', `Bearer ${MADE_UP}`, `Bearer ${MADE_UP}`]);
    // The key of the named provider does not follow --base-url, nor is it replaced by another one.
    written(['provider = "openai"', 'baseURL = "https://service.invalid/v1"']);
    received.length = 0;
    expect((await run(ask('--profile', 'atelier', '--base-url', local(), '-m', 'modele-essai'), found)).code).toBe(0);
    for (const request of received) expect(request.authorization).toBe('Bearer local');
    received.length = 0;
    const missing = await run(ask('--profile', 'atelier'), { GROK_API_KEY: 'cle-d-un-autre' });
    expect(missing.code, missing.text).toBe(1);
    expect(missing.text).toContain('openai');
    expect(outside()).toEqual([]);
    expect(received).toEqual([]);
  }, 240_000);

  it.each(['claude-cli', 'agy-cli'])('%s named next to an address does not take the request away', async (provider) => {
    const files = (address: string) => [() => written([`provider = "${provider}"`, `baseURL = "${address}"`]),
      () => profile('config.toml', ['[models.modele-essai]', 'max_context_tokens = 32000', 'reasoning = false', '', '[model_aliases.atelier]',
        'model = "modele-essai"', `provider = "${provider}"`, `base_url = "${address}"`, ''].join('\n'))];
    for (const address of [HOSTED, local()]) {
      for (const [index, prepare] of files(address).entries()) {
        prepare();
        const result = await run(index === 0 ? ask('--profile', 'atelier') : ask('-m', 'atelier'));
        expect(result.code, result.text).toBe(1);
        expect(result.text).toContain(provider);
        // Refused before any start, not failed by the missing program.
        expect(result.text).not.toMatch(/ENOENT|binary not found/);
      }
    }
    expect(outside()).toEqual([]);
    expect(received).toEqual([]);
  }, 180_000);

  it('without an address, a profile changes nothing to the key (witness)', async () => {
    written([]);
    const plain = await run(ask('--profile', 'atelier'), { OPENAI_API_KEY: MADE_UP, OPENAI_BASE_URL: local() });
    expect(plain.code, plain.text).toBe(0);
    expect(received.at(-1)?.authorization).toBe(`Bearer ${MADE_UP}`);
  }, 60_000);
});
