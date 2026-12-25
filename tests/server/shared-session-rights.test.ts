/** A session shared with someone is theirs to read and to copy. Changing it stays its owner's. */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateToken } from '../../src/server/auth/jwt.js';
import { asObject, CATALOGUE_JWT_SECRET, httpCall, parseJson, startCatalogueServer, type CatalogueServer } from './catalogue-routes-http-harness.js';

const token = (sub: string) =>
  generateToken({ sub, type: 'user', scopes: ['chat', 'sessions', 'sessions:write'] }, CATALOGUE_JWT_SECRET, '1h');
const [ownerToken, readerToken, otherToken] = [token('account-one'), token('account-two'), token('account-three')];

describe('a shared session', () => {
  let ctx: CatalogueServer;
  let id: string;
  const call = async (who: string, method: string, url: string, body?: unknown) => {
    const answer = await httpCall(ctx.baseUrl, who, method, url, body);
    return { status: answer.status, body: answer.text ? asObject(parseJson(answer.text, url), url) : {} };
  };
  const read = async (who: string, session: string) => call(who, 'GET', `/api/sessions/${session}`);

  beforeAll(async () => {
    ctx = await startCatalogueServer({
      start: async (config) => {
        process.env.CODEBUDDY_MOBILE_PWA = 'true';
        return (await import('../../src/server/index.js')).startServer(config);
      },
    });
  }, 90_000);
  afterAll(async () => {
    await ctx?.restore();
    delete process.env.CODEBUDDY_MOBILE_PWA;
  });
  afterEach(() => vi.unstubAllEnvs());

  describe.each([['account-one'], [undefined]])('with the configured owner %s', (owner) => {
    beforeEach(async () => {
      vi.stubEnv('CODEBUDDY_OWNER_USER_ID', owner);
      id = String((await call(ownerToken, 'POST', '/api/sessions', { name: 'of account-one' })).body.id);
      for (const content of ['first', 'second']) {
        expect((await call(ownerToken, 'POST', `/api/sessions/${id}/messages`, { role: 'user', content })).status).toBe(201);
      }
      expect((await call(ownerToken, 'POST', `/__codebuddy__/mobile/sessions/${id}/grant`, { userId: 'account-two' })).status).toBe(200);
    });

    it('cannot be deleted, changed, extended or shared again by a guest', async () => {
      const before = (await read(ownerToken, id)).body;
      const seen = (await read(readerToken, id)).body;
      for (const [method, url, body] of [
        ['DELETE', ''], ['PUT', '', { name: 'of account-two', metadata: { ownerUserId: 'account-two' } }],
        ['POST', '/messages', { role: 'system', content: 'from account-two' }], ['POST', '/messages', { role: 'user', content: 'from account-two' }],
      ] as const) {
        expect((await call(readerToken, method, `/api/sessions/${id}${url}`, body)).status, `${method} ${url}`).toBe(403);
        expect((await call(otherToken, method, `/api/sessions/${id}${url}`, body)).status, `${method} ${url}`).toBe(404);
      }
      expect((await call(readerToken, 'POST', `/__codebuddy__/mobile/sessions/${id}/grant`, { userId: 'account-three' })).status).toBe(404);
      expect((await read(readerToken, id)).body).toEqual(seen);
      expect((await read(ownerToken, id)).body).toEqual(before);
    });

    it.each([['whole', {}, 2], ['up to a message', { fromMessage: 0 }, 1]])('gives a guest a copy of their own (%s)', async (_name, body, count) => {
      const { status, body: copy } = await call(readerToken, 'POST', `/api/sessions/${id}/fork`, body);
      expect(status).toBe(201);
      const fork = String(copy.id);
      const { metadata, messageCount } = (await read(readerToken, fork)).body as { metadata: Record<string, unknown>; messageCount: number };
      expect(metadata).toMatchObject({ ownerUserId: 'account-two', forkedFrom: id });
      expect(metadata).not.toHaveProperty('authorizedUserIds');
      expect(messageCount).toBe(count);
      expect((await read(ownerToken, fork)).status).toBe(404);
      expect((await call(readerToken, 'POST', `/api/sessions/${fork}/messages`, { role: 'user', content: 'mine' })).status).toBe(201);
      expect((await call(readerToken, 'DELETE', `/api/sessions/${fork}`)).status).toBe(204);
      expect((await read(ownerToken, id)).body.messageCount).toBe(2);
    });

    it('shows a guest its turns only, redacted, in every reading and in the copy', async () => {
      const secret = `sk-ant-api03-${'a1B2c3D4'.repeat(8)}`;
      const file = fs.readdirSync(path.join(ctx.tempRoot, 'sessions')).map((name) => path.join(path.join(ctx.tempRoot, 'sessions'), name)).find((name) => name.endsWith('.json') && name.includes(id))!;
      const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { messages: object[]; metadata: object };
      fs.writeFileSync(file, JSON.stringify({
        ...stored, workingDirectory: '/srv/private', provider: 'private-provider', totalCost: 987.654, turns: [{ cost: 'private-turn' }],
        metadata: { ...stored.metadata, authorizedUserIds: ['account-two', 'account-four'], runIds: ['private-run'] },
        messages: [...stored.messages,
          { type: 'tool_result', content: 'private-output', timestamp: '2026-12-22T00:00:00.000Z' },
          { type: 'assistant', content: `answer with ${secret}`, timestamp: '2026-12-22T00:00:01.000Z', anthropicTranscript: [{ role: 'user', content: 'private-transcript' }], taskState: { note: 'private-state' } },
        ],
      }));
      const fork = String((await call(readerToken, 'POST', `/api/sessions/${id}/fork`, {})).body.id);
      const readings = async (who: string, session: string) => (await Promise.all([
        httpCall(ctx.baseUrl, who, 'GET', '/api/sessions'), httpCall(ctx.baseUrl, who, 'GET', '/api/sessions/latest'),
        httpCall(ctx.baseUrl, who, 'GET', `/api/sessions/${session}`), httpCall(ctx.baseUrl, who, 'GET', `/api/sessions/${session}/messages`),
        httpCall(ctx.baseUrl, who, 'POST', `/api/sessions/${session}/export`, {}), httpCall(ctx.baseUrl, who, 'POST', `/api/sessions/${session}/export`, { format: 'markdown' }),
      ])).map((answer) => { expect(answer.status).toBe(200); return answer.text; });
      for (const session of [id, fork]) {
        for (const text of await readings(readerToken, session)) expect(text).not.toMatch(/private|account-four|987\.654|tool_result|sk-ant-api03-a1B2/);
        const messages = (await read(readerToken, session)).body.messages as Array<{ type: string; content: string }>;
        expect(messages.map(({ type }) => type)).toEqual(['user', 'user', 'assistant']);
        expect(messages[2]?.content).toContain('answer with');
      }
      // Nor does the search tell a guest that a hidden word is there.
      const found = async (who: string, words: string) => ((await call(who, 'GET', `/api/sessions?search=${encodeURIComponent(words)}`)).body.sessions as Array<{ id: string }>).map((session) => session.id);
      for (const words of ['private-output', 'private-transcript', 'sk-ant-api03', 'a1B2c3D4', '/srv/private']) {
        expect(await found(readerToken, words), words).toEqual([]);
      }
      expect(await found(readerToken, 'answer with')).toEqual(expect.arrayContaining([id, fork]));
      expect((await found(ownerToken, 'private-output')).length).toBeGreaterThan(0);
      expect(await found(otherToken, 'answer with')).toEqual([]);
      // The file of the copy holds nothing more than its readings.
      const copied = fs.readdirSync(path.join(ctx.tempRoot, 'sessions')).find((name) => name.endsWith('.json') && name.includes(fork))!;
      expect(fs.readFileSync(path.join(path.join(ctx.tempRoot, 'sessions'), copied), 'utf8')).not.toMatch(/private|account-four|987\.654|sk-ant-api03-a1B2|"workingDirectory": ?"[^"]/);
      // The owner keeps everything, in a copy too (witness).
      const own = String((await call(ownerToken, 'POST', `/api/sessions/${id}/fork`, {})).body.id);
      for (const session of [id, own]) {
        expect((await readings(ownerToken, session)).join()).toMatch(/private-output/);
      }
    });

    it('searches only visible fields without a content search adapter', async () => {
      const { SessionStore } = await import('../../src/persistence/session-store.js');
      const original = SessionStore.prototype.listSessions;
      const list = vi.spyOn(SessionStore.prototype, 'listSessions').mockImplementation(function (this: InstanceType<typeof SessionStore>) {
        return original.call(this).map((s) => ({ ...s, description: 'owner-note' }));
      });
      const search = Object.getOwnPropertyDescriptor(SessionStore.prototype, 'searchSessions')!;
      Object.defineProperty(SessionStore.prototype, 'searchSessions', { value: undefined });
      try {
        const found = async (who: string, word: string) =>
          ((await call(who, 'GET', `/api/sessions?search=${word}`)).body.sessions as Array<{ id: string }>).map((s) => s.id);
        expect(await found(ownerToken, 'owner-note')).toContain(id);
        expect(await found(readerToken, id)).toContain(id);
        expect(await found(readerToken, 'owner-note')).not.toContain(id);
      } finally {
        list.mockRestore();
        Object.defineProperty(SessionStore.prototype, 'searchSessions', search);
      }
    });

    it('stays fully in the hands of its owner', async () => {
      expect((await call(ownerToken, 'PUT', `/api/sessions/${id}`, { name: 'renamed' })).body.name).toBe('renamed');
      expect((await read(readerToken, id)).body.name).toBe('renamed');
      const fork = String((await call(ownerToken, 'POST', `/api/sessions/${id}/fork`, {})).body.id);
      expect((await read(readerToken, fork)).status).toBe(404);
      expect((await call(ownerToken, 'DELETE', `/api/sessions/${id}`)).status).toBe(204);
    });
  });
});
