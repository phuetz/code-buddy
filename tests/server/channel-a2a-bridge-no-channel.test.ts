import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getChannelManager, resetChannelManager } from '../../src/channels/index.js';
import { startServer, stopServer } from '../../src/server/index.js';
import { logger } from '../../src/utils/logger.js';

// Essai réel du 21/11, point 9 : sans aucun canal, le serveur annonçait
// « [channel-a2a-bridge] active » avec defaultModel qwen3:4b, un modèle sans
// rapport avec le fournisseur de l'utilisateur.
describe('channel A2A bridge without any started channel', () => {
  let started: Awaited<ReturnType<typeof startServer>> | undefined;

  afterEach(async () => {
    if (started) await stopServer(started.server);
    started = undefined;
    await getChannelManager().shutdown();
    resetChannelManager();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { label: 'no channels.json', channels: undefined },
    { label: 'only disabled channels', channels: [{ type: 'telegram', enabled: false, token: '1:x' }] },
  ])('does not start nor announce the bridge ($label)', async ({ channels }) => {
    const home = fs.mkdtempSync(path.join(os.homedir(), 'a2a-no-channel-'));
    const configPath = path.join(home, 'channels.json');
    if (channels) fs.writeFileSync(configPath, JSON.stringify({ channels }));
    vi.stubEnv('CODEBUDDY_CHANNEL_CONFIG', configPath);
    const info = vi.spyOn(logger, 'info');
    const onMessage = vi.spyOn(getChannelManager(), 'onMessage');

    started = await startServer({
      websocketEnabled: true, channelIntakeEnabled: false, port: 0, host: '127.0.0.1',
      authEnabled: false, logging: false, rateLimit: false, docsEnabled: false,
    });
    // The bridge boots asynchronously after listen; let it settle.
    await vi.waitFor(() => expect(info.mock.calls.some(([message]) =>
      String(message).startsWith('[channel-a2a-bridge]'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 200));

    const bridgeLines = info.mock.calls.map(([message]) => String(message))
      .filter((message) => message.startsWith('[channel-a2a-bridge]'));
    expect(bridgeLines).not.toContain('[channel-a2a-bridge] active');
    expect(onMessage).not.toHaveBeenCalled();
  }, 60_000);
});
