/**
 * GK10 — stranger journey against the local fake Bot API + local Ollama.
 * HOME stays inside the clone. api.telegram.org is never contacted.
 */

import fs from 'node:fs';
import path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/voice/local-whisper.js', () => ({
  localWhisperAvailable: () => false,
  transcribeFile: async () => '',
}));
import {
  __resetChannelAIHandlerForTests,
  startConfiguredChannels,
} from '../../src/commands/handlers/channel-handlers.js';
import { getChannelManager, resetChannelManager, resetDMPairing, getDMPairing, UNPAIRED_SENDER_REPLY } from '../../src/channels/index.js';
import { getPermissionModeManager } from '../../src/security/permission-modes.js';
import {
  listenFakeTelegram,
  pushPhotoMessage,
  pushTextMessage,
  pushVoiceMessage,
} from '../fixtures/telegram/fake-telegram.mjs';
import { sendTelegramVoice } from '../../src/sensory/alert.js';
import { hasOllamaModel } from '../helpers/cifix2-dependencies.js';

const TOKEN = '123456:gk10-fake-token';
const MODEL = 'qwen2.5:1.5b-instruct';
const ollamaProbe = hasOllamaModel(MODEL);

type OutboundRow = { method?: string; text?: string; chat_id?: string | number };

async function readOutbound(base: string): Promise<Array<OutboundRow>> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const payload = await fetch(`${base}/_qa/outbound`).then((r) => r.json()) as {
        outbound: Array<OutboundRow>;
      };
      return payload.outbound;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  return [];
}

async function waitForOutbound(
  base: string,
  predicate: (row: OutboundRow) => boolean,
  timeoutMs: number,
) {
  const started = Date.now();
  let outbound: Array<OutboundRow> = [];
  while (Date.now() - started < timeoutMs) {
    outbound = await readOutbound(base);
    if (outbound.some(predicate)) return outbound;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return outbound;
}

describe.skipIf(!ollamaProbe.available)('GK10 stranger Telegram journey', () => {
  const previous = { ...process.env };
  let home: string;
  let fake: Awaited<ReturnType<typeof listenFakeTelegram>> | undefined;

  beforeEach(() => {
    home = makeTmpDir('gk10-journey-');
    process.env.HOME = home;
    process.env.CODEBUDDY_TELEGRAM_OFFSET_DIR = home;
    process.env.CODEBUDDY_DISABLE_MCP = 'true';
    process.env.CODEBUDDY_PROVIDER = 'ollama';
    process.env.OLLAMA_HOST = 'http://127.0.0.1:11434';
    process.env.CODEBUDDY_PEER_MODEL = MODEL;
    process.env.CODEBUDDY_CHANNEL_CONVERSATION = 'false';
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    delete process.env.CODEBUDDY_SENSORY_ALERT_TOKEN;
    __resetChannelAIHandlerForTests();
    getPermissionModeManager().setMode('plan');
  });

  afterEach(async () => {
    await getChannelManager().disconnectAll().catch(() => undefined);
    resetChannelManager();
    __resetChannelAIHandlerForTests();
    await fake?.close();
    fake = undefined;
    removeTestDir(home);
    for (const key of ['HOME', 'CODEBUDDY_TELEGRAM_OFFSET_DIR', 'CODEBUDDY_DISABLE_MCP', 'CODEBUDDY_PROVIDER', 'OLLAMA_HOST', 'CODEBUDDY_PEER_MODEL', 'CODEBUDDY_CHANNEL_CONVERSATION', 'TELEGRAM_API_BASE', 'TELEGRAM_BOT_TOKEN', 'CODEBUDDY_CHANNEL_CONFIG', 'CODEBUDDY_VOICE_TO_TELEGRAM', 'CODEBUDDY_SENSORY_ALERT_CHAT']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it('configures from the documented env, answers text via Ollama, runs /help, handles photo/voice, and does not duplicate after restart', async () => {
    await fetch('http://127.0.0.1:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        prompt: 'pong',
        stream: false,
        options: { num_predict: 4 },
      }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);

    fake = await listenFakeTelegram({ token: TOKEN, port: 0 });
    process.env.TELEGRAM_API_BASE = fake.base;
    process.env.CODEBUDDY_SENSORY_ALERT_CHAT = '4242';

    const configPath = path.join(home, 'channels.json');
    fs.writeFileSync(configPath, JSON.stringify({
      channels: [{
        type: 'telegram',
        enabled: true,
        token: TOKEN,
        // Fake sender id is 4242 (`pushTextMessage` default). Without this
        // list A-2 fail-closes the stranger and the LLM is never reached.
        allowedUsers: ['4242'],
        options: { model: MODEL, pollingTimeout: 2 },
      }],
    }), 'utf8');
    process.env.CODEBUDDY_CHANNEL_CONFIG = configPath;

    const started = await startConfiguredChannels(configPath, 'telegram');
    expect(started.registered).toEqual(['telegram']);
    expect(started.failed).toEqual([]);

    pushTextMessage(fake.state, { text: 'Réponds uniquement par le mot PONG.' });
    const afterText = await waitForOutbound(
      fake.base,
      (row) => row.method === 'sendMessage' && Boolean(row.text && row.text.trim().length > 0 && !row.text.startsWith('/')),
      150_000,
    );
    const llmReply = afterText.find((row) => row.method === 'sendMessage' && (row.text || '').trim() && !row.text?.startsWith('/'));
    if (!llmReply?.text?.trim()) {
      const journal = await fetch(`${fake.base}/_qa/log`).then((r) => r.json()).catch(() => null);
      throw new Error(`no LLM Telegram reply after 150s outbound=${JSON.stringify(afterText)} journal=${JSON.stringify(journal)}`);
    }

    pushTextMessage(fake.state, { text: '/help' });
    const afterHelp = await waitForOutbound(
      fake.base,
      (row) => Boolean(row.text?.includes('/repo')),
      8_000,
    );
    expect(afterHelp.some((row) => row.text?.includes('/repo'))).toBe(true);

    pushTextMessage(fake.state, { text: '/pins' });
    const afterPins = await waitForOutbound(
      fake.base,
      (row) => Boolean(row.text?.toLowerCase().includes('pin')),
      8_000,
    );
    expect(afterPins.some((row) => row.text?.toLowerCase().includes('pin'))).toBe(true);

    pushPhotoMessage(fake.state, { caption: 'Analyse cette photo.' });
    await new Promise((resolve) => setTimeout(resolve, 500));

    pushVoiceMessage(fake.state);
    const afterVoice = await waitForOutbound(
      fake.base,
      (row) => Boolean(row.text && /transcri/i.test(row.text)),
      15_000,
    );
    expect(afterVoice.some((row) => /transcri/i.test(row.text || ''))).toBe(true);

    const ogg = path.join(home, 'journey-voice.ogg');
    fs.writeFileSync(ogg, Buffer.from('OggS'));
    await sendTelegramVoice('Annonce GK10', { synthesize: async () => ogg });
    const afterVoiceNote = { outbound: await readOutbound(fake.base) };
    expect(afterVoiceNote.outbound.some((row) => row.method === 'sendVoice')).toBe(true);

    const pingCountBeforeRestart = afterVoiceNote.outbound.filter(
      (row) => row.text === llmReply?.text,
    ).length;

    await getChannelManager().disconnectAll();
    resetChannelManager();
    __resetChannelAIHandlerForTests();

    const restarted = await startConfiguredChannels(configPath, 'telegram');
    expect(restarted.registered).toEqual(['telegram']);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const afterRestart = await readOutbound(fake.base);
    const pingCountAfterRestart = afterRestart.filter((row) => row.text === llmReply?.text).length;
    expect(pingCountAfterRestart).toBe(pingCountBeforeRestart);

    expect(JSON.stringify(afterRestart)).not.toContain(TOKEN);
  }, 240_000);
});

/**
 * A-2 justification: this file used to require that a stranger WITHOUT
 * `allowedUsers` receive an LLM reply. That contract was the hole. The live
 * journey above now lists the fake sender (`4242`). This block proves the
 * fail-closed default: no allowlist, pairing off → polite refuse, nothing
 * sent to the LLM.
 *
 * The stranger uses its own chat id: a reply still in flight from the journey
 * above (photo answered by Ollama after that test ends) targets chat 4242 and
 * can land in this fake, because the API base is read from the environment at
 * send time. Assertions only consider the stranger's chat.
 */
describe('GK10 stranger Telegram journey — fail-closed without allowlist', () => {
  const STRANGER = 5151;
  const previous = { ...process.env };
  let home: string;
  let fake: Awaited<ReturnType<typeof listenFakeTelegram>> | undefined;

  beforeEach(() => {
    home = makeTmpDir('gk10-refuse-');
    process.env.HOME = home;
    process.env.CODEBUDDY_TELEGRAM_OFFSET_DIR = home;
    process.env.CODEBUDDY_DISABLE_MCP = 'true';
    process.env.DM_PAIRING_ENABLED = 'false';
    delete process.env.CODEBUDDY_SENSORY_ALERT_TOKEN;
    resetDMPairing();
    getDMPairing({ enabled: false, allowlistPath: undefined });
    __resetChannelAIHandlerForTests();
    getPermissionModeManager().setMode('plan');
  });

  afterEach(async () => {
    await getChannelManager().disconnectAll().catch(() => undefined);
    resetChannelManager();
    __resetChannelAIHandlerForTests();
    resetDMPairing();
    await fake?.close();
    fake = undefined;
    removeTestDir(home);
    for (const key of ['HOME', 'CODEBUDDY_TELEGRAM_OFFSET_DIR', 'CODEBUDDY_DISABLE_MCP', 'TELEGRAM_API_BASE', 'TELEGRAM_BOT_TOKEN', 'CODEBUDDY_CHANNEL_CONFIG', 'DM_PAIRING_ENABLED']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  it('refuses an unknown sender with the polite line and never calls the LLM', async () => {
    fake = await listenFakeTelegram({ token: TOKEN, port: 0 });
    process.env.TELEGRAM_API_BASE = fake.base;
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;

    const configPath = path.join(home, 'channels.json');
    fs.writeFileSync(configPath, JSON.stringify({
      channels: [{
        type: 'telegram',
        enabled: true,
        token: TOKEN,
        options: { pollingTimeout: 2 },
      }],
    }), 'utf8');
    process.env.CODEBUDDY_CHANNEL_CONFIG = configPath;

    const started = await startConfiguredChannels(configPath, 'telegram');
    expect(started.registered).toEqual(['telegram']);

    pushTextMessage(fake.state, { text: 'Réponds uniquement par le mot PONG.', chatId: STRANGER, userId: STRANGER });
    const toStranger = (row: OutboundRow) => String(row.chat_id) === String(STRANGER);
    const outbound = await waitForOutbound(
      fake.base,
      (row) => toStranger(row) && row.method === 'sendMessage' && Boolean(row.text && row.text.includes("personnes appairées")),
      8_000,
    );
    expect(outbound.some((row) => toStranger(row) && row.text === UNPAIRED_SENDER_REPLY)).toBe(true);
    expect(outbound.some((row) => toStranger(row) && /PONG/i.test(row.text || ''))).toBe(false);
  }, 20_000);
});
