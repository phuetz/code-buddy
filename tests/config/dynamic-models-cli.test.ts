import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('runs the native ESM CLI from refresh to disk to roles/list without inference', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cb-models-cli-'));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ models: [{ name: 'future-cli:latest' }] }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const env = {
      PATH: process.env.PATH, HOME: home, CODEBUDDY_HOME: home,
      CODEBUDDY_PROVIDER: 'ollama', CODEBUDDY_DYNAMIC_MODELS: 'true',
      OLLAMA_HOST: `http://127.0.0.1:${port}`,
    };
    const run = (...args: string[]) => promisify(execFile)(process.execPath,
      ['node_modules/tsx/dist/cli.mjs', 'src/index.ts', 'models', ...args], { env, timeout: 15000 });
    expect((await run('refresh')).stdout).toContain('ollama: 1 modèles [network]');
    const dir = join(home, '.codebuddy/models-cache');
    const paths = await readdir(dir);
    expect(paths).toHaveLength(1);
    expect(JSON.parse(await readFile(join(dir, paths[0]!), 'utf8')).models).toEqual([{ id: 'future-cli:latest' }]);
    expect((await run('roles')).stdout).toContain('principal: future-cli:latest [ollama; discovered]');
    expect((await run('list')).stdout).toContain('future-cli:latest [découvert]');
    expect(requests).toEqual(['GET /api/tags']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true });
  }
}, 30000);

for (const provider of ['openai', 'ollama']) {
  it(`envoie le vrai chat CLI à un modèle conversationnel du catalogue ${provider} de la revue`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'cb-models-session-'));
    const allowed = provider === 'openai' ? ['gpt-4o', 'o4-mini'] : ['gemma4:12b', 'llama3.1:8b'];
    const requests: Array<{ method?: string; path?: string; model?: string; status: number }> = [];
    const replies: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const body = raw ? JSON.parse(raw) as { model?: string; stream?: boolean } : {};
      const chat = req.url === '/v1/chat/completions' || req.url === '/api/chat';
      const status = chat && !allowed.includes(body.model ?? '') ? 400 : 200;
      requests.push({ method: req.method, path: req.url, model: body.model, status });
      res.statusCode = status;
      if (status === 400) { res.end(JSON.stringify({ error: 'unsupported model' })); return; }
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: ['gemma4:12b', 'llama3.1:8b', 'nomic-embed-text:latest'].map(name => ({ name })) }));
      } else if (req.url?.endsWith('/models')) {
        res.end(JSON.stringify({ data: ['whisper-1', 'tts-1', 'text-embedding-3-large', 'omni-moderation-latest', ...allowed].map(id => ({ id })) }));
      } else if (req.url === '/api/show') {
        res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'test.context_length': 32768 } }));
      } else if (chat) {
        const content = 'OK-CATALOGUE';
        replies.push(content);
        if (req.url === '/api/chat') {
          res.setHeader('content-type', 'application/x-ndjson');
          res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content }, done: true, eval_count: 2, prompt_eval_count: 10 }) + '\n');
        } else if (body.stream) {
          res.setHeader('content-type', 'text/event-stream');
          res.end(`data: ${JSON.stringify({ id: 'review', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'review', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        } else {
          res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
        }
      } else res.end('{}');
    });
    const outputs: Array<{ args: string[]; stdout: string; stderr: string }> = [];
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const env = {
        PATH: process.env.PATH, HOME: home, CODEBUDDY_HOME: home,
        CODEBUDDY_PROVIDER: provider, CODEBUDDY_DYNAMIC_MODELS: 'true',
        OPENAI_API_KEY: 'test', OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
        OLLAMA_HOST: `http://127.0.0.1:${port}`, CODEBUDDY_PROVIDER_FALLBACK: 'false',
      };
      const run = async (...args: string[]) => {
        const result = await promisify(execFile)(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/index.ts', ...args], { env, timeout: 60000 });
        outputs.push({ args, ...result });
        return result;
      };
      await run('models', 'refresh', provider, '--force');
      const result = await run('-p', 'Réponds uniquement OK-CATALOGUE', '--output-format', 'text');
      expect(result.stdout).toContain('OK-CATALOGUE');
      const chatRequests = requests.filter(request => request.path === '/v1/chat/completions' || request.path === '/api/chat');
      expect(chatRequests.length).toBeGreaterThan(0);
      for (const request of chatRequests) {
        expect(allowed).toContain(request.model);
        expect(request.status).toBe(200);
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (process.env.CODEBUDDY_MODEL_REVIEW_PROOFS) {
        await writeFile(join(process.env.CODEBUDDY_MODEL_REVIEW_PROOFS, `session-${provider}.json`), JSON.stringify({ provider, outputs, requests, replies }, null, 2));
      }
      await rm(home, { recursive: true });
    }
  }, 120000);
}

it('prévoit des délais suffisants pour le chat CLI', async () => {
  const source = await readFile('tests/config/dynamic-models-cli.test.ts', 'utf8');
  expect(source).toMatch(/env, timeout: 6\d{4} }\);/);
  expect(source).toMatch(/}, 12\d{4}\);/);
});
