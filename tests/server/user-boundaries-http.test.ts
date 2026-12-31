/** Several people on one authenticated server: scopes, owners, and what stays private. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { generateToken } from '../../src/server/auth/jwt.js';
import type { ApiScope } from '../../src/server/types.js';
import { CATALOGUE_JWT_SECRET, httpCall, startCatalogueServer, type CatalogueServer } from './catalogue-routes-http-harness.js';

const token = (sub: string, scopes: ApiScope[] | undefined, expires = '1h') => generateToken(
  { sub, ...(scopes ? { scopes } : {}), type: 'user' }, CATALOGUE_JWT_SECRET, expires);
const reader = token('reader', ['read']);
const alice = token('alice', ['chat', 'tools', 'tools:execute', 'memory', 'memory:write']);
const bob = token('bob', ['chat', 'tools', 'tools:execute', 'memory', 'memory:write']);
const workflow = { name: 'private-flow', version: '1', steps: [{ id: 'a', name: 'a', command: 'true' }] };

describe('user boundaries over HTTP', () => {
  let ctx: CatalogueServer;
  const call = async (who: string, method: string, route: string, body?: unknown) => {
    const response = await httpCall(ctx.baseUrl, who, method, route, body);
    return { ...response, json: () => JSON.parse(response.text) as Record<string, unknown> };
  };

  beforeAll(async () => {
    ctx = await startCatalogueServer({
      start: async (config) => {
        process.env.CODEBUDDY_MOBILE_PWA = 'true';
        return (await import('../../src/server/index.js')).startServer(config);
      },
    });
  }, 60_000);
  afterAll(async () => {
    await ctx?.restore();
    delete process.env.CODEBUDDY_MOBILE_PWA;
  });

  describe('A2A agents', () => {
    const register = (who: string, name: string, url: string) =>
      call(who, 'POST', '/api/a2a/agents/register', { name, url, card: { skills: [{ id: 'code-search' }] } });

    it('are registered, kept alive and removed by an admin only', async () => {
      expect((await register(reader, 'intruder', 'http://127.0.0.1:9')).status).toBe(403);
      expect((await register(ctx.token, 'spoke', 'http://192.0.2.20:4141')).status).toBe(200);
      expect((await call(reader, 'POST', '/api/a2a/agents/spoke/heartbeat')).status).toBe(403);
      expect((await call(reader, 'DELETE', '/api/a2a/agents/spoke')).status).toBe(403);
      expect((await call(ctx.token, 'POST', '/api/a2a/agents/spoke/heartbeat')).status).toBe(200);
      expect((await call(ctx.token, 'DELETE', '/api/a2a/agents/spoke')).status).toBe(200);
    });
    it('cannot point to host metadata or to something else than http', async () => {
      for (const url of ['http://169.254.169.254/latest', 'http://[fe80::1]/', 'file:///etc/hosts', 'http://u:p@host/', 'nonsense']) {
        expect((await register(ctx.token, 'odd', url)).status, url).toBe(400);
      }
    });
  });

  describe('workflows, ACP and canvas', () => {
    it('refuse changes from a read token', async () => {
      for (const [route, body] of [
        ['/api/workflows', { workflow }], ['/api/acp/sessions', { name: 'x' }], ['/__codebuddy__/canvas/push', { html: '<p>x</p>' }],
        ['/__codebuddy__/canvas/reset', {}],
      ] as const) expect((await call(reader, 'POST', route, body)).status, route).toBe(403);
      expect((await call(reader, 'GET', '/api/workflows')).status).toBe(200);
      expect((await call(token('fleet', ['fleet:listen']), 'GET', '/api/workflows')).status).toBe(403);
      // Checking a workflow changes nothing: reading is enough.
      expect((await call(reader, 'POST', '/api/workflows/validate', workflow)).status).toBe(200);
      for (const method of ['PUT', 'DELETE']) expect((await call(reader, method, '/api/workflows/validate')).status, method).toBe(403);
      expect((await call(token('fleet', ['fleet:listen']), 'POST', '/api/workflows/validate', workflow)).status).toBe(403);
    });
    it('keep a workflow for its author and the admin', async () => {
      const created = await call(alice, 'POST', '/api/workflows', { workflow });
      expect(created.status).toBe(201);
      const route = `/api/workflows/${String(created.json().id)}`;
      expect((await call(bob, 'GET', '/api/workflows')).text).not.toContain('private-flow');
      expect((await call(bob, 'GET', route)).status).toBe(404);
      expect((await call(bob, 'PUT', route, { workflow })).status).toBe(404);
      expect((await call(bob, 'DELETE', route)).status).toBe(404);
      expect((await call(alice, 'PUT', route, { workflow })).status).toBe(200);
      expect((await call(ctx.token, 'GET', route)).status).toBe(200);
      expect((await call(alice, 'DELETE', route)).status).toBe(200);
    });
    it('keep an ACP session for its author', async () => {
      expect((await call(alice, 'POST', '/api/acp/sessions', { name: 'alice-session' })).status).toBe(201);
      expect((await call(bob, 'GET', '/api/acp/sessions')).text).not.toContain('alice-session');
      expect((await call(bob, 'DELETE', '/api/acp/sessions/alice-session')).status).toBe(404);
      expect((await call(alice, 'GET', '/api/acp/sessions/alice-session')).status).toBe(200);
      expect((await call(alice, 'DELETE', '/api/acp/sessions/alice-session')).status).toBe(200);
    });
    it('bound the canvas snapshots', async () => {
      const first = String((await call(alice, 'POST', '/__codebuddy__/canvas/push', { html: '<p>first</p>' })).json().id);
      expect((await call(reader, 'GET', `/__codebuddy__/canvas/${first}`)).status).toBe(200);
      for (let i = 0; i < 50; i++) await call(alice, 'POST', '/__codebuddy__/canvas/push', { html: `<p>${i}</p>` });
      expect((await call(reader, 'GET', `/__codebuddy__/canvas/${first}`)).status).toBe(404);
      expect((await call(reader, 'GET', '/__codebuddy__/canvas/')).text).toContain('49');
    }, 30_000);
  });

  describe('memory', () => {
    it('gives each user a store of their own and the host store to admins', async () => {
      expect((await call(ctx.token, 'POST', '/api/memory', { key: 'host-note', content: 'host-private' })).status).toBe(201);
      expect((await call(alice, 'POST', '/api/memory', { key: 'alice-note', content: 'alice-private' })).status).toBe(201);
      for (const route of ['/api/memory', '/api/memory/export', '/api/memory/search?query=private']) {
        expect((await call(bob, 'GET', route)).text, route).not.toMatch(/host-private|alice-private/);
        const mine = (await call(alice, 'GET', route)).text;
        expect(mine, route).toContain('alice-private');
        expect(mine, route).not.toContain('host-private');
      }
      expect((await call(bob, 'GET', '/api/memory/alice-note')).status).toBe(404);
      expect((await call(bob, 'POST', '/api/memory/clear', {})).status).toBe(200);
      expect((await call(alice, 'GET', '/api/memory/alice-note')).status).toBe(200);
      expect((await call(ctx.token, 'GET', '/api/memory')).text).toContain('host-private');
    });
    it('opens the host store to the configured owner', async () => {
      process.env.CODEBUDDY_OWNER_USER_ID = 'alice';
      try {
        expect((await call(alice, 'GET', '/api/memory')).text).toContain('host-private');
        expect((await call(bob, 'GET', '/api/memory')).text).not.toContain('host-private');
      } finally {
        delete process.env.CODEBUDDY_OWNER_USER_ID;
      }
    });
    it('gives each user lessons of their own', async () => {
      const add = (who: string, content: string) => call(who, 'POST', '/api/lessons', { content, category: 'RULE' });
      const host = String((await add(ctx.token, 'host-lesson')).json().id);
      const mine = String((await add(alice, 'alice-lesson')).json().id);
      expect((await call(alice, 'GET', '/api/lessons')).text).toContain('alice-lesson');
      for (const who of [alice, bob]) {
        expect((await call(who, 'GET', '/api/lessons')).text).not.toContain('host-lesson');
        expect((await call(who, 'GET', `/api/lessons/${host}`)).status).toBe(404);
        expect((await call(who, 'PUT', `/api/lessons/${host}`, { content: 'x' })).status).toBe(404);
        expect((await call(who, 'DELETE', `/api/lessons/${host}`)).status).toBe(404);
      }
      expect((await call(bob, 'GET', '/api/lessons')).text).not.toContain('alice-lesson');
      expect((await call(bob, 'DELETE', `/api/lessons/${mine}`)).status).toBe(404);
      expect((await call(ctx.token, 'GET', '/api/lessons')).text).toContain('host-lesson');
      expect((await call(ctx.token, 'GET', '/api/lessons')).text).not.toContain('alice-lesson');
      process.env.CODEBUDDY_OWNER_USER_ID = 'alice';
      try {
        expect((await call(alice, 'GET', '/api/lessons')).text).toContain('host-lesson');
      } finally {
        delete process.env.CODEBUDDY_OWNER_USER_ID;
      }
    });
    it.each(['/ws', '/desktop'])('enters the prompt of the owner on %s (others: agent-owner-only.test.ts)', async (route) => {
      const prompts: string[] = [];
      const model = http.createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
          if (body.includes('"messages"')) prompts.push(body);
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end('{"error":{"message":"test model"}}');
        });
      });
      await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
      process.env.OLLAMA_HOST = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
      process.env.OLLAMA_MODEL = 'qa-model';
      const promptFor = async (who: string): Promise<string> => {
        prompts.length = 0;
        const query = route === '/desktop' ? `?token=${encodeURIComponent(who)}` : '';
        const ws = new WebSocket(`${ctx.baseUrl.replace('http', 'ws')}${route}${query}`);
        await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
        try {
          if (route === '/ws') {
            ws.send(JSON.stringify({ type: 'authenticate', payload: { token: who } }));
            await new Promise<void>((done) => ws.on('message', (data) => { if (String(data).includes('"authenticated"')) done(); }));
            ws.send(JSON.stringify({ type: 'chat', payload: { message: 'explain this repository please' } }));
          } else {
            ws.send(JSON.stringify({ type: 'session.start', payload: { prompt: 'explain this repository please' } }));
          }
          await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(0), { timeout: 25_000 });
          return prompts.join('\n');
        } finally {
          ws.close();
        }
      };
      try {
        // Without a configured owner, every valid token is the owner's (docs/mobile-pwa.md).
        expect(await promptFor(alice)).toContain('host-private');
        process.env.CODEBUDDY_OWNER_USER_ID = 'alice';
        expect(await promptFor(alice)).toContain('host-private');
      } finally {
        for (const name of ['CODEBUDDY_OWNER_USER_ID', 'OLLAMA_HOST', 'OLLAMA_MODEL']) delete process.env[name];
        model.closeAllConnections();
        await new Promise((done) => model.close(done));
      }
    }, 90_000);
    it('stays out of the prompt of the agent shared by HTTP users', async () => {
      process.env.OLLAMA_HOST = 'http://127.0.0.1:9';
      const { createServerAgent } = await import('../../src/server/agent-adapter.js');
      const prompt = async (options?: { sharedByUsers: boolean }) => {
        const agent = await createServerAgent(options);
        try {
          return JSON.stringify(agent.exportConversationState?.().messages[0]);
        } finally {
          agent.dispose?.();
        }
      };
      try {
        expect(await prompt()).toContain('host-private');
        expect(await prompt({ sharedByUsers: true })).not.toContain('host-private');
      } finally {
        delete process.env.OLLAMA_HOST;
      }
    }, 60_000);
  });

  describe('mobile pages', () => {
    const remote = async (route: string, bearer?: string, method = 'GET') => (await fetch(`${ctx.baseUrl}/__codebuddy__/mobile${route}`, {
      // A forwarded request is not a direct local one.
      method, headers: { 'X-Forwarded-For': '203.0.113.7', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    })).status;
    const photo = `/album/${'a'.repeat(64)}`;

    it('ask for a token on the status page', async () => {
      expect(await remote('/status')).toBe(401);
      expect(await remote('/status', alice)).toBe(200);
      expect(await remote('/health')).toBe(200);
    });
    it('ask for the chat scope on photos and conversations', async () => {
      for (const route of ['/album', '/history', '/status']) expect(await remote(route, reader), route).toBe(403);
      expect(await remote(photo, reader, 'DELETE')).toBe(403);
      expect(await remote('/forward', token('fleet', ['fleet:listen']), 'POST')).toBe(403);
      expect(await remote('/album', alice)).toBe(200);
      expect(await remote(photo, alice, 'DELETE')).toBe(404);
    });
  });

  describe('desktop WebSocket', () => {
    const open = (bearer: string) => new Promise<{ ws?: WebSocket; status?: number }>((resolve) => {
      const ws = new WebSocket(`${ctx.baseUrl.replace('http', 'ws')}/desktop?token=${encodeURIComponent(bearer)}`);
      ws.once('open', () => resolve({ ws }));
      ws.once('unexpected-response', (_request, response) => resolve({ status: response.statusCode }));
      ws.on('error', () => undefined);
    });
    const closeCode = (ws: WebSocket) => new Promise<number>((resolve) => ws.once('close', resolve));

    it('refuses an empty scope list, accepts chat and a legacy token', async () => {
      expect((await open(token('nobody', []))).status).toBe(403);
      for (const bearer of [alice, token('legacy', undefined)]) {
        const { ws } = await open(bearer);
        expect(ws).toBeDefined();
        ws?.close();
      }
    });
    it('closes when a frame arrives after the token expired', async () => {
      const { ws } = await open(token('brief', ['chat'], '1s'));
      const closed = closeCode(ws!);
      await new Promise((done) => setTimeout(done, 1_600));
      ws!.send(JSON.stringify({ type: 'session.list' }));
      expect(await closed).toBe(1008);
    });
  });

  it('serves run artifacts of a named run only', async () => {
    const { RunStore, getActiveRunStore, setActiveRunStore } = await import('../../src/observability/run-store.js');
    const { activeTokens } = await import('../../src/server/routes/mobile.js');
    const previous = getActiveRunStore();
    const runs = path.join(ctx.tempRoot, 'store', 'runs');
    const store = new RunStore(runs);
    setActiveRunStore(store);
    activeTokens.set('qa-mobile', { deviceLabel: 'qa', expiresAt: Date.now() + 60_000 });
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(path.join(runs, 'run_1', 'artifacts', 'ok.txt'), 'expected');
    write(path.join(ctx.tempRoot, 'elsewhere', 'artifacts', 'secret.txt'), 'outside');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(ctx.tempRoot, 'elsewhere', 'artifacts', 'secret.txt'), path.join(runs, 'run_1', 'artifacts', 'link.txt'));
    }
    const read = async (route: string) => {
      const response = await fetch(`${ctx.baseUrl}/api/mobile/runs/${route}`, { headers: { Authorization: 'Bearer qa-mobile' } });
      return { status: response.status, text: await response.text() };
    };
    try {
      expect(await read('run_1/artifacts/ok.txt')).toMatchObject({ status: 200, text: expect.stringContaining('expected') });
      for (const route of ['..%2F..%2Felsewhere/artifacts/secret.txt', 'run_1/artifacts/link.txt']) {
        const answer = await read(route);
        expect(answer.text, route).not.toContain('outside');
        expect(answer.status, route).not.toBe(200);
      }
    } finally {
      activeTokens.delete('qa-mobile');
      setActiveRunStore(previous);
      store.dispose();
    }
  });
});
