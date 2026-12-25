import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCodexAuthFilePath, loginInteractive } from '../../src/providers/codex-oauth.js';
import { requestOauthCallback as request, serializeCodexOauthLoopbackTests, waitForOauthListenerClosed } from '../helpers/codex-oauth-loopback.js';

// Real loopback sockets and login handler; never open a browser or contact an issuer.
serializeCodexOauthLoopbackTests();

beforeEach(() => {
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      throw new Error('External network forbidden in callback tests');
    }
    return realFetch(input, init);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('OAuth callback over real loopback HTTP', () => {
  it.each([
    '',
    '?error=',
    '?error_description=page-tierce',
    '?code=forged&state=wrong',
  ])('keeps login active after an invalid callback %s', async (query) => {
    let opened!: (url: string) => void;
    const authorization = new Promise<string>((resolve) => { opened = resolve; });
    let settled = false;
    const outcome = loginInteractive(opened).then(
      () => { settled = true; return null; },
      (error: unknown) => { settled = true; return error; },
    );
    const authorize = new URL(await authorization);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    try {
      const response = await request(new URL('/auth/callback' + query, callback));
      expect(response.status).toBe(400);
      expect(settled).toBe(false);
      expect(fs.existsSync(getCodexAuthFilePath())).toBe(false);

      // The same server must still accept an authenticated provider refusal.
      callback.searchParams.set('state', authorize.searchParams.get('state')!);
      callback.searchParams.set('error', 'access_denied');
      expect((await request(callback)).status).toBe(400);
      expect(await outcome).toEqual(expect.objectContaining({ message: 'OAuth provider error: access_denied' }));
      expect(settled).toBe(true);
    } finally {
      if (!settled) {
        callback.searchParams.set('state', authorize.searchParams.get('state')!);
        callback.searchParams.set('error', 'access_denied');
        await request(callback);
      }
      await outcome;
    }
  });

  it('rejects unauthenticated cancellation and accepts the attempt secret over real HTTP', async () => {
    let opened!: (url: string) => void;
    const authorization = new Promise<string>((resolve) => { opened = resolve; });
    let settled = false;
    const outcome = loginInteractive(opened).then(
      () => { settled = true; return null; },
      (error: unknown) => { settled = true; return error; },
    );
    const authorize = new URL(await authorization);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    const cancellation = new URL('/cancel', callback);
    const secret = `Bearer ${authorize.searchParams.get('state')}`;
    try {
      for (const invalid of [undefined, 'Bearer wrong', 'Bearer ' + 'x'.repeat(43)]) {
        expect((await request(cancellation, callback.host, '127.0.0.1', invalid)).status).toBe(403);
        expect(settled).toBe(false);
      }
      expect((await request(cancellation, `attacker.invalid:${callback.port}`, '127.0.0.1', secret)).status).toBe(403);
      expect((await request(cancellation, callback.host, '127.0.0.1', secret)).status).toBe(200);
      expect(await outcome).toEqual(expect.objectContaining({ message: 'Login cancelled by another instance' }));
    } finally {
      if (!settled) {
        callback.searchParams.set('state', authorize.searchParams.get('state')!);
        callback.searchParams.set('error', 'access_denied');
        await request(callback);
      }
      await outcome;
    }
  });

  it('receives the localhost callback over IPv6 and closes both loopback listeners', async () => {
    let opened!: (url: string) => void;
    const authorization = new Promise<string>((resolve) => { opened = resolve; });
    let settled = false;
    const outcome = loginInteractive(opened).then(
      () => { settled = true; return null; },
      (error: unknown) => { settled = true; return error; },
    );
    const authorize = new URL(await authorization);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    try {
      expect(callback.hostname).toBe('localhost');
      expect((await request(new URL('/missing', callback))).status).toBe(404);
      callback.searchParams.set('state', authorize.searchParams.get('state')!);
      callback.searchParams.set('error', 'access_denied');
      expect((await request(callback, callback.host, '::1')).status).toBe(400);
      expect(await outcome).toEqual(expect.objectContaining({ message: 'OAuth provider error: access_denied' }));
      // No lingering listener after this attempt, on either address family.
      await waitForOauthListenerClosed(Number(callback.port), '127.0.0.1');
      await waitForOauthListenerClosed(Number(callback.port), '::1');
    } finally {
      if (!settled) {
        callback.searchParams.set('state', authorize.searchParams.get('state')!);
        callback.searchParams.set('error', 'access_denied');
        await request(callback);
      }
      await outcome;
    }
  });

  it.each(['error', 'error_description'])('keeps the attempt alive after forged callbacks and sanitizes matching %s', async (parameter) => {
    let opened!: (url: string) => void;
    const authorization = new Promise<string>((resolve) => { opened = resolve; });
    let settled = false;
    const outcome = loginInteractive(opened).then(
      () => { settled = true; return null; },
      (error: unknown) => { settled = true; return error; },
    );
    const authorize = new URL(await authorization);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    callback.searchParams.set('error', 'access_denied');
    try {
      for (const state of [undefined, '', 'wrong-state']) {
        if (state === undefined) callback.searchParams.delete('state');
        else callback.searchParams.set('state', state);
        const response = await request(callback);
        expect(response.status).toBe(400);
        expect(settled).toBe(false);
      }
      callback.searchParams.set('state', authorize.searchParams.get('state')!);
      for (const host of [`attacker.invalid:${callback.port}`, 'localhost:1']) {
        expect((await request(callback, host)).status).toBe(403);
        expect(settled).toBe(false);
      }
      const fakeToken = 'synthetic_callback_' + '0'.repeat(24);
      callback.searchParams.set(parameter, `denied ${fakeToken}\n\t<script>bad</script> ${'detail '.repeat(60)}`);
      const response = await request(callback, `127.0.0.1:${callback.port}`);
      const error = await outcome;
      expect(response.status).toBe(400);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('denied [redacted]');
      expect(message).not.toContain(fakeToken);
      expect(message).not.toMatch(/[\r\n\t]/);
      expect(message.length).toBeLessThanOrEqual('OAuth provider error: '.length + 200);
      expect(response.body).not.toContain(fakeToken);
      expect(response.body).toContain('&lt;script&gt;bad&lt;/script&gt;');
      expect(response.body).not.toContain('<script>');
      expect(response.body).not.toContain('detail '.repeat(30));
      expect(fs.existsSync(getCodexAuthFilePath())).toBe(false);
    } finally {
      if (!settled) {
        await request(new URL('/cancel', callback), callback.host, '127.0.0.1', `Bearer ${authorize.searchParams.get('state')}`);
      }
      await outcome;
    }
  });
});
