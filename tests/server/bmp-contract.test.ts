import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateBmpToken, type BmpIdentity } from '../../src/server/bmp/auth.js';
import { BmpSession, type BmpFrame, type BmpTextStream } from '../../src/server/bmp/session.js';
import { BmpStore } from '../../src/server/bmp/store.js';
import { bmpPhotoManifest, BMP_TUS_PROFILE } from '../../src/server/bmp/tus-skeleton.js';

const secret = 'bmp-contract-secret-synthetic-only-32-chars';
const identity = (overrides = {}): BmpIdentity => ({
  iss: 'codebuddy-bmp',
  aud: 'buddy-mobile',
  sub: 'alice',
  tenantId: 'tenant-a',
  deviceId: 'phone-a',
  jti: 'jwt-a',
  scopes: ['bmp:conversation'],
  iat: Math.floor(Date.now() / 1000) - 10,
  exp: Math.floor(Date.now() / 1000) + 600,
  ...overrides,
});
export function signBmp(
  claims: unknown,
  key = secret,
  header = { alg: 'HS256', typ: 'JWT' }
): string {
  const content = [header, claims]
    .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
    .join('.');
  return content + '.' + createHmac('sha256', key).update(content).digest('base64url');
}
const base = { version: '1.0', appId: 'buddy-mobile' };
let root: string;
let sessions: BmpSession[] = [];
function client(
  who = identity(),
  stream: BmpTextStream = async function* () {
    yield 'Bonjour';
    yield ' monde';
  }
) {
  const frames: BmpFrame[] = [];
  const session = new BmpSession(who, (frame) => frames.push(frame), new BmpStore(root), stream);
  sessions.push(session);
  let index = 0;
  const send = (type: string, payload: unknown) =>
    session.handle({ type, id: `event-${++index}`, requestId: `req-${index}`, payload });
  const hello = () =>
    send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: [] });
  const open = () => {
    send('bmp.conversation.open', base);
    return String(frames.at(-1)?.payload.conversationId);
  };
  const message = (conversationId: string, extra = {}) =>
    send('bmp.message.create', {
      ...base,
      conversationId,
      clientMessageId: 'msg-1',
      purpose: 'conversation',
      parts: [{ type: 'text', text: 'Salut' }],
      ...extra,
    });
  return { session, frames, send, hello, open, message };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bmp-contract-'));
  vi.stubEnv('CODEBUDDY_BMP_JWT_SECRET', secret);
  vi.stubEnv('JWT_SECRET', 'legacy-key');
});
afterEach(() => {
  for (const session of sessions) session.close();
  sessions = [];
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('BMP application JWT', () => {
  it('requires the dedicated key, issuer, app, identity, times and conversation scope', () => {
    const valid = identity();
    expect(authenticateBmpToken(signBmp(valid))).toEqual(valid);
    for (const claims of [
      identity({ aud: 'mysoulmate' }),
      identity({ iss: 'other' }),
      identity({ exp: 1 }),
      identity({ iat: 9999999999 }),
      identity({ scopes: ['admin'] }),
      identity({ deviceId: '' }),
      identity({ tenantId: '' }),
      identity({ jti: '' }),
      { sub: 'admin', exp: 9999999999 },
      identity({ userId: 'other' }),
    ]) {
      expect(authenticateBmpToken(signBmp(claims))).toBeNull();
    }
    expect(authenticateBmpToken(signBmp(identity(), 'legacy-key'))).toBeNull();
    expect(
      authenticateBmpToken(signBmp(identity(), secret, { alg: 'none', typ: 'JWT' }))
    ).toBeNull();
    vi.stubEnv('JWT_SECRET', secret);
    expect(authenticateBmpToken(signBmp(identity()))).toBeNull();
  });
  it('rejects revoked tokens and missing configuration', () => {
    vi.stubEnv('CODEBUDDY_BMP_REVOKED_JTIS', 'jwt-a');
    expect(authenticateBmpToken(signBmp(identity()))).toBeNull();
    vi.stubEnv('CODEBUDDY_BMP_JWT_SECRET', '');
    expect(authenticateBmpToken(signBmp(identity()))).toBeNull();
  });
});
describe('BMP 1.0 conversation contract', () => {
  it('negotiates exact supported version and validates extensions, envelope and capabilities', () => {
    const c = client();
    c.send('bmp.conversation.open', base);
    expect(c.frames.at(-1)?.payload.code).toBe('HELLO_REQUIRED');
    c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['2.0'], extensions: [] });
    expect(c.frames.at(-1)?.payload.code).toBe('UNSUPPORTED_VERSION');
    c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: ['other'] });
    expect(c.frames.at(-1)?.payload.code).toBe('UNSUPPORTED_EXTENSION');
    c.hello();
    expect(c.frames.at(-1)?.payload.version).toBe('1.0');
    expect(c.frames.at(-1)?.payload.mediaUpload).toBe(false);
    c.send('bmp.capabilities.set', {
      ...base,
      catalogVersion: '1.0',
      capabilities: ['text.stream', 'camera.photo'],
    });
    expect(c.frames.at(-1)?.payload.capabilities).toEqual(['text.stream']);
    c.send('bmp.capabilities.set', {
      ...base,
      catalogVersion: '1.0',
      capabilities: ['phone.exec'],
    });
    expect(c.frames.at(-1)?.payload.code).toBe('CAPABILITY_UNAVAILABLE');
    c.send('bmp.capabilities.set', {
      ...base,
      catalogVersion: '1.0',
      capabilities: ['text.stream', 'text.stream'],
    });
    expect(c.frames.at(-1)?.payload.code).toBe('CAPABILITY_UNAVAILABLE');
    c.send('bmp.future', base);
    expect(c.frames.at(-1)?.payload.code).toBe('UNKNOWN_TYPE');
    c.session.handle({ type: 'bmp.hello' });
    expect(c.frames.at(-1)?.payload.code).toBe('INVALID_MESSAGE');
    c.send('bmp.conversation.open', { ...base, version: '1.1' });
    expect(c.frames.at(-1)?.payload.code).toBe('UNSUPPORTED_VERSION');
    c.send('bmp.conversation.open', { ...base, role: 'admin' });
    expect(c.frames.at(-1)?.payload.code).toBe('INVALID_PAYLOAD');
  });
  it('durably accepts once, streams real adapter fragments, replays after reconnect and isolates subjects/tenants/apps', async () => {
    const stream = vi.fn(async function* () {
      yield 'Bonjour';
      yield ' monde';
    });
    const c = client(identity(), stream);
    c.hello();
    const conversationId = c.open();
    c.message(conversationId);
    const first = c.frames.find((frame) => frame.type === 'bmp.message.accepted')!;
    const persisted = JSON.parse(readFileSync(join(root, readdirSync(root)[0]!), 'utf8'));
    expect(Object.keys(persisted.conversations[conversationId].messages)).toHaveLength(1);
    await vi.waitFor(() => expect(c.frames.at(-1)?.type).toBe('bmp.response.completed'));
    expect(
      c.frames
        .filter((frame) => frame.type === 'bmp.response.text.delta')
        .map((frame) => frame.payload.text)
    ).toEqual(['Bonjour', ' monde']);
    c.message(conversationId);
    expect(c.frames.at(-1)?.payload.messageId).toBe(first.payload.messageId);
    expect(stream).toHaveBeenCalledTimes(1);
    c.message(conversationId, { parts: [{ type: 'text', text: 'Different' }] });
    expect(c.frames.at(-1)?.payload.code).toBe('IDEMPOTENCY_CONFLICT');
    const reconnected = client();
    reconnected.hello();
    reconnected.send('bmp.conversation.subscribe', { ...base, conversationId, cursor: 0 });
    expect(reconnected.frames.some((frame) => frame.type === 'bmp.response.completed')).toBe(true);
    for (const who of [identity({ sub: 'bob' }), identity({ tenantId: 'tenant-b' })]) {
      const other = client(who);
      other.hello();
      other.send('bmp.conversation.open', { ...base, conversationId });
      expect(other.frames.at(-1)?.payload.code).toBe('OBJECT_NOT_FOUND');
      other.send('bmp.conversation.subscribe', { ...base, conversationId, cursor: 0 });
      expect(other.frames.at(-1)?.payload.code).toBe('OBJECT_NOT_FOUND');
      other.send('bmp.response.cancel', {
        ...base,
        conversationId,
        responseId: first.payload.responseId,
      });
      expect(other.frames.at(-1)?.payload.code).toBe('OBJECT_NOT_FOUND');
    }
    c.send('bmp.conversation.open', { ...base, appId: 'mysoulmate', conversationId });
    expect(c.frames.at(-1)?.payload.code).toBe('APP_FORBIDDEN');
    const directory = statSync(root);
    const snapshot = statSync(join(root, readdirSync(root)[0]!));
    expect(directory.isDirectory()).toBe(true);
    expect(snapshot.isFile()).toBe(true);
    if (process.platform !== 'win32') {
      expect(directory.mode & 0o777).toBe(0o700);
      expect(snapshot.mode & 0o777).toBe(0o600);
    }
  });
  it('refuses media, commands, forged authors, invalid cursors and prototype keys', () => {
    const c = client();
    c.hello();
    const conversationId = c.open();
    for (const extra of [
      { purpose: 'command' },
      { author: 'bob' },
      { role: 'assistant' },
      { clientMessageId: '__proto__' },
      { parts: [] },
    ]) {
      c.message(conversationId, extra);
      expect(c.frames.at(-1)?.payload.code).toBe('INVALID_PAYLOAD');
    }
    c.message(conversationId, { parts: [{ type: 'media', mediaId: 'fake' }] });
    expect(c.frames.at(-1)?.payload.code).toBe('MEDIA_NOT_READY');
    c.send('bmp.sync.ack', { ...base, conversationId, cursor: 1 });
    expect(c.frames.at(-1)?.type).toBe('bmp.sync.reset_required');
    c.send('bmp.sync.ack', { ...base, conversationId, cursor: 0 });
    expect(c.frames.at(-1)?.type).toBe('bmp.sync.acknowledged');
    expect(
      Object.keys(new BmpStore(root).load(identity()).conversations[conversationId]!.messages)
    ).toHaveLength(0);
  });
  it('cancels while streaming, suppresses late fragments and does not replay generation', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    const c = client(identity(), async function* (_history, abort) {
      signal = abort;
      yield 'first';
      await blocked;
      yield 'late';
    });
    c.hello();
    const conversationId = c.open();
    c.message(conversationId);
    await vi.waitFor(() =>
      expect(c.frames.some((frame) => frame.type === 'bmp.response.text.delta')).toBe(true)
    );
    const responseId = c.frames.find((frame) => frame.type === 'bmp.response.started')!.payload
      .responseId;
    c.send('bmp.response.cancel', { ...base, conversationId, responseId });
    expect(signal?.aborted).toBe(true);
    expect(c.frames.at(-1)?.type).toBe('bmp.response.cancelled');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      c.frames.some(
        (frame) => frame.payload.text === 'late' || frame.type === 'bmp.response.completed'
      )
    ).toBe(false);
    c.message(conversationId);
    expect(c.frames.at(-1)?.payload.duplicate).toBe(true);
  });
  it('broadcasts live journal events only to authorized subscribers and correlates cancellation', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const c = client(identity(), async function* () {
      yield 'first';
      await blocked;
      yield 'late';
    });
    c.hello();
    const conversationId = c.open();
    const subscriber = client();
    subscriber.hello();
    subscriber.send('bmp.conversation.subscribe', { ...base, conversationId, cursor: 0 });
    c.message(conversationId);
    await vi.waitFor(() =>
      expect(subscriber.frames.some((frame) => frame.type === 'bmp.response.text.delta')).toBe(true)
    );
    expect(subscriber.frames.some((frame) => frame.type === 'bmp.message.accepted')).toBe(true);
    const responseId = c.frames.find((frame) => frame.type === 'bmp.response.started')!.payload
      .responseId;
    c.send('bmp.response.cancel', { ...base, conversationId, responseId });
    expect(c.frames.at(-1)?.requestId).toBe('req-4');
    release();
  });
  it('rejects an invalid envelope without writing data and requests reset after journal eviction', () => {
    const c = client();
    c.hello();
    const conversationId = c.open();
    c.session.handle({
      type: 'bmp.conversation.open',
      id: 'x',
      requestId: 'r',
      payload: base,
      tenantId: 'forged',
    });
    expect(c.frames.at(-1)?.payload.code).toBe('INVALID_MESSAGE');
    const store = new BmpStore(root);
    const account = store.load(identity());
    for (let i = 0; i < 520; i++)
      store.event(account.conversations[conversationId]!, 'bmp.response.text.delta', { text: 'x' });
    store.save(identity(), account);
    c.send('bmp.conversation.subscribe', { ...base, conversationId, cursor: 0 });
    expect(c.frames.at(-1)?.type).toBe('bmp.sync.reset_required');
    expect(account.conversations[conversationId]!.events).toHaveLength(512);
  });
  it('keeps acceptance order for integer-like client ids, in the prompt and when reopening', async () => {
    const prompts: string[][] = [];
    const c = client(identity(), async function* (messages) {
      prompts.push(messages.filter((m) => m.role === 'user').map((m) => String(m.content)));
      yield 'ok';
    });
    c.hello();
    const conversationId = c.open();
    // Stored by an earlier build, without a rank: it stays first.
    const store = new BmpStore(root);
    const account = store.load(identity());
    account.conversations[conversationId]!.messages['9'] = {
      hash: 'abc',
      messageId: 'old',
      responseId: 'old-response',
      text: 'zero',
      answer: 'ok',
      status: 'completed',
    };
    store.save(identity(), account);
    for (const [clientMessageId, text] of [
      ['30', 'one'],
      ['2', 'two'],
      ['1', 'three'],
    ] as const) {
      c.message(conversationId, { clientMessageId, parts: [{ type: 'text', text }] });
      await vi.waitFor(() => expect(c.frames.at(-1)?.type).toBe('bmp.response.completed'));
    }
    expect(prompts.at(-1)).toEqual(['zero', 'one', 'two', 'three']);
    c.send('bmp.conversation.open', { ...base, conversationId });
    const reopened = c.frames.at(-1)?.payload.messages as Array<Record<string, unknown>>;
    expect(reopened.map((m) => m.text)).toEqual(['zero', 'one', 'two', 'three']);
    expect(reopened.every((m) => !('order' in m))).toBe(true);
  });
  it('returns a terminal failure, persists interruption recovery, and rejects live revocation', async () => {
    const c = client(identity(), async function* () {
      yield '';
      throw new Error('secret provider failure');
    });
    c.hello();
    const conversationId = c.open();
    c.message(conversationId);
    await vi.waitFor(() => expect(c.frames.at(-1)?.type).toBe('bmp.response.failed'));
    expect(JSON.stringify(c.frames)).not.toContain('secret provider failure');
    const store = new BmpStore(root);
    const account = store.load(identity());
    account.conversations[conversationId]!.messages['lost'] = {
      hash: 'abc',
      messageId: 'lost',
      responseId: 'lost-response',
      text: 'lost',
    };
    store.save(identity(), account);
    c.send('bmp.conversation.subscribe', { ...base, conversationId, cursor: 0 });
    expect(c.frames.some((frame) => frame.payload.code === 'INTERRUPTED')).toBe(true);
    vi.stubEnv('CODEBUDDY_BMP_REVOKED_JTIS', 'jwt-a');
    c.send('bmp.conversation.open', { ...base, conversationId });
    expect(c.frames.at(-1)?.payload.code).toBe('AUTH_EXPIRED');
  });
});
describe('tus photo skeleton', () => {
  it('validates bounded JPEG/PNG manifests, remains unadvertised and allocates no upload', () => {
    const manifest = {
      clientUploadId: 'photo-1',
      mimeType: 'image/jpeg',
      size: 1024,
      sha256: 'a'.repeat(64),
    };
    expect(bmpPhotoManifest.safeParse(manifest).success).toBe(true);
    for (const extra of [
      { mimeType: 'image/svg+xml' },
      { size: 8 * 1024 * 1024 + 1 },
      { sha256: 'bad' },
      { url: 'https://example.invalid' },
    ]) {
      expect(bmpPhotoManifest.safeParse({ ...manifest, ...extra }).success).toBe(false);
    }
    expect(BMP_TUS_PROFILE.enabled).toBe(false);
    expect(BMP_TUS_PROFILE.extensions).toEqual(['creation', 'checksum', 'expiration']);
  });
});
