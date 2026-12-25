import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronAgentBridge, resetCronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { DurableDeliveryStore, durableDeliveryId } from '../../src/daemon/durable-delivery-store.js';
import { beginChannelBoot, resetChannelBootStateForTests } from '../../src/channels/channel-boot-state.js';
import { resetSSRFGuard } from '../../src/security/ssrf-guard.js';
import { logger } from '../../src/utils/logger.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));
vi.mock('../../src/channels/index.js', () => ({
  getChannelManager: () => ({ send: sendMock }),
}));
vi.mock('../../src/hooks/hermes-lifecycle-hooks.js', () => ({
  executeHermesLifecycleHook: vi.fn(async () => ({ allowed: true })),
}));

function makeJob(delivery: CronJob['delivery']): CronJob {
  return {
    id: 'ssrf-job',
    name: 'SSRF Guard Job',
    type: 'every',
    schedule: { every: 60_000 },
    task: { type: 'message', message: 'check' },
    delivery,
    status: 'active',
    createdAt: new Date(0),
    runCount: 0,
    errorCount: 0,
    enabled: true,
  };
}

describe('cron webhook SSRF guard and payload validation', () => {
  let isolatedHome: string;
  let storeDir: string;
  let bridge: CronAgentBridge;

  beforeEach(() => {
    isolatedHome = mkdtempSync(join(tmpdir(), 'cb-ssrf-cron-home-'));
    storeDir = join(isolatedHome, '.codebuddy', 'durable-delivery');
    vi.stubEnv('HOME', isolatedHome);
    vi.stubEnv('CODEBUDDY_HOME', isolatedHome);
    resetSSRFGuard();
    resetCronAgentBridge();
    sendMock.mockReset();
    resetChannelBootStateForTests();
    beginChannelBoot()();
    bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 1000 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetSSRFGuard();
    resetChannelBootStateForTests();
    rmSync(isolatedHome, { recursive: true, force: true });
  });

  describe('durable cron delivery (CODEBUDDY_DURABLE_DELIVERY=true)', () => {
    beforeEach(() => {
      vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'true');
    });

    it('refuses loopback http://127.0.0.1:<port> without any network request and logs warn without full URL or body', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(logger, 'warn');
      const fullUrl = 'http://127.0.0.1:18080/internal-webhook?secret=loopback-token-42';
      const secretBody = 'sensitive-cron-output-loopback';

      const result = await bridge.deliverResult(makeJob({ webhookUrl: fullUrl }), secretBody, 'completed', 'run-loopback');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.delivered).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain(fullUrl);
      expect(serializedLogs).not.toContain('loopback-token-42');
      expect(serializedLogs).not.toContain(secretBody);
    });

    it('refuses link-local metadata address 169.254.169.254 without any network request and logs warn without full URL or body', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(logger, 'warn');
      const fullUrl = 'http://169.254.169.254/latest/meta-data/iam/security-credentials/admin-role';
      const secretBody = 'sensitive-cron-output-metadata';

      const result = await bridge.deliverResult(makeJob({ webhookUrl: fullUrl }), secretBody, 'completed', 'run-metadata');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.delivered).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain(fullUrl);
      expect(serializedLogs).not.toContain('security-credentials');
      expect(serializedLogs).not.toContain(secretBody);
    });

    it('refuses malformed persisted payload without any network request and logs warn without full URL or body', async () => {
      const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(logger, 'warn');

      const fullUrl = 'https://93.184.216.34/webhook-endpoint?secret=malformed-token-99';
      const secretBody = 'sensitive-malformed-body-content';
      const auth = JSON.stringify({
        workspace: process.cwd(),
        jobId: 'ssrf-job',
        jobName: 'SSRF Guard Job',
        delivery: {},
        output: secretBody,
      });

      const store = new DurableDeliveryStore(storeDir);
      const badSchemaId = durableDeliveryId('run-bad-schema', 'webhook:bad-schema', 0);
      const badJsonId = durableDeliveryId('run-bad-json', 'webhook:bad-json', 0);
      store.accept([
        {
          runId: 'run-bad-schema',
          target: 'webhook:bad-schema',
          messageIndex: 0,
          payload: JSON.stringify({ kind: 'webhook', url: fullUrl, body: { unexpectedObject: secretBody } }),
          authorization: auth,
        },
        {
          runId: 'run-bad-json',
          target: 'webhook:bad-json',
          messageIndex: 0,
          payload: `{not-valid-json:${secretBody}`,
          authorization: auth,
        },
      ]);
      store.close();

      // Trigger synchronous worker drain by delivering a channel-only no-op or valid item, or calling deliverResult
      sendMock.mockResolvedValue({ success: true });
      await bridge.deliverResult(makeJob({ channel: 'telegram:1' }), 'trigger-drain', 'completed', 'run-drain');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain(fullUrl);
      expect(serializedLogs).not.toContain('malformed-token-99');
      expect(serializedLogs).not.toContain(secretBody);

      const verifyStore = new DurableDeliveryStore(storeDir);
      try {
        expect(verifyStore.get(badSchemaId)?.state).toBe('dead');
        expect(verifyStore.get(badJsonId)?.state).toBe('dead');
      } finally {
        verifyStore.close();
      }
    });

    it('allows a valid public URL with simulated fetch', async () => {
      const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const publicUrl = 'https://93.184.216.34/public-webhook';

      const result = await bridge.deliverResult(makeJob({ webhookUrl: publicUrl }), 'public-output', 'completed', 'run-public');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        publicUrl,
        expect.objectContaining({
          method: 'POST',
          redirect: 'manual',
        }),
      );
      expect(result).toMatchObject({ accepted: true, delivered: true, channel: 'webhook', channels: ['webhook'] });
    });
  });

  describe('legacy cron-agent-bridge delivery (CODEBUDDY_DURABLE_DELIVERY=false)', () => {
    beforeEach(() => {
      vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'false');
    });

    it('refuses loopback http://127.0.0.1:<port> without any network request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(logger, 'warn');
      const fullUrl = 'http://127.0.0.1:19090/legacy-hook?secret=legacy-loopback-key';
      const secretBody = 'legacy-secret-body-loopback';

      const result = await bridge.deliverResult(makeJob({ webhookUrl: fullUrl }), secretBody);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.delivered).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain(fullUrl);
      expect(serializedLogs).not.toContain('legacy-loopback-key');
      expect(serializedLogs).not.toContain(secretBody);
    });

    it('refuses link-local 169.254.169.254 without any network request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(logger, 'warn');
      const fullUrl = 'http://169.254.169.254/latest/meta-data/hostname';
      const secretBody = 'legacy-secret-body-metadata';

      const result = await bridge.deliverResult(makeJob({ webhookUrl: fullUrl }), secretBody);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.delivered).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain(fullUrl);
      expect(serializedLogs).not.toContain(secretBody);
    });

    it('refuses a malformed webhook delivery payload without any network request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const warnSpy = vi.spyOn(logger, 'warn');
      const fullUrl = 'https://93.184.216.34/legacy-hook?secret=bad-payload-token';

      const result = await bridge.deliverResult(
        makeJob({ webhookUrl: fullUrl }),
        { malformed: 'not-a-string' } as unknown as string,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.delivered).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).not.toContain(fullUrl);
      expect(serializedLogs).not.toContain('bad-payload-token');
      expect(serializedLogs).not.toContain('not-a-string');
    });

    it('allows a valid public URL with simulated fetch and redirect: manual', async () => {
      const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const publicUrl = 'https://93.184.216.34/public-legacy-webhook';

      const result = await bridge.deliverResult(makeJob({ webhookUrl: publicUrl }), 'legacy-public-output');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        publicUrl,
        expect.objectContaining({
          method: 'POST',
          redirect: 'manual',
        }),
      );
      expect(result).toEqual({ delivered: true, channel: 'webhook' });
    });
  });
});
