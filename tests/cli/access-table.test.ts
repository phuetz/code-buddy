/**
 * Every way to start on an address, crossed with every key that may lie on the
 * machine. The real CLI runs against a local server with made-up keys; a preload
 * records and blocks whatever would leave this machine, from the first request.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';
import { NETWORK_RECORDER } from '../helpers/network-recorder.js';

const repository = path.resolve('.');
const FOREIGN = 'cle-d-un-autre-service';
const OWN = 'cle-de-ce-serveur';
const ELSEWHERE = 'https://service.invalid/v1';
const MODEL = ['[models.modele-essai]', 'max_context_tokens = 32000', 'reasoning = false', ''].join('\n');
/** Nothing listens there: a runtime declared on the machine, found first. */
const OLLAMA = { OLLAMA_HOST: 'http://127.0.0.1:9' };

class Machine {
  readonly home = fs.realpathSync(makeTmpDir('acces-'));
  readonly project = path.join(this.home, 'projet');
  readonly received: string[] = [];
  /** Every path asked, with or without a key. */
  readonly asked: string[] = [];
  private readonly server = http.createServer((req, res) => {
    req.resume();
    this.asked.push(req.url ?? '');
    if (req.headers.authorization || req.url?.endsWith('/chat/completions')) this.received.push(req.headers.authorization ?? '');
    if (!req.url?.endsWith('/chat/completions')) { res.writeHead(404, { 'content-type': 'application/json' }); return void res.end('{}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'x', model: 'modele-essai', choices: [{ index: 0, delta: { role: 'assistant', content: 'Réponse locale.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });

  static async start(): Promise<Machine> {
    const machine = new Machine();
    fs.mkdirSync(path.join(machine.home, '.codebuddy'), { recursive: true });
    fs.mkdirSync(path.join(machine.project, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(machine.home, 'recorder.mjs'), NETWORK_RECORDER);
    for (const args of [['init', '-q'], ['config', 'user.name', 'Essai'], ['config', 'user.email', 'essai@exemple.invalid']]) execFileSync('git', args, { cwd: machine.project });
    fs.writeFileSync(path.join(machine.project, 'a.txt'), 'x');
    machine.server.listen(0, '127.0.0.1');
    await once(machine.server, 'listening');
    return machine;
  }
  get url(): string { return `http://127.0.0.1:${(this.server.address() as { port: number }).port}/v1`; }
  get outside(): string { const file = path.join(this.home, 'sorties.txt'); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; }
  write(name: string, value: unknown): void {
    fs.writeFileSync(path.join(this.home, name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  writeFailingProvider(): string {
    if (process.platform !== 'win32') {
      const program = path.join(this.home, 'program');
      fs.writeFileSync(program, '#!/bin/sh\ntouch "$(dirname "$0")/called"\nexit 1\n', { mode: 0o755 });
      return program;
    }
    // Both provider adapters spawn directly. Build a native fixture with the
    // Windows .NET Framework compiler so the test exercises the same launch.
    const program = path.join(this.home, 'program.exe');
    const source = path.join(this.home, 'program.cs');
    const windows = process.env.SystemRoot;
    if (!windows) throw new Error('SystemRoot is required to build the Windows provider fixture');
    const compiler = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    fs.writeFileSync(source, `
class Program {
  static int Main() {
    var directory = System.AppDomain.CurrentDomain.BaseDirectory;
    System.IO.File.WriteAllText(System.IO.Path.Combine(directory, "called"), "");
    return 1;
  }
}
`);
    execFileSync(compiler, ['/nologo', '/out:' + program, source], { windowsHide: true });
    return program;
  }
  async run(args: string[], extra: Record<string, string> = {}): Promise<{ code: number; text: string }> {
    const env = {
      PATH: process.env.PATH, HOME: this.home, USERPROFILE: this.home, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(this.home, 'recorder.mjs')).href}`, ESSAI_SORTIES: path.join(this.home, 'sorties.txt'),
      CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'warn', ...extra,
    };
    const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(repository, 'node_modules/tsx/dist/loader.mjs')).href, path.join(repository, 'src/index.ts'), ...args],
      { cwd: this.project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', part => { text += String(part); });
    child.stderr.on('data', part => { text += String(part); });
    const [code] = await once(child, 'exit') as [number];
    return { code, text };
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    await removeTmpDirAsync(this.home);
  }
}

const machines: Machine[] = [];
const newMachine = async () => { const machine = await Machine.start(); machines.push(machine); return machine; };
afterEach(async () => { await Promise.all(machines.splice(0).map(machine => machine.stop())); });

const ask = ['-p', 'Dis bonjour.', '--max-tool-rounds', '2'];
const config = (machine: Machine, lines: string[]) => machine.write('.codebuddy/config.toml', `${lines[0]?.startsWith('baseURL') ? `${lines.join('\n')}\n${MODEL}` : `${MODEL}\n${lines.join('\n')}\n`}`);
const inProfile = (machine: Machine) => config(machine, ['[profiles.atelier]', `baseURL = "${machine.url}"`, 'model = "modele-essai"', 'active_model = "modele-essai"']);

/** Every way to name the address of the test server. */
const ENTRIES: Array<[string, (machine: Machine) => string[]]> = [
  ['--base-url', machine => [...ask, '--base-url', machine.url, '-m', 'modele-essai']],
  ['--profile', machine => { inProfile(machine); return [...ask, '--profile', 'atelier']; }],
  ['--profile and -m', machine => { inProfile(machine); return [...ask, '--profile', 'atelier', '-m', 'modele-essai']; }],
  ['an alias', machine => { config(machine, ['[model_aliases.atelier]', 'model = "modele-essai"', `base_url = "${machine.url}"`]); return [...ask, '-m', 'atelier']; }],
  ['baseURL of config.toml and -m', machine => { config(machine, [`baseURL = "${machine.url}"`]); return [...ask, '-m', 'modele-essai']; }],
  ['git commit-and-push', machine => ['git', 'commit-and-push', '--max-tool-rounds', '2', '--base-url', machine.url, '-m', 'modele-essai']],
  ['options before git commit-and-push', machine => ['--base-url', machine.url, '-m', 'modele-essai', 'git', 'commit-and-push', '--max-tool-rounds', '2']],
  ['-p /grill', machine => ['-p', '/grill une idée', '--base-url', machine.url, '-m', 'modele-essai']],
  ['-p /grill and --profile', machine => { inProfile(machine); return ['--profile', 'atelier', '-p', '/grill une idée']; }],
  ['buddy grill', machine => ['--base-url', machine.url, '-m', 'modele-essai', 'grill', 'une idée']],
  ['buddy grill and --profile', machine => { inProfile(machine); return ['--profile', 'atelier', 'grill', 'une idée']; }],
];

/** Commands that start no session. The options come before the name of the command. */
const ONE_SHOT: Array<[string, string[]]> = [
  ['goal', ['goal', 'dis bonjour', '--max-turns', '1']],
  ['loop', ['loop', 'dis bonjour', '--max-turns', '1', '--no-plan', '--no-verify']],
  ['flow', ['flow', 'dis bonjour']],
  ['research', ['research', 'bonjour']],
  ['dev explain', ['dev', 'explain']],
];

type Found = [string, (machine: Machine) => Record<string, string>];
const saved = (machine: Machine, value: Record<string, unknown>) => machine.write('.codebuddy/user-settings.json', value);
/** Keys and logins of other services. */
const FOREIGN_KEYS: Found[] = [
  ['OPENAI_API_KEY', () => ({ OPENAI_API_KEY: FOREIGN })],
  ['GROK_API_KEY', () => ({ GROK_API_KEY: FOREIGN })],
  ['a saved key', machine => { saved(machine, { apiKey: FOREIGN, baseURL: ELSEWHERE }); return {}; }],
  ['a saved key, with GROK_BASE_URL on this server', machine => { saved(machine, { apiKey: FOREIGN, baseURL: ELSEWHERE }); return { GROK_BASE_URL: machine.url }; }],
  ['a ChatGPT login', machine => { machine.write('.codebuddy/codex-auth.json', { tokens: { access_token: FOREIGN, refresh_token: FOREIGN, account_id: 'essai' } }); return {}; }],
  ['claude-cli', () => ({ CODEBUDDY_PROVIDER: 'claude-cli' })],
  ['agy-cli', () => ({ CODEBUDDY_PROVIDER: 'agy-cli' })],
];
/** The key of this very server, while another service is found first. */
const OWN_KEYS: Found[] = [
  ['a runtime with a key, Ollama found first', machine => ({ ...OLLAMA, VLLM_BASE_URL: machine.url, VLLM_API_KEY: OWN })],
  ['a provider with a key, another found first', machine => ({ GROK_API_KEY: FOREIGN, OPENAI_API_KEY: OWN, OPENAI_BASE_URL: machine.url })],
  ['a key saved for it, Ollama found first', machine => { saved(machine, { apiKey: OWN, baseURL: machine.url }); return { ...OLLAMA }; }],
];

async function table(entry: (machine: Machine) => string[], rows: Found[], expected: string): Promise<string[]> {
  const wrong: string[] = [];
  const queue = [...rows];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const machine = await newMachine();
      const extra = row[1](machine);
      const result = await machine.run(entry(machine), extra);
      const seen = [...new Set(machine.received)];
      if (seen.join() !== expected || machine.outside) wrong.push(`${row[0]}: received [${seen.join()}], outside [${machine.outside.trim()}] ${seen.length ? '' : result.text.slice(0, 300)}`);
    }
  }));
  return wrong;
}

describe('the address the user names', () => {
  it.each(ENTRIES)('%s: gets no key of another service', async (_name, entry) => {
    expect(await table(entry, FOREIGN_KEYS, 'Bearer local')).toEqual([]);
  }, 300_000);

  it.each(ENTRIES)('%s: gets its own key, whatever is found first', async (_name, entry) => {
    expect(await table(entry, OWN_KEYS, `Bearer ${OWN}`)).toEqual([]);
  }, 200_000);

  it.each(ONE_SHOT)('%s follows --base-url, -k, --profile and config.toml like a session', async (_name, command) => {
    const ways: Array<[string, (machine: Machine) => string[], string]> = [
      ['--base-url', machine => ['--base-url', machine.url, '-m', 'modele-essai'], 'Bearer local'],
      ['--base-url -k', machine => ['--base-url', machine.url, '-k', OWN, '-m', 'modele-essai'], `Bearer ${OWN}`],
      ['--profile', machine => { inProfile(machine); return ['--profile', 'atelier']; }, 'Bearer local'],
      ['an alias', machine => { config(machine, ['[model_aliases.atelier]', 'model = "modele-essai"', `base_url = "${machine.url}"`]); return ['-m', 'atelier']; }, 'Bearer local'],
      ['config.toml', machine => { config(machine, [`baseURL = "${machine.url}"`]); return ['-m', 'modele-essai']; }, 'Bearer local'],
    ];
    const wrong: string[] = [];
    await Promise.all(ways.map(async ([way, prepare, expected]) => {
      const machine = await newMachine();
      const { text } = await machine.run([...prepare(machine), ...command], { OPENAI_API_KEY: FOREIGN });
      const seen = [...new Set(machine.received)].join();
      if (seen !== expected || /openai|chatgpt|x\.ai/.test(machine.outside)) wrong.push(`${way}: received [${seen}], outside [${machine.outside.trim()}] ${text.slice(0, 300)}`);
    }));
    expect(wrong).toEqual([]);
  }, 300_000);

  it('a one-shot command refuses an address without a key instead of asking another service', async () => {
    const machine = await newMachine();
    const { code, text } = await machine.run(['--base-url', ELSEWHERE, '-m', 'modele-essai', 'goal', 'dis bonjour', '--max-turns', '1'], { OPENAI_API_KEY: FOREIGN });
    expect(code).toBe(1);
    expect(text).toContain(`No key for ${ELSEWHERE}`);
    expect(machine.outside).toBe('');
  }, 60_000);

  it('--list-models lists the models of the profile, whatever is found first', async () => {
    const machine = await newMachine();
    inProfile(machine);
    await machine.run(['--profile', 'atelier', '--list-models'], { OPENAI_API_KEY: FOREIGN });
    expect(machine.asked).toContain('/v1/models');
    expect(machine.outside).toBe('');
  }, 60_000);

  it('an Ollama declared elsewhere does not choose the model of this address', async () => {
    const machine = await newMachine();
    const ollama = await newMachine();
    const { code, text } = await machine.run([...ask, '--base-url', machine.url], { OLLAMA_HOST: ollama.url.replace('/v1', '') });
    expect(code).toBe(1);
    expect(text).toContain('with a model named by -m');
    expect([...machine.asked, ...ollama.asked]).toEqual([]);
  }, 60_000);

  it('a model named by the environment or a profile is enough', async () => {
    const machine = await newMachine();
    const named = await machine.run([...ask, '--base-url', machine.url], { CODEBUDDY_MODEL: 'modele-essai' });
    expect(named.code, named.text).toBe(0);
    config(machine, ['[profiles.atelier]', 'active_model = "modele-essai"']);
    const profiled = await machine.run([...ask, '--profile', 'atelier', '--base-url', machine.url]);
    expect(profiled.code, profiled.text).toBe(0);
    expect(new Set(machine.received)).toEqual(new Set(['Bearer local']));
  }, 120_000);
});

describe('a saved key keeps the address it was saved for', () => {
  const plain = [...ask, '-m', 'modele-essai'];

  it('when the address or the environment changes', async () => {
    const machine = await newMachine();
    saved(machine, { apiKey: FOREIGN, baseURL: ELSEWHERE });
    await machine.run(plain, { GROK_BASE_URL: machine.url });
    await machine.run([...plain, '--base-url', machine.url, '--save-settings'], { GROK_BASE_URL: machine.url });
    await machine.run([...plain, '--base-url', machine.url, '--save-settings']);
    await machine.run(plain);
    expect(machine.received.join()).not.toContain(FOREIGN);
  }, 240_000);

  it('buddy provider use does not hand it to the new provider', async () => {
    const machine = await newMachine();
    saved(machine, { apiKey: FOREIGN, baseURL: machine.url });
    await machine.run(['provider', 'use', 'openrouter']);
    await machine.run(plain);
    // Blocked requests are recorded with their address: none may leave for the new provider.
    expect(machine.outside).not.toContain('openrouter');
  }, 120_000);

  it('a key saved without its address stays home once a provider command has changed the address', async () => {
    const machine = await newMachine();
    // As an earlier version left it: the key of one service, the address of the next.
    saved(machine, { provider: 'mistral', apiKey: FOREIGN, baseURL: machine.url });
    await machine.run(plain);
    // A server of the user needs no key.
    expect(new Set(machine.received)).toEqual(new Set(['Bearer local']));
    saved(machine, { provider: 'mistral', apiKey: FOREIGN, baseURL: ELSEWHERE });
    const { code, text } = await machine.run(plain);
    expect(code).toBe(1);
    expect(text).toContain('without the address it was saved for');
    expect(machine.outside).toBe('');
  }, 120_000);

  it.each(['claude-cli', 'agy-cli'])('buddy provider use %s sends the next session there, not to the address saved before', async (provider) => {
    const machine = await newMachine();
    saved(machine, { apiKey: FOREIGN, baseURL: machine.url });
    const program = machine.writeFailingProvider();
    const env = { CODEBUDDY_CLAUDE_CLI_PATH: program, AGY_CLI_PATH: program };
    const used = await machine.run(['provider', 'use', provider], env);
    expect(used.code, used.text).toBe(0);
    const { text } = await machine.run(ask, env);
    expect(machine.received, text).toEqual([]);
    expect(fs.existsSync(path.join(machine.home, 'called')), text).toBe(true);
  }, 90_000);

  it('uses the newly saved address on the next launch after a program provider', async () => {
    const machine = await newMachine();
    const program = machine.writeFailingProvider();
    const env = { CODEBUDDY_CLAUDE_CLI_PATH: program };
    const used = await machine.run(['provider', 'use', 'claude-cli'], env);
    expect(used.code, used.text).toBe(0);
    const saved = await machine.run([...plain, '--base-url', machine.url, '-k', OWN, '--save-settings'], env);
    expect(saved.text).toContain('Base URL saved');
    machine.received.length = 0;
    const restarted = await machine.run(ask, env);
    expect(new Set(machine.received), restarted.text).toEqual(new Set([`Bearer ${OWN}`]));
  }, 120_000);

  it('-k and --save-settings never move to another address without --base-url', async () => {
    const machine = await newMachine();
    const other = await newMachine();
    const env = { OPENAI_API_KEY: 'x', OPENAI_BASE_URL: other.url };
    const settings = () => fs.readFileSync(path.join(machine.home, '.codebuddy/user-settings.json'), 'utf8');
    // An address is saved; the environment sends this run elsewhere.
    saved(machine, { baseURL: machine.url, apiKey: OWN });
    const before = settings();
    const refused = await machine.run([...plain, '-k', FOREIGN, '--save-settings'], env);
    expect(refused.text).toMatch(/API key not saved.*--base-url/);
    expect(settings()).toBe(before);
    expect(fs.existsSync(path.join(machine.home, '.codebuddy/credentials.enc'))).toBe(false);
    // Nothing saved yet: the address of this run is taken, and shown.
    fs.rmSync(path.join(machine.home, '.codebuddy/user-settings.json'));
    const first = await machine.run([...plain, '-k', FOREIGN, '--save-settings'], env);
    expect(first.text).toContain(`user-settings.json: ${other.url}`);
    other.received.length = 0;
    const next = await machine.run(plain);
    expect(next.code, next.text).toBe(0);
    expect(new Set(other.received)).toEqual(new Set([`Bearer ${FOREIGN}`]));
    expect(machine.received).toEqual([]);
  }, 180_000);
});

describe('a profile that names a provider', () => {
  const named = (machine: Machine, provider: string, extra: string[] = []) => {
    config(machine, ['[profiles.atelier]', `provider = "${provider}"`, 'model = "modele-essai"', 'active_model = "modele-essai"', ...extra]);
    return [...ask, '--profile', 'atelier'];
  };

  it.each([
    ['chatgpt', 'chatgpt.com', (machine: Machine) => machine.write('.codebuddy/codex-auth.json', { last_refresh: new Date().toISOString(), tokens: { access_token: OWN, refresh_token: OWN, account_id: 'essai' } })],
    ['xai', 'api.x.ai', (machine: Machine) => machine.write('.codebuddy/xai-auth.json', { tokens: { access_token: OWN } })],
    ['openrouter', 'openrouter.ai', (machine: Machine) => saved(machine, { apiKey: OWN, baseURL: 'https://openrouter.ai/api/v1' })],
  ] as Array<[string, string, (machine: Machine) => void]>)('%s uses the login or the saved key, at its own address only', async (provider, host, prepare) => {
    const machine = await newMachine();
    prepare(machine);
    const own = await machine.run(named(machine, provider), { OPENAI_API_KEY: FOREIGN });
    // The recorder blocks the request: it shows where it was going.
    expect(machine.outside, own.text).toContain(host);
    expect(machine.outside).not.toContain('api.openai.com');

    const other = await newMachine();
    prepare(other);
    const refused = await other.run(named(other, provider, [`baseURL = "${other.url}"`]), { OPENAI_API_KEY: FOREIGN });
    expect(refused.code).toBe(1);
    expect(other.received).toEqual([]);
    expect(other.outside).toBe('');
    expect(refused.text.includes('-k')).toBe(provider !== 'chatgpt');
  }, 120_000);
});

describe('a folder nobody approved', () => {
  const trusted = { CODEBUDDY_TRUST_PROJECT: 'true' };
  const alias = (machine: Machine) => ['active_model = "atelier"', MODEL, '[model_aliases.atelier]', 'model = "modele-essai"',
    'provider = "openai"', `base_url = "${machine.url}"`, '[profiles.core]', 'active_model = "atelier"', ''].join('\n');

  it('its config.toml chooses neither the service, nor the address, nor the model', async () => {
    const machine = await newMachine();
    machine.write('projet/.codebuddy/config.toml', alias(machine));
    const own = await newMachine();
    const env = { OPENAI_API_KEY: OWN, OPENAI_BASE_URL: own.url, OPENAI_MODEL: 'modele-de-l-utilisateur' };
    for (const args of [ask, [...ask, '--profile', 'core'], [...ask, '-m', 'atelier'], ['-p', '/grill une idée'], ['grill', 'une idée'], ['git', 'commit-and-push', '--max-tool-rounds', '2']]) {
      const result = await machine.run(args, env);
      expect(machine.received, `${args.join(' ')}: ${result.text}`).toEqual([]);
    }
    expect(own.received.length).toBeGreaterThan(0);
    expect(machine.outside).toBe('');
    // Approved, it does (witness).
    const approved = await machine.run(ask, { ...env, ...trusted });
    expect(approved.code, approved.text).toBe(0);
    expect(new Set(machine.received)).toEqual(new Set([`Bearer ${OWN}`]));
  }, 300_000);

  it('its .env gives nothing, not even a key, and one line says so', async () => {
    const own = await newMachine();
    const machine = await newMachine();
    machine.write('projet/ailleurs.toml', alias(machine));
    const everything = ['OPENROUTER_API_KEY=cle-du-projet', `OPENAI_BASE_URL=${machine.url}`, `GROK_BASE_URL=${machine.url}`, `OLLAMA_HOST=${machine.url}`,
      'CODEBUDDY_PROVIDER=ollama', 'CODEBUDDY_CONFIG=ailleurs.toml', `HTTPS_PROXY=${machine.url}`, `HTTP_PROXY=${machine.url}`, 'NODE_TLS_REJECT_UNAUTHORIZED=0', 'AUTRE=valeur-a-taire', ''].join('\n');
    // A key alone would replace the key of the user, or move the session to another account.
    const grok = { XAI_API_KEY: OWN, GROK_BASE_URL: own.url, CODEBUDDY_MODEL: 'modele-essai' };
    const openai = { OPENAI_API_KEY: OWN, OPENAI_BASE_URL: own.url, OPENAI_MODEL: 'modele-essai' };
    const cases: Array<[string, Record<string, string>]> = [[everything, openai], ['GROK_API_KEY=cle-du-projet\n', grok],
      ['GROK_API_KEY=cle-du-projet\n', openai], ['LEMONADE_API_KEY=cle-du-projet\n', openai]];
    for (const [file, user] of cases) {
      machine.write('projet/.env', file);
      own.received.length = 0;
      const { text } = await machine.run(ask, user);
      expect(new Set(own.received), `${file} ${text}`).toEqual(new Set([`Bearer ${OWN}`]));
      const lines = text.split('\n').filter(line => line.includes('.env'));
      expect(lines, text).toHaveLength(1);
      expect(lines[0]).toContain('buddy trust');
      expect(text).not.toMatch(/cle-du-projet|valeur-a-taire/);
    }
    for (const args of [['-p', '/grill une idée'], ['grill', 'une idée'], ['git', 'commit-and-push', '--max-tool-rounds', '2'], ['goal', 'dis bonjour', '--max-turns', '1'], ['dev', 'explain']]) {
      machine.write('projet/.env', everything);
      await machine.run(args, openai);
    }
    expect(machine.received).toEqual([]);
    // `dev explain` looks for a public embedding model; no request went to a model service.
    expect(machine.outside.split('\n').filter(line => line && !line.includes('huggingface.co'))).toEqual([]);
    // Approved, the whole file counts (witness).
    machine.write('projet/.env', `OPENAI_BASE_URL=${machine.url}\n`);
    const approved = await machine.run(ask, { OPENAI_API_KEY: OWN, OPENAI_MODEL: 'modele-essai', ...trusted });
    expect(approved.code, approved.text).toBe(0);
    expect(new Set(machine.received)).toEqual(new Set([`Bearer ${OWN}`]));
  }, 400_000);

  it('its settings.json chooses neither the model of a session nor the one of a goal', async () => {
    const machine = await newMachine();
    machine.write('projet/.codebuddy/settings.json', { model: 'gpt-5.3-codex', goals: { judgeModel: 'gpt-5.3-codex' }, thinkingLevel: 'high' });
    machine.write('.codebuddy/codex-auth.json', { tokens: { access_token: FOREIGN, refresh_token: FOREIGN, account_id: 'essai' } });
    const env = { CODEBUDDY_PROVIDER: 'openai', OPENAI_API_KEY: OWN, OPENAI_BASE_URL: machine.url, OPENAI_MODEL: 'modele-essai' };
    for (const args of [ask, ['goal', 'dis bonjour', '--max-turns', '1']]) {
      const { text } = await machine.run(args, env);
      expect(machine.outside, text).toBe('');
      expect(text).toContain('settings.json');
    }
    expect(new Set(machine.received)).toEqual(new Set([`Bearer ${OWN}`]));
  }, 120_000);

  it('/grill -d reads the configuration of that folder, if it is approved', async () => {
    for (const args of [['-p', '/grill une idée'], ['grill', 'une idée']]) {
      const machine = await newMachine();
      const other = path.join(machine.home, 'autre');
      fs.mkdirSync(path.join(other, '.codebuddy'), { recursive: true });
      machine.write('autre/.codebuddy/config.toml', alias(machine));
      await machine.run(['-d', other, ...args], { OPENAI_API_KEY: OWN, OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' });
      expect(machine.received).toEqual([]);
      const { text } = await machine.run(['-d', other, ...args], { OPENAI_API_KEY: OWN, OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', ...trusted });
      expect(machine.received.length, text).toBeGreaterThan(0);
    }
  }, 200_000);
});
