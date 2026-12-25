/**
 * `buddy --base-url <local server> -m <model> -p …` names everything a local
 * server needs: it must start without a key. A hosted address still needs one.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const repository = path.resolve('.');
let home: string;
let server: http.Server;
let asked: Array<{ url: string; authorization?: string; body: string }>;
let ollama: boolean;

beforeEach(async () => {
  home = makeTmpDir('adresse-locale-');
  fs.mkdirSync(path.join(home, 'projet'));
  asked = [];
  server = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += String(part);
    const url = req.url ?? '';
    if (url === '/api/tags') {
      res.writeHead(ollama ? 200 : 404, { 'content-type': 'application/json' });
      return void res.end(ollama ? JSON.stringify({ models: [{ name: 'modele-essai' }] }) : '{}');
    }
    if (url.endsWith('/chat/completions')) {
      asked.push({ url, authorization: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return void res.end(`data: ${JSON.stringify({ id: 'x', model: 'modele-essai', choices: [{ index: 0, delta: { role: 'assistant', content: 'Réponse locale.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }
    if (url === '/api/chat') {
      asked.push({ url, authorization: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      return void res.end(`${JSON.stringify({ model: 'modele-essai', message: { role: 'assistant', content: 'Réponse locale.' }, done: true, done_reason: 'stop' })}\n`);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await removeTmpDirAsync(home);
});

async function buddy(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
    // No Ollama of this machine may answer in place of the one of the test.
    OLLAMA_HOST: '', CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'error',
  };
  const child = spawn(process.execPath, [path.join(repository, 'node_modules/tsx/dist/cli.mjs'), path.join(repository, 'src/index.ts'),
    '-p', 'Dis bonjour.', '--max-tool-rounds', '2', ...args], { cwd: path.join(home, 'projet'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', part => { stdout += String(part); });
  child.stderr.on('data', part => { stderr += String(part); });
  const [code] = await once(child, 'exit') as [number];
  return { code, stdout, stderr };
}
const address = () => `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

describe('--base-url with -m, without a key', () => {
  it.each([true, false])('starts on a local server (Ollama: %s)', async (isOllama) => {
    ollama = isOllama;
    const result = await buddy('--base-url', address(), '-m', 'modele-essai');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Réponse locale.');
    expect(asked.length).toBeGreaterThan(0);
    expect(JSON.parse(asked[0]!.body)).toMatchObject({ model: 'modele-essai' });
    // Nothing of this choice is kept.
    const saved = path.join(home, '.codebuddy', 'user-settings.json');
    if (fs.existsSync(saved)) expect(fs.readFileSync(saved, 'utf8')).not.toContain(address());
  }, 90_000);

  it('still asks for a provider on a hosted address, and when no model is named', async () => {
    ollama = false;
    for (const args of [['--base-url', 'https://exemple.invalid/v1', '-m', 'modele-essai'], ['--base-url', address()]]) {
      const result = await buddy(...args);
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.stderr, args.join(' ')).toMatch(/onboard|doctor/);
    }
    expect(asked).toEqual([]);
  }, 120_000);
});
