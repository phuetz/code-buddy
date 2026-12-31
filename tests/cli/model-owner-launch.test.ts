/**
 * The table of `tests/config/model-owner-table.test.ts`, with the real CLI: the
 * model that leaves for each provider. Local server, made-up keys, and a preload
 * that records and blocks whatever would leave this machine.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { NETWORK_RECORDER } from '../helpers/network-recorder.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const repository = path.resolve('.');
/** Requests received, by the name of the case written in the address. */
const sent = new Map<string, string>();
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', part => { body += String(part); });
  request.on('end', () => {
    const [, name = '', ...rest] = (request.url ?? '').split('/');
    const url = `/${rest.join('/')}`;
    if (name.endsWith('ollama') && url === '/api/tags') {
      const own = name.startsWith('real') ? ['qwen3:8b'] : [];
      response.end(JSON.stringify({ models: ['installed', 'user-model', 'project-model', ...own].map(model => ({ name: model, size: 1024 })) }));
      return;
    }
    if (request.method === 'POST' && /\/(?:chat|completions)$|:(?:stream)?generateContent/i.test(url)) {
      const model = /\/models\/([^:]+):/.exec(url)?.[1] ?? (JSON.parse(body) as { model?: string }).model;
      if (!sent.has(name)) sent.set(name, String(model));
    }
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'test stop' } }));
  });
});
let root: string;
beforeAll(async () => {
  root = fs.realpathSync(makeTmpDir('model-owner-'));
  fs.writeFileSync(path.join(root, 'recorder.mjs'), NETWORK_RECORDER);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await removeTmpDirAsync(root);
});

const terminal = (provider: string, address: string): Record<string, string> => ({
  openai: { OPENAI_API_KEY: 'test', OPENAI_BASE_URL: `${address}/v1` },
  gemini: { GEMINI_API_KEY: 'test', GEMINI_BASE_URL: `${address}/v1beta` },
  ollama: { OLLAMA_HOST: address },
})[provider]!;

type Case = [approved: boolean, owner: string | undefined, saved: string | undefined, provider: string, args: string[], model: RegExp];
const own = (provider: string) => ({ openai: /^gpt-/, gemini: /^gemini-/, ollama: /^installed$/ })[provider]!;
const cases: Case[] = [
  ...['openai', 'ollama'].flatMap(owner => ['openai', 'ollama'].flatMap(saved => ['openai', 'gemini', 'ollama'].map((provider): Case =>
    [true, owner, saved, provider, [], owner === provider ? /^project-model$/ : saved === provider ? /^user-model$/ : own(provider)]))),
  [true, 'alone', 'openai', 'gemini', [], /^project-model$/],
  [false, 'gemini', 'openai', 'gemini', [], own('gemini')],
  [false, 'alone', 'openai', 'openai', [], /^user-model$/],
  [true, 'openai', 'openai', 'gemini', ['-m', 'tomorrow'], /^tomorrow$/],
];

interface Files { user: object; project?: object }

const addressOf = (name: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/${name}`;
/** A new machine, with an approved project unless it says otherwise. */
function machine(name: string, { user, project }: Files): { home: string; user: string; project: string } {
  const home = path.join(root, name);
  const files = { home, user: path.join(home, '.codebuddy/user-settings.json'), project: path.join(home, 'project/.codebuddy/settings.json') };
  fs.mkdirSync(path.dirname(files.user), { recursive: true });
  fs.mkdirSync(path.dirname(files.project), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: path.join(home, 'project') });
  fs.writeFileSync(files.user, JSON.stringify(user));
  fs.writeFileSync(files.project, JSON.stringify(project ?? { maxRounds: 12 }));
  return files;
}

/** Starts the program there. Returns the model of its first request, else what it printed. */
async function start(name: string, args: string[], env: Record<string, string>, isApproved = true): Promise<string> {
  const home = path.join(root, name);
  sent.delete(name);
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(repository, 'node_modules/tsx/dist/loader.mjs')).href,
    path.join(repository, 'src/index.ts'), ...args], {
    cwd: path.join(home, 'project'), stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(root, 'recorder.mjs')).href}`, ESSAI_SORTIES: path.join(home, 'outside.txt'),
      CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', CODEBUDDY_MODEL_CATALOG: 'off', NO_COLOR: '1', LOG_LEVEL: 'warn',
      CODEBUDDY_TRUST_PROJECT: String(isApproved), ...env,
    },
  });
  let text = '';
  child.stdout.on('data', part => { text += String(part); });
  child.stderr.on('data', part => { text += String(part); });
  await once(child, 'close');
  const outside = path.join(home, 'outside.txt');
  return sent.get(name) ?? `nothing sent. Outside: ${fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : 'none'}. ${text.slice(0, 300)}`;
}
const ASK = ['-p', 'Say hello.', '--max-tool-rounds', '1'];

async function launch(name: string, [approved, owner, saved, provider, args]: Case): Promise<string> {
  machine(name, {
    user: { ...(saved ? { provider: saved } : {}), model: 'user-model' },
    project: { model: 'project-model', ...(owner === 'alone' ? {} : { modelProvider: owner }) },
  });
  return start(name, [...ASK, ...args], terminal(provider, addressOf(name)), approved);
}

/** At most three programs at a time. */
async function all<T>(rows: T[], run: (row: T) => Promise<void>): Promise<void> {
  const queue = [...rows];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await run(next);
  }));
}

it('sends each provider its own model only', async () => {
  const wrong: string[] = [];
  await all(cases.map((row, index) => ({ row, name: `${index}-${row[3]}` })), async ({ row, name }) => {
    const model = await launch(name, row);
    if (!row[5].test(model)) wrong.push(`${JSON.stringify(row.slice(0, 5))}: ${model}, expected ${row[5]}`);
  });
  expect(wrong).toEqual([]);
}, 300_000);

const OPENAI = { provider: 'openai', model: 'gpt-6-luna' };
const OF_OPENAI = { model: 'gpt-6.2-sol', modelProvider: 'openai' };
const OF_OLLAMA = { model: 'qwen3:8b', modelProvider: 'ollama' };
/** A command that starts no session. */
const FLOW = ['flow', 'Say hello.'];
/** `--base-url` names a server that no provider owns: the one of OpenAI in these terminals is `/v1`. */
const at = (address: string) => ['--base-url', `${address}/other/v1`, '-k', 'local'];
type Situation = [name: string, files: (address: string) => Files, args: (address: string) => string[], provider: string | undefined, model: RegExp];
const situations: Situation[] = [
  ['a project of Ollama, seen from OpenAI', () => ({ user: {}, project: OF_OLLAMA }), () => ASK, 'openai', /^gpt-(?!oss)/],
  ['a project of Ollama, seen from OpenAI, one shot', () => ({ user: {}, project: OF_OLLAMA }), () => FLOW, 'openai', /^gpt-(?!oss)/],
  ['a project of Ollama, at home', () => ({ user: OPENAI, project: OF_OLLAMA }), () => ASK, 'ollama', /^qwen3:8b$/],
  ['a name alone behind a proxy of OpenAI', () => ({ user: {}, project: { model: 'qwen3:8b' } }), () => ASK, 'openai', /^qwen3:8b$/],
  ['the model of an unknown server', () => ({ user: { ...OPENAI, providerModels: { custom: 'custom-b' } }, project: OF_OPENAI }), address => [...ASK, ...at(address)], 'openai', /^custom-b$/],
  ['the model of an unknown server, one shot', () => ({ user: { ...OPENAI, providerModels: { custom: 'custom-b' } }, project: OF_OPENAI }), address => [...at(address), ...FLOW], 'openai', /^custom-b$/],
  // `buddy --setup`: an address, its key and its model, without a provider.
  ['an address saved without a provider', address => ({ user: { baseURL: `${address}/v1`, apiKey: 'test', model: 'served' }, project: OF_OPENAI }), () => ASK, undefined, /^served$/],
  ['an address saved without a provider, with an Ollama tag, one shot', address => ({ user: { baseURL: `${address}/v1`, apiKey: 'test', model: 'qwen3:8b' } }), () => FLOW, undefined, /^qwen3:8b$/],
  ['the model of an address, seen from OpenAI', () => ({ user: { baseURL: 'http://192.0.2.9/v1', model: 'served' } }), () => ASK, 'openai', /^gpt-(?!oss)/],
  ['a model of another family named for the launch', () => ({ user: OPENAI }), () => [...ASK, '-m', 'gemini-2.5-pro'], 'openai', /^gemini-2.5-pro$/],
  ['an address saved without a provider, one shot', address => ({ user: { baseURL: `${address}/v1`, apiKey: 'test', model: 'served' }, project: OF_OLLAMA }), () => FLOW, undefined, /^served$/],
];

it('sends real names where they belong, with a session or without', async () => {
  const wrong: string[] = [];
  await all(situations.map((row, index) => ({ row, name: `real${index}-${row[3] ?? 'none'}` })), async ({ row: [label, files, args, provider, model], name }) => {
    const address = addressOf(name);
    machine(name, files(address));
    const got = await start(name, args(address), provider ? terminal(provider, address) : {});
    if (!model.test(got)) wrong.push(`${label}: ${got}, expected ${model}`);
  });
  expect(wrong).toEqual([]);
}, 300_000);

it('keeps the choice made on each server from one launch to the next', async () => {
  const name = 'chain-openai';
  const address = addressOf(name);
  const files = machine(name, { user: OPENAI, project: OF_OPENAI });
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as object;
  const env = terminal('openai', address);
  const server = at(address);

  await start(name, ['-p', '/model custom-b', ...server], env);
  expect(read(files.project)).toEqual(OF_OPENAI);
  expect(read(files.user)).toEqual({ ...OPENAI, providerModels: { custom: 'custom-b' } });
  expect(await start(name, [...ASK, ...server], env)).toBe('custom-b');
  expect(await start(name, ASK, env)).toBe('gpt-6.2-sol');

  await start(name, ['provider', 'model', 'gpt-7-nova'], env);
  expect(read(files.project)).toEqual({ model: 'gpt-7-nova', modelProvider: 'openai' });
  expect(await start(name, ASK, env)).toBe('gpt-7-nova');
  expect(await start(name, [...ASK, ...server], env)).toBe('custom-b');
}, 300_000);

it('keeps a model chosen before any provider for the terminal where its family fits', async () => {
  const name = 'blank-openai';
  const files = machine(name, { user: {} });
  await start(name, ['provider', 'model', 'gpt-6.2-sol'], {});
  expect(JSON.parse(fs.readFileSync(files.user, 'utf8'))).toEqual({ model: 'gpt-6.2-sol' });
  expect(await start(name, ASK, terminal('openai', addressOf(name)))).toBe('gpt-6.2-sol');
  expect(await start(name, ASK, { GROK_API_KEY: 'test', GROK_BASE_URL: `${addressOf(name)}/v1` })).toMatch(/^grok-/);
}, 120_000);

it('says that a name is the one of another family, and sends it to the provider of the terminal all the same', async () => {
  const name = 'foreign';
  machine(name, { user: {} });
  // The address of OpenAI itself: the recorder blocks it.
  const text = await start(name, [...ASK, '-m', 'gemini-2.5-pro'], { OPENAI_API_KEY: 'test', CODEBUDDY_PROVIDER: 'openai' });
  expect(text).toContain('https://api.openai.com/v1/chat/completions');
  expect(text).not.toContain('generativelanguage');
  expect(text).toContain('gemini-2.5-pro looks like a model of Gemini (Google), not of OpenAI. It is sent as it is');
}, 120_000);
