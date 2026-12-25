/**
 * Défaut 12 — a2a.discover n'accepte que https et refuse bouclage et privé.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const userData = mkdtempSync(join(tmpdir(), 'cowork-a2a-discover-'));

vi.mock('electron', () => ({
  app: {
    isReady: () => true,
    getPath: () => userData,
  },
}));

vi.mock('../src/main/utils/logger', () => ({
  log: () => {},
  logWarn: () => {},
  logError: () => {},
}));

import { A2ABridge } from '../src/main/a2a/a2a-bridge';
import { assessDiscoverUrl } from '../src/main/a2a/discover-url-policy';

function dotted(parts: number[]): string {
  return parts.join('.');
}

describe('A2ABridge.discover address guard', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('ne contacte pas http, le bouclage ni une adresse privée', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const bridge = new A2ABridge();

    const http = await bridge.discover('http://example.com/agent');
    const loopback = await bridge.discover(`https://${dotted([127, 0, 0, 1])}/agent`);
    const privateAddress = await bridge.discover(`https://${dotted([10, 1, 2, 3])}/agent`);
    const localhost = await bridge.discover('https://localhost/agent');

    expect(http.success).toBe(false);
    expect(loopback.success).toBe(false);
    expect(privateAddress.success).toBe(false);
    expect(localhost.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('résout un nom public et garde le préfixe de chemin sans identifiants', async () => {
    const verdict = await assessDiscoverUrl(
      'https://user:fixture@example.com/a2a/',
      async () => [{ address: dotted([1, 1, 1, 1]), family: 4 }],
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.cardUrl).toBe('https://example.com/a2a/.well-known/agent.json');
  });

  it('refuse un nom qui se résout vers une adresse privée', async () => {
    const verdict = await assessDiscoverUrl('https://example.com/a2a', async () => [
      { address: dotted([10, 0, 0, 1]), family: 4 },
    ]);
    expect(verdict.ok).toBe(false);
  });

  it('refuse les littéraux IPv6 de bouclage sans résolution DNS', async () => {
    const lookup = vi.fn(async () => [{ address: dotted([1, 1, 1, 1]), family: 4 }]);
    const loopback = await assessDiscoverUrl('https://[::1]/a2a', lookup);
    const mapped = await assessDiscoverUrl(`https://[::ffff:${dotted([127, 0, 0, 1])}]/a2a`, lookup);

    expect(loopback).toEqual({ ok: false, error: 'Host address is not allowed' });
    expect(mapped).toEqual({ ok: false, error: 'Host address is not allowed' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('accepte un littéral IPv6 public sans résolution DNS', async () => {
    const lookup = vi.fn(async () => [{ address: dotted([1, 1, 1, 1]), family: 4 }]);
    const verdict = await assessDiscoverUrl('https://[2606:4700:4700::1111]/a2a', lookup);

    expect(verdict.ok).toBe(true);
    expect(verdict.cardUrl).toBe('https://[2606:4700:4700::1111]/a2a/.well-known/agent.json');
    expect(lookup).not.toHaveBeenCalled();
  });
});
