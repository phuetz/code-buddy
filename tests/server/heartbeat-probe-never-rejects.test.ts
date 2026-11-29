/**
 * Mission « fermer Linux » (22/11/2026), `npm run validate` sur 51f29ef9db2 : quatre
 * « Unhandled Rejection » pendant tests/server/desktop-endpoint.test.ts. Le battement est
 * lancé par `void probeOnce()` (jamais attendu) ; depuis 4e6f747b305 il résout aussi le
 * fournisseur enregistré par onboard, et une exception de cette résolution devenait un rejet
 * non géré — qui arrête un processus Node par défaut. La sonde est au mieux : elle se tait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/server/agent-adapter.js', () => ({
  resolveServerOnboardedProvider: () => {
    throw new Error('lecture de user-settings.json impossible (essai)');
  },
}));

const { probeApiHeartbeatOnce } = await import('../../src/server/heartbeat-monitor.js');

const PROBE_ENV = ['OLLAMA_BASE_URL', 'OLLAMA_HOST', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'GROK_BASE_URL', 'XAI_BASE_URL', 'GEMINI_BASE_URL'];

describe('battement API : une sonde ne rejette jamais', () => {
  beforeEach(() => {
    for (const key of PROBE_ENV) vi.stubEnv(key, undefined as unknown as string);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('se tait quand la résolution du fournisseur enregistré lève une exception', async () => {
    await expect(probeApiHeartbeatOnce()).resolves.toBeUndefined();
  });
});
