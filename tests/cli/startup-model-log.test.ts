import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

const root = resolve('.');

describe('journal du modèle choisi au démarrage', () => {
  it.each(['option', 'réglage'])('annonce le modèle envoyé au fournisseur depuis %s', async (source) => {
    const home = mkdtempSync(join(tmpdir(), 'journal-modele-'));
    const cwd = join(home, 'projet');
    mkdirSync(cwd);
    mkdirSync(join(home, '.codebuddy'));
    const model = 'qwen3:4b-instruct';
    if (source === 'réglage') writeFileSync(join(home, '.codebuddy/user-settings.json'), JSON.stringify({ model, defaultModel: model }));
    const sent: string[] = [];
    let child: ChildProcess | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      if (!req.url?.includes('/chat/completions') && !req.url?.includes('/api/chat')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: model }], data: [{ id: model }] }));
        return;
      }
      const request = JSON.parse(body);
      sent.push(request.model);
      if (req.url?.includes('/api/chat')) {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(JSON.stringify({ model, message: { role: 'assistant', content: 'OK' }, done: true, prompt_eval_count: 12, eval_count: 1 }) + '\n');
        return;
      }
      if (!request.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 1 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`);
    });
    try {
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Port manquant');
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR,
        XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
        CODEBUDDY_PROVIDER: 'ollama', OLLAMA_HOST: `http://127.0.0.1:${address.port}`,
        CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'info',
        CODEBUDDY_PROVIDER_FALLBACK: 'false',
      };
      child = spawn(process.execPath, [join(root, 'node_modules/tsx/dist/cli.mjs'), join(root, 'src/cli-boot.ts'),
        '-p', 'Réponds uniquement OK.', ...(source === 'option' ? ['--model', model] : []),
        '--max-tool-rounds', '1', '--no-self-heal', '--no-cache', '--output-format', 'json'],
      { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      timeout = setTimeout(() => child?.kill('SIGKILL'), 50_000);
      let stdout = ''; let stderr = '';
      child.stdout?.on('data', d => { stdout += String(d); }); child.stderr?.on('data', d => { stderr += String(d); });
      const [code] = await once(child, 'close');
      expect(code, stderr).toBe(0);
      expect(sent).toEqual([model]);
      const transcript = stdout + stderr;
      expect(transcript).not.toContain('default model: qwen2.5-coder:7b');
      const diagnosticLog = readFileSync(join(home, '.codebuddy/logs/codebuddy.log'), 'utf8');
      expect(diagnosticLog).toContain(`Selected model: ${model}`);
      expect(stdout).not.toContain('Selected model:');
      expect(stdout).toContain(`"model":"${model}"`);
    } finally {
      clearTimeout(timeout);
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL'); await once(child, 'close');
      }
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
