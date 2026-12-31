import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listenFakeTelegram } from '../fixtures/telegram/fake-telegram.mjs';
import { TelegramChannel } from '../../src/channels/telegram/index.js';
import { getChannelManager, resetChannelManager } from '../../src/channels/index.js';
import { __resetChannelAIHandlerForTests } from '../../src/commands/handlers/channel-handlers.js';
import { startServer, stopServer } from '../../src/server/index.js';

// Real server + adapter + loopback Bot API; no Telegram account or LLM needed.
describe('server channel startup ownership', () => {
  let started: Awaited<ReturnType<typeof startServer>> | undefined;
  let fake: Awaited<ReturnType<typeof listenFakeTelegram>> | undefined;
  const channels: TelegramChannel[] = [];

  afterEach(async () => {
    // Also stop overwritten adapters on the red baseline, where the manager
    // only retains the second adapter and cannot clean up the first poller.
    for (const channel of channels.splice(0)) await channel.disconnect();
    if (started) await stopServer(started.server);
    started = undefined;
    await getChannelManager().shutdown();
    resetChannelManager();
    __resetChannelAIHandlerForTests();
    await fake?.close();
    fake = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { websocketEnabled: true, channelIntakeEnabled: true },
    { websocketEnabled: true, channelIntakeEnabled: false },
    { websocketEnabled: false, channelIntakeEnabled: true },
  ])('connects Telegram once with %j', async (flags) => {
    const home = fs.mkdtempSync(path.join(os.homedir(), 'channel-startup-'));
    const configPath = path.join(home, 'channels.json');
    const token = '123456:startup-fake-token';
    fs.writeFileSync(configPath, JSON.stringify({ channels: [
      { type: 'telegram', enabled: true, token, allowedUsers: ['4242'] },
    ] }));
    fake = await listenFakeTelegram({ token, port: 0 });
    vi.stubEnv('CODEBUDDY_CHANNEL_CONFIG', configPath);
    vi.stubEnv('CODEBUDDY_TELEGRAM_OFFSET_DIR', home);
    vi.stubEnv('TELEGRAM_API_BASE', fake.base);
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
        return Promise.reject(new Error(`External request forbidden in startup test: ${url.origin}`));
      }
      return realFetch(input, init);
    });
    const realConnect = TelegramChannel.prototype.connect;
    vi.spyOn(TelegramChannel.prototype, 'connect').mockImplementation(function (this: TelegramChannel) {
      channels.push(this);
      return realConnect.call(this);
    });
    const onMessage = vi.spyOn(getChannelManager(), 'onMessage');

    started = await startServer({
      ...flags, port: 0, host: '127.0.0.1', authEnabled: false,
      logging: false, rateLimit: false, docsEnabled: false,
    });
    // WS-only boot is asynchronous. Wait for a poll, then allow competing
    // startup continuations to finish before inspecting the exact counts.
    await vi.waitFor(() => expect(fake!.state.journal.some(
      (row: { apiMethod?: string }) => row.apiMethod === 'getUpdates',
    )).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const count = (method: string) => fake!.state.journal.filter(
      (row: { apiMethod?: string }) => row.apiMethod === method,
    ).length;
    expect({ getMe: count('getMe'), deleteWebhook: count('deleteWebhook') })
      .toEqual({ getMe: 1, deleteWebhook: 1 });
    expect(onMessage).toHaveBeenCalledTimes(1);
  }, 60_000);
});
