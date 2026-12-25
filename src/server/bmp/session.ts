import { createHash, randomUUID } from 'node:crypto';
import type { CodeBuddyMessage } from '../../codebuddy/client.js';
import { bmpIdentityActive, type BmpIdentity } from './auth.js';
import { BMP_VERSION, bmpEnvelope, bmpSchemas, bmpRequest } from './contract.js';
import { BmpStore, messagesInOrder, type BmpEvent } from './store.js';
import { streamBmpText } from './text-stream.js';

export type BmpFrame = {
  id?: string;
  type: string;
  requestId?: string;
  payload: Record<string, unknown>;
};
export type BmpTextStream = (
  messages: CodeBuddyMessage[],
  signal: AbortSignal
) => AsyncIterable<string>;
interface ActiveResponse {
  responseId: string;
  owner: BmpSession;
  cancel(requestId?: string): BmpEvent | undefined;
}
const activeResponses = new Map<string, ActiveResponse>();
const store = new BmpStore();
const subscriptions = new Map<string, Map<BmpSession, string>>();

/** No agent actions. All object lookup is inside the authenticated account partition. */
export class BmpSession {
  private ready = false;
  private closed = false;
  private cancels = new Set<() => void>();
  private subscriptions = new Set<string>();
  private timer: ReturnType<typeof setInterval>;
  constructor(
    readonly identity: BmpIdentity,
    private readonly send: (frame: BmpFrame) => void,
    private readonly storage = store,
    private readonly stream: BmpTextStream = streamBmpText
  ) {
    this.timer = setInterval(() => {
      if (!bmpIdentityActive(identity)) {
        this.error('AUTH_EXPIRED');
        this.close();
      }
    }, 1000);
    this.timer.unref();
  }
  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const key of this.subscriptions) {
      const listeners = subscriptions.get(key);
      listeners?.delete(this);
      if (!listeners?.size) subscriptions.delete(key);
    }
    this.subscriptions.clear();
    for (const cancel of [...this.cancels]) cancel();
  }
  private emit(type: string, payload: Record<string, unknown>, requestId?: string): void {
    if (!this.closed && bmpIdentityActive(this.identity))
      this.send({
        type,
        id:
          payload.conversationId &&
          payload.cursor &&
          (type.startsWith('bmp.response.') || type === 'bmp.message.accepted')
            ? `${payload.conversationId}:${payload.cursor}`
            : randomUUID(),
        ...(requestId ? { requestId } : {}),
        payload: { version: BMP_VERSION, appId: this.identity.aud, ...payload },
      });
  }
  private error(code: string, requestId?: string): void {
    // Expiry still gets a protocol error, but never any conversation data.
    if (!this.closed)
      this.send({
        type: 'bmp.error',
        id: randomUUID(),
        ...(requestId ? { requestId } : {}),
        payload: { code, retryable: false },
      });
  }
  private key(conversationId: string): string {
    return JSON.stringify([
      this.identity.aud,
      this.identity.tenantId,
      this.identity.sub,
      conversationId,
    ]);
  }
  handle(raw: unknown): void {
    const envelope = bmpEnvelope.safeParse(raw);
    if (!envelope.success) {
      this.error('INVALID_MESSAGE');
      return;
    }
    const { type, payload, requestId } = envelope.data;
    if (!bmpIdentityActive(this.identity)) {
      this.error('AUTH_EXPIRED', requestId);
      this.close();
      return;
    }
    if (this.closed) return;
    if (!Object.hasOwn(bmpSchemas, type)) {
      this.error('UNKNOWN_TYPE', requestId);
      return;
    }
    // A wrong application is refused uniformly, before any object lookup.
    if (
      payload &&
      typeof payload === 'object' &&
      'appId' in payload &&
      payload.appId !== this.identity.aud
    ) {
      this.error('APP_FORBIDDEN', requestId);
      return;
    }
    const parsed = bmpRequest.safeParse({ type, payload });
    if (!parsed.success) {
      this.error('INVALID_PAYLOAD', requestId);
      return;
    }
    const { type: kind, payload: data } = parsed.data;
    if ('version' in data && data.version !== BMP_VERSION) {
      this.error('UNSUPPORTED_VERSION', requestId);
      return;
    }
    if (kind === 'bmp.hello') {
      if (!data.versions.includes(BMP_VERSION)) {
        this.error('UNSUPPORTED_VERSION', requestId);
        return;
      }
      if (data.extensions.length) {
        this.error('UNSUPPORTED_EXTENSION', requestId);
        return;
      }
      this.ready = true;
      this.emit(
        'bmp.ready',
        {
          version: BMP_VERSION,
          appId: this.identity.aud,
          extensions: [],
          features: ['text.stream', 'conversation.resume', 'response.cancel'],
          limits: {
            textCharacters: 16000,
            conversations: 32,
            messagesPerConversation: 64,
            replayEvents: 512,
          },
          mediaUpload: false,
          actions: false,
        },
        requestId
      );
      return;
    }
    if (!this.ready) {
      this.error('HELLO_REQUIRED', requestId);
      return;
    }
    if (kind === 'bmp.capabilities.set') {
      const known = ['text.stream', 'camera.photo', 'media.upload.resumable'];
      if (
        data.capabilities.some((value) => !known.includes(value)) ||
        new Set(data.capabilities).size !== data.capabilities.length
      ) {
        this.error('CAPABILITY_UNAVAILABLE', requestId);
        return;
      }
      this.emit(
        'bmp.capabilities.accepted',
        {
          version: BMP_VERSION,
          catalogVersion: '1.0',
          capabilities: data.capabilities.filter((value) => value === 'text.stream'),
        },
        requestId
      );
      return;
    }
    try {
      const account = this.storage.load(this.identity);
      let conversation =
        'conversationId' in data &&
        data.conversationId &&
        Object.hasOwn(account.conversations, data.conversationId)
          ? account.conversations[data.conversationId]
          : undefined;
      if (conversation) {
        let recovered = false;
        for (const message of Object.values(conversation.messages)) {
          if (
            !message.status &&
            activeResponses.get(this.key(conversation.id))?.responseId !== message.responseId
          ) {
            message.status = 'failed';
            this.storage.event(conversation, 'bmp.response.failed', {
              responseId: message.responseId,
              code: 'INTERRUPTED',
            });
            recovered = true;
          }
        }
        if (recovered) this.storage.save(this.identity, account);
      }
      if (kind === 'bmp.conversation.open') {
        if ('conversationId' in data && data.conversationId && !conversation) {
          this.error('OBJECT_NOT_FOUND', requestId);
          return;
        }
        if (!conversation) {
          if (Object.keys(account.conversations).length >= 32) {
            this.error('QUOTA_EXCEEDED', requestId);
            return;
          }
          conversation = { id: randomUUID(), cursor: 0, events: [], messages: {} };
          account.conversations[conversation.id] = conversation;
          this.storage.save(this.identity, account);
        }
        this.emit(
          'bmp.conversation.opened',
          {
            conversationId: conversation.id,
            cursor: conversation.cursor,
            // `order` is a storage detail, not part of the wire contract.
            messages: messagesInOrder(conversation).map(({ order: _order, ...message }) => message),
          },
          requestId
        );
        return;
      }
      if (!conversation) {
        this.error('OBJECT_NOT_FOUND', requestId);
        return;
      }
      if (kind === 'bmp.conversation.subscribe' || kind === 'bmp.sync.ack') {
        const oldest = Number(conversation.events[0]?.payload.cursor ?? 1);
        if (data.cursor > conversation.cursor || data.cursor < oldest - 1) {
          this.emit('bmp.sync.reset_required', { conversationId: conversation.id }, requestId);
          return;
        }
        if (kind === 'bmp.conversation.subscribe') {
          const key = this.key(conversation.id);
          const listeners = subscriptions.get(key) ?? new Map<BmpSession, string>();
          listeners.set(this, requestId);
          subscriptions.set(key, listeners);
          this.subscriptions.add(key);
          for (const event of conversation.events) {
            if (Number(event.payload.cursor) > data.cursor)
              this.emit(event.type, event.payload, requestId);
          }
          this.emit(
            'bmp.conversation.subscribed',
            { conversationId: conversation.id, cursor: conversation.cursor },
            requestId
          );
        } else {
          this.emit(
            'bmp.sync.acknowledged',
            { conversationId: conversation.id, cursor: data.cursor },
            requestId
          );
        }
        return;
      }
      if (kind === 'bmp.response.cancel') {
        const active = activeResponses.get(this.key(conversation.id));
        if (!active || active.responseId !== data.responseId) {
          this.error('OBJECT_NOT_FOUND', requestId);
          return;
        }
        const event = active.cancel(requestId);
        if (event && active.owner !== this) this.emit(event.type, event.payload, requestId);
        return;
      }
      if (kind === 'bmp.message.create') {
        if (data.parts.some((part) => part.type === 'media')) {
          this.error('MEDIA_NOT_READY', requestId);
          return;
        }
        const text = data.parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
        if (text.length > 16000) {
          this.error('INVALID_PAYLOAD', requestId);
          return;
        }
        const hash = createHash('sha256').update(JSON.stringify(data.parts)).digest('hex');
        const previous = Object.hasOwn(conversation.messages, data.clientMessageId)
          ? conversation.messages[data.clientMessageId]
          : undefined;
        if (previous) {
          if (previous.hash !== hash) {
            this.error('IDEMPOTENCY_CONFLICT', requestId);
            return;
          }
          this.emit(
            'bmp.message.accepted',
            {
              conversationId: conversation.id,
              clientMessageId: data.clientMessageId,
              messageId: previous.messageId,
              responseId: previous.responseId,
              duplicate: true,
            },
            requestId
          );
          return;
        }
        if (
          [...activeResponses.values()].filter(
            (active) =>
              active.owner.identity.sub === this.identity.sub &&
              active.owner.identity.tenantId === this.identity.tenantId
          ).length >= 4
        ) {
          this.error('QUOTA_EXCEEDED', requestId);
          return;
        }
        if (activeResponses.has(this.key(conversation.id))) {
          this.error('RESPONSE_IN_PROGRESS', requestId);
          return;
        }
        if (Object.keys(conversation.messages).length >= 64) {
          this.error('QUOTA_EXCEEDED', requestId);
          return;
        }
        const history: CodeBuddyMessage[] = [];
        for (const message of messagesInOrder(conversation)) {
          history.push({ role: 'user', content: message.text });
          if (message.answer) history.push({ role: 'assistant', content: message.answer });
        }
        history.push({ role: 'user', content: text });
        const message = {
          hash,
          messageId: randomUUID(),
          responseId: randomUUID(),
          text,
          order: Object.keys(conversation.messages).length,
        };
        conversation.messages[data.clientMessageId] = message;
        const accepted = this.storage.event(conversation, 'bmp.message.accepted', {
          clientMessageId: data.clientMessageId,
          messageId: message.messageId,
          responseId: message.responseId,
        });
        this.storage.save(this.identity, account); // Durable before ACK or provider invocation.
        this.publishEvent(accepted, requestId);
        this.startResponse(
          conversation.id,
          data.clientMessageId,
          message.responseId,
          history,
          requestId
        );
      }
    } catch {
      this.error('INTERNAL_ERROR', requestId);
    }
  }
  private publishEvent(event: BmpEvent, requestId: string): void {
    this.emit(event.type, event.payload, requestId);
    const key = this.key(String(event.payload.conversationId));
    for (const [session, subscriptionRequestId] of subscriptions.get(key) ?? []) {
      if (session !== this) session.emit(event.type, event.payload, subscriptionRequestId);
    }
  }
  private startResponse(
    conversationId: string,
    clientMessageId: string,
    responseId: string,
    history: CodeBuddyMessage[],
    requestId: string
  ): void {
    const controller = new AbortController();
    const key = this.key(conversationId);
    let terminal = false;
    let correlation = requestId;
    const publish = (
      type: string,
      payload: Record<string, unknown>,
      answer?: string
    ): BmpEvent | undefined => {
      const account = this.storage.load(this.identity);
      const conversation = account.conversations[conversationId];
      if (!conversation) return;
      const message = conversation.messages[clientMessageId];
      if (message) {
        if (answer !== undefined) message.answer = answer;
        if (type === 'bmp.response.completed') message.status = 'completed';
        if (type === 'bmp.response.cancelled') message.status = 'cancelled';
        if (type === 'bmp.response.failed') message.status = 'failed';
      }
      const event = this.storage.event(conversation, type, { responseId, ...payload });
      this.storage.save(this.identity, account);
      this.publishEvent(event, correlation);
      return event;
    };
    const finish = (
      type: string,
      payload: Record<string, unknown>,
      answer?: string
    ): BmpEvent | undefined => {
      if (terminal) return;
      terminal = true;
      clearTimeout(timeout);
      activeResponses.delete(key);
      this.cancels.delete(cancel);
      return publish(type, payload, answer);
    };
    const timeout = setTimeout(() => {
      controller.abort();
      try {
        finish('bmp.response.failed', { code: 'TIMEOUT' });
      } catch {
        this.error('INTERNAL_ERROR', requestId);
      }
    }, 180000);
    timeout.unref();
    const cancel = (requestId?: string): BmpEvent | undefined => {
      correlation = requestId ?? correlation;
      controller.abort();
      try {
        return finish('bmp.response.cancelled', {});
      } catch {
        this.error('INTERNAL_ERROR', requestId);
        return undefined;
      }
    };
    activeResponses.set(key, { responseId, cancel, owner: this });
    this.cancels.add(cancel);
    void (async () => {
      try {
        publish('bmp.response.started', { clientMessageId });
        let index = 0;
        let answer = '';
        for await (const text of this.stream(history, controller.signal)) {
          if (terminal || controller.signal.aborted) break;
          if (!bmpIdentityActive(this.identity)) {
            cancel();
            break;
          }
          if (!text) continue;
          if (index >= 256 || answer.length + text.length > 64000) {
            throw new Error('Response limit');
          }
          answer += text;
          publish('bmp.response.text.delta', { partId: 'text', deltaIndex: index++, text });
        }
        if (!terminal) finish('bmp.response.completed', {}, answer);
      } catch {
        try {
          finish('bmp.response.failed', { code: 'GENERATION_FAILED' });
        } catch {
          this.error('INTERNAL_ERROR', requestId);
        }
      }
    })();
  }
}
