/**
 * Once an owner is configured, the agent and its tools are theirs alone. One
 * check per way in: the owner is accepted, another user is refused before any
 * agent exists, and nothing changes when no owner is configured.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createApiKey } from '../../src/server/auth/api-keys.js';
import { createAccessToken, generateToken, verifyToken } from '../../src/server/auth/jwt.js';
import type { ApiScope } from '../../src/server/types.js';
import { makeTmpDir, removeTestDirAsync } from '../helpers/tmp.js';
import { CATALOGUE_JWT_SECRET, httpCall, startCatalogueServer, type CatalogueServer } from './catalogue-routes-http-harness.js';

const created = vi.hoisted(() => ({ agents: 0 }));
vi.mock('../../src/server/agent-adapter.js', async (original) => {
  const actual = await original<typeof import('../../src/server/agent-adapter.js')>();
  return { ...actual, createServerAgent: (...args: Parameters<typeof actual.createServerAgent>) => {
    created.agents++;
    return actual.createServerAgent(...args);
  } };
});

const scopes: ApiScope[] = ['chat', 'chat:stream', 'read', 'tools', 'tools:execute', 'memory', 'sessions'];
const token = (sub: string, claims: object = {}) => generateToken({ sub, scopes, type: 'user', ...claims }, CATALOGUE_JWT_SECRET, '1h');
const ownerToken = token('account-one');
const readerToken = token('account-two');
const REFUSED = /reserved for its owner/;

/** A model that speaks both the Ollama and the OpenAI protocols, and keeps what it receives. */
async function fakeModel() {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (!body.includes('"messages"')) {
        response.writeHead(404).end();
        return;
      }
      requests.push(body);
      const message = { role: 'assistant', content: 'an answer' };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(request.url?.includes('/v1/')
        ? JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message, finish_reason: 'stop' }] })
        : `${JSON.stringify({ model: 'm', message, done: true, done_reason: 'stop' })}\n`);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    requests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

/** `/ws`, authenticated unless `auth` is absent; `ask` resolves with the frames that answer one message. */
async function openWs(base: string, auth?: object, headers: Record<string, string> = {}) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers });
  const frames: string[] = [];
  ws.on('message', (data) => frames.push(String(data)));
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  const ask = async (message: object, until: RegExp) => {
    const from = frames.length;
    ws.send(JSON.stringify(message));
    await vi.waitFor(() => expect(frames.slice(from).join()).toMatch(until), { timeout: 40_000 });
    return frames.slice(from).join();
  };
  const authenticate = (payload: object) => ask({ type: 'authenticate', payload }, /"authenticated"/);
  if (auth) await authenticate(auth);
  return { ask, authenticate, frames, close: () => ws.close() };
}
const chat = (message: string, extra: object = {}) => ({ type: 'chat', payload: { message, stream: false, ...extra } });
const ANSWER = /an answer|"error"/;

/** The status of the upgrade, or the first answer of the agent. */
async function desktop(base: string, who: string): Promise<string> {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/desktop?token=${encodeURIComponent(who)}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), 40_000);
    const end = (result: string) => { clearTimeout(timer); ws.close(); resolve(result); };
    let frames = '';
    ws.on('error', () => undefined);
    ws.once('unexpected-response', (_request, response) => end(`refused ${response.statusCode} ${response.statusMessage}`));
    ws.once('open', () => ws.send(JSON.stringify({ type: 'session.start', payload: { prompt: 'hello there' } })));
    ws.on('message', (data) => { frames += String(data); if (ANSWER.test(frames)) end(frames); });
  });
}

const message = { messages: [{ role: 'user', content: 'hello there' }] };
type Way = [name: string, use: (base: string, who: string) => Promise<string>];
const route = (method: string, url: string, body?: unknown): Way => [`${method} ${url}`, async (base, who) => {
  // Not httpCall: the first turn of a cold server can take longer than its limit.
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { Authorization: `Bearer ${who}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(40_000),
  });
  const [status, text] = [response.status, await response.text()];
  return status === 403 ? `refused 403 ${text}` : `accepted ${status}`;
}];
const socket = (name: string, frame: object, until: RegExp): Way => [name, async (base, who) => {
  const ws = await openWs(base, { token: who });
  try {
    return await ws.ask(frame, until);
  } finally {
    ws.close();
  }
}];
const WAYS: Way[] = [
  route('POST', '/api/chat', message),
  route('POST', '/api/chat', { ...message, stream: true }),
  route('GET', '/v1/models'),
  route('POST', '/api/chat/completions', message),
  route('POST', '/v1/chat/completions', message),
  route('GET', '/api/tools'),
  route('POST', '/api/tools/list_directory/execute', { parameters: { path: '.' }, confirmed: true }),
  route('POST', '/api/tools/batch', { tools: [{ name: 'list_directory', parameters: { path: '.' } }] }),
  route('GET', '/api/workflows'),
  route('POST', '/api/workflows/none/run', {}),
  route('POST', '/api/acp/send', { agentId: 'none', message: { role: 'user', parts: [] } }),
  route('POST', '/api/acp/request', { agentId: 'none' }),
  route('GET', '/api/cloud/tasks'),
  route('POST', '/api/cloud/tasks', {}),
  route('POST', '/__codebuddy__/mobile/sessions/none/continue', { message: 'hello there' }),
  socket('/ws stream', chat('hello there', { stream: true }), /stream_end|"error"/),
  socket('/ws chat', chat('hello there'), ANSWER),
  socket('/ws chat with a fleet peer', chat('hello there', { assistant: 'peer', peerId: 'none' }), /"error"/),
  socket('/ws execute_tool', { type: 'execute_tool', payload: { name: 'list_directory', parameters: { path: '.' } } }, /tool_result|"error"/),
  ['/desktop', async (base, who) => desktop(base, who)],
];

/** What the owner did, planned or configured. The whole list is read in owner-gate-inventory.test.ts. */
const SECONDARY: Way[] = [
  ...[
    '/api/identity', '/api/identity/prompt', '/api/runs', '/api/runs/none/trajectory', '/api/status', '/api/fleet/peers', '/api/cron/jobs',
    '/api/heartbeat/status', '/api/groups/list', '/api/hub/installed', '/api/auth-profiles', '/api/notifications/preferences',
    '/__codebuddy__/canvas/', '/__codebuddy__/a2ui/', '/__codebuddy__/mobile/album',
  ].map((url) => route('GET', url)),
  route('POST', '/__codebuddy__/canvas/reset', {}),
  route('POST', '/__codebuddy__/mobile/forward', {}),
  socket('/ws confirmation_response', { type: 'confirmation_response', payload: { id: 'none', approved: true } }, /"error"/),
];

describe('the agent belongs to the owner of the server', () => {
  let ctx: CatalogueServer;
  let model: Awaited<ReturnType<typeof fakeModel>>;
  beforeAll(async () => {
    model = await fakeModel();
    ctx = await startCatalogueServer({
      start: async (config) => {
        Object.assign(process.env, { CODEBUDDY_MOBILE_PWA: 'true', OLLAMA_HOST: model.url, OLLAMA_MODEL: 'qa-model' });
        return (await import('../../src/server/index.js')).startServer(config);
      },
    });
  }, 90_000);
  afterAll(async () => {
    await ctx?.restore();
    for (const name of ['CODEBUDDY_MOBILE_PWA', 'OLLAMA_HOST', 'OLLAMA_MODEL']) delete process.env[name];
    await model.close();
  });
  beforeEach(() => {
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'account-one');
    created.agents = 0;
    model.requests.length = 0;
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(WAYS)('%s', async (_name, use) => {
    const denial = await use(ctx.baseUrl, readerToken);
    expect(denial).toMatch(REFUSED);
    expect(denial).toContain(_name.startsWith('/ws') ? 'FORBIDDEN' : 'refused 403');
    expect(created.agents).toBe(0);
    expect(model.requests).toEqual([]);
    const refused = /refused|reserved for its owner/;
    const owner = await use(ctx.baseUrl, ownerToken);
    expect(owner).not.toMatch(refused);
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', undefined);
    expect(await use(ctx.baseUrl, readerToken)).not.toMatch(refused);
  }, 120_000);

  it('leaves a personal session untouched when refusing a turn', async () => {
    const who = token('guest', { scopes: [...scopes, 'sessions:write'] });
    const createdSession = await httpCall(ctx.baseUrl, who, 'POST', '/api/sessions', { name: 'mine' });
    expect(createdSession.status).toBe(201);
    const { id } = JSON.parse(createdSession.text);
    const read = () => httpCall(ctx.baseUrl, who, 'GET', `/api/sessions/${id}`);
    const before = await read();
    expect(before.status).toBe(200);
    const ws = await openWs(ctx.baseUrl, { token: who });
    try {
      expect(await ws.ask(chat('hello', { sessionId: id, stream: true }), /stream_end|"error"/)).toMatch(REFUSED);
      expect(created.agents).toBe(0);
      expect(model.requests).toEqual([]);
      expect(JSON.parse((await read()).text).messages).toEqual(JSON.parse(before.text).messages);
    } finally {
      ws.close();
    }
  });

  it('knows the owner by an API key, by the paired phone, and an administrator', async () => {
    const key = createApiKey({ name: 'qa', userId: 'account-one', scopes }).key;
    const others = createApiKey({ name: 'qa', userId: 'account-two', scopes }).key;
    const phone = token('device-1', { identity: 'owner' });
    for (const [who, status] of [[key, 200], [others, 403], [phone, 200], [ctx.token, 200]] as const) {
      expect((await httpCall(ctx.baseUrl, who, 'GET', '/api/tools')).status).toBe(status);
    }
    for (const [auth, refused] of [[{ apiKey: key }, false], [{ apiKey: others }, true], [{ token: phone }, false]] as const) {
      const ws = await openWs(ctx.baseUrl, auth);
      expect(REFUSED.test(await ws.ask({ type: 'execute_tool', payload: { name: 'list_directory' } }, /tool_result|"error"/))).toBe(refused);
      ws.close();
    }
    expect(await desktop(ctx.baseUrl, phone)).toContain('an answer');
  }, 60_000);

  it('does not give the conversation of one person to the next on the same socket', async () => {
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', undefined);
    const ws = await openWs(ctx.baseUrl, { token: ownerToken });
    try {
      await ws.ask(chat('account-one-private words'), ANSWER);
      await ws.authenticate({ token: token('account-one', { type: 'user' }) });
      await ws.ask(chat('and then'), ANSWER);
      // The same person renewing a token keeps the conversation.
      expect(model.requests.at(-1)).toContain('account-one-private');
      await ws.authenticate({ token: readerToken });
      await ws.ask(chat('what was said'), ANSWER);
      expect(model.requests.at(-1)).toContain('what was said');
      expect(model.requests.at(-1)).not.toContain('account-one-private');
      await ws.authenticate({ token: ownerToken });
      vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'account-one');
      expect(await ws.ask(chat('hello there'), ANSWER)).toContain('an answer');
      await ws.authenticate({ token: readerToken });
      expect(await ws.ask(chat('hello there'), ANSWER)).toMatch(REFUSED);
    } finally {
      ws.close();
    }
  }, 60_000);

  it('tells a user from a key or a device of the same name', async () => {
    const otherToken = token('account-three');
    const { getGatewayPairingStore, resetGatewayPairingStore } = await import('../../src/gateway/device-pairing.js');
    resetGatewayPairingStore();
    vi.stubEnv('CODEBUDDY_GATEWAY_REQUIRE_PAIRING', 'true');
    const pairing = getGatewayPairingStore({ dir: path.join(ctx.tempRoot, 'pairing') });
    pairing.requestPairing({ deviceId: 'account-three' });
    const device = { deviceId: 'account-three', deviceToken: pairing.approve('account-three', { scopes: ['chat', 'admin'] }).token };
    const key = { token: createAccessToken('account-three', scopes, CATALOGUE_JWT_SECRET) };
    try {
      for (const next of [device, key]) {
        for (const owner of [undefined, 'account-three']) {
          vi.stubEnv('CODEBUDDY_OWNER_USER_ID', owner);
          const ws = await openWs(ctx.baseUrl, { token: otherToken });
          await ws.ask(chat('account-three-private words'), ANSWER);
          await ws.authenticate(next);
          await ws.ask(chat('what was said'), ANSWER);
          expect(model.requests.at(-1)).toContain('what was said');
          expect(model.requests.at(-1)).not.toContain('account-three-private');
          ws.close();
        }
      }
      // Nor the conversation of the user with the companion, kept on disk.
      const companion = { assistant: 'companion' };
      const user = await openWs(ctx.baseUrl, { token: otherToken });
      await user.ask(chat('otherToken-companion words', companion), ANSWER);
      user.close();
      const other = await openWs(ctx.baseUrl, device);
      await other.ask(chat('what was said', companion), ANSWER);
      expect(model.requests.at(-1)).toContain('what was said');
      expect(model.requests.at(-1)).not.toContain('otherToken-companion');
      other.close();
    } finally {
      resetGatewayPairingStore();
    }
  }, 60_000);

  it('refuses a token that names nobody', async () => {
    for (const sub of [undefined, '', '  ', 7]) {
      const nobody = token(sub as string);
      expect(verifyToken(nobody, CATALOGUE_JWT_SECRET)).toBeNull();
      expect((await httpCall(ctx.baseUrl, nobody, 'GET', '/api/docs')).status).toBe(401);
      const ws = await openWs(ctx.baseUrl);
      expect(await ws.ask({ type: 'authenticate', payload: { token: nobody } }, /"authenticated"|"error"/)).toContain('AUTH_FAILED');
      ws.close();
      expect(await desktop(ctx.baseUrl, nobody)).toBe('refused 401 invalid token');
    }
  });

  it.each([['the confirmations', undefined], ['the shared questions', 'true']])('shows %s of the owner to the owner alone', async (_name, questions) => {
    const { unwireMobileConfirmationBridge, wireMobileConfirmationBridge } = await import('../../src/server/websocket/confirmation-bridge.js');
    const { broadcast, collectApprovalSurfaceIds, registerWebSocketExtension } = await import('../../src/server/websocket/handler.js');
    const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
    vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS', questions);
    const wire = () => wireMobileConfirmationBridge({ broadcast, collectApprovalSurfaceIds, registerExtension: registerWebSocketExtension });
    unwireMobileConfirmationBridge();
    wire();
    const approver = [...scopes, 'approvals' as ApiScope];
    const ask = () => ConfirmationService.getInstance().requestConfirmation(
      { operation: 'write', filename: 'private-of-account-one.md', toolName: 'write_file', forcePrompt: true }, 'file');
    try {
      const other = await openWs(ctx.baseUrl, { token: token('account-two', { scopes: approver }), approvalCapable: true });
      await other.ask({ type: 'status', payload: { approvalCapable: true } }, /"status"/);
      const owner = await openWs(ctx.baseUrl, { token: token('account-one', { scopes: approver }), approvalCapable: true });
      expect(collectApprovalSurfaceIds()).toHaveLength(1);
      const pending = ask();
      await vi.waitFor(() => expect(owner.frames.join()).toContain('private-of-account-one.md'));
      const { payload } = JSON.parse(owner.frames.find((frame) => frame.includes('confirmation_required'))!) as { payload: { id: string } };
      expect(await other.ask({ type: 'confirmation_response', payload: { id: payload.id, approved: false } }, /"error"/)).toMatch(REFUSED);
      expect(await other.ask({ type: 'questions_pending' }, /"error"/)).toMatch(questions ? REFUSED : /./);
      const answer = { type: 'confirmation_response', payload: { id: payload.id, approved: true } };
      void owner.ask(answer, /./).catch(() => undefined);
      expect(await pending).toMatchObject({ confirmed: true });
      expect(other.frames.join()).not.toMatch(/private-of-account-one|confirmation_re/);
      other.close();
      owner.close();
      await vi.waitFor(() => expect(collectApprovalSurfaceIds()).toEqual([]));
    } finally {
      vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS', undefined);
      unwireMobileConfirmationBridge();
      wire();
    }
  }, 60_000);

  it('gives another user only the display options of the mobile page', async () => {
    const status = async (who: string) => JSON.parse((await httpCall(ctx.baseUrl, who, 'GET', '/__codebuddy__/mobile/status')).text) as object;
    expect(await status(readerToken)).toEqual({ telegramForward: false, mobilePush: false });
    for (const who of [ownerToken, token('device-1', { identity: 'owner' })]) expect(await status(who)).toHaveProperty('fleet.connections');
  });

  it('keeps the photo album to the owner', async () => {
    const photo = `/album/${'a'.repeat(64)}`;
    const ways = [['GET', '/album'], ['GET', photo], ['POST', `${photo}/favorite`], ['DELETE', photo]] as const;
    const status = async (who: string, method: string, url: string) =>
      (await httpCall(ctx.baseUrl, who, method, `/__codebuddy__/mobile${url}`)).status;
    for (const [method, url] of ways) {
      expect(await status(readerToken, method, url), url).toBe(403);
      for (const who of [ownerToken, token('device-1', { identity: 'owner' })]) expect(await status(who, method, url), url).not.toBe(403);
    }
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', undefined);
    for (const [method, url] of ways) expect(await status(readerToken, method, url), url).not.toBe(403);
  });

  it('leaves the companion open to others, without the data of the owner', async () => {
    const { rememberCompanionChannelTurn, companionHistorySessionKey } = await import('../../src/companion/channel-history.js');
    const { getUserModel } = await import('../../src/memory/user-model.js');
    const { observation } = getUserModel(process.cwd()).observe({ kind: 'trait', content: 'host-observation' });
    getUserModel(process.cwd()).accept(observation.id, { reviewedBy: 'qa' });
    const openclaw = path.join(ctx.tempRoot, 'openclaw');
    fs.mkdirSync(openclaw);
    fs.writeFileSync(path.join(openclaw, 'USER.md'), 'host-openclaw');
    const selfies = path.join(ctx.tempRoot, 'selfies');
    for (const [name, value] of Object.entries({
      CODEBUDDY_CHANNEL_PROFILE: 'companion', CODEBUDDY_USER_NAME: 'host-name', CODEBUDDY_COMPANION_RELATIONAL: 'true',
      CODEBUDDY_OPENCLAW_WORKSPACE_IMPORT: 'true', CODEBUDDY_OPENCLAW_WORKSPACE: openclaw,
      CODEBUDDY_COMPANION_TOOLS_ENABLED: 'true', CODEBUDDY_LISA_SELFIE_DIR: selfies,
    })) vi.stubEnv(name, value);
    rememberCompanionChannelTurn(companionHistorySessionKey({}), 'host-conversation', 'noted');
    const ask = async (who: string | object, text: string) => {
      model.requests.length = 0;
      const ws = await openWs(ctx.baseUrl, typeof who === 'string' ? { token: who } : who);
      try {
        const answer = await ws.ask(chat(text, { assistant: 'companion' }), /chat_response|"response"|an answer|"error"/);
        return { answer, sent: model.requests.join('\n') };
      } finally {
        ws.close();
      }
    };
    const other = await ask(readerToken, 'how was my day?');
    expect(other.answer).toContain('an answer');
    expect(other.sent.match(/host-\w+/g) ?? []).toEqual([]);
    expect(other.sent).not.toMatch(/"tools":\[\{/);
    // A picture request goes to the model like any other sentence, not to the owner's pictures.
    expect((await ask(readerToken, 'send me a selfie')).answer).toContain('an answer');
    const owner = await ask(ownerToken, 'how was my day?');
    for (const marker of ['host-name', 'host-conversation', 'host-openclaw']) expect(owner.sent).toContain(marker);
    expect((await ask(ownerToken, 'send me a selfie')).sent).toBe('');
    // The owner has the same companion with a key as with a token: their data and their tools.
    const tools = (sent: string) => /"tools":\[\{/.test(sent);
    expect(tools(owner.sent)).toBe(true);
    const byKey = await ask({ apiKey: createApiKey({ name: 'qa', userId: 'account-one', scopes }).key }, 'how was my day?');
    expect(byKey.sent).toContain('host-name');
    expect(tools(byKey.sent)).toBe(true);
    const others = await ask({ apiKey: createApiKey({ name: 'qa', userId: 'account-two', scopes }).key }, 'how was my day?');
    expect(others.sent.match(/host-\w+/g) ?? []).toEqual([]);
    expect(tools(others.sent)).toBe(false);
    expect(created.agents).toBe(0);
  }, 60_000);

  it('gives the owner the companion tools with a key too when no owner is configured', async () => {
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', undefined);
    vi.stubEnv('CODEBUDDY_CHANNEL_PROFILE', 'companion');
    vi.stubEnv('CODEBUDDY_COMPANION_TOOLS_ENABLED', 'true');
    const ws = await openWs(ctx.baseUrl, { apiKey: createApiKey({ name: 'qa', userId: 'someone', scopes }).key });
    expect(await ws.ask(chat('how was my day?', { assistant: 'companion' }), ANSWER)).toContain('an answer');
    ws.close();
    expect(model.requests.join()).toMatch(/"tools":\[\{/);
  });

  it('says nothing of the server to another user in the status and the lessons', async () => {
    for (const [who, whole] of [[readerToken, false], [ownerToken, true]] as const) {
      const ws = await openWs(ctx.baseUrl, { token: who });
      const { payload } = JSON.parse(await ws.ask({ type: 'status', payload: {} }, /"status"/)) as { payload: { server: object } };
      expect('connections' in payload.server).toBe(whole);
      ws.close();
      const writer = token(who === readerToken ? 'account-two' : 'account-one', { scopes: ['memory', 'memory:write'] });
      const added = JSON.parse((await httpCall(ctx.baseUrl, writer, 'POST', '/api/lessons', { category: 'RULE', content: `lesson ${whole}` })).text) as { id: string };
      for (const method of ['GET', 'DELETE']) {
        const { status, text } = await httpCall(ctx.baseUrl, writer, method, `/api/lessons/${added.id}`);
        expect(status).toBe(200);
        expect(text).toContain('lessons.md');
        expect(/lessons\.md/.test(text) && /"path":"lessons\.md"/.test(text)).toBe(!whole);
      }
    }
  });

  it('keeps webhooks and agent-to-agent tasks to administrators, owner configured or not', async () => {
    for (const owner of ['account-one', undefined]) {
      vi.stubEnv('CODEBUDDY_OWNER_USER_ID', owner);
      for (const url of ['/api/webhooks/test', '/api/webhooks/any-source', '/api/a2a/tasks/send']) {
        expect((await httpCall(ctx.baseUrl, readerToken, 'POST', url, {})).status, url).toBe(403);
      }
    }
    expect(created.agents).toBe(0);
  });

  it('leaves the fleet to its own scope', async () => {
    const peer = await openWs(ctx.baseUrl, { token: token('other-machine', { scopes: ['fleet:listen', 'peer:invoke'] }) });
    const answer = await peer.ask({ type: 'peer:request', payload: { id: '1', method: 'peer.describe' } }, /peer:response/);
    expect(answer).not.toMatch(/FORBIDDEN/);
    peer.close();
  });
});

describe('the same rule in the real program, outside the test mode', () => {
  let root: string;
  let model: Awaited<ReturnType<typeof fakeModel>>;
  beforeAll(async () => {
    root = makeTmpDir('agent-owner-only-');
    model = await fakeModel();
  });
  afterAll(async () => {
    await model.close();
    await removeTestDirAsync(root);
  });

  const serve = async (owner: string | undefined, ...options: string[]) => {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    const work = path.join(home, 'work');
    fs.mkdirSync(work);
    const port = await new Promise<number>((done) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const found = (probe.address() as AddressInfo).port;
        probe.close(() => done(found));
      });
    });
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (!/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|BASE_URL|_HOST$|MODEL|^CODEBUDDY|^VITEST|^NODE_ENV|^JEST/i.test(name)) env[name] = value;
    }
    Object.assign(env, {
      NODE_ENV: 'production', HOME: home, USERPROFILE: home, CODEBUDDY_HOME: path.join(home, '.codebuddy'), JWT_SECRET: CATALOGUE_JWT_SECRET,
      OLLAMA_HOST: model.url, OLLAMA_MODEL: 'qa-model', CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_MOBILE_PWA: 'true', NO_COLOR: '1',
      CODEBUDDY_USER_NAME: 'host-name', CODEBUDDY_CHANNEL_PROFILE: 'companion', CODEBUDDY_COMPANION_TOOLS_ENABLED: 'true',
      ...(owner ? { CODEBUDDY_OWNER_USER_ID: owner } : {}),
    });
    const child = spawn(process.execPath, [
      '--import', pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href, path.resolve('src/index.ts'), 'server', '--port', String(port), '--host', '127.0.0.1', ...options,
    ], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    const base = `http://127.0.0.1:${port}`;
    await vi.waitFor(async () => { expect((await fetch(`${base}/api/health`)).status, log).toBeLessThan(600); }, { timeout: 90_000, interval: 500 });
    return {
      base,
      stop: () => new Promise<void>((done) => {
        const guard = setTimeout(() => child.kill('SIGKILL'), 10_000);
        child.once('close', () => { clearTimeout(guard); done(); });
        child.kill('SIGTERM');
      }),
    };
  };

  it.each([['account-one'], [undefined]])('with the owner %s', async (owner) => {
    const server = await serve(owner);
    try {
      model.requests.length = 0;
      for (const [name, use] of [...WAYS, ...SECONDARY]) {
        const answer = await use(server.base, readerToken);
        if (owner) expect(answer, name).toMatch(/refused 403|reserved for its owner/);
        else expect(answer, name).not.toMatch(/refused|reserved for its owner/);
      }
      if (!owner) return;
      expect(model.requests).toEqual([]);
      for (const [name, use] of [...WAYS, ...SECONDARY]) expect(await use(server.base, ownerToken), name).not.toMatch(/refused|reserved for its owner/);
      expect(model.requests.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  }, 240_000);

  it.each([['account-one'], [undefined]])('without authentication, on its own machine, with the owner %s', async (owner) => {
    const server = await serve(owner, '--no-auth');
    const local = await openWs(server.base);
    const remote = await openWs(server.base, undefined, { 'x-forwarded-for': '203.0.113.7' });
    try {
      model.requests.length = 0;
      expect(await local.ask(chat('hello there'), ANSWER)).toContain('an answer');
      model.requests.length = 0;
      expect(await local.ask(chat('how was my day?', { assistant: 'companion' }), ANSWER)).toContain('an answer');
      expect(model.requests.join()).toContain('host-name');
      expect(model.requests.join()).toMatch(/"tools":\[\{/);
      for (const type of ['avatar.sync', 'avatar.status', 'cognition.context.acquire', 'confirmation_response', 'status']) {
        expect(await local.ask({ type, payload: {} }, /./), type).not.toMatch(/reserved for its owner|AUTH_REQUIRED|UNAUTHORIZED/);
      }
      expect((await fetch(`${server.base}/api/identity`)).status).toBe(200);
      // The owner is not an administrator of the fleet or of the tools here: same scopes as without an owner.
      expect(await local.ask({ type: 'peer:request', payload: { id: '1', method: 'peer.describe' } }, /peer:response/)).toContain('peer:invoke scope required');
      expect(await local.ask({ type: 'execute_tool', payload: { name: 'list_directory' } }, /"error"/)).toContain('Tool execution scope required');
      // A connection that did not come from this machine stays outside.
      model.requests.length = 0;
      expect(await remote.ask(chat('hello there'), /"error"/)).toContain('REMOTE_AUTH_REQUIRED');
      expect(await remote.ask(chat('hello there', { assistant: 'companion' }), /"error"/)).toContain('REMOTE_AUTH_REQUIRED');
      expect(await remote.ask({ type: 'avatar.status' }, /avatar.status|"error"/)).toContain(owner ? 'REMOTE_AUTH_REQUIRED' : 'avatar:read scope required');
      expect(model.requests).toEqual([]);
      expect((await fetch(`${server.base}/api/identity`, { headers: { 'x-forwarded-for': '203.0.113.7' } })).status).toBe(403);
      // Someone who signs in is that person, not the owner.
      if (owner) {
        await local.authenticate({ token: readerToken });
        expect(await local.ask(chat('hello there'), ANSWER)).toMatch(REFUSED);
      }
    } finally {
      local.close();
      remote.close();
      await server.stop();
    }
  }, 240_000);
});
