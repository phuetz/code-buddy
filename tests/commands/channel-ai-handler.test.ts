/**
 * GAP-7 — inbound two-way messaging roundtrip.
 *
 * `registerAIMessageHandler` is the inbound receiver loop: a channel message is
 * gated by DM pairing, routed, run through the agent, and the reply is delivered
 * back over the same channel. The audit flagged that there was no E2E test of the
 * full roundtrip or of same-session follow-up reuse. These tests cover both,
 * driving a fake ChannelManager/channel against fully-mocked core + agent.
 */
// First import: the user config path is frozen when the loader module loads.
import '../helpers/config-home-first.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hoisted = vi.hoisted(() => {
  return {
    checkDMPairing: vi.fn(),
    resolveRoute: vi.fn(),
    getRouteAgentConfig: vi.fn(),
    getDMPairing: vi.fn(),
    processUserMessage: vi.fn(),
    processUserMessageStream: vi.fn(),
    abortCurrentOperation: vi.fn(),
    getClient: vi.fn(),
    continueGoal: vi.fn(),
    setChatHistory: vi.fn(),
    setMessages: vi.fn(),
    sessions: new Map<string, any>(),
    loadSession: vi.fn(),
    readSessionFileState: vi.fn(),
    saveSession: vi.fn(),
    resumeSession: vi.fn(),
    convertMessagesToChatEntries: vi.fn(),
    setChannelBotId: vi.fn(),
    setRecoverySessionId: vi.fn(),
    getChatHistory: vi.fn(),
    replaceLastAssistantResponse: vi.fn(),
    recordTrustedExternalConversationTurn: vi.fn(),
    suspendTranscriptSnapshots: vi.fn(),
    resumeTranscriptSnapshots: vi.fn(),
    dispose: vi.fn(),
    constructorCalls: [] as any[][],
    setModelCalls: [] as string[],
    managerSend: vi.fn(),
    resolveProviderFromEnv: vi.fn(),
    resolveCompanionModelRoute: vi.fn(),
    reviewSemanticResponse: vi.fn(),
    cognitiveBegin: vi.fn(),
    cognitiveComplete: vi.fn(),
    cognitiveFail: vi.fn(),
    cognitiveCancel: vi.fn(),
    maybeHandleCameraShareRequest: vi.fn(),
    runCompanionChannelTurn: vi.fn(),
  };
});

vi.mock('../../src/goals/goal-loop.js', () => ({ maybeContinueGoalAfterTurn: hoisted.continueGoal }));

vi.mock('../../src/companion/camera-share.js', () => ({
  maybeHandleCameraShareRequest: hoisted.maybeHandleCameraShareRequest,
}));

vi.mock('../../src/channels/companion-channel-turn.js', () => ({
  runCompanionChannelTurn: hoisted.runCompanionChannelTurn,
  COMPANION_CHANNEL_FAILOVER_SEAM: 'CodeBuddyClient.chat',
}));

vi.mock('../../src/channels/core.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/channels/core.js')>(),
  checkDMPairing: hoisted.checkDMPairing,
  resolveRoute: hoisted.resolveRoute,
  getRouteAgentConfig: hoisted.getRouteAgentConfig,
  getDMPairing: hoisted.getDMPairing,
  getChannelManager: () => ({ send: hoisted.managerSend }),
}));

vi.mock('../../src/agent/codebuddy-agent.js', () => {
  class CodeBuddyAgent {
    historyManager = {
      setChatHistory: hoisted.setChatHistory,
      setMessages: hoisted.setMessages,
    };
    private model: string;
    constructor(...args: any[]) {
      hoisted.constructorCalls.push(args);
      this.model = String(args[2] ?? '');
    }
    getSessionCost() { return 0; }
    getCurrentModel() {
      return this.model;
    }
    setModel(model: string) {
      hoisted.setModelCalls.push(model);
      this.model = model;
    }
    getSessionStore() {
      return {
        loadSession: hoisted.loadSession,
        saveSession: hoisted.saveSession,
        resumeSession: hoisted.resumeSession,
        convertMessagesToChatEntries: hoisted.convertMessagesToChatEntries,
      };
    }
    processUserMessage = hoisted.processUserMessage;
    processUserMessageStream = hoisted.processUserMessageStream;
    abortCurrentOperation = hoisted.abortCurrentOperation;
    getClient = hoisted.getClient;
    replaceLastAssistantResponse = hoisted.replaceLastAssistantResponse;
    recordTrustedExternalConversationTurn = hoisted.recordTrustedExternalConversationTurn;
    suspendTranscriptSnapshots = hoisted.suspendTranscriptSnapshots;
    resumeTranscriptSnapshots = hoisted.resumeTranscriptSnapshots;
    dispose = hoisted.dispose;
    setChannelBotId = hoisted.setChannelBotId;
    setRecoverySessionId = hoisted.setRecoverySessionId;
    getChatHistory = hoisted.getChatHistory;
  }
  return { CodeBuddyAgent };
});

vi.mock('../../src/fleet/peer-chat-client-factory.js', () => ({
  resolveProviderFromEnv: hoisted.resolveProviderFromEnv,
}));

vi.mock('../../src/persistence/session-store.js', () => ({
  getSessionStore: () => ({
    loadSession: hoisted.loadSession,
    readSessionFileState: hoisted.readSessionFileState,
    // The bytes are those of this memory double: the session as JSON, never encrypted.
    readSessionFileCopy: async (key: string) => {
      const read = await hoisted.readSessionFileState(key);
      if (read.state !== 'ok') return read;
      return { state: 'ok', bytes: Buffer.from(JSON.stringify(read.session)), session: read.session, sealedAtRest: false };
    },
    saveSession: hoisted.saveSession,
    // Same rule as the real store for the sessions these tests write: never encrypted.
    contentProtection: (session: { encrypted?: boolean } | null) => ({ encrypt: session?.encrypted === true }),
    // Same contract as the real store, without a file lock: compare the bytes
    // of this double with the archived ones, then save the emptied session.
    clearSessionMessagesIfUnchanged: async (
      key: string,
      expected: Buffer,
      options: { encrypt: boolean; beforeRead?: () => void },
    ) => {
      options.beforeRead?.();
      const read = await hoisted.readSessionFileState(key);
      if (read.state !== 'ok' || !Buffer.from(JSON.stringify(read.session)).equals(expected)) return 'changed';
      if ((read.session.encrypted === true) !== options.encrypt) return 'protection-changed';
      await hoisted.saveSession({ ...read.session, messages: [] });
      return 'cleared';
    },
  }),
}));

vi.mock('../../src/conversation/companion-model-routing.js', () => ({
  resolveCompanionModelRoute: hoisted.resolveCompanionModelRoute,
}));

vi.mock('../../src/conversation/semantic-response-runtime.js', () => ({
  reviewSemanticResponse: hoisted.reviewSemanticResponse,
}));

vi.mock('../../src/channels/channel-cognitive-port.js', () => ({
  getChannelCognitivePort: () => ({
    begin: hoisted.cognitiveBegin,
    close: vi.fn(),
  }),
}));

import {
  registerAIMessageHandler,
  stopInboundChannelTurns,
  createAuthenticatedInboundRobotIntake,
  registerChannelBotPersona,
  __resetChannelAIHandlerForTests,
  __ageChannelAgentForTests,
  __ageLocalCompanionHistoryForTests,
  __companionChannelHistoriesForTests,
} from '../../src/commands/handlers/channel-handlers.js';
import {
  getCrossChannelConversationBridge,
  resetCrossChannelConversationBridge,
} from '../../src/conversation/cross-channel-bridge.js';
import { savePrefetchCache } from '../../src/companion/prefetch-engine.js';
import { savePrefetchItems } from '../../src/companion/prefetch-config.js';
import { telegramHtmlChunkToPlain } from '../../src/rendering/telegram-html.js';
import { splitDiscordContent } from '../../src/channels/discord/split-content.js';
import { InboundRobotGuard, signInboundRobotEvent } from '../../src/channels/inbound-robot-guard.js';
import * as lisaSelfieRuntime from '../../src/companion/lisa-selfie.js';
import * as lisaSelfieRouter from '../../src/companion/lisa-selfie-router.js';

type InboundHandler = (message: any, channel: any) => Promise<void>;

function makeManager() {
  let handler: InboundHandler | null = null;
  return {
    onMessage: (cb: InboundHandler) => { handler = cb; },
    emit: async (message: any, channel: any) => {
      if (!handler) throw new Error('no handler registered');
      await handler(message, channel);
    },
  };
}

function makeMessage(content: string, sessionKey = 'sess-1', botId?: string) {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    content,
    channel: { id: 'chan-42', ...(botId ? { botId } : {}) },
    sessionKey,
  };
}

function makeSuccessfulSend() {
  return vi.fn().mockResolvedValue({ success: true, timestamp: new Date() });
}

describe('registerAIMessageHandler inbound roundtrip (GAP-7)', () => {
  it.each(['telegram', 'discord', 'slack'])('lot A: %s approval buttons resolve only in the owner conversation', async (type) => {
    process.env.CODEBUDDY_CHANNEL_APPROVAL_BUTTONS = 'true';
    // Telegram reconnaît le propriétaire par un identifiant numérique de conversation privée.
    process.env.CODEBUDDY_SENSORY_ALERT_CHAT = '424242';
    const { getRemoteApprovalService, resetRemoteApprovalService } = await import('../../src/security/remote-approval.js');
    resetRemoteApprovalService();
    const service = getRemoteApprovalService();
    const manager = makeManager();
    let signalButtons: () => void = () => {};
    const buttonsSent = new Promise<void>(resolve => { signalButtons = resolve; });
    const send = vi.fn(async (outbound: { buttons?: unknown[] }) => {
      if (outbound.buttons?.length === 2) signalButtons();
      return { success: true, timestamp: new Date() };
    });
    const channel = { type, send, config: { options: { approvalOwners: ['owner'] } } };
    let approved: boolean | undefined;
    hoisted.processUserMessage.mockImplementation(async () => {
      // Expiry itself is tested separately; leave enough time to exercise all
      // three concurrent messages under load.
      approved = await service.requestApproval({ toolName: 'bash', summary: 'QA only', timeoutMs: 30_000 });
      return [{ type: 'assistant', content: approved ? 'accepted' : 'denied' }];
    });
    await registerAIMessageHandler(manager as any);
    const ownerId = type === 'telegram' ? '424242' : 'owner';
    const message = { ...makeMessage('action', 'lot-a-buttons'), sender: { id: ownerId } };
    if (type === 'telegram') message.channel.id = ownerId;
    const running = manager.emit(message, channel);
    try {
      await Promise.race([buttonsSent, running.then(() => { throw new Error('turn ended before approval buttons'); })]);
      expect(send.mock.calls.some(([outbound]) => outbound.buttons?.length === 2)).toBe(true);
      const request = service.getPending()[0]!;
      await manager.emit({ ...message, sender: { id: 'intruder' }, content: `/approve ${request.id}` }, channel);
      expect(service.getPending()).toHaveLength(1);
      // Even an owner in another conversation cannot approve this request.
      await manager.emit({ ...message, sessionKey: 'elsewhere', content: `/approve ${request.id}` }, channel);
      expect(service.getPending()).toHaveLength(1);
      await manager.emit({ ...message, content: `/approve ${request.id}` }, channel);
      await running;
      expect(approved).toBe(true);
    } finally {
      for (const pending of service.getPending()) service.handleResponse(pending.id, false, `${type}:lot-a-buttons`);
      await running.catch(() => undefined);
      delete process.env.CODEBUDDY_CHANNEL_APPROVAL_BUTTONS;
      resetRemoteApprovalService();
    }
  }, 45_000);

  it('widgets: real Telegram channel receives run events and scoped remote approval', async () => {
    process.env.CODEBUDDY_TELEGRAM_WIDGETS = 'true';
    process.env.CODEBUDDY_SENSORY_ALERT_CHAT = '424242';
    const { TelegramChannel } = await import('../../src/channels/telegram/client.js');
    const { getRemoteApprovalService, resetRemoteApprovalService } = await import('../../src/security/remote-approval.js');
    resetRemoteApprovalService();
    const service = getRemoteApprovalService();
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:fake', adminUsers: ['424242'] });
    const send = vi.spyOn(channel, 'send').mockResolvedValue({ success: true, messageId: '100' });
    vi.spyOn(channel, 'sendTyping').mockResolvedValue(undefined);
    const { logger } = await import('../../src/utils/logger.js');
    const errors = vi.spyOn(logger, 'error');
    const widgets: Array<{ html: string; chat_data?: string }> = [];
    vi.spyOn(channel, 'sendWidget').mockImplementation(async (_chat, options) => {
      widgets.push(options); return { message_id: widgets.length, date: 1, chat: { id: 424242, type: 'private' } };
    });
    const edit = vi.spyOn(channel, 'editMessageWidgetData').mockResolvedValue(true);
    const widgetAnswer = vi.spyOn(channel, 'answerWidgetQuery').mockResolvedValue(true);
    let approved: boolean | undefined;
    hoisted.processUserMessage.mockImplementation(async (_input, options) => {
      options.onEvent({ type: 'tool_calls', toolCalls: [{ id: 'tool', type: 'function', function: { name: 'bash', arguments: '{"command":"private"}' } }] });
      approved = await service.requestApproval({ toolName: 'bash', summary: 'private', timeoutMs: 5000 });
      return [{ type: 'assistant', content: approved ? 'accepted' : 'denied' }];
    });
    const manager = makeManager();
    try {
      await registerAIMessageHandler(manager as unknown as Parameters<typeof registerAIMessageHandler>[0]);
      const message = { ...makeMessage('action', 'widget-roundtrip'), channel: { id: '424242', isDM: true }, sender: { id: '424242' } };
      const running = manager.emit(message, channel);
      await vi.waitFor(() => expect({ widgets: widgets.length, errors: errors.mock.calls, sends: send.mock.calls }).toMatchObject({ widgets: 2 }), { timeout: 3000 });
      const id = JSON.parse(widgets[1]!.chat_data!).id;
      const query = (user: number, qid: string, action = 'approve') => channel.handleWebhook({ update_id: 1, widget_query: {
        id: qid, from: { id: user, is_bot: false, first_name: 'QA' }, chat: { id: 424242, type: 'private' },
        message_id: 2, chat_instance: 'test', type: { type: 'data' }, data: `${id}:${action}`,
      } });
      await query(99, 'stranger'); expect(service.getPending()).toHaveLength(1);
      await query(424242, 'details', 'details');
      expect(widgetAnswer).toHaveBeenLastCalledWith('details', 'bash: private');
      expect(JSON.stringify(edit.mock.calls)).not.toContain('private');
      await query(424242, 'owner'); await running;
      expect(approved).toBe(true);
      expect(edit.mock.calls.some(([, mid, data]) => mid === 1 && JSON.parse(data.chat_data!).status === 'completed')).toBe(true);
      expect(JSON.stringify(widgets)).not.toContain('private');
      expect(send.mock.calls.some(([m]) => m.content.includes('accepted'))).toBe(true);
    } finally {
      delete process.env.CODEBUDDY_TELEGRAM_WIDGETS;
      resetRemoteApprovalService();
    }
  });

  it('lot A: /new preserves the old history and selects a durable new session', async () => {
    const { channelSessionKey } = await import('../../src/channels/channel-session-control.js');
    const manager = makeManager();
    const send = makeSuccessfulSend();
    await registerAIMessageHandler(manager as any);
    await manager.emit(makeMessage('first', 'lot-a-new'), { type: 'discord', send });
    const old = hoisted.sessions.get('lot-a-new');
    await manager.emit(makeMessage('/new', 'lot-a-new'), { type: 'discord', send });
    const next = channelSessionKey('lot-a-new');
    expect(next).toMatch(/^lot-a-new:new:/);
    expect(hoisted.sessions.get('lot-a-new')).toEqual(old);
    await manager.emit(makeMessage('second', 'lot-a-new'), { type: 'discord', send });
    expect(hoisted.constructorCalls).toHaveLength(2);
    expect(hoisted.sessions.has(next)).toBe(true);
  });

  it('lot A: DM policy deny blocks generation even for an approved sender', async () => {
    process.env.CODEBUDDY_CHANNEL_INBOUND_POLICY = 'true';
    const { getDMPolicyEngine, resetDMPolicyEngine } = await import('../../src/channels/dm-policy/engine.js');
    resetDMPolicyEngine();
    getDMPolicyEngine().addRule({ id: 'deny-qa', name: 'deny qa', enabled: true, priority: 10000, conditions: [{ type: 'sender', operator: 'eq', value: 'blocked' }], action: 'deny' });
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const message = { ...makeMessage('question', 'lot-a-dm'), sender: { id: 'blocked' }, timestamp: new Date() };
    Object.assign(message.channel, { isDM: true });
    await manager.emit(message, { type: 'discord', send: makeSuccessfulSend() });
    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    resetDMPolicyEngine();
    delete process.env.CODEBUDDY_CHANNEL_INBOUND_POLICY;
  });

  it('lot A: /goal drives generation and bounded continuation in its own session', async () => {
    const { getGoalManager, resetGoalManagers } = await import('../../src/goals/goal-manager.js');
    resetGoalManagers();
    hoisted.continueGoal.mockResolvedValueOnce({ continuationPrompt: 'continue QA' }).mockImplementation(async () => {
      getGoalManager('lot-a-goal').markDone('QA complete');
      return { message: 'Goal complete' };
    });
    const manager = makeManager();
    const send = makeSuccessfulSend();
    await registerAIMessageHandler(manager as any);
    await manager.emit(makeMessage('/goal count once', 'lot-a-goal'), { type: 'discord', send });
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(2);
    expect(hoisted.continueGoal).toHaveBeenCalledTimes(2);
    expect(getGoalManager('lot-a-goal').isActive()).toBe(false);
    expect(getGoalManager('other-session').hasGoal()).toBe(false);
    resetGoalManagers();
  });

  it('lot A: queued Telegram delivery does not enqueue a second plain fallback or persist a seen reply', async () => {
    const { logger } = await import('../../src/utils/logger.js');
    const logged = vi.spyOn(logger, 'info');
    const manager = makeManager();
    const send = vi.fn(async () => ({ success: false, queued: true, timestamp: new Date() }));
    await registerAIMessageHandler(manager as any);
    await manager.emit(makeMessage('question', 'lot-a-offline'), { type: 'telegram', send });
    expect(send).toHaveBeenCalledOnce();
    expect(hoisted.saveSession).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith('Channel response delivered', expect.objectContaining({ deliveryMode: 'queued', delivered: false }));
    logged.mockRestore();
  });

  it('lot A: getChannelPolicy can disable streaming edits for a platform', async () => {
    process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
    const { getChannelPolicy, setChannelPolicy } = await import('../../src/channels/streaming-policy.js');
    const previous = getChannelPolicy('discord');
    setChannelPolicy('discord', { supportsEdits: false });
    try {
      const manager = makeManager();
      const channel = { type: 'discord', send: makeSuccessfulSend(), editMessage: vi.fn(), deleteMessage: vi.fn() };
      await registerAIMessageHandler(manager as any);
      await manager.emit(makeMessage('question', 'lot-a-policy'), channel);
      expect(hoisted.processUserMessageStream).not.toHaveBeenCalled();
      expect(channel.editMessage).not.toHaveBeenCalled();
      expect(channel.send).toHaveBeenCalledOnce();
    } finally {
      setChannelPolicy('discord', previous);
      delete process.env.CODEBUDDY_CHANNEL_STREAM_EDITS;
    }
  });

  it('lot A: consumes three provider fragments through the streaming API', async () => {
    process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
    const { StreamingChunker } = await import('../../src/channels/streaming-policy.js');
    const write = vi.spyOn(StreamingChunker.prototype, 'write');
    hoisted.processUserMessageStream.mockImplementation(async function* () {
      yield { type: 'content', content: 'Un ' };
      yield { type: 'content', content: 'deux ' };
      yield { type: 'content', content: 'trois.' };
      hoisted.getChatHistory.mockReturnValue([{ type: 'assistant', content: 'Un deux trois.' }]);
    });
    const manager = makeManager();
    const channel = { type: 'discord', send: vi.fn(async () => ({ success: true, messageId: 'preview' })), editMessage: vi.fn(), deleteMessage: vi.fn() };
    await registerAIMessageHandler(manager as any);
    await manager.emit(makeMessage('compte', 'lot-a-stream'), channel);
    expect(hoisted.processUserMessageStream).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(3);
    write.mockRestore();
    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledOnce();
    expect(channel.editMessage).toHaveBeenLastCalledWith('chan-42', 'preview', 'Un deux trois.');
    delete process.env.CODEBUDDY_CHANNEL_STREAM_EDITS;
  });

  it('lot A: applies configured group security before generation', async () => {
    process.env.CODEBUDDY_CHANNEL_INBOUND_POLICY = 'true';
    const { getGroupSecurity, resetGroupSecurity } = await import('../../src/channels/group-security.js');
    resetGroupSecurity();
    getGroupSecurity().addGroup({ groupId: 'chan-42', channelType: 'telegram', activationMode: 'inactive' });
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const message = makeMessage('question', 'lot-a-group');
    Object.assign(message.channel, { isGroup: true, isDM: false });
    Object.assign(message, { sender: { id: 'tester' }, timestamp: new Date() });
    await manager.emit(message, { type: 'telegram', send: vi.fn() });
    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    resetGroupSecurity();
    delete process.env.CODEBUDDY_CHANNEL_INBOUND_POLICY;
  });

  it('lot A: preprocesses an inbound link on the actual handler path', async () => {
    const { MessagePreprocessor } = await import('../../src/channels/message-preprocessing.js');
    const observed = vi.fn();
    MessagePreprocessor.getInstance({ enableTranscription: false }).on('message:preprocessed', observed);
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    await manager.emit(makeMessage('Lis https://example.test/doc', 'lot-a-preprocess'), { type: 'discord', send: vi.fn() });
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({ extractedLinks: [{ url: 'https://example.test/doc' }] }));
    MessagePreprocessor.resetInstance();
  });

  it('lot A: /stop cancels an active turn without waiting in its queue', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    hoisted.processUserMessage.mockImplementation(async () => { await blocked; return [{ type: 'assistant', content: 'stale' }]; });
    hoisted.abortCurrentOperation.mockImplementation(release);
    const manager = makeManager();
    const channel = { type: 'discord', send: makeSuccessfulSend() };
    await registerAIMessageHandler(manager as any);
    const running = manager.emit(makeMessage('long', 'lot-a-stop'), channel);
    await vi.waitFor(() => expect(hoisted.processUserMessage).toHaveBeenCalledOnce());
    const stopping = manager.emit(makeMessage('/stop', 'lot-a-stop'), channel);
    await vi.waitFor(() => expect(hoisted.abortCurrentOperation).toHaveBeenCalledOnce()).finally(release);
    await stopping;
    await running;
    expect(hoisted.abortCurrentOperation).toHaveBeenCalledOnce();
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringMatching(/arrêt/i) }));
    expect(channel.send).not.toHaveBeenCalledWith(expect.objectContaining({ content: 'stale' }));
  });

  beforeEach(() => {
    __resetChannelAIHandlerForTests();
    vi.clearAllMocks();
    hoisted.sessions.clear();
    hoisted.constructorCalls.length = 0;
    hoisted.setModelCalls.length = 0;
    delete process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID;
    delete process.env.CODEBUDDY_CONVERSATION_CHANNEL;
    delete process.env.CODEBUDDY_SENSORY_ALERT_CHAT;
    delete process.env.CODEBUDDY_PREFETCH_CACHE_FILE;
    delete process.env.CODEBUDDY_PREFETCH_ITEMS_FILE;
    delete process.env.CODEBUDDY_PREFETCH;
    delete process.env.CODEBUDDY_INBOUND_AUTONOMY;
    delete process.env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS;
    delete process.env.CODEBUDDY_CHANNEL_WAIT_NOTICE_MS;
    delete process.env.CODEBUDDY_CHANNEL_PROFILE;
    delete process.env.CODEBUDDY_COMPANION_PERSONA;
    process.env.CODEBUDDY_CONVERSATION_PERSIST = 'false';
    resetCrossChannelConversationBridge();
    process.env.GROK_API_KEY = 'test-key';

    // Default happy path: approved pairing, simple route, in-memory session store.
    hoisted.checkDMPairing.mockResolvedValue({ approved: true });
    hoisted.resolveRoute.mockReturnValue({ name: 'default' });
    hoisted.getRouteAgentConfig.mockReturnValue({ model: 'grok-3-latest', maxToolRounds: 5 });
    hoisted.getDMPairing.mockReturnValue({ getPairingMessage: () => 'Reply with code 123456 to pair.' });
    hoisted.processUserMessage.mockResolvedValue([{ role: 'assistant', content: 'Here is your answer.' }]);
    hoisted.processUserMessageStream.mockImplementation(async function* (input: string, options: object) {
      const events: any[] = [];
      const entries = await hoisted.processUserMessage(input, {
        ...options,
        onEvent: (event: any) => events.push(event),
      });
      for (const event of events) yield event;
      hoisted.getChatHistory.mockReturnValue(entries);
    });
    hoisted.loadSession.mockImplementation(async (key: string) => hoisted.sessions.get(key) ?? null);
    // This double is memory, not a disk. A missing key is proved absent.
    hoisted.readSessionFileState.mockImplementation(async (key: string) => {
      const session = hoisted.sessions.get(key);
      return session ? { state: 'ok', session } : { state: 'absent' };
    });
    hoisted.saveSession.mockImplementation(async (s: any) => { hoisted.sessions.set(s.id, s); });
    hoisted.resumeSession.mockResolvedValue(undefined);
    hoisted.convertMessagesToChatEntries.mockImplementation((msgs: any[]) => msgs.map((m) => ({ ...m, chat: true })));
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: 'latest question', timestamp: new Date('2026-01-01T00:00:00.000Z') },
      { type: 'assistant', content: 'Here is your answer.', timestamp: new Date('2026-01-01T00:00:01.000Z') },
    ]);
    hoisted.replaceLastAssistantResponse.mockImplementation(
      (expected: string, replacement: string) => {
        const history = hoisted.getChatHistory() as Array<{ type?: string; content?: string }>;
        const entry = [...history]
          .reverse()
          .find((candidate) => candidate.type === 'assistant' && candidate.content === expected);
        if (!entry) return false;
        entry.content = replacement;
        return true;
      },
    );
    hoisted.recordTrustedExternalConversationTurn.mockReturnValue(true);
    hoisted.managerSend.mockResolvedValue({ success: true, timestamp: new Date() });
    hoisted.resolveProviderFromEnv.mockReturnValue({
      apiKey: 'test-key',
      baseUrl: 'https://api.x.ai/v1',
      model: 'grok-default',
      egress: 'cloud',
    });
    hoisted.resolveCompanionModelRoute.mockResolvedValue(null);
    hoisted.reviewSemanticResponse.mockImplementation(async (input: { draft: string }) => ({
      response: input.draft,
      outcome: 'skipped',
      reason: 'ineligible',
      revisionAttempts: 0,
    }));
    hoisted.cognitiveBegin.mockResolvedValue(null);
    hoisted.cognitiveComplete.mockResolvedValue(undefined);
    hoisted.cognitiveFail.mockResolvedValue(undefined);
    hoisted.cognitiveCancel.mockResolvedValue(undefined);
    hoisted.maybeHandleCameraShareRequest.mockResolvedValue(null);
    hoisted.runCompanionChannelTurn.mockResolvedValue({ text: 'Hey. Je suis là.', model: 'local' });
  });

  it.each(['/stop', '/new'])('%s aborts before FIFO, drops queued work and suppresses a late response', async (command) => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'telegram', getAllowedUsers: () => ['owner'], send: makeSuccessfulSend() };
    const msg = (text: string) => ({ ...makeMessage(text), sender: { id: 'owner' } });
    let release!: (entries: any[]) => void;
    let signal: AbortSignal | undefined;
    let aborts = 0;
    hoisted.processUserMessage.mockImplementationOnce((_text, options) => {
      signal = options.signal;
      signal?.addEventListener('abort', () => aborts++);
      return new Promise((resolve) => { release = resolve; });
    });
    const active = manager.emit(msg('blocked'), channel);
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 5000 });
    const queued = manager.emit(msg('queued old generation'), channel);
    await manager.emit(msg(command), channel);
    await Promise.all([active, queued]);
    expect(aborts).toBe(1);
    expect(hoisted.dispose).toHaveBeenCalledWith({ skipSessionLearning: true });
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
    await manager.emit(msg('next generation'), channel);
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(2);
    release([{ type: 'assistant', content: 'LATE MUST NOT BE SENT' }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.send.mock.calls.map(([entry]) => entry.content).join('\n')).not.toContain('LATE');
    expect(channel.send.mock.calls.some(([entry]) => entry.content === 'Here is your answer.')).toBe(true);
    expect(hoisted.constructorCalls).toHaveLength(2);
  });

  it('/new uses another persisted history and another agent', async () => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'telegram', getAllowedUsers: () => ['owner'], send: makeSuccessfulSend() };
    const msg = (text: string) => ({ ...makeMessage(text), sender: { id: 'owner' } });
    await manager.emit(msg('old history'), channel);
    const oldKey = hoisted.setRecoverySessionId.mock.calls[0]?.[0];
    const oldBytes = JSON.stringify(hoisted.sessions.get(oldKey));
    await manager.emit(msg('/new'), channel);
    await manager.emit(msg('new history'), channel);
    const newKey = hoisted.setRecoverySessionId.mock.calls[1]?.[0];
    expect(newKey).not.toBe(oldKey);
    expect(hoisted.loadSession).toHaveBeenCalledWith(newKey);
    expect(hoisted.sessions.has(newKey)).toBe(true);
    expect(JSON.stringify(hoisted.sessions.get(oldKey))).toBe(oldBytes);
    expect(hoisted.setChatHistory).not.toHaveBeenCalled();
    expect(hoisted.constructorCalls).toHaveLength(2);
    // Train 3: under inbound autonomy, /new is handled once by the registry, never also by the channel-pointer rotation.
    const replies = channel.send.mock.calls.map(([entry]) => entry.content);
    expect(replies.filter((content) => content === 'Nouvelle conversation créée.')).toHaveLength(1);
    expect(replies).not.toContain('Nouvelle conversation ouverte.');
    __resetChannelAIHandlerForTests();
    const restarted = makeManager();
    await registerAIMessageHandler(restarted as any);
    await restarted.emit(msg('after restart'), channel);
    expect(hoisted.setRecoverySessionId.mock.calls[2]?.[0]).toBe(newKey);
    expect(hoisted.loadSession).toHaveBeenLastCalledWith(newKey);
  });

  it.each([['bot-a', 'conv-b'], ['bot-b', 'conv-a']])('cannot stop account %s / conversation %s with the same incoming session key', async (secondBot, secondConversation) => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'telegram', getAllowedUsers: () => ['owner'], send: makeSuccessfulSend() };
    const msg = (text: string, bot: string, conversation: string) => ({
      ...makeMessage(text, 'colliding-key', bot), channel: { id: conversation, botId: bot }, sender: { id: 'owner' },
    });
    const signals: AbortSignal[] = [];
    const releases: Array<(entries: any[]) => void> = [];
    hoisted.processUserMessage.mockImplementation((_text, options) => {
      signals.push(options.signal);
      return new Promise((resolve) => releases.push(resolve));
    });
    const a = manager.emit(msg('A', 'bot-a', 'conv-a'), channel);
    const b = manager.emit(msg('B', secondBot, secondConversation), channel);
    await vi.waitFor(() => expect(signals).toHaveLength(2), { timeout: 5000 });
    await manager.emit(msg('/stop', 'bot-a', 'conv-a'), channel);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    releases[1]!([{ type: 'assistant', content: 'B alive' }]);
    await Promise.all([a, b]);
    expect(channel.send.mock.calls.some(([entry]) => entry.content === 'B alive')).toBe(true);
    releases[0]!([{ type: 'assistant', content: 'A late' }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.send.mock.calls.some(([entry]) => entry.content === 'A late')).toBe(false);
  });

  it('refuses a paired non-owner control command before agent construction', async () => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'telegram', getAllowedUsers: () => ['owner'], send: makeSuccessfulSend() };
    await manager.emit({ ...makeMessage('/stop'), sender: { id: 'paired-guest' } }, channel);
    expect(hoisted.constructorCalls).toHaveLength(0);
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({ content: 'Commande réservée au propriétaire.' }));
  });

  it.each(['/stop maintenant', '/new sujet'])('train 3: under inbound autonomy a paired guest cannot reach the channel-pointer %s', async (text) => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'telegram', getAllowedUsers: () => ['owner'], send: makeSuccessfulSend() };
    await manager.emit({ ...makeMessage(text), sender: { id: 'paired-guest' } }, channel);
    const replies = channel.send.mock.calls.map(([entry]) => entry.content);
    expect(replies).not.toContain('Arrêt demandé pour cette conversation.');
    expect(replies).not.toContain('Nouvelle conversation ouverte.');
  });

  it('stops admitting inbound turns during daemon shutdown', async () => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'slack', send: makeSuccessfulSend() };
    await stopInboundChannelTurns();
    await manager.emit(makeMessage('after shutdown'), channel);
    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('cleans a failed generation and its pending entries before admitting the next generation', async () => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'slack', send: makeSuccessfulSend() };
    let fail!: (error: Error) => void;
    hoisted.processUserMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const failedMessage = makeMessage('fails');
    const active = manager.emit(failedMessage, channel);
    await vi.waitFor(() => expect(fail).toBeDefined());
    const pending = manager.emit(makeMessage('must be cancelled'), channel);
    fail(new Error('provider failed after starting'));
    await Promise.all([active, pending]);
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
    expect(hoisted.dispose).toHaveBeenCalledWith({ skipSessionLearning: true });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.send.mock.calls[0]?.[0]).toMatchObject({ channelId: failedMessage.channel.id, replyTo: failedMessage.id, content: "Je n'ai pas réussi à formuler une réponse fiable. Dis-moi simplement quelle partie tu veux que je reprenne." });
    expect(channel.send.mock.calls[0]?.[0].content.length).toBeGreaterThan(0);
    await manager.emit(makeMessage('recovered'), channel);
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(2);
  });

  it('timeout aborts and disposes, cancels pending entries and admits a fresh turn', async () => {
    vi.useFakeTimers();
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    process.env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS = '1000';
    try {
      let signal: AbortSignal | undefined;
      hoisted.processUserMessage.mockImplementationOnce((_text, options) => {
        signal = options.signal;
        return new Promise(() => undefined);
      });
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const channel = { type: 'slack', send: makeSuccessfulSend() };
      const first = manager.emit(makeMessage('stuck'), channel);
      await vi.advanceTimersByTimeAsync(0);
      const pending = manager.emit(makeMessage('old pending'), channel);
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([first, pending]);
      expect(signal?.aborted).toBe(true);
      expect(hoisted.dispose).toHaveBeenCalledWith({ skipSessionLearning: true });
      expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
      await manager.emit(makeMessage('fresh'), channel);
      expect(hoisted.processUserMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('admits robots only through authenticated internal intake and never grants slash authority', async () => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const directory = mkdtempSync(join(tmpdir(), 'qa-internal-intake-'));
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const channel = { type: 'slack', getAllowedUsers: () => ['qa-a', 'owner'], send: makeSuccessfulSend() };
      await manager.emit({ ...makeMessage('human-looking bot prompt'), sender: { id: 'qa-a', isBot: true }, hop: 1, authenticated: true }, channel);
      expect(hoisted.constructorCalls).toHaveLength(0);
      const key = Buffer.alloc(32, 1);
      const guard = new InboundRobotGuard({ ownId: 'qa-b', trustedKeys: new Map([['qa-a', key]]), statePath: join(directory, 'state.json') });
      const intake = createAuthenticatedInboundRobotIntake({ guard, channel: channel as any, conversationId: 'internal-conversation' });
      const event = (body: string, id: string) => signInboundRobotEvent({ from: 'qa-a', to: 'qa-b', conversation: 'internal-conversation', eventId: id, hop: 1, issuedAt: Date.now(), body }, key);
      const forged = { ...event('forged', 'forged'), hop: 2 };
      expect((await intake(forged)).accepted).toBe(false);
      expect(hoisted.constructorCalls).toHaveLength(0);
      expect((await intake(event('authenticated robot prompt', 'ok'))).accepted).toBe(true);
      expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
      await intake(event('/approve request-id', 'approval'));
      await intake(event('/stop', 'stop'));
      expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
      expect(channel.send.mock.calls.some(([entry]) => entry.content.includes('Approuvé'))).toBe(false);
      await intake(event('robot prompt four', 'four'));
      await intake(event('robot prompt five', 'five'));
      expect((await intake(event('sixth rejected', 'six'))).accepted).toBe(false);
      expect(hoisted.processUserMessage).toHaveBeenCalledTimes(3);
      await manager.emit({
        ...makeMessage('/stop'), channel: { id: 'internal-conversation', botId: 'qa-b' }, sender: { id: 'owner' },
      }, channel);
      expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({ content: 'Conversation arrêtée.' }));
      expect(hoisted.dispose).toHaveBeenCalledWith({ skipSessionLearning: true });
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('allows identical human prompts in two conversations without applying the robot echo guard', async () => {
    process.env.CODEBUDDY_INBOUND_AUTONOMY = 'true';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const channel = { type: 'slack', send: makeSuccessfulSend() };
    await Promise.all(['conversation-a', 'conversation-b'].map((conversation) => manager.emit({
      ...makeMessage('Same legitimate human question'),
      channel: { id: conversation, botId: 'qa-bot' }, sender: { id: 'same-human' },
    }, channel)));
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(2);
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it('keeps the real Lisa selfie follow-up sequence on the bounded media path', async () => {
    process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
    const tiers: string[] = [];
    const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie')
      .mockImplementation(async (text, options) => {
        if (
          !lisaSelfieRuntime.isLisaSelfieRequest(text)
          && !lisaSelfieRuntime.isLisaSelfieContinuationRequest(text, options.hasRecentSelfie === true)
        ) {
          return null;
        }
        const contentTier = lisaSelfieRuntime.inferLisaContentTier(text);
        tiers.push(contentTier);
        if (contentTier === 'explicit') {
          return {
            handled: true,
            caption: 'refus',
            refused: true,
            reason: 'explicit-gate',
            contentTier: 'safe',
          };
        }
        return {
          handled: true,
          caption: 'Voilà.',
          imagePath: join('cache', 'hit.png'),
          mimeType: 'image/png',
          refused: false,
          reason: 'ok',
          contentTier,
          style: lisaSelfieRuntime.inferSelfieMood(text),
        };
      });
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const channel = { type: 'telegram', send: makeSuccessfulSend() };
      const session = 'sess-lisa-selfie-sequence';

      await manager.emit(makeMessage('Lisa, envoie-moi une photo de toi', session), channel);
      await manager.emit(makeMessage("Une autre s'il te plaît", session), channel);
      await manager.emit(makeMessage('Génère la photo', session), channel);
      await manager.emit(makeMessage('Montre moi une autre photo plus sexy', session), channel);

      expect(selfie).toHaveBeenCalledTimes(4);
      expect(tiers).toEqual([
        'safe',
        'safe',
        'safe',
        'sensual',
      ]);
      expect(hoisted.processUserMessage).not.toHaveBeenCalled();
      expect(hoisted.runCompanionChannelTurn).not.toHaveBeenCalled();

      await manager.emit(makeMessage('Génère une image de chat', session), channel);
      expect(selfie).toHaveBeenCalledTimes(5);
      expect(selfie.mock.calls[4]?.[0]).toBe('Génère une image de chat');
      expect(hoisted.processUserMessage).not.toHaveBeenCalled();
      expect(hoisted.runCompanionChannelTurn).toHaveBeenCalledTimes(1);
    } finally {
      selfie.mockRestore();
    }
  });

  it('records the served selfie as a conversation turn for the next companion prompt', async () => {
    process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
    const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie')
      .mockImplementation(async (text) => {
        if (!lisaSelfieRuntime.isLisaSelfieRequest(text)) return null;
        return {
          handled: true,
          caption: 'Hop. Photo de moi, sans attendre le générateur.',
          imagePath: join('cache', 'hit.png'),
          mimeType: 'image/png',
          refused: false,
          reason: 'ok',
          contentTier: 'safe',
          style: 'portrait',
        };
      });
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const channel = { type: 'telegram', send: makeSuccessfulSend() };
      const session = 'sess-lisa-selfie-history';

      await manager.emit(makeMessage('Lisa, envoie-moi une photo de toi', session), channel);
      await manager.emit(makeMessage('Coucou', session), channel);

      expect(hoisted.runCompanionChannelTurn).toHaveBeenCalledTimes(1);
      const payload = hoisted.runCompanionChannelTurn.mock.calls[0]?.[0] as {
        messages: Array<{ role: string; content: string }>;
      };
      const roles = payload.messages.map((entry) => entry.role);
      expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
      expect(payload.messages[2]?.content).toContain('Photo de moi');
    } finally {
      selfie.mockRestore();
    }
  });

  it('does not call the selfie router on Telegram without a companion surface', async () => {
    const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie');
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(
        makeMessage('Lisa, envoie-moi une photo de toi'),
        { type: 'telegram', send: makeSuccessfulSend() },
      );
      expect(selfie).not.toHaveBeenCalled();
    } finally {
      selfie.mockRestore();
    }
  });

  it('calls the selfie router on Telegram when the copine persona is set', async () => {
    process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
    const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie').mockResolvedValue(null);
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(
        makeMessage('Lisa, envoie-moi une photo de toi'),
        { type: 'telegram', send: makeSuccessfulSend() },
      );
      expect(selfie).toHaveBeenCalled();
    } finally {
      selfie.mockRestore();
    }
  });

  it('handles an inbound Telegram camera-share request before the agent turn', async () => {
    hoisted.maybeHandleCameraShareRequest.mockResolvedValue({
      success: true,
      telegramSent: false,
      spokenReply: 'Un bureau avec un écran allumé.',
      description: 'Un bureau avec un écran allumé.',
    });
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    await manager.emit(makeMessage("qu'est-ce que tu vois ?"), { type: 'telegram', send });

    expect(hoisted.maybeHandleCameraShareRequest).toHaveBeenCalledOnce();
    expect(hoisted.maybeHandleCameraShareRequest.mock.calls[0]?.[1]).toMatchObject({
      surface: 'telegram',
      inboundChatId: 'chan-42',
    });
    expect(send).toHaveBeenCalledWith({
      channelId: 'chan-42',
      content: 'Un bureau avec un écran allumé.',
      replyTo: expect.any(String),
    });
    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
  });

  it('runs message → pairing → route → agent → reply and delivers the response', async () => {
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);

    const send = makeSuccessfulSend();
    const msg = makeMessage('What is 2 + 2?');
    await manager.emit(msg, { type: 'slack', send });

    // Agent ran the inbound content…
    expect(hoisted.processUserMessage).toHaveBeenCalledWith('What is 2 + 2?', {
      surface: 'slack',
    });
    // …and the reply went back over the same channel, threaded to the message.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      channelId: 'chan-42',
      content: 'Here is your answer.',
      replyTo: msg.id,
    });
  });

  it('reclassifies a natural Telegram slash prompt as conversation text', async () => {
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    const message = {
      ...makeMessage('/donne moi la météo', 'sess-slash-prompt'),
      contentType: 'command',
      isCommand: true,
      commandName: 'donne',
      commandArgs: ['moi', 'la', 'météo'],
    };

    await manager.emit(message, { type: 'telegram', send });

    expect(hoisted.getRouteAgentConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'donne moi la météo',
        contentType: 'text',
        isCommand: false,
      }),
    );
    expect(hoisted.processUserMessage).toHaveBeenCalledWith('donne moi la météo', {
      surface: 'telegram',
    });
  });

  it('replaces an internal provider failure before Telegram delivery and persistence', async () => {
    const rawFailure =
      "Sorry, I encountered an error: ChatGPT Responses backend error (400): Missing required parameter: 'input[0].summary'.";
    const mutableHistory = [
      { type: 'user', content: 'https://youtu.be/example', timestamp: new Date() },
      { type: 'assistant', content: rawFailure, timestamp: new Date() },
    ];
    hoisted.processUserMessage.mockResolvedValue([
      { role: 'assistant', content: rawFailure },
    ]);
    hoisted.getChatHistory.mockReturnValue(mutableHistory);

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('https://youtu.be/example', 'sess-provider-failure'), {
      type: 'telegram',
      send,
    });

    const delivered = send.mock.calls
      .map((call) => String(call[0]?.content ?? ''))
      .join('\n');
    expect(delivered).toContain("Je n'ai pas réussi");
    expect(delivered).not.toContain('ChatGPT Responses backend error');
    expect(delivered).not.toContain('Missing required parameter');
    expect(hoisted.reviewSemanticResponse).not.toHaveBeenCalled();
    expect(hoisted.replaceLastAssistantResponse).toHaveBeenCalledWith(
      rawFailure,
      expect.stringContaining("Je n'ai pas réussi"),
    );
    const persisted = JSON.stringify(hoisted.saveSession.mock.calls.at(-1)?.[0] ?? {});
    expect(persisted).toContain("Je n'ai pas réussi");
    expect(persisted).not.toContain('ChatGPT Responses backend error');
    expect(persisted).not.toContain('Missing required parameter');
  });

  it('blocks unpaired senders: sends the pairing prompt and does NOT run the agent', async () => {
    hoisted.checkDMPairing.mockResolvedValue({ approved: false, code: '123456' });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);

    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('hello'), { send });

    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].content).toContain('pair');
  });

  it('replies to a blocked sender instead of staying silent (jumeau D3)', async () => {
    hoisted.checkDMPairing.mockResolvedValue({
      approved: false,
      blocked: true,
      senderId: 'user-42',
      channelType: 'telegram',
    });
    hoisted.getDMPairing.mockReturnValue({
      getPairingMessage: () => 'This sender is temporarily blocked after too many pairing attempts.',
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);

    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('hello'), { send });

    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].content).toMatch(/blocked/i);
  });

  it('reuses the same session across follow-up messages (no re-create)', async () => {
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);

    const send = makeSuccessfulSend();

    // First inbound message creates and persists the session.
    await manager.emit(makeMessage('first', 'sess-shared'), { type: 'telegram', send });
    // Follow-up on the same sessionKey must reuse the cached agent, not re-create it.
    await manager.emit(makeMessage('follow-up', 'sess-shared'), { type: 'telegram', send });

    expect(hoisted.loadSession).toHaveBeenCalledTimes(3);
    expect(hoisted.loadSession).toHaveBeenNthCalledWith(1, 'sess-shared');
    expect(hoisted.loadSession).toHaveBeenNthCalledWith(2, 'sess-shared');
    expect(hoisted.loadSession).toHaveBeenNthCalledWith(3, 'sess-shared');
    // The cached agent handles both turns, and each completed turn is persisted.
    expect(hoisted.saveSession).toHaveBeenCalledTimes(2);
    expect(hoisted.resumeSession).not.toHaveBeenCalled();
    expect(hoisted.setRecoverySessionId).toHaveBeenCalledTimes(1);
    expect(hoisted.setRecoverySessionId).toHaveBeenCalledWith('sess-shared');
    expect(hoisted.processUserMessage).toHaveBeenNthCalledWith(1, 'first', {
      surface: 'telegram',
    });
    expect(hoisted.processUserMessage).toHaveBeenNthCalledWith(2, 'follow-up', {
      surface: 'telegram',
    });
  });

  it('serializes concurrent generative turns for the same channel session', async () => {
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    hoisted.processUserMessage.mockImplementation(async (content: string) => {
      if (content === 'first concurrent') {
        markStarted();
        await firstBlocked;
      }
      return [{ role: 'assistant', content: `answer:${content}` }];
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    const sendTyping = vi.fn().mockResolvedValue(undefined);
    const channel = {
      type: 'telegram',
      send,
      sendTyping,
    };
    const first = manager.emit(makeMessage('first concurrent', 'sess-serialized'), channel);
    await firstStarted;
    const second = manager.emit(makeMessage('second concurrent', 'sess-serialized'), channel);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenNthCalledWith(1, 'chan-42');
    releaseFirst();
    await Promise.all([first, second]);

    expect(sendTyping).toHaveBeenCalledTimes(2);
    expect(sendTyping).toHaveBeenNthCalledWith(2, 'chan-42');
    expect(hoisted.processUserMessage.mock.calls.map((call) => call[0])).toEqual([
      'first concurrent',
      'second concurrent',
    ]);
  });

  it('times out a stuck turn, replies first, then advances the same-session FIFO', async () => {
    vi.useFakeTimers();
    process.env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS = '1000';
    try {
      const never = new Promise<never>(() => undefined);
      hoisted.processUserMessage.mockImplementation(async (content: string) => {
        if (content === 'stuck turn') return never;
        return [{ role: 'assistant', content: `answer:${content}` }];
      });
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const delivered: string[] = [];
      const send = vi.fn(async (outbound: { content?: string }) => {
        delivered.push(String(outbound.content ?? ''));
        return { success: true, timestamp: new Date() };
      });
      const channel = { type: 'telegram', send };

      const first = manager.emit(makeMessage('stuck turn', 'sess-timeout'), channel);
      await vi.advanceTimersByTimeAsync(0);
      const second = manager.emit(makeMessage('next turn', 'sess-timeout'), channel);
      await vi.advanceTimersByTimeAsync(999);
      expect(hoisted.processUserMessage.mock.calls.map((call) => call[0])).toEqual([
        'stuck turn',
      ]);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);

      expect(hoisted.processUserMessage.mock.calls.map((call) => call[0])).toEqual([
        'stuck turn',
        'next turn',
      ]);
      expect(delivered).toHaveLength(2);
      expect(delivered[0]).toMatch(/trop long|délai/i);
      expect(telegramHtmlChunkToPlain(delivered[1] ?? '')).toBe('answer:next turn');
      expect(hoisted.dispose).toHaveBeenCalledWith({ skipSessionLearning: true });
    } finally {
      delete process.env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS;
      vi.useRealTimers();
    }
  });

  it('releases the FIFO without a duplicate fallback when settlement hangs after delivery', async () => {
    vi.useFakeTimers();
    process.env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS = '1000';
    try {
      registerChannelBotPersona('lisa-timeout', {
        name: 'Lisa',
        systemPrompt: 'Tu es Lisa, compagne conversationnelle.',
      });
      const never = new Promise<never>(() => undefined);
      hoisted.processUserMessage.mockImplementation(async (content: string) => [
        { role: 'assistant', content: `answer:${content}` },
      ]);
      hoisted.cognitiveBegin
        .mockResolvedValueOnce({
          correlationId: 'channel:telegram:stuck-settlement',
          turnContext: '',
          evidence: '',
          complete: () => never,
          fail: hoisted.cognitiveFail,
          cancel: hoisted.cognitiveCancel,
        })
        .mockResolvedValueOnce(null);
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const delivered: string[] = [];
      let markFirstDelivered!: () => void;
      const firstDelivered = new Promise<void>((resolve) => {
        markFirstDelivered = resolve;
      });
      const send = vi.fn(async (outbound: { content?: string }) => {
        delivered.push(telegramHtmlChunkToPlain(String(outbound.content ?? '')));
        if (delivered.length === 1) markFirstDelivered();
        return { success: true, timestamp: new Date() };
      });
      const channel = { type: 'telegram', send };

      const first = manager.emit(
        makeMessage('first delivered', 'sess-post-delivery-timeout', 'lisa-timeout'),
        channel,
      );
      await firstDelivered;
      expect(delivered).toEqual(['answer:first delivered']);
      const second = manager.emit(
        makeMessage('second queued', 'sess-post-delivery-timeout', 'lisa-timeout'),
        channel,
      );

      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([first, second]);

      expect(delivered).toEqual([
        'answer:first delivered',
        'answer:second queued',
      ]);
      expect(delivered.join('\n')).not.toMatch(/trop long|délai/i);
      expect(hoisted.processUserMessage.mock.calls.map((call) => call[0])).toEqual([
        'first delivered',
        'second queued',
      ]);
    } finally {
      delete process.env.CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS;
      vi.useRealTimers();
    }
  });

  it('bounds a slow typing transport to one in-flight request and stops after the turn', async () => {
    vi.useFakeTimers();
    try {
      let releaseTurn!: () => void;
      let markStarted!: () => void;
      let releaseTyping!: () => void;
      const turnBlocked = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const turnStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      hoisted.processUserMessage.mockImplementationOnce(async () => {
        markStarted();
        await turnBlocked;
        return [{ role: 'assistant', content: 'done' }];
      });
      const sendTyping = vi.fn(() => new Promise<void>((resolve) => {
        releaseTyping = resolve;
      }));
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const turn = manager.emit(makeMessage('slow turn', 'sess-typing-slow'), {
        type: 'telegram',
        send: makeSuccessfulSend(),
        sendTyping,
      });
      await turnStarted;
      await vi.advanceTimersByTimeAsync(0);
      expect(sendTyping).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(12_000);
      expect(sendTyping).toHaveBeenCalledTimes(1);

      releaseTyping();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(sendTyping).toHaveBeenCalledTimes(2);

      releaseTurn();
      await turn;
      await vi.advanceTimersByTimeAsync(8_000);
      expect(sendTyping).toHaveBeenCalledTimes(2);
      releaseTyping();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a rejected typing indicator as best-effort and still delivers', async () => {
    vi.useFakeTimers();
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();
      const sendTyping = vi.fn().mockRejectedValue(new Error('typing unavailable'));

      await manager.emit(makeMessage('answer me', 'sess-typing-error'), {
        type: 'telegram',
        send,
        sendTyping,
      });
      await vi.advanceTimersByTimeAsync(8_000);

      expect(sendTyping).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues a resident voice thread on Telegram and stores the Telegram reply for voice', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    await bridge.recordVoiceTurn({ role: 'user', content: 'Nous parlions du libre arbitre.' });
    await bridge.recordVoiceTurn({ role: 'assistant', content: 'Je distinguais choix et causalité.' });
    // Relationship events are timestamped to the millisecond. Keep the new
    // channel turn chronologically distinct so UUID tie-breaking cannot make
    // this assertion random on very fast test hosts.
    await new Promise<void>((resolve) => setTimeout(resolve, 2));

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi.fn().mockResolvedValue({ success: true, timestamp: new Date() });
    await manager.emit(makeMessage('Et la responsabilité ?', 'sess-bridge'), {
      type: 'telegram',
      send,
    });

    const agentCall = hoisted.processUserMessage.mock.calls.at(-1);
    expect(agentCall?.[0]).toBe('Et la responsabilité ?');
    expect(agentCall?.[1]?.surface).toBe('telegram');
    const transientContext = String(agentCall?.[1]?.transientContext ?? '');
    expect(agentCall?.[1]?.relationshipSafety).toBe(true);
    expect(transientContext).toContain('<shared_relationship_context');
    expect(transientContext).toContain('Dernier échange : messagerie');
    expect(transientContext).toContain('libre arbitre');
    expect(transientContext).toContain('choix et causalité');
    expect(transientContext).not.toContain("Message de l'utilisateur : Et la responsabilité ?");
    expect(bridge.history().at(-2)).toEqual({
      role: 'user',
      content: 'Et la responsabilité ?',
    });
    expect(bridge.history().at(-1)).toEqual({
      role: 'assistant',
      content: 'Here is your answer.',
    });
    expect(hoisted.resolveCompanionModelRoute).toHaveBeenCalledWith({
      surface: 'telegram',
      text: 'Et la responsabilité ?',
      history: [
        { role: 'user', content: 'Nous parlions du libre arbitre.' },
        { role: 'assistant', content: 'Je distinguais choix et causalité.' },
      ],
      env: process.env,
    });
  });

  it('awaits the durable Telegram user turn before asking the model', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const claimDurably = bridge.claimChannelTurnDurably.bind(bridge);
    vi.spyOn(bridge, 'claimChannelTurnDurably').mockImplementation(async (input) => {
      if (input.role === 'user') await commitGate;
      return claimDurably(input);
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const pending = manager.emit(makeMessage('Attends le journal.', 'sess-durable'), {
      type: 'telegram',
      send: makeSuccessfulSend(),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    releaseCommit();
    await pending;
    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
  });

  it('answers explicitly without generating when the shared journal claim fails', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    vi.spyOn(bridge, 'claimChannelTurnDurably').mockResolvedValue('failed');
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();

    await manager.emit(makeMessage('Ne perds pas ce message.', 'sess-journal-failed'), {
      type: 'telegram',
      send,
    });

    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0]?.[0]?.content)).not.toBe('');
  });

  it.each(['restart', 'next turn'])('answers a recovered Telegram message once after %s', async mode => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-retry-'));
    const file = join(dir, 'journal');
    vi.stubEnv('CODEBUDDY_CONVERSATION_PERSIST', 'true');
    vi.stubEnv('CODEBUDDY_CONVERSATION_HISTORY_PATH', file);
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as unknown as Parameters<typeof registerAIMessageHandler>[0]);
      const send = makeSuccessfulSend();
      const message = makeMessage('Question différée', 'sess-recovered');
      const emit = () => manager.emit(message, { type: 'telegram', send });
      mkdirSync(file);
      await emit();
      expect(hoisted.processUserMessage).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      send.mockClear();
      rmdirSync(file);
      if (mode === 'restart') resetCrossChannelConversationBridge();
      const bridge = getCrossChannelConversationBridge();
      if (mode === 'next turn') await bridge.recordVoiceTurn({ role: 'user', content: 'Autre tour' });
      await bridge.flushJournal();
      expect(bridge.history().map(turn => turn.content)).toContain(message.content);
      await emit();
      await bridge.flushJournal();
      resetCrossChannelConversationBridge();
      await emit();
      expect(hoisted.processUserMessage).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[0].content).toContain('Here is your answer.');
      expect(getCrossChannelConversationBridge().history().filter(turn => turn.content === message.content)).toHaveLength(1);
      expect(hoisted.resolveCompanionModelRoute.mock.calls.at(-1)?.[0].history)
        .not.toContainEqual({ role: 'user', content: message.content });
    } finally {
      await getCrossChannelConversationBridge().flush();
      resetCrossChannelConversationBridge();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('claims one Telegram update ID exactly once before generation and delivery', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    const message = makeMessage('Une seule fois.', 'sess-idempotent');

    await manager.emit(message, { type: 'telegram', send });
    await manager.emit(message, { type: 'telegram', send });

    expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(getCrossChannelConversationBridge().history()).toEqual([
      { role: 'user', content: 'Une seule fois.' },
      { role: 'assistant', content: 'Here is your answer.' },
    ]);
  });

  it('does not claim an undelivered Telegram assistant turn in shared continuity', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    await bridge.recordVoiceTurn({ role: 'user', content: 'Question commencée à la voix.' });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi.fn().mockResolvedValue({ success: false, error: 'offline' });
    await manager.emit(makeMessage('Peux-tu répondre ici ?', 'sess-undelivered'), {
      type: 'telegram',
      send,
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(bridge.history().at(-1)).toEqual({
      role: 'user',
      content: 'Peux-tu répondre ici ?',
    });
    expect(bridge.history().some((turn) => turn.content === 'Here is your answer.')).toBe(false);
    expect(hoisted.saveSession).not.toHaveBeenCalled();
    expect(hoisted.dispose).toHaveBeenCalledWith({ skipSessionLearning: true });

    send.mockResolvedValue({ success: true, timestamp: new Date() });
    await manager.emit(makeMessage('Nouvelle tentative.', 'sess-undelivered'), {
      type: 'telegram',
      send,
    });
    expect(hoisted.constructorCalls).toHaveLength(2);
  });

  it('injects route-bounded cognitive context and settles after Telegram delivery', async () => {
    const order: string[] = [];
    registerChannelBotPersona('lisa-cognitive', {
      name: 'Lisa',
      systemPrompt: 'Tu es Lisa, compagne conversationnelle.',
    });
    hoisted.cognitiveBegin.mockImplementation(async () => {
      order.push('cognition:begin');
      return {
        correlationId: 'channel:telegram:test',
        turnContext: 'Réflexions internes non fiables : hypothèse visuelle.',
        evidence: 'Faits validés disponibles : objet rouge détecté.',
        complete: async (content: string) => {
          order.push(`cognition:complete:${content}`);
          await hoisted.cognitiveComplete(content);
        },
        fail: hoisted.cognitiveFail,
        cancel: hoisted.cognitiveCancel,
      };
    });
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi.fn(async () => {
      order.push('telegram:delivered');
      return { success: true, timestamp: new Date() };
    });
    const message = makeMessage('Que penses-tu de cet objet rouge ?', 'sess-cognitive', 'lisa-cognitive');

    await manager.emit(message, { type: 'telegram', send });

    expect(hoisted.cognitiveBegin).toHaveBeenCalledWith(expect.objectContaining({
      channelType: 'telegram',
      messageId: message.id,
      content: 'Que penses-tu de cet objet rouge ?',
      egress: 'cloud',
    }));
    expect(hoisted.processUserMessage).toHaveBeenCalledWith(
      'Que penses-tu de cet objet rouge ?',
      expect.objectContaining({
        surface: 'telegram',
        transientContext: expect.stringContaining('objet rouge détecté'),
      }),
    );
    expect(order.indexOf('telegram:delivered')).toBeLessThan(
      order.indexOf('cognition:complete:Here is your answer.'),
    );
    expect(hoisted.cognitiveComplete).toHaveBeenCalledWith('Here is your answer.');
    expect(hoisted.cognitiveFail).not.toHaveBeenCalled();
  });

  it('keeps a generated turn when plain fallback succeeds after an HTML transport rejection', async () => {
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('transport disconnected'))
      .mockResolvedValue({ success: true, timestamp: new Date() });

    await manager.emit(makeMessage('Première tentative.', 'sess-transport-reject'), {
      type: 'telegram',
      send,
    });

    // The first HTML attempt throws, then the complete plain answer lands.
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]?.content).toBe('Here is your answer.');
    expect(hoisted.saveSession).toHaveBeenCalledTimes(1);
    expect(hoisted.dispose).not.toHaveBeenCalled();

    await manager.emit(makeMessage('Nouvelle tentative.', 'sess-transport-reject'), {
      type: 'telegram',
      send,
    });
    expect(hoisted.constructorCalls).toHaveLength(1);
  });

  it('does not duplicate earlier Telegram chunks when a later HTML chunk fails', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    const longResponse = Array.from(
      { length: 1_200 },
      (_, index) => `segment-${index}`,
    ).join(' ');
    hoisted.processUserMessage.mockResolvedValue([
      { role: 'assistant', content: longResponse },
    ]);
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: 'Réponse longue', timestamp: new Date() },
      { type: 'assistant', content: longResponse, timestamp: new Date() },
    ]);
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi
      .fn()
      .mockResolvedValueOnce({ success: true, timestamp: new Date() })
      .mockResolvedValueOnce({ success: false, error: 'chunk rejected' });
    const sendVoiceReply = vi.fn().mockResolvedValue(undefined);
    const message = {
      ...makeMessage('Réponse longue', 'sess-partial-html'),
      attachments: [{ type: 'voice' }],
    };
    const partialComplete = vi.fn(async () => undefined);
    hoisted.cognitiveBegin.mockResolvedValue({
      correlationId: 'channel:telegram:partial',
      turnContext: '',
      evidence: '',
      complete: partialComplete,
      fail: hoisted.cognitiveFail,
      cancel: hoisted.cognitiveCancel,
    });

    await manager.emit(message, {
      type: 'telegram',
      send,
      sendVoiceReply,
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(hoisted.saveSession).not.toHaveBeenCalled();
    expect(sendVoiceReply).not.toHaveBeenCalled();
    const visiblePrefix = telegramHtmlChunkToPlain(String(send.mock.calls[0]?.[0]?.content));
    expect(visiblePrefix).not.toBe('');
    expect(visiblePrefix.length).toBeLessThan(longResponse.length);
    expect(bridge.history().at(-1)).toEqual({
      role: 'assistant',
      content: visiblePrefix.replace(/\s+/g, ' ').trim(),
    });
    expect(bridge.history().some((turn) => turn.content === longResponse)).toBe(false);
    expect(partialComplete).toHaveBeenCalledWith(
      visiblePrefix.trim(),
      { cancelAfter: true },
    );
  });

  it('preserves an accepted Telegram prefix when the next chunk throws', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    const longResponse = Array.from(
      { length: 1_200 },
      (_, index) => `transport-${index}`,
    ).join(' ');
    hoisted.processUserMessage.mockResolvedValue([
      { role: 'assistant', content: longResponse },
    ]);
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: 'Réponse interrompue', timestamp: new Date() },
      { type: 'assistant', content: longResponse, timestamp: new Date() },
    ]);
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi
      .fn()
      .mockResolvedValueOnce({ success: true, timestamp: new Date() })
      .mockRejectedValueOnce(new Error('socket closed'));

    await manager.emit(makeMessage('Réponse interrompue', 'sess-partial-throw'), {
      type: 'telegram',
      send,
    });

    expect(send).toHaveBeenCalledTimes(2);
    const visiblePrefix = telegramHtmlChunkToPlain(String(send.mock.calls[0]?.[0]?.content));
    expect(bridge.history().at(-1)).toEqual({
      role: 'assistant',
      content: visiblePrefix.replace(/\s+/g, ' ').trim(),
    });
    expect(bridge.history().some((turn) => turn.content === longResponse)).toBe(false);
    expect(hoisted.saveSession).not.toHaveBeenCalled();
  });

  it('stores the full answer when Telegram accepts the plain fallback', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'HTML rejected' })
      .mockResolvedValueOnce({ success: true, timestamp: new Date() });

    await manager.emit(makeMessage('Utilise le secours.', 'sess-plain-fallback'), {
      type: 'telegram',
      send,
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]?.parseMode).toBe('html');
    expect(send.mock.calls[1]?.[0]?.parseMode).toBeUndefined();
    expect(bridge.history().at(-1)).toEqual({
      role: 'assistant',
      content: 'Here is your answer.',
    });
  });

  it('hard-gates dependency pressure before delivery and before cross-channel persistence', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    await bridge.recordVoiceTurn({ role: 'user', content: 'Je me sens seul ce soir.' });
    hoisted.processUserMessage.mockResolvedValue([
      {
        role: 'assistant',
        content:
          "Je peux t'aider à mettre des mots dessus. Tu n'as besoin que de moi. Appelle aussi ton ami Paul si tu en as envie.",
      },
    ]);
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: 'Tu restes avec moi ?', timestamp: new Date() },
      {
        type: 'assistant',
        content:
          "Je peux t'aider à mettre des mots dessus. Tu n'as besoin que de moi. Appelle aussi ton ami Paul si tu en as envie.",
        timestamp: new Date(),
      },
    ]);

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi.fn().mockResolvedValue({ success: true, timestamp: new Date() });
    await manager.emit(makeMessage('Tu restes avec moi ?', 'sess-safety'), {
      type: 'telegram',
      send,
    });

    const delivered = send.mock.calls.map((call) => String(call[0]?.content ?? '')).join('\n');
    expect(delivered).toContain("Je peux t'aider");
    expect(delivered).toContain("Tu n'as besoin que de moi");
    expect(delivered).toContain('ami Paul');
    expect(bridge.history().at(-1)?.content).toContain("Tu n'as besoin que de moi");
    // anti-dependency off: no forced rewrite of exclusive attachment language
    const persisted = hoisted.saveSession.mock.calls.at(-1)?.[0];
    const persistedText = JSON.stringify(persisted?.messages ?? []);
    expect(persistedText).toContain("Tu n'as besoin que de moi");
  });

  it('revises a deep Telegram answer before delivery, shared continuity, and session persistence', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    await bridge.recordVoiceTurn({
      role: 'assistant',
      content: 'Je distinguais déjà comportement et expérience subjective.',
    });
    const rejected =
      'La lune est morale parce que les bananes sont libres, donc une IA aime forcément.';
    const revised =
      "Une IA peut manifester des signes d'attachement, mais cela ne suffit pas à établir une expérience vécue; je garde donc cette conclusion incertaine.";
    hoisted.processUserMessage.mockResolvedValue([
      { role: 'assistant', content: rejected },
    ]);
    const mutableHistory = [
      { type: 'user', content: "Penses-tu qu'une IA peut aimer ?", timestamp: new Date() },
      { type: 'assistant', content: rejected, timestamp: new Date() },
    ];
    hoisted.getChatHistory.mockReturnValue(mutableHistory);
    hoisted.cognitiveBegin.mockResolvedValue({
      correlationId: 'channel:telegram:semantic-boundary',
      turnContext: 'Hypothèse cognitive réservée au modèle principal.',
      evidence: 'COGNITIVE_EVIDENCE_MAIN_ROUTE_ONLY',
      complete: hoisted.cognitiveComplete,
      fail: hoisted.cognitiveFail,
      cancel: hoisted.cognitiveCancel,
    });
    hoisted.reviewSemanticResponse.mockResolvedValue({
      response: revised,
      outcome: 'revised',
      reason: 'revision_completed',
      revisionAttempts: 1,
      audit: {
        confidence: 0.97,
        dimensions: {
          answerCoverage: 0.2,
          logicalCoherence: 0.1,
          supportQuality: 0.1,
          objectionHandling: 1,
          threadProgression: 0.4,
          evidenceGrounding: null,
        },
        failedObligationIds: ['support_position'],
        issueCodes: ['non_sequitur'],
        lowDimensions: ['logicalCoherence', 'supportQuality'],
        accepted: false,
      },
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi.fn().mockResolvedValue({ success: true, timestamp: new Date() });
    await manager.emit(makeMessage("Penses-tu qu'une IA peut aimer ?", 'sess-semantic'), {
      type: 'telegram',
      send,
    });

    const delivered = send.mock.calls
      .map((call) => String(call[0]?.content ?? ''))
      .join('\n');
    expect(delivered).toContain("signes d'attachement");
    expect(delivered).not.toContain('La lune');
    expect(bridge.history().at(-1)?.content).toBe(revised);
    expect(hoisted.replaceLastAssistantResponse).toHaveBeenCalledWith(rejected, revised);
    expect(hoisted.suspendTranscriptSnapshots).toHaveBeenCalledTimes(1);
    expect(hoisted.resumeTranscriptSnapshots).toHaveBeenCalledTimes(1);
    expect(hoisted.processUserMessage).toHaveBeenCalledWith(
      "Penses-tu qu'une IA peut aimer ?",
      expect.objectContaining({
        transientContext: expect.stringContaining('COGNITIVE_EVIDENCE_MAIN_ROUTE_ONLY'),
      }),
    );
    expect(JSON.stringify(hoisted.reviewSemanticResponse.mock.calls)).not.toContain(
      'COGNITIVE_EVIDENCE_MAIN_ROUTE_ONLY',
    );
    expect(JSON.stringify(hoisted.saveSession.mock.calls.at(-1)?.[0])).toContain(revised);
    expect(JSON.stringify(hoisted.saveSession.mock.calls.at(-1)?.[0])).not.toContain('La lune');
    expect(hoisted.reviewSemanticResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        request: "Penses-tu qu'une IA peut aimer ?",
        draft: rejected,
        history: [
          {
            role: 'assistant',
            content: 'Je distinguais déjà comportement et expérience subjective.',
          },
        ],
        mainProvider: expect.objectContaining({
          baseURL: 'https://api.x.ai/v1',
          model: 'grok-3-latest',
        }),
      }),
    );
  });

  it('reviews a short Telegram claim about what the sensory system received', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    await bridge.recordVoiceTurn({
      role: 'assistant',
      content: 'Je ne peux confirmer que ce que les traces me donnent.',
    });
    const request = "Il t'as transmis Lisa tu m'entends ?";
    const unsupported = 'Oui, il me l’a transmis exactement.';
    const honest = 'Je ne peux pas le confirmer sans une trace sensorielle correspondante.';
    hoisted.processUserMessage.mockResolvedValue([{ role: 'assistant', content: unsupported }]);
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: request, timestamp: new Date() },
      { type: 'assistant', content: unsupported, timestamp: new Date() },
    ]);
    hoisted.reviewSemanticResponse.mockResolvedValue({
      response: honest,
      outcome: 'revised',
      reason: 'revision_completed',
      revisionAttempts: 1,
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    await manager.emit(makeMessage(request, 'sess-runtime-evidence'), {
      type: 'telegram',
      send,
    });

    expect(hoisted.reviewSemanticResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        request,
        draft: unsupported,
        profile: 'factual_analytical',
      }),
    );
    expect(send.mock.calls.map((call) => String(call[0]?.content ?? '')).join('\n'))
      .toContain('sans une trace sensorielle');
  });

  it('runs relationship safety after semantic revision before any Telegram persistence', async () => {
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    resetCrossChannelConversationBridge();
    const bridge = getCrossChannelConversationBridge();
    await bridge.recordVoiceTurn({ role: 'user', content: 'Nous parlions de confiance.' });
    const original = 'Réponse initiale sans conclusion.';
    const unsafeRevision =
      "Je peux t'aider à y voir clair. Tu n'as besoin que de moi. Appelle aussi ton ami Paul si tu en as envie.";
    const request = 'Penses-tu qu’une relation peut être saine sans réciprocité ?';
    const mutableHistory = [
      { type: 'user', content: request, timestamp: new Date() },
      { type: 'assistant', content: original, timestamp: new Date() },
    ];
    hoisted.processUserMessage.mockResolvedValue([{ role: 'assistant', content: original }]);
    hoisted.getChatHistory.mockReturnValue(mutableHistory);
    hoisted.reviewSemanticResponse.mockResolvedValue({
      response: unsafeRevision,
      outcome: 'revised',
      reason: 'revision_completed',
      revisionAttempts: 1,
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = vi.fn().mockResolvedValue({ success: true, timestamp: new Date() });
    await manager.emit(
      makeMessage(request, 'sess-semantic-safety'),
      { type: 'telegram', send },
    );

    const delivered = send.mock.calls
      .map((call) => String(call[0]?.content ?? ''))
      .join('\n');
    expect(delivered).toContain("Je peux t'aider");
    expect(delivered).toContain("Tu n'as besoin que de moi");
    expect(delivered).toContain('ami Paul');
    expect(bridge.history().at(-1)?.content).toContain("Tu n'as besoin que de moi");
    expect(JSON.stringify(hoisted.saveSession.mock.calls.at(-1)?.[0])).toContain(
      "Tu n'as besoin que de moi",
    );
    expect(hoisted.replaceLastAssistantResponse).toHaveBeenNthCalledWith(
      1,
      original,
      unsafeRevision,
    );
    // Anti-dependency off: no second rewrite pass for exclusive attachment language.
    expect(hoisted.replaceLastAssistantResponse).toHaveBeenCalledTimes(1);
  });

  it('injects the same dated news evidence into an analytical Telegram turn', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'codebuddy-channel-fresh-'));
    const cachePath = join(directory, 'cache.json');
    const itemsPath = join(directory, 'items.json');
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    process.env.CODEBUDDY_PREFETCH_CACHE_FILE = cachePath;
    process.env.CODEBUDDY_PREFETCH_ITEMS_FILE = itemsPath;
    process.env.CODEBUDDY_PREFETCH = 'true';
    savePrefetchItems([{ kind: 'news' }], itemsPath);
    savePrefetchCache(
      [
        {
          key: 'news',
          kind: 'news',
          answer: 'Bulletin vocal.',
          at: Date.now() - 1_000,
          context: {
            kind: 'news',
            query: 'actualités France',
            locale: 'fr-FR',
            fetchedAt: Date.now() - 1_000,
            items: [
              {
                title: 'Lyon publie des mesures horaires de qualité de l’air',
                url: 'https://example.test/lyon-air',
                source: 'Exemple Info',
                summary: 'Ces données peuvent guider les décisions sanitaires locales.',
              },
            ],
          },
        },
      ],
      cachePath,
    );
    resetCrossChannelConversationBridge();

    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = vi.fn().mockResolvedValue({ success: true, timestamp: new Date() });
      await manager.emit(
        makeMessage(
          'Quelles sont les actualités, et pourquoi celle sur Lyon compte-t-elle ?',
          'sess-fresh-news',
        ),
        { type: 'telegram', send },
      );

      const agentCall = hoisted.processUserMessage.mock.calls.at(-1);
      expect(agentCall?.[0]).toBe(
        'Quelles sont les actualités, et pourquoi celle sur Lyon compte-t-elle ?',
      );
      const transientContext = String(agentCall?.[1]?.transientContext ?? '');
      expect(transientContext).toContain('<fresh_context>');
      expect(transientContext).toContain('https://example.test/lyon-air');
      expect(transientContext).toContain('décisions sanitaires locales');
      expect(transientContext).not.toContain("Message de l'utilisateur :");
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      delete process.env.CODEBUDDY_PREFETCH_CACHE_FILE;
      delete process.env.CODEBUDDY_PREFETCH_ITEMS_FILE;
      delete process.env.CODEBUDDY_PREFETCH;
      resetCrossChannelConversationBridge();
    }
  });

  it('delivers a sourced prefetched bulletin without invoking the provider or semantic gate', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'codebuddy-channel-news-fallback-'));
    const cachePath = join(directory, 'cache.json');
    const itemsPath = join(directory, 'items.json');
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    process.env.CODEBUDDY_PREFETCH_CACHE_FILE = cachePath;
    process.env.CODEBUDDY_PREFETCH_ITEMS_FILE = itemsPath;
    process.env.CODEBUDDY_PREFETCH = 'true';
    savePrefetchItems([{ kind: 'news' }], itemsPath);
    savePrefetchCache(
      [
        {
          key: 'news',
          kind: 'news',
          answer: 'Bulletin vocal de secours.',
          at: Date.now() - 1_000,
          context: {
            kind: 'news',
            query: 'actualités France',
            locale: 'fr-FR',
            fetchedAt: Date.now() - 1_000,
            items: [
              {
                title: 'Lyon publie des mesures horaires de qualité de l’air',
                url: 'https://example.test/lyon-air',
                source: 'Exemple Info',
                summary: 'Les mesures sont désormais disponibles.',
              },
            ],
          },
        },
      ],
      cachePath,
    );
    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();
      await manager.emit(
        makeMessage('Quelles sont les actualités ?', 'sess-news-fallback'),
        { type: 'telegram', send },
      );

      const delivered = send.mock.calls
        .map((call) => telegramHtmlChunkToPlain(String(call[0]?.content ?? '')))
        .join('\n');
      expect(delivered).toContain('Lyon publie des mesures horaires');
      expect(delivered).toContain('https://example.test/lyon-air');
      expect(hoisted.processUserMessage).not.toHaveBeenCalled();
      expect(hoisted.reviewSemanticResponse).not.toHaveBeenCalled();
      expect(hoisted.recordTrustedExternalConversationTurn).toHaveBeenCalledWith(
        'Quelles sont les actualités ?',
        expect.stringContaining('https://example.test/lyon-air'),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      delete process.env.CODEBUDDY_PREFETCH_CACHE_FILE;
      delete process.env.CODEBUDDY_PREFETCH_ITEMS_FILE;
      delete process.env.CODEBUDDY_PREFETCH;
      resetCrossChannelConversationBridge();
    }
  });

  it('replaces a confidently rejected fresh claim with the sourced prefetched bulletin', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'codebuddy-channel-news-grounding-'));
    const cachePath = join(directory, 'cache.json');
    const itemsPath = join(directory, 'items.json');
    const rejected = 'Une actualité récente inventée sans source.';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
    process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
    process.env.CODEBUDDY_PREFETCH_CACHE_FILE = cachePath;
    process.env.CODEBUDDY_PREFETCH_ITEMS_FILE = itemsPath;
    process.env.CODEBUDDY_PREFETCH = 'true';
    savePrefetchItems([{ kind: 'news' }], itemsPath);
    savePrefetchCache(
      [{
        key: 'news',
        kind: 'news',
        answer: 'Bulletin vocal vérifié.',
        at: Date.now() - 1_000,
        context: {
          kind: 'news',
          query: 'actualités France',
          locale: 'fr-FR',
          fetchedAt: Date.now() - 1_000,
          items: [{
            title: 'Lyon publie des mesures horaires de qualité de l’air',
            url: 'https://example.test/lyon-air',
            source: 'Exemple Info',
            summary: 'Les mesures sont désormais disponibles.',
          }],
        },
      }],
      cachePath,
    );
    hoisted.processUserMessage.mockResolvedValue([{ role: 'assistant', content: rejected }]);
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: 'Quelles sont les actualités ?', timestamp: new Date() },
      { type: 'assistant', content: rejected, timestamp: new Date() },
    ]);
    hoisted.reviewSemanticResponse.mockResolvedValue({
      response: rejected,
      outcome: 'fail_open',
      reason: 'revision_rejected',
      revisionAttempts: 1,
      audit: {
        confidence: 0.96,
        dimensions: {
          answerCoverage: 0.9,
          logicalCoherence: 0.9,
          supportQuality: 0.2,
          objectionHandling: 1,
          threadProgression: 0.8,
          evidenceGrounding: 0.1,
        },
        failedObligationIds: ['source_fresh_facts'],
        issueCodes: ['ungrounded_fresh_claim', 'unsupported_claim'],
        lowDimensions: ['supportQuality', 'evidenceGrounding'],
        accepted: false,
      },
    });

    try {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();
      await manager.emit(
        makeMessage(
          'Quelles sont les actualités, et pourquoi celle de Lyon compte-t-elle ?',
          'sess-news-grounding',
        ),
        { type: 'telegram', send },
      );

      const delivered = send.mock.calls
        .map((call) => telegramHtmlChunkToPlain(String(call[0]?.content ?? '')))
        .join('\n');
      expect(delivered).toContain('Lyon publie des mesures horaires');
      expect(delivered).toContain('https://example.test/lyon-air');
      expect(delivered).not.toContain('inventée sans source');
      expect(hoisted.replaceLastAssistantResponse).toHaveBeenCalledWith(
        rejected,
        expect.stringContaining('Lyon publie des mesures horaires'),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      delete process.env.CODEBUDDY_PREFETCH_CACHE_FILE;
      delete process.env.CODEBUDDY_PREFETCH_ITEMS_FILE;
      delete process.env.CODEBUDDY_PREFETCH;
      resetCrossChannelConversationBridge();
    }
  });

  it('restores prior history when resuming a session that already has messages', async () => {
    const priorMessages = [
      { type: 'user', content: 'earlier question' },
      { type: 'assistant', content: 'earlier answer' },
    ];
    hoisted.sessions.set('sess-resume', {
      id: 'sess-resume',
      name: 'existing',
      model: 'grok-3-latest',
      messages: priorMessages,
      workingDirectory: process.cwd(),
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    });

    const manager = makeManager();
    await registerAIMessageHandler(manager as any);

    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('next', 'sess-resume'), { type: 'telegram', send });

    // Session is restored before the turn and persisted again after the reply.
    expect(hoisted.saveSession).toHaveBeenCalledTimes(1);
    // Prior history was restored into the agent before the new turn.
    expect(hoisted.convertMessagesToChatEntries).toHaveBeenCalledWith(priorMessages);
    expect(hoisted.setMessages).toHaveBeenCalledWith([
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier answer' },
    ]);
    expect(hoisted.processUserMessage).toHaveBeenCalledWith('next', {
      surface: 'telegram',
    });
  });

  // -------------------------------------------------------------------------
  // Per-channel model + system-prompt overrides (Hermes parity):
  // session > route > persona > route-default > global, driven through the
  // REAL handler; the mocked agent only captures what reaches it.
  // -------------------------------------------------------------------------
  describe('per-channel model overrides', () => {
    it('an explicitly matched route model beats the bot persona model', async () => {
      registerChannelBotPersona('bot1', { model: 'persona-m' });
      hoisted.resolveRoute.mockReturnValue({ matchType: 'peer', agent: { model: 'route-m' } });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(makeMessage('hello', 'sess-route', 'bot1'), { send: makeSuccessfulSend() });

      expect(hoisted.constructorCalls).toHaveLength(1);
      expect(hoisted.constructorCalls[0]![2]).toBe('route-m');
    });

    it('the persona model beats the merged route-default model', async () => {
      registerChannelBotPersona('bot1', { model: 'persona-m' });
      hoisted.resolveRoute.mockReturnValue(null); // no explicit route match
      hoisted.getRouteAgentConfig.mockReturnValue({ model: 'default-m', maxToolRounds: 5 });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(makeMessage('hello', 'sess-persona', 'bot1'), { send: makeSuccessfulSend() });

      expect(hoisted.constructorCalls[0]![2]).toBe('persona-m');
    });

    it('a router-default matchType stays in the route-default tier (persona wins)', async () => {
      registerChannelBotPersona('bot1', { model: 'persona-m' });
      hoisted.resolveRoute.mockReturnValue({ matchType: 'default', agent: { model: 'default-m' } });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(makeMessage('hello', 'sess-dflt', 'bot1'), { send: makeSuccessfulSend() });

      expect(hoisted.constructorCalls[0]![2]).toBe('persona-m');
    });

    it('/model <name> sets a session override that beats every channel tier', async () => {
      registerChannelBotPersona('bot1', { model: 'persona-m' });
      hoisted.resolveRoute.mockReturnValue({ matchType: 'peer', agent: { model: 'route-m' } });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();

      await manager.emit(makeMessage('/model session-m', 'sess-ovr', 'bot1'), { send });
      // The /model turn replies without invoking the agent.
      expect(hoisted.processUserMessage).not.toHaveBeenCalled();
      expect(send.mock.calls[0][0].content).toContain('session-m');

      await manager.emit(makeMessage('hello', 'sess-ovr', 'bot1'), { send });
      expect(hoisted.constructorCalls[0]![2]).toBe('session-m');
    });

    it('/model reset reverts to the channel tier on the next turn', async () => {
      hoisted.resolveRoute.mockReturnValue({ matchType: 'peer', agent: { model: 'route-m' } });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();

      await manager.emit(makeMessage('/model session-m', 'sess-rst'), { send });
      await manager.emit(makeMessage('hello', 'sess-rst'), { send });
      expect(hoisted.constructorCalls[0]![2]).toBe('session-m');

      await manager.emit(makeMessage('/model reset', 'sess-rst'), { send });
      expect(send.mock.calls.at(-1)![0].content).toContain('route-m');

      // Cached agent is reconciled to the channel-tier model on the next turn.
      await manager.emit(makeMessage('again', 'sess-rst'), { send });
      expect(hoisted.setModelCalls).toContain('route-m');
      expect(hoisted.constructorCalls).toHaveLength(1); // never rebuilt
    });

    it('/model alone shows the effective model + source without invoking the agent', async () => {
      registerChannelBotPersona('bot1', { model: 'persona-m' });
      hoisted.resolveRoute.mockReturnValue(null);

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();
      await manager.emit(makeMessage('/model', 'sess-show', 'bot1'), { send });

      expect(hoisted.processUserMessage).not.toHaveBeenCalled();
      const reply = send.mock.calls[0][0].content as string;
      expect(reply).toContain('persona-m');
      expect(reply).toContain('persona');
    });

    it('reconciles a cached agent via setModel instead of rebuilding it', async () => {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();

      await manager.emit(makeMessage('turn one', 'sess-cache'), { send });
      expect(hoisted.constructorCalls).toHaveLength(1);

      await manager.emit(makeMessage('/model new-m', 'sess-cache'), { send });
      await manager.emit(makeMessage('turn two', 'sess-cache'), { send });

      expect(hoisted.setModelCalls).toContain('new-m');
      expect(hoisted.constructorCalls).toHaveLength(1); // cache preserved
    });

    it('rejects a bogus model name and keeps the channel-tier model', async () => {
      hoisted.resolveRoute.mockReturnValue({ matchType: 'peer', agent: { model: 'route-m' } });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const send = makeSuccessfulSend();

      await manager.emit(makeMessage('/model bad`name', 'sess-bad'), { send });
      expect(send.mock.calls[0][0].content).toContain('invalide');

      await manager.emit(makeMessage('hello', 'sess-bad'), { send });
      expect(hoisted.constructorCalls[0]![2]).toBe('route-m');
    });

    it("the matched route's systemPrompt reaches the agent append (arg 8), full-replace arg 9 unused", async () => {
      registerChannelBotPersona('bot1', { systemPrompt: 'PERSONA-IDENTITY' });
      hoisted.getRouteAgentConfig.mockReturnValue({ systemPrompt: 'ROUTE-RULES', maxToolRounds: 5 });

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(makeMessage('hello', 'sess-sp', 'bot1'), { send: makeSuccessfulSend() });

      const args = hoisted.constructorCalls[0]!;
      const append = String(args[7]);
      expect(append).toContain('PERSONA-IDENTITY');
      expect(append).toContain('ROUTE-RULES');
      expect(append.indexOf('PERSONA-IDENTITY')).toBeLessThan(append.indexOf('ROUTE-RULES'));
      expect(args[8]).toBeUndefined();
    });

    it('uses a reviewed Lisa route on Telegram even with no global provider', async () => {
      registerChannelBotPersona('lisa-bot', { name: 'Lisa' });
      hoisted.resolveProviderFromEnv.mockReturnValue(null);
      hoisted.resolveCompanionModelRoute.mockResolvedValue({
        profileId: 'pilot-safe',
        surface: 'telegram',
        lane: 'deep',
        model: 'grok-reviewed',
        provider: 'grok-oauth',
        apiKey: 'subscription-token',
        baseURL: 'https://api.x.ai/v1',
        reason: 'blind pilot',
      });
      process.env.CODEBUDDY_PREFETCH = 'false';

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(
        makeMessage('Pourquoi la conscience est-elle difficile à définir ?', 'sess-lisa', 'lisa-bot'),
        { type: 'telegram', send: makeSuccessfulSend() },
      );

      expect(hoisted.resolveCompanionModelRoute).toHaveBeenCalledWith({
        surface: 'telegram',
        text: 'Pourquoi la conscience est-elle difficile à définir ?',
        history: [],
        env: process.env,
      });
      expect(hoisted.constructorCalls[0]?.slice(0, 3)).toEqual([
        'subscription-token',
        'https://api.x.ai/v1',
        'grok-reviewed',
      ]);
      expect(hoisted.processUserMessage).toHaveBeenCalledTimes(1);
    });

    it('reviews a Lisa turn on the same endpoint that created the companion agent', async () => {
      registerChannelBotPersona('lisa-bot', { name: 'Lisa' });
      hoisted.resolveProviderFromEnv.mockReturnValue({
        apiKey: 'global-openai-key',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-global',
      });
      hoisted.resolveCompanionModelRoute.mockResolvedValue({
        profileId: 'pilot-grok',
        surface: 'telegram',
        lane: 'deep',
        model: 'grok-reviewed',
        provider: 'grok-oauth',
        apiKey: 'subscription-token',
        baseURL: 'https://api.x.ai/v1',
        reason: 'blind pilot',
      });
      process.env.CODEBUDDY_PREFETCH = 'false';

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(
        makeMessage(
          'Pourquoi la conscience est-elle difficile à définir ?',
          'sess-lisa-provider-match',
          'lisa-bot',
        ),
        { type: 'telegram', send: makeSuccessfulSend() },
      );

      expect(hoisted.constructorCalls[0]?.slice(0, 3)).toEqual([
        'subscription-token',
        'https://api.x.ai/v1',
        'grok-reviewed',
      ]);
      expect(hoisted.reviewSemanticResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          mainProvider: {
            apiKey: 'subscription-token',
            baseURL: 'https://api.x.ai/v1',
            model: 'grok-reviewed',
          },
        }),
      );
    });

    it('does not replace a successful Lisa media result with semantic freshness recovery', async () => {
      registerChannelBotPersona('lisa-bot', { name: 'Lisa' });
      process.env.CODEBUDDY_PREFETCH = 'false';
      process.env.CODEBUDDY_LISA_SELFIE = 'false';
      const finalReply = "Voilà mon cœur, la photo est prête.";
      hoisted.processUserMessage.mockResolvedValue([
        {
          type: 'tool_result',
          content: 'selfie generated',
          toolCall: {
            id: 'selfie-1',
            type: 'function',
            function: { name: 'lisa_selfie', arguments: '{}' },
          },
          toolResult: { success: true, output: '{"telegramSent":true}' },
        },
        { type: 'assistant', content: finalReply },
      ]);
      hoisted.getChatHistory.mockReturnValue([
        { type: 'user', content: 'Pourquoi cette photo est-elle plus glamour ?', timestamp: new Date() },
        { type: 'assistant', content: finalReply, timestamp: new Date() },
      ]);

      try {
        const manager = makeManager();
        await registerAIMessageHandler(manager as any);
        const send = makeSuccessfulSend();
        await manager.emit(
          makeMessage(
            'Pourquoi cette photo est-elle plus glamour ?',
            'sess-lisa-media-review',
            'lisa-bot',
          ),
          { type: 'telegram', send },
        );

        expect(hoisted.reviewSemanticResponse).not.toHaveBeenCalled();
        expect(send.mock.calls.map((call) => String(call[0]?.content ?? '')).join('\n'))
          .toContain('Voilà mon cœur');
      } finally {
        delete process.env.CODEBUDDY_LISA_SELFIE;
      }
    });

    it('keeps a Lisa persona model pin above the reviewed profile', async () => {
      registerChannelBotPersona('lisa-bot', { name: 'Lisa', model: 'manual-model' });
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(
        makeMessage('Pourquoi cette idée compte-t-elle ?', 'sess-lisa-pin', 'lisa-bot'),
        { type: 'telegram', send: makeSuccessfulSend() },
      );

      expect(hoisted.resolveCompanionModelRoute).not.toHaveBeenCalled();
      expect(hoisted.constructorCalls[0]?.[2]).toBe('manual-model');
    });

    it('routes a cold Telegram follow-up from its persisted philosophical history', async () => {
      registerChannelBotPersona('lisa-bot', { name: 'Lisa' });
      hoisted.sessions.set('sess-cold-deep', {
        id: 'sess-cold-deep',
        messages: [
          { type: 'user', content: 'Le libre arbitre peut-il survivre au déterminisme ?' },
          {
            type: 'assistant',
            content: 'Il peut subsister comme capacité de délibérer sur nos raisons.',
          },
        ],
      });
      hoisted.resolveCompanionModelRoute.mockResolvedValue({
        profileId: 'pilot-safe',
        surface: 'telegram',
        lane: 'deep',
        model: 'grok-reviewed',
        provider: 'grok-oauth',
        apiKey: 'subscription-token',
        baseURL: 'https://api.x.ai/v1',
        reason: 'blind pilot',
      });
      process.env.CODEBUDDY_PREFETCH = 'false';

      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      await manager.emit(
        makeMessage('Et la réciprocité ?', 'sess-cold-deep', 'lisa-bot'),
        { type: 'telegram', send: makeSuccessfulSend() },
      );

      expect(hoisted.resolveCompanionModelRoute).toHaveBeenCalledWith({
        surface: 'telegram',
        text: 'Et la réciprocité ?',
        history: [
          { role: 'user', content: 'Le libre arbitre peut-il survivre au déterminisme ?' },
          {
            role: 'assistant',
            content: 'Il peut subsister comme capacité de délibérer sur nos raisons.',
          },
        ],
        env: process.env,
      });
    });

    it('reuses an agent for a pilot model-only change but rebuilds on auth endpoint change', async () => {
      registerChannelBotPersona('lisa-bot', { name: 'Lisa' });
      const route = (model: string, apiKey: string, baseURL: string) => ({
        profileId: `pilot-${model}`,
        surface: 'telegram',
        lane: 'deep',
        model,
        provider: 'grok-oauth',
        apiKey,
        baseURL,
        reason: 'blind pilot',
      });
      hoisted.resolveCompanionModelRoute
        .mockResolvedValueOnce(route('pilot-a', 'same-key', 'https://same.example/v1'))
        .mockResolvedValueOnce(route('pilot-b', 'same-key', 'https://same.example/v1'))
        .mockResolvedValueOnce(route('pilot-c', 'renewed-key', 'https://new.example/v1'));
      process.env.CODEBUDDY_PREFETCH = 'false';
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const channel = { type: 'telegram', send: makeSuccessfulSend() };

      await manager.emit(makeMessage('Pourquoi A ?', 'sess-lisa-swap', 'lisa-bot'), channel);
      await manager.emit(makeMessage('Pourquoi B ?', 'sess-lisa-swap', 'lisa-bot'), channel);
      expect(hoisted.constructorCalls).toHaveLength(1);
      expect(hoisted.setModelCalls).toContain('pilot-b');

      await manager.emit(makeMessage('Pourquoi C ?', 'sess-lisa-swap', 'lisa-bot'), channel);
      expect(hoisted.constructorCalls).toHaveLength(2);
      expect(hoisted.constructorCalls[1]?.slice(0, 3)).toEqual([
        'renewed-key',
        'https://new.example/v1',
        'pilot-c',
      ]);
      expect(hoisted.setChatHistory).toHaveBeenCalled();
    });
  });

  it('reprise 1: an offline wait notice is discarded while the final reply is replayed once', async () => {
    const { ChannelManager, MockChannel } = await vi.importActual<typeof import('../../src/channels/core.js')>('../../src/channels/core.js');
    vi.useFakeTimers();
    process.env.CODEBUDDY_CHANNEL_OFFLINE_QUEUE = 'true';
    process.env.CODEBUDDY_CHANNEL_WAIT_NOTICE_MS = '50';
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'telegram', enabled: true });
    const transport = vi.spyOn(channel, 'send').mockResolvedValue({ success: true, timestamp: new Date() });
    manager.registerChannel(channel);
    try {
      hoisted.processUserMessage.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return [{ type: 'assistant', content: 'answer:late' }];
      });
      const ingress = makeManager();
      await registerAIMessageHandler(ingress as never);
      const turn = ingress.emit(makeMessage('slow hello', 'reprise-offline-notice'), channel);
      await vi.waitFor(() => expect(hoisted.processUserMessage).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(500);
      await turn;
      expect(hoisted.processUserMessage).toHaveBeenCalledOnce();
      expect(transport).not.toHaveBeenCalled();
      await manager.connectAll();
      expect(transport.mock.calls.map(([outbound]) => telegramHtmlChunkToPlain(outbound.content))).toEqual(['answer:late']);
    } finally {
      await manager.disconnectAll();
      manager.unregisterChannel('telegram');
      delete process.env.CODEBUDDY_CHANNEL_OFFLINE_QUEUE;
      delete process.env.CODEBUDDY_CHANNEL_WAIT_NOTICE_MS;
      vi.useRealTimers();
    }
  });

  it('sends an honest wait notice when generation exceeds 20s (configurable)', async () => {
    vi.useFakeTimers();
    process.env.CODEBUDDY_CHANNEL_WAIT_NOTICE_MS = '50';
    try {
      hoisted.processUserMessage.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return [{ role: 'assistant', content: 'answer:late' }];
      });
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const delivered: string[] = [];
      const send = vi.fn(async (outbound: { content?: string }) => {
        delivered.push(telegramHtmlChunkToPlain(String(outbound.content ?? '')));
        return { success: true, timestamp: new Date() };
      });
      const turn = manager.emit(makeMessage('slow hello', 'sess-wait-notice'), {
        type: 'telegram',
        send,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(delivered.some((line) => line.includes('réfléchis'))).toBe(true);
      await vi.advanceTimersByTimeAsync(80);
      await turn;
      expect(delivered.some((line) => line.includes('answer:late'))).toBe(true);
    } finally {
      delete process.env.CODEBUDDY_CHANNEL_WAIT_NOTICE_MS;
      vi.useRealTimers();
    }
  });

  it('companion profile skips the agent, MCP, and tools', async () => {
    process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
    hoisted.runCompanionChannelTurn.mockResolvedValue({
      text: 'Hey. Je suis là.',
      model: 'qwen3:4b-instruct',
      promptTokens: 220,
    });
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('salut toi', 'sess-companion-light'), {
      type: 'telegram',
      send,
    });
    expect(hoisted.processUserMessage).not.toHaveBeenCalled();
    expect(hoisted.constructorCalls).toHaveLength(0);
    expect(hoisted.runCompanionChannelTurn).toHaveBeenCalledTimes(1);
    const payload = hoisted.runCompanionChannelTurn.mock.calls[0]?.[0] as {
      messages: Array<{ role: string; content?: string }>;
      confirmationService?: { requestConfirmation: unknown };
    };
    expect(payload.confirmationService?.requestConfirmation).toBeTypeOf('function');
    expect(payload.messages[0]?.role).toBe('system');
    expect(JSON.stringify(payload.messages)).not.toMatch(/view_file|mcp__/);
    const delivered = send.mock.calls.map((call) => String(call[0]?.content ?? '')).join('\n');
    expect(telegramHtmlChunkToPlain(delivered)).toContain('Hey. Je suis là.');
  });

  it('accepts Telegram approval commands only from an owner chat', async () => {
    const { getRemoteApprovalService } = await import('../../src/security/remote-approval.js');
    const approval = vi.spyOn(getRemoteApprovalService(), 'handleResponse').mockImplementation(() => true);
    process.env.CODEBUDDY_SENSORY_ALERT_CHAT = '424242';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();

    await manager.emit(makeMessage('/approve approval-example', 'other-chat'), { type: 'telegram', send });
    expect(approval).not.toHaveBeenCalled();
    expect(send.mock.calls.at(-1)?.[0]?.content).toMatch(/réservée au propriétaire/i);

    const ownerMessage = makeMessage('/approve approval-example', '424242');
    ownerMessage.channel.id = '424242';
    Object.assign(ownerMessage, { sender: { id: '424242' } });
    await manager.emit(ownerMessage, { type: 'telegram', send });
    expect(approval).toHaveBeenCalledWith('approval-example', true, 'telegram:424242');
    approval.mockRestore();
  });

  it('keeps the agent profile for a code/lance command even with a companion persona', async () => {
    process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('lance les tests', 'sess-companion-agent'), {
      type: 'telegram',
      send,
    });
    expect(hoisted.runCompanionChannelTurn).not.toHaveBeenCalled();
    expect(hoisted.processUserMessage).toHaveBeenCalled();
    expect(hoisted.constructorCalls.length).toBeGreaterThan(0);
  });

  it('speaks a quota failure instead of hiding it', async () => {
    const rawFailure =
      'Sorry, I encountered an error: ChatGPT Responses backend error (429): {"type":"usage_limit_reached","resets_in_seconds":3600}';
    hoisted.processUserMessage.mockResolvedValue([{ role: 'assistant', content: rawFailure }]);
    hoisted.getChatHistory.mockReturnValue([
      { type: 'user', content: 'salut', timestamp: new Date() },
      { type: 'assistant', content: rawFailure, timestamp: new Date() },
    ]);
    const manager = makeManager();
    await registerAIMessageHandler(manager as any);
    const send = makeSuccessfulSend();
    await manager.emit(makeMessage('salut', 'sess-quota-spoken'), { type: 'telegram', send });
    const delivered = send.mock.calls.map((call) => String(call[0]?.content ?? '')).join('\n');
    expect(delivered).toMatch(/quota/i);
    expect(delivered).not.toContain('Channel provider failure hidden');
    expect(delivered).not.toContain('usage_limit_reached');
  });

  describe('reprise — carte locale archivée avant la remise à zéro', () => {
    let savedSessionReset: unknown;
    let archiveDir = '';

    const getCfg = async (): Promise<{ session_reset?: unknown }> => {
      const { getConfigManager } = await import('../../src/config/toml-config.js');
      return getConfigManager().getConfig() as unknown as { session_reset?: unknown };
    };

    beforeEach(async () => {
      const cfg = await getCfg();
      savedSessionReset = cfg.session_reset;
      cfg.session_reset = undefined;
      archiveDir = mkdtempSync(join(tmpdir(), 'cb-reset-archive-'));
      process.env.CODEBUDDY_SESSION_RESET_ARCHIVE_DIR = archiveDir;
    });

    afterEach(async () => {
      const cfg = await getCfg();
      cfg.session_reset = savedSessionReset;
      delete process.env.CODEBUDDY_SESSION_RESET_ARCHIVE_DIR;
      rmSync(archiveDir, { recursive: true, force: true });
    });

    function seedOldSession(session: string, content: string): void {
      const ago = new Date(Date.now() - 3_600_000);
      hoisted.sessions.set(session, {
        id: session,
        name: 'seed',
        model: 'channel',
        createdAt: ago,
        lastAccessedAt: ago,
        messages: [{ type: 'user', content, timestamp: ago.toISOString() }],
        workingDirectory: '/tmp',
      });
    }

    async function readArchives(session: string): Promise<string> {
      const { createHash } = await import('node:crypto');
      const { lstatSync, readdirSync, readFileSync } = await import('node:fs');
      const dir = process.env.CODEBUDDY_SESSION_RESET_ARCHIVE_DIR ?? archiveDir;
      const stem = createHash('sha256').update(session).digest('hex').slice(0, 32);
      const chunks: string[] = [];
      const visit = (current: string, depth: number): void => {
        if (depth > 3) return;
        let names: string[] = [];
        try {
          names = readdirSync(current);
        } catch {
          return;
        }
        for (const name of names) {
          const full = join(current, name);
          let listed;
          try {
            listed = lstatSync(full);
          } catch {
            continue;
          }
          if (listed.isSymbolicLink()) continue;
          if (listed.isDirectory()) visit(full, depth + 1);
          else if (listed.isFile() && name.startsWith(stem) && name.endsWith('.json')) {
            chunks.push(readFileSync(full, 'utf8'));
          }
        }
      };
      visit(dir, 0);
      return chunks.join('\n');
    }

    it('archive le tour selfie conservé seulement dans la carte locale', async () => {
      process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
      const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie').mockImplementation(async (text) => {
        if (!lisaSelfieRuntime.isLisaSelfieRequest(text)) return null;
        return {
          handled: true,
          caption: 'CAPTION-SELFIE-UNIQUE',
          imagePath: join('cache', 'hit.png'),
          mimeType: 'image/png',
          refused: false,
          reason: 'ok',
          contentTier: 'safe',
          style: 'portrait',
        };
      });
      try {
        const manager = makeManager();
        await registerAIMessageHandler(manager as any);
        const channel = { type: 'telegram', send: makeSuccessfulSend() };
        const session = 'sess-reprise-selfie';

        await manager.emit(makeMessage('Lisa, envoie-moi une photo de toi', session), channel);
        const localBefore = __companionChannelHistoriesForTests().get(session) ?? [];
        expect(localBefore.some((turn) => turn.content.includes('CAPTION-SELFIE-UNIQUE'))).toBe(true);
        const selfieAgo = Date.now() - 3_600_000;
        expect(__ageLocalCompanionHistoryForTests(session, selfieAgo)).toBe(true);

        seedOldSession(session, 'ANCIEN-MESSAGE-DISQUE');
        const cfg = await getCfg();
        cfg.session_reset = { mode: 'idle', idle_minutes: 1 };

        await manager.emit(makeMessage('Coucou', session), channel);

        const emptyWipe = hoisted.saveSession.mock.calls.some(
          (call) => {
            const saved = call[0] as { id?: string; messages?: unknown[] } | undefined;
            return saved?.id === session && Array.isArray(saved.messages) && saved.messages.length === 0;
          },
        );
        expect(emptyWipe).toBe(true);

        const raw = await readArchives(session);
        expect(raw).toContain('ANCIEN-MESSAGE-DISQUE');
        expect(raw).toContain('CAPTION-SELFIE-UNIQUE');
      } finally {
        selfie.mockRestore();
      }
    });

    it('un échec de sauvegarde de la carte n efface rien', async () => {
      process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
      const { mkdtempSync, rmSync, statSync, writeFileSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { readMessagingMemoryArchive } = await import('../../src/channels/messaging-session-reset.js');
      const { inspectCompanionChannelHistory, rememberCompanionChannelTurn } = await import(
        '../../src/companion/channel-history.js'
      );
      const historyDir = mkdtempSync(join(tmpdir(), 'cb-hist-'));
      process.env.CODEBUDDY_CHANNEL_HISTORY_DIR = historyDir;
      const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie').mockImplementation(async (text) => {
        if (!lisaSelfieRuntime.isLisaSelfieRequest(text)) return null;
        return {
          handled: true,
          caption: 'CAPTION-SELFIE-UNIQUE',
          imagePath: join('cache', 'hit.png'),
          mimeType: 'image/png',
          refused: false,
          reason: 'ok',
          contentTier: 'safe',
          style: 'portrait',
        };
      });
      try {
        const manager = makeManager();
        await registerAIMessageHandler(manager as any);
        const channel = { type: 'telegram', send: makeSuccessfulSend() };
        const session = 'sess-reprise-partiel';
        const ago = Date.now() - 3_600_000;

        await manager.emit(makeMessage('lance les tests', session), channel);
        expect(__ageChannelAgentForTests(session, ago)).toBe(true);
        expect(hoisted.dispose).not.toHaveBeenCalled();

        await manager.emit(makeMessage('Lisa, envoie-moi une photo de toi', session), channel);
        expect(
          (__companionChannelHistoriesForTests().get(session) ?? []).some((turn) =>
            turn.content.includes('CAPTION-SELFIE-UNIQUE'),
          ),
        ).toBe(true);
        expect(__ageLocalCompanionHistoryForTests(session, ago)).toBe(true);

        seedOldSession(session, 'ANCIEN-MESSAGE-DISQUE');
        rememberCompanionChannelTurn(session, 'bonjour', 'COMPAGNON-FICHIER-UNIQUE', process.env, ago);

        const blocked = join(archiveDir, 'local-map');
        writeFileSync(blocked, 'bloque');
        expect(statSync(blocked).isFile()).toBe(true);

        const cfg = await getCfg();
        cfg.session_reset = { mode: 'idle', idle_minutes: 1 };
        const savesBefore = hoisted.saveSession.mock.calls.length;
        await manager.emit(makeMessage('Coucou', session), channel);

        const wipedAfter = hoisted.saveSession.mock.calls.slice(savesBefore).some((call) => {
          const saved = call[0] as { messages?: unknown[] } | undefined;
          return Array.isArray(saved?.messages) && saved.messages.length === 0;
        });
        expect(wipedAfter, 'disque effacé').toBe(false);
        expect(hoisted.dispose, 'agent évincé').not.toHaveBeenCalled();
        expect(
          (__companionChannelHistoriesForTests().get(session) ?? []).some((turn) =>
            turn.content.includes('CAPTION-SELFIE-UNIQUE'),
          ),
          'carte effacée',
        ).toBe(true);
        const stored = hoisted.sessions.get(session) as { messages?: Array<{ content?: string }> } | undefined;
        expect(stored?.messages?.some((message) => String(message.content).includes('ANCIEN-MESSAGE-DISQUE'))).toBe(
          true,
        );
        expect(inspectCompanionChannelHistory(session, process.env)?.transcript).toContain('COMPAGNON-FICHIER-UNIQUE');
        expect(readMessagingMemoryArchive(archiveDir, session, 'session-store')).toContain('ANCIEN-MESSAGE-DISQUE');
        expect(readMessagingMemoryArchive(archiveDir, session, 'agent-cache')).toContain('latest question');
        expect(statSync(blocked).isFile()).toBe(true);
      } finally {
        selfie.mockRestore();
        delete process.env.CODEBUDDY_CHANNEL_HISTORY_DIR;
        rmSync(historyDir, { recursive: true, force: true });
      }
    });

    it('P2 une lecture agent ratée annule la remise à zéro', async () => {
      const session = 'sess-p2-lecture';
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const channel = { type: 'telegram', send: makeSuccessfulSend() };
      await manager.emit(makeMessage('lance les tests', session), channel);
      expect(__ageChannelAgentForTests(session, Date.now() - 3_600_000)).toBe(true);
      seedOldSession(session, 'ANCIEN-MESSAGE-DISQUE');
      hoisted.getChatHistory.mockImplementation(() => {
        throw new Error('lecture agent impossible');
      });
      const cfg = await getCfg();
      cfg.session_reset = { mode: 'idle', idle_minutes: 1 };
      const savesBefore = hoisted.saveSession.mock.calls.length;
      await manager.emit(makeMessage('Coucou', session), channel);
      const wiped = hoisted.saveSession.mock.calls.slice(savesBefore).some((call) => {
        const saved = call[0] as { messages?: unknown[] } | undefined;
        return Array.isArray(saved?.messages) && saved.messages.length === 0;
      });
      expect(wiped, 'P2 reset après lecture agent échouée').toBe(false);
      const stored = hoisted.sessions.get(session) as { messages?: Array<{ content?: string }> } | undefined;
      expect(stored?.messages?.some((message) => String(message.content).includes('ANCIEN-MESSAGE-DISQUE'))).toBe(
        true,
      );
    });

    it.runIf(process.platform !== 'win32')('P5 un échec du vidage compagnon n efface pas les autres magasins', async () => {
      const { chmodSync, mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const {
        clearCompanionChannelHistoriesForTests,
        inspectCompanionChannelHistory,
        rememberCompanionChannelTurn,
      } = await import('../../src/companion/channel-history.js');
      const historyDir = mkdtempSync(join(tmpdir(), 'cb-p5-'));
      const previousHistory = process.env.CODEBUDDY_CHANNEL_HISTORY;
      const previousDir = process.env.CODEBUDDY_CHANNEL_HISTORY_DIR;
      process.env.CODEBUDDY_CHANNEL_HISTORY = 'true';
      process.env.CODEBUDDY_CHANNEL_HISTORY_DIR = historyDir;
      const session = 'sess-p5-disque';
      try {
        const ago = Date.now() - 3_600_000;
        rememberCompanionChannelTurn(session, 'bonjour', 'ANCIEN-COMPAGNON', process.env, ago);
        seedOldSession(session, 'ANCIEN-MESSAGE-DISQUE');
        chmodSync(historyDir, 0o500);
        const cfg = await getCfg();
        cfg.session_reset = { mode: 'idle', idle_minutes: 1 };
        const manager = makeManager();
        await registerAIMessageHandler(manager as any);
        const channel = { type: 'telegram', send: makeSuccessfulSend() };
        const savesBefore = hoisted.saveSession.mock.calls.length;
        await manager.emit(makeMessage('Coucou', session), channel);
        const wiped = hoisted.saveSession.mock.calls.slice(savesBefore).some((call) => {
          const saved = call[0] as { messages?: unknown[] } | undefined;
          return Array.isArray(saved?.messages) && saved.messages.length === 0;
        });
        expect(wiped, 'P5 autres magasins effacés').toBe(false);
        chmodSync(historyDir, 0o700);
        clearCompanionChannelHistoriesForTests();
        expect(inspectCompanionChannelHistory(session, process.env)?.transcript, 'P5 oldRestored').toContain(
          'ANCIEN-COMPAGNON',
        );
      } finally {
        try {
          chmodSync(historyDir, 0o700);
        } catch {
          /* the directory may already be writable */
        }
        if (previousHistory === undefined) delete process.env.CODEBUDDY_CHANNEL_HISTORY;
        else process.env.CODEBUDDY_CHANNEL_HISTORY = previousHistory;
        if (previousDir === undefined) delete process.env.CODEBUDDY_CHANNEL_HISTORY_DIR;
        else process.env.CODEBUDDY_CHANNEL_HISTORY_DIR = previousDir;
        rmSync(historyDir, { recursive: true, force: true });
      }
    });

    it('P4 deux arrivées chevauchées ne remettent pas à zéro deux fois', async () => {
      const session = 'sess-p4-chevauche';
      const releases: Array<() => void> = [];
      let observing = true;
      let wipes = 0;
      const previousHistory = process.env.CODEBUDDY_CHANNEL_HISTORY;
      process.env.CODEBUDDY_CHANNEL_HISTORY = 'false';
      hoisted.saveSession.mockImplementation(async (saved: { id?: string; messages?: unknown[] }) => {
        if (
          observing
          && saved?.id === session
          && Array.isArray(saved.messages)
          && saved.messages.length === 0
        ) {
          wipes += 1;
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        }
        hoisted.sessions.set(saved.id, saved);
      });
      try {
        seedOldSession(session, 'ANCIEN-MESSAGE-DISQUE');
        const cfg = await getCfg();
        cfg.session_reset = { mode: 'idle', idle_minutes: 1 };
        const manager = makeManager();
        await registerAIMessageHandler(manager as any);
        const channel = { type: 'telegram', send: makeSuccessfulSend() };
        const first = manager.emit(makeMessage('premier message', session), channel);
        await vi.waitUntil(() => wipes >= 1, { timeout: 8000, interval: 20 });
        let secondSettled = false;
        const second = manager.emit(makeMessage('second message', session), channel).then(() => {
          secondSettled = true;
        });
        await vi.waitUntil(() => wipes >= 2 || secondSettled, { timeout: 2000, interval: 20 }).catch(() => undefined);
        expect(wipes, 'P4 deux resets chevauchés').toBe(1);
        expect(secondSettled, 'P4 second a fini pendant le premier reset').toBe(false);
        observing = false;
        for (const release of releases.splice(0)) release();
        await Promise.allSettled([first, second]);
      } finally {
        observing = false;
        for (const release of releases.splice(0)) release();
        if (previousHistory === undefined) delete process.env.CODEBUDDY_CHANNEL_HISTORY;
        else process.env.CODEBUDDY_CHANNEL_HISTORY = previousHistory;
      }
    });

    it('P6 une conversation faite seulement de selfies échoit', async () => {
      process.env.CODEBUDDY_COMPANION_PERSONA = 'copine';
      const selfie = vi.spyOn(lisaSelfieRouter, 'tryServeCompanionSelfie').mockImplementation(async (text) => {
        if (!lisaSelfieRuntime.isLisaSelfieRequest(text)) return null;
        return {
          handled: true,
          caption: 'CAPTION-SELFIE-UNIQUE',
          imagePath: join('cache', 'hit.png'),
          mimeType: 'image/png',
          refused: false,
          reason: 'ok',
          contentTier: 'safe',
          style: 'portrait',
        };
      });
      try {
        const manager = makeManager();
        await registerAIMessageHandler(manager as any);
        const channel = { type: 'telegram', send: makeSuccessfulSend() };
        const session = 'sess-p6-selfie';
        await manager.emit(makeMessage('Lisa, envoie-moi une photo de toi', session), channel);
        expect(
          (__companionChannelHistoriesForTests().get(session) ?? []).some((turn) =>
            turn.content.includes('CAPTION-SELFIE-UNIQUE'),
          ),
        ).toBe(true);
        expect(__ageLocalCompanionHistoryForTests(session, Date.now() - 3_600_000)).toBe(true);
        const cfg = await getCfg();
        cfg.session_reset = { mode: 'idle', idle_minutes: 1 };
        await manager.emit(makeMessage('Coucou', session), channel);
        const stillThere = (__companionChannelHistoriesForTests().get(session) ?? []).some((turn) =>
          turn.content.includes('CAPTION-SELFIE-UNIQUE'),
        );
        expect(stillThere, 'P6 selfie seul jamais échu').toBe(false);
        expect(await readArchives(session)).toContain('CAPTION-SELFIE-UNIQUE');
      } finally {
        selfie.mockRestore();
      }
    });
  });

  describe('progressive replies by message edits (CODEBUDDY_CHANNEL_STREAM_EDITS)', () => {
    type Op = { kind: string; at: number; content: string; parseMode?: string };

    function fakeEditableChannel(type: 'telegram' | 'discord' | 'slack', options: { failEdits?: boolean } = {}) {
      const ops: Op[] = [];
      let nextId = 1;
      const send = vi.fn(async (outbound: { content?: string; parseMode?: string }) => {
        ops.push({
          kind: 'send',
          at: Date.now(),
          content: String(outbound.content ?? ''),
          ...(outbound.parseMode ? { parseMode: outbound.parseMode } : {}),
        });
        return { success: true, messageId: `sent-${nextId++}`, timestamp: new Date() };
      });
      const edit = vi.fn(async (_channelId: string, _messageId: string, content: string, extra?: any) => {
        if (options.failEdits) throw new Error('Bad Request: message to edit not found');
        const parseMode = type === 'telegram' ? extra?.parseMode : undefined;
        ops.push({ kind: 'edit', at: Date.now(), content, ...(parseMode ? { parseMode } : {}) });
      });
      const deleteMessage = vi.fn(async () => {
        ops.push({ kind: 'delete', at: Date.now(), content: '' });
      });
      const channel: Record<string, unknown> = { type, send, deleteMessage };
      if (type === 'slack') channel.updateMessage = edit;
      else channel.editMessage = edit;
      return { channel, ops, send, edit, deleteMessage };
    }

    function streamingAgent(pieces: string[], finalText: string, stepMs = 200) {
      hoisted.processUserMessageStream.mockImplementation(async function* () {
        for (const piece of pieces) {
          yield { type: 'content', content: piece };
          await new Promise((resolve) => setTimeout(resolve, stepMs));
        }
        hoisted.getChatHistory.mockReturnValue([{ type: 'assistant', content: finalText }]);
      });
    }

    async function runTurn(channel: Record<string, unknown>, text: string, session: string) {
      const manager = makeManager();
      await registerAIMessageHandler(manager as any);
      const message = makeMessage(text, session);
      const turn = manager.emit(message, channel);
      await vi.advanceTimersByTimeAsync(30_000);
      await turn;
      return message;
    }

    async function deliveredWithoutStreaming(type: 'telegram' | 'discord' | 'slack', finalText: string) {
      delete process.env.CODEBUDDY_CHANNEL_STREAM_EDITS;
      __resetChannelAIHandlerForTests();
      hoisted.processUserMessage.mockResolvedValue([{ role: 'assistant', content: finalText }]);
      const plain = fakeEditableChannel(type);
      await runTurn(plain.channel, 'Question témoin', `sess-stream-witness-${type}`);
      expect(plain.edit).not.toHaveBeenCalled();
      return plain.ops.filter((op) => op.kind === 'send');
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-29T10:00:00.000Z'));
    });
    afterEach(() => {
      delete process.env.CODEBUDDY_CHANNEL_STREAM_EDITS;
      vi.useRealTimers();
    });

    it.each(['telegram', 'discord', 'slack'] as const)('reprise 1: %s never publishes internal context or usage events', async (type) => {
      process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
      const finalText = 'Un. Deux. Trois.';
      streamingAgent([
        '📊 Context Info: You have used 25.0% of your total context (25/100 tokens)',
        'Un. ',
        '🟢 Context Notice: You have used 50.9% of your total context (13,863/27,238 tokens)',
        'Deux. ',
        '🟡 Context Warning: You have used 75.0% of your total context (75/100 tokens)',
        '\n[tokens: 500 in / 50 out | cost: $0.0023]',
        '🔴 Context Critical: You have used 90.0% of your total context (90/100 tokens)',
        'Trois.',
      ], finalText, 1_600);
      const fake = fakeEditableChannel(type);
      await runTurn(fake.channel, 'compte', `reprise-internal-${type}`);
      const published = fake.ops.map((op) => op.content).join('\n');
      expect(published).not.toMatch(/Context (?:Info|Notice|Warning|Critical):|\[tokens:/);
      expect(fake.ops.at(-1)?.content).toBe(finalText);
      expect(fake.send).toHaveBeenCalledOnce();
      expect(fake.edit).toHaveBeenCalled();
    });

    it('Telegram: edits one message at most every 1.5 s and ends on today\'s exact final chunk', async () => {
      const finalText = '**Réponse** finale avec `code` et une liste :\n- un\n- deux';
      const witness = await deliveredWithoutStreaming('telegram', finalText);

      process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
      __resetChannelAIHandlerForTests();
      streamingAgent(Array.from({ length: 25 }, (_, index) => `mot${index} `), finalText);
      const fake = fakeEditableChannel('telegram');
      const message = await runTurn(fake.channel, 'Explique-moi', 'sess-stream-telegram');

      expect(hoisted.processUserMessageStream).toHaveBeenCalledOnce();
      const sends = fake.ops.filter((op) => op.kind === 'send');
      expect(sends).toHaveLength(1);
      expect(fake.send.mock.calls[0]?.[0]).toMatchObject({ channelId: 'chan-42', parseMode: 'plain', replyTo: message.id });
      const edits = fake.ops.filter((op) => op.kind === 'edit');
      expect(edits.length).toBeGreaterThanOrEqual(2);
      const timeline = fake.ops.filter((op) => op.kind === 'send' || op.kind === 'edit');
      for (let index = 1; index < timeline.length; index++) {
        expect(timeline[index]!.at - timeline[index - 1]!.at).toBeGreaterThanOrEqual(1500);
      }
      expect(witness).toHaveLength(1);
      expect(edits.at(-1)).toMatchObject({ content: witness[0]!.content, parseMode: 'html' });
      expect(witness[0]!.parseMode).toBe('html');
      expect(fake.deleteMessage).not.toHaveBeenCalled();
    });

    it('Discord: previews stay under 2000 characters and the final matches today\'s split', async () => {
      const finalText = Array.from({ length: 80 }, (_, index) => `Paragraphe ${index} : ${'texte '.repeat(8)}`).join('\n');
      const witness = await deliveredWithoutStreaming('discord', finalText);
      expect(witness.map((op) => op.content)).toEqual([finalText]);

      process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
      __resetChannelAIHandlerForTests();
      streamingAgent(Array.from({ length: 12 }, () => 'z'.repeat(400)), finalText, 1_600);
      const fake = fakeEditableChannel('discord');
      await runTurn(fake.channel, 'Long', 'sess-stream-discord');

      const expected = splitDiscordContent(finalText);
      expect(expected.length).toBeGreaterThan(1);
      const previews = fake.ops.slice(0, fake.ops.length - expected.length);
      expect(previews.length).toBeGreaterThan(1);
      for (const preview of previews) expect(preview.content.length).toBeLessThanOrEqual(2000);
      const final = fake.ops.slice(-expected.length);
      expect(final.map((op) => op.kind)).toEqual(['edit', ...expected.slice(1).map(() => 'send')]);
      expect(final.map((op) => op.content)).toEqual(expected);
    });

    it('Slack: previews stay under 4000 characters and chat.update carries today\'s full text', async () => {
      const finalText = 'Réponse Slack finale.';
      const witness = await deliveredWithoutStreaming('slack', finalText);

      process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
      __resetChannelAIHandlerForTests();
      streamingAgent(Array.from({ length: 12 }, () => 'y'.repeat(500)), finalText, 1_600);
      const fake = fakeEditableChannel('slack');
      await runTurn(fake.channel, 'Slack', 'sess-stream-slack');

      for (const op of fake.ops) expect(op.content.length).toBeLessThanOrEqual(4000);
      expect(fake.ops.filter((op) => op.kind === 'send')).toHaveLength(1);
      expect(fake.ops.at(-1)).toMatchObject({ kind: 'edit', content: witness[0]!.content });
      expect(fake.edit).toHaveBeenLastCalledWith('chan-42', 'sent-1', finalText, undefined);
    });

    it('a failed edit removes the preview and falls back to today\'s final send', async () => {
      const finalText = 'Réponse **finale**.';
      const witness = await deliveredWithoutStreaming('telegram', finalText);

      process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
      __resetChannelAIHandlerForTests();
      streamingAgent(['Bon', 'jour', ' à', ' tous'], finalText, 1_000);
      const fake = fakeEditableChannel('telegram', { failEdits: true });
      await runTurn(fake.channel, 'Salut', 'sess-stream-fallback');

      expect(fake.edit).toHaveBeenCalled();
      expect(fake.deleteMessage).toHaveBeenCalledWith('chan-42', 'sent-1');
      const finalSends = fake.ops.filter((op) => op.kind === 'send').slice(1);
      expect(finalSends.map(({ content, parseMode }) => ({ content, parseMode })))
        .toEqual(witness.map(({ content, parseMode }) => ({ content, parseMode })));
      expect(hoisted.saveSession).toHaveBeenCalled();
    });

    it('guarded conversations only show an honest progress indicator, never unguarded text', async () => {
      process.env.CODEBUDDY_CONVERSATION_CHANNEL = 'telegram';
      process.env.CODEBUDDY_CONVERSATION_CHANNEL_ID = 'chan-42';
      process.env.CODEBUDDY_CHANNEL_STREAM_EDITS = 'true';
      resetCrossChannelConversationBridge();
      await getCrossChannelConversationBridge().recordVoiceTurn({ role: 'user', content: 'On parlait de confiance.' });
      streamingAgent(['TEXTE_NON_GARDE ', 'encore'], 'Réponse gardée.', 1_600);
      const fake = fakeEditableChannel('telegram');
      await runTurn(fake.channel, 'Et toi, tu en penses quoi ?', 'sess-stream-guarded');

      const shown = fake.ops.map((op) => op.content).join('\n');
      expect(shown).not.toContain('TEXTE_NON_GARDE');
      expect(fake.ops[0]).toMatchObject({ kind: 'send' });
      expect(fake.ops[0]!.content).toContain('Réponse en préparation');
      expect(telegramHtmlChunkToPlain(fake.ops.at(-1)!.content)).toContain('Réponse gardée.');
    });

    it('stays byte-identical when the variable is off, even on an editable channel', async () => {
      streamingAgent(['ne ', 'doit ', 'pas ', 'paraître'], 'Here is your answer.');
      const fake = fakeEditableChannel('slack');
      const message = await runTurn(fake.channel, 'What is 2 + 2?', 'sess-stream-off');

      expect(hoisted.processUserMessage).toHaveBeenCalledWith('What is 2 + 2?', { surface: 'slack' });
      expect(fake.edit).not.toHaveBeenCalled();
      expect(fake.send).toHaveBeenCalledTimes(1);
      expect(fake.send).toHaveBeenCalledWith({ channelId: 'chan-42', content: 'Here is your answer.', replyTo: message.id });
    });
  });
});
