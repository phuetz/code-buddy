/**
 * The public catalogue (models.dev) is read by a model menu and by `buddy models
 * refresh`, never by a session. The shipped copy is refreshed after a day: these
 * tests set the clock, so that they do not pass only while that copy is young.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import shipped from '../../src/config/data/public-model-catalog.json' with { type: 'json' };
import { refreshModelChoices } from '../../src/config/model-choices.js';
import { PUBLIC_CATALOG_URL } from '../../src/config/public-model-catalog.js';
import { NETWORK_RECORDER } from '../helpers/network-recorder.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const HOUR = 3_600_000;
const AGES = [['an hour old', HOUR], ['two days old', 48 * HOUR], ['a year old', 365 * 24 * HOUR]] as const;
const dateAt = (age: number) => Date.parse(shipped.fetchedAt) + age;

let root: string;
// Startup removes `codebuddy*` temporary folders older than a day. A session whose clock runs a
// year ahead finds them all old, including the profiles of the tests running next to it.
let sessionTmp: string;
beforeAll(() => {
  root = fs.realpathSync(makeTmpDir('catalog-age-'));
  sessionTmp = path.join(root, 'tmp');
  fs.mkdirSync(sessionTmp);
});
afterAll(async () => { await removeTmpDirAsync(root); });

describe('an open menu', () => {
  const asked: string[] = [];
  beforeEach(() => {
    asked.length = 0;
    vi.stubEnv('HOME', fs.mkdtempSync(path.join(root, 'home-')));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      asked.push(String(input instanceof Request ? input.url : input));
      return new Response('{}', { status: 503 });
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const LOCAL: Array<[string, Record<string, string>, string]> = [
    ['OPENAI_BASE_URL', { OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', OPENAI_API_KEY: 'test' }, 'http://127.0.0.1:9/v1'],
    ['OPENAI_BASE_URL on the private network', { OPENAI_BASE_URL: 'http://server.lan:8000/v1', OPENAI_API_KEY: 'test' }, 'http://server.lan:8000/v1'],
    ['OLLAMA_HOST', { OLLAMA_HOST: 'http://127.0.0.1:9' }, 'http://127.0.0.1:9/v1'],
    ['--base-url', {}, 'http://127.0.0.1:9/v1'],
  ];
  it.each(AGES.flatMap(([label, age]) => LOCAL.map(([name, env, baseURL]) => [label, name, age, env, baseURL] as const)))(
    'does not read a catalogue %s for a local server named by %s', async (_label, _name, age, env, baseURL) => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      vi.useFakeTimers({ now: dateAt(age), toFake: ['Date'] });
      await refreshModelChoices({ apiKey: 'test', baseURL, model: 'served' });
      expect(asked.filter(url => url.startsWith(PUBLIC_CATALOG_URL))).toEqual([]);
    });

  it.each(AGES)('reads it for a hosted service only when it is more than a day old (%s)', async (_label, age) => {
    vi.useFakeTimers({ now: dateAt(age), toFake: ['Date'] });
    await refreshModelChoices({ apiKey: 'test', baseURL: 'https://api.openai.com/v1', model: 'gpt-6.1-terra' });
    expect(asked).toContain('https://api.openai.com/v1/models');
    expect(asked.includes(PUBLIC_CATALOG_URL)).toBe(age > 24 * HOUR);
  });
});

describe('a session', () => {
  const server = http.createServer((request, response) => {
    request.resume();
    if (!request.url?.endsWith('/chat/completions')) { response.writeHead(404); response.end('{}'); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'x', model: 'served', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  beforeAll(async () => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); });
  afterAll(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });

  it.each(AGES.flatMap(([label, age]) => [['-p'], ['goal']].map(([command]) => [command!, label, age] as const)))(
    '%s sends nothing but its own requests with a catalogue %s', async (command, _label, age) => {
      const home = fs.mkdtempSync(path.join(root, 'session-'));
      const repository = path.resolve('.');
      const outside = path.join(home, 'outside.txt');
      fs.writeFileSync(path.join(home, 'recorder.mjs'), NETWORK_RECORDER);
      fs.writeFileSync(path.join(home, 'clock.mjs'), `
        const Real = Date; const shift = ${dateAt(age)} - Real.now();
        globalThis.Date = class extends Real { constructor(...args) { if (args.length) super(...args); else super(Real.now() + shift); } static now() { return Real.now() + shift; } };`);
      const load = (file: string) => `--import=${pathToFileURL(path.join(home, file)).href}`;
      const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(repository, 'node_modules/tsx/dist/loader.mjs')).href, path.join(repository, 'src/index.ts'),
        ...(command === '-p' ? ['-p', 'Say hello.', '--max-tool-rounds', '1', '-m', 'served'] : ['-m', 'served', 'goal', 'say hello', '--max-turns', '1'])], {
        cwd: home, stdio: 'ignore', env: {
          PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: sessionTmp, TEMP: sessionTmp, TMP: sessionTmp, SystemRoot: process.env.SystemRoot,
          NODE_OPTIONS: `${load('recorder.mjs')} ${load('clock.mjs')}`, ESSAI_SORTIES: outside, CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1',
          OPENAI_API_KEY: 'test', OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        },
      });
      await once(child, 'close');
      expect(fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : '').toBe('');
    }, 90_000);
});
