/** The real CLI with --base-url / --profile: what reaches the server, and what does not. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getShellConfiguration } from '../../src/utils/shell-configuration.js';
import { makeTmpDir, removeTestDirAsync } from '../helpers/tmp.js';

// Keep provider CLIs out of this fixture, but retain the host shell needed by the CLI.
const fixturePath = process.platform === 'win32'
  ? [path.dirname(process.execPath), path.dirname(getShellConfiguration().executable)].join(path.delimiter)
  : [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);

const FAKE_KEY = 'fake-openai-key-for-tests';

describe('CLI key destination', () => {
  let root: string;
  let server: http.Server;
  let url: string;
  let seen: { authorization?: string; path?: string }[] = [];

  beforeAll(async () => {
    root = makeTmpDir('key-destination-cli-');
    server = http.createServer((request, response) => {
      seen.push({ authorization: request.headers.authorization, path: request.url });
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const base = { id: 'x', created: 1, model: 'probe-model' };
        const message = { role: 'assistant', content: 'PONG' };
        const stream = body.includes('"stream":true');
        response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
        response.end(stream
          ? `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
          : JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  beforeEach(() => { seen = []; });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await removeTestDirAsync(root);
  });

  const run = (
    args: string[], config = '', options: { home?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<{ code: number | null; output: string }> => {
    const home = options.home ?? fs.mkdtempSync(path.join(root, 'home-'));
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    const configPath = path.join(home, '.codebuddy', 'config.toml');
    fs.writeFileSync(configPath, config);
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|BASE_URL|_HOST$|MODEL/i.test(name)) continue;
      if (process.platform === 'win32' && options.env?.PATH && /^path$/i.test(name)) continue;
      env[name] = value;
    }
    Object.assign(env, {
      HOME: home, USERPROFILE: home, CODEBUDDY_HOME: path.join(home, '.codebuddy'), CODEBUDDY_CONFIG: configPath,
      CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_REQUEST_TIMEOUT_MS: '5000', LOG_LEVEL: 'error', NO_COLOR: '1', CI: '1',
      OPENAI_API_KEY: FAKE_KEY, GROK_API_KEY: 'fake-grok-key-for-tests',
      // Closed local port: a regression must not reach a real provider.
      GROK_BASE_URL: 'http://127.0.0.1:9/v1', OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
    }, options.env);
    for (const name of Object.keys(env)) if (env[name] === undefined) delete env[name];
    const child = spawn(process.execPath, [
      path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('src/index.ts'), ...args,
      '--prompt', 'ping', '--max-tool-rounds', '1', '--no-self-heal', '--ephemeral',
      '--quiet', '--disabled-tools', '*', '--output-format', 'text',
    ], { cwd: process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end();
    return new Promise((resolve, reject) => {
      let output = '';
      const guard = setTimeout(() => child.kill('SIGKILL'), 100_000);
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.once('error', reject);
      child.once('close', (code) => { clearTimeout(guard); resolve({ code, output }); });
    });
  };
  const sentKeys = () => [...new Set(seen.map((item) => item.authorization).filter(Boolean))];

  it('answers through a local --base-url without sending a provider key', async () => {
    const { output } = await run(['--base-url', url, '--model', 'probe-model']);
    expect(output).toContain('PONG');
    expect(sentKeys().join()).not.toContain('fake-');
  }, 120_000);

  it('sends an explicit --api-key to a proxy', async () => {
    const { output } = await run(['--base-url', url, '--api-key', 'proxy-key-for-tests', '--model', 'probe-model']);
    expect(output).toContain('PONG');
    expect(sentKeys()).toEqual(['Bearer proxy-key-for-tests']);
  }, 120_000);

  it.each([[[]], [['--model', 'other-model']]])('keeps the address of a profile, without a provider key %j', async (extra) => {
    const { output } = await run(['--profile', 'lab', ...extra], `[profiles.lab]\nbaseURL = "${url}"\nmodel = "probe-model"\n`);
    expect(sentKeys().join()).not.toContain('fake-');
    expect(output).toContain('PONG');
  }, 120_000);

  it('does not save an address under a key saved for another one', async () => {
    const settings = (home: string) => JSON.parse(fs.readFileSync(path.join(home, '.codebuddy', 'user-settings.json'), 'utf8')) as { baseURL?: string };
    const prepare = (saved: object) => {
      const home = fs.mkdtempSync(path.join(root, 'saved-'));
      fs.mkdirSync(path.join(home, '.codebuddy'));
      fs.writeFileSync(path.join(home, '.codebuddy', 'user-settings.json'), JSON.stringify(saved));
      return home;
    };
    // The saved key is in the environment too: it still belongs to its own address.
    const home = prepare({ apiKey: 'fake-grok-key-for-tests', baseURL: 'https://api.x.ai/v1', defaultModel: 'grok-4' });
    await run(['--base-url', url, '--model', 'probe-model', '--save-settings'], '', { home });
    expect(settings(home).baseURL).toBe('https://api.x.ai/v1');
    // Nothing saved: a key of the environment alone does not prevent it.
    const free = prepare({ defaultModel: 'grok-4' });
    await run(['--base-url', url, '--model', 'probe-model', '--save-settings'], '', { home: free });
    expect(settings(free).baseURL).toBe(url);
  }, 180_000);

  it('never sends the saved key to the address of the environment', async () => {
    const prepare = (baseURL: string) => {
      const home = fs.mkdtempSync(path.join(root, 'saved-'));
      fs.mkdirSync(path.join(home, '.codebuddy'));
      const file = path.join(home, '.codebuddy', 'user-settings.json');
      fs.writeFileSync(file, JSON.stringify({ apiKey: 'fake-saved-key-for-tests', baseURL, defaultModel: 'probe-model' }));
      return { home, saved: () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { baseURL?: string }).baseURL };
    };
    // Every other provider the CLI would detect is closed or absent.
    const closed = 'http://127.0.0.1:9';
    const env = {
      OPENAI_API_KEY: undefined, GROK_API_KEY: undefined, OPENAI_BASE_URL: undefined, GROK_BASE_URL: url,
      PATH: fixturePath, AGY_CLI_PATH: '/nonexistent-cli',
      LMSTUDIO_BASE_URL: undefined,
    };
    const elsewhere = prepare('https://proxy.invalid/v1');
    const plain = await run([], '', { home: elsewhere.home, env });
    expect(sentKeys().join()).not.toContain('fake-saved');
    expect(plain.output).toMatch(/No key for http:\/\/127\.0\.0\.1/);
    expect(plain.code).toBe(1);
    await run(['--base-url', url, '--model', 'probe-model', '--save-settings'], '', { home: elsewhere.home, env });
    expect(sentKeys().join()).not.toContain('fake-saved');
    expect(elsewhere.saved()).toBe('https://proxy.invalid/v1');
    // Witness: the same key at its own address, with another address and key in the environment.
    const own = prepare(url);
    seen = [];
    const other = { ...env, GROK_BASE_URL: `${closed}/v1`, GROK_API_KEY: 'fake-grok-key-for-tests' };
    const { output } = await run(['--base-url', url, '--model', 'probe-model'], '', { home: own.home, env: other });
    expect(output).toContain('PONG');
    expect(sentKeys()).toEqual(['Bearer fake-saved-key-for-tests']);
  }, 300_000);

  it('honours CODEBUDDY_LOCAL_ONLY when config.toml enables the failover', async () => {
    const broken = http.createServer((request, response) => {
      request.resume();
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"broken"}}');
    });
    await new Promise<void>((done) => broken.listen(0, '127.0.0.1', done));
    const address = `http://127.0.0.1:${(broken.address() as AddressInfo).port}/v1`;
    // The declared cloud provider is this file's fake server.
    // Every other provider the registry would look for is closed: no installed CLI, no local runtime.
    const closed = 'http://127.0.0.1:9';
    const env = {
      OPENAI_BASE_URL: url, CODEBUDDY_FALLBACK_PROVIDERS: 'openai', GROK_API_KEY: undefined,
      PATH: fixturePath, AGY_CLI_PATH: '/nonexistent-cli',
      OLLAMA_HOST: closed, LMSTUDIO_BASE_URL: `${closed}/v1`, VLLM_BASE_URL: `${closed}/v1`,
      LEMONADE_HOST: `${closed}/api/v1`, OMNIROUTE_BASE_URL: `${closed}/v1`,
    };
    const args = ['--base-url', address, '--model', 'probe-model'];
    try {
      await run(args, '[llm]\nenabled = true\n', { env: { ...env, CODEBUDDY_LOCAL_ONLY: 'true' } });
      expect(sentKeys()).toEqual([]);
      const { output } = await run(args, '[llm]\nenabled = true\n', { env });
      expect(output).toContain('PONG');
      expect(sentKeys()).toEqual([`Bearer ${FAKE_KEY}`]);
    } finally {
      broken.closeAllConnections();
      await new Promise((done) => broken.close(done));
    }
  }, 180_000);

  it('refuses a remote address for which no key is known', async () => {
    const { code, output } = await run(['--base-url', 'https://proxy.invalid/v1']);
    expect(output).toMatch(/No key for https:\/\/proxy\.invalid/);
    expect(code).toBe(1);
  }, 120_000);
});
