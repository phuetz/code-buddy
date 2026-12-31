/**
 * GET /api/health is mounted before auth. Only a direct call from this machine
 * sees where the application is installed.
 */
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const INSTALLATION = '/fixture-private/installation';
vi.mock('../../src/runtime/runtime-status.js', () => ({
  getServerRuntimeStatus: () => ({
    package: { name: 'fixture', version: '9.9.9', layout: 'source-checkout', invokedBinPath: `${INSTALLATION}/bin` },
    manifest: { path: `${INSTALLATION}/dist/manifest.json` },
    execution: { installationPath: INSTALLATION, codePath: `${INSTALLATION}/dist`, kind: 'compiled', version: '9.9.9', revision: 'b'.repeat(40), verified: true },
    repository: { path: INSTALLATION },
    lastEffectiveCall: null,
    services: [{ name: 'fixture-service', state: 'active' }],
    environmentEnabled: ['CODEBUDDY_SENSORY'],
    alerts: [`missing ${INSTALLATION}/dist`],
  }),
}));

import health from '../../src/server/routes/health.js';

describe('GET /api/health runtime details', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use('/api/health', health);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function runtime(headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const response = await fetch(`${base}/api/health`, { headers });
    return ((await response.json()) as { runtime: Record<string, unknown> }).runtime;
  }

  it('keeps the full status for a direct local call', async () => {
    expect(await runtime()).toMatchObject({
      execution: { installationPath: INSTALLATION },
      environmentEnabled: ['CODEBUDDY_SENSORY'],
    });
  });

  it.each([
    ['a proxied call', { 'x-forwarded-for': '203.0.113.7' }],
    ['a foreign web page', { origin: 'https://example.test' }],
  ])('gives %s the named public fields only', async (_label, headers) => {
    expect(await runtime(headers)).toEqual({
      package: { name: 'fixture', version: '9.9.9', layout: 'source-checkout' },
      execution: { kind: 'compiled', version: '9.9.9', revision: 'b'.repeat(40), verified: true },
      lastEffectiveCall: null,
    });
  });
});
