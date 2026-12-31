/**
 * WebChat Channel Adapter
 *
 * Built-in HTTP/WebSocket chat server that provides a browser-based
 * chat interface. Serves a simple HTML UI and manages connected
 * WebSocket clients for real-time bidirectional messaging.
 *
 * No external dependencies required -- uses Node.js built-in
 * http module and the ws package (already a project dependency).
 */

import http from 'http';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type {
  ChannelConfig,
  ChannelUser,
  ChannelInfo,
  InboundMessage,
  OutboundMessage,
  DeliveryResult,
  ContentType,
  MessageAttachment,
} from '../core.js';
import { BaseChannel, getSessionKey, checkDMPairing } from '../core.js';
import { logger } from '../../utils/logger.js';
import { browserRequestRefusal } from '../../server/middleware/anonymous-browser-guard.js';
import { isLoopbackHost, isOriginAllowed } from '../../server/origin-check.js';
import { ALLOW_UNAUTHENTICATED_NETWORK_ENV, isUnauthenticatedNetworkAllowed } from '../../server/exposure-diagnostic.js';

// ============================================================================
// Types
// ============================================================================

/**
 * WebChat-specific configuration
 */
export interface WebChatConfig extends ChannelConfig {
  type: 'webchat';
  /** HTTP port to listen on (default: 3001) */
  port?: number;
  /**
   * Host to bind to (default: '127.0.0.1'). A non-loopback host requires
   * `authToken` (audit 2026-10-21, finding 7).
   */
  host?: string;
  /**
   * Other origins allowed to open the WebSocket and read the HTTP API, besides
   * the channel's own page (default: none). `'*'` reopens every origin.
   */
  corsOrigins?: string[];
  /** Title displayed in the chat UI */
  title?: string;
  /** Maximum message length (default: 4096) */
  maxMessageLength?: number;
  /** Require authentication token for WebSocket connections */
  authToken?: string;
}

/**
 * Connected WebSocket client
 */
interface WebChatClient {
  id: string;
  /** Secret chosen by the page (one per tab): its history, and nobody else's. */
  conversation: string;
  ws: import('ws').WebSocket;
  user: ChannelUser;
  connectedAt: Date;
  lastActivity: Date;
}

/**
 * WebSocket message protocol
 */
interface WsMessage {
  type: 'message' | 'typing' | 'auth' | 'system' | 'history';
  id?: string;
  content?: string;
  user?: Partial<ChannelUser>;
  timestamp?: string;
  replyTo?: string;
  attachments?: MessageAttachment[];
  token?: string;
  messages?: Array<{ id: string; content: string; user: Partial<ChannelUser>; timestamp: string }>;
}

interface HistoryEntry {
  id: string;
  content: string;
  user: Partial<ChannelUser>;
  timestamp: string;
  replyTo?: string;
  /** Owner of the exchange; absent for a broadcast, which everyone may read. */
  conversation?: string;
}

const MAX_CLOSED_CONVERSATIONS = 200;

/** `?conversation=<hex>` of a page or an API caller; undefined when absent or malformed. */
function conversationOf(url: string | undefined): string | undefined {
  return /[?&]conversation=([0-9a-f]{32,64})(?:&|$)/.exec(url ?? '')?.[1];
}

// ============================================================================
// Channel Implementation
// ============================================================================

/**
 * WebChat channel -- built-in HTTP/WS chat server
 */
export class WebChatChannel extends BaseChannel {
  private server: http.Server | null = null;
  private wss: import('ws').WebSocketServer | null = null;
  private clients = new Map<string, WebChatClient>();
  private messageHistory: HistoryEntry[] = [];
  /** Kept messages per conversation, then for all conversations together. */
  private maxHistory = 100;
  private maxTotalHistory = 2000;
  /** Conversation of the last closed connections: an answer may still be on its way. */
  private closedConversations = new Map<string, string>();

  constructor(config: WebChatConfig) {
    super('webchat', config);
    // Apply defaults
    const cfg = this.config as WebChatConfig;
    if (cfg.port === undefined) cfg.port = 3001;
    if (!cfg.host) cfg.host = '127.0.0.1';
    if (!cfg.corsOrigins) cfg.corsOrigins = [];
    if (!cfg.title) cfg.title = 'Code Buddy WebChat';
    if (cfg.maxMessageLength === undefined) cfg.maxMessageLength = 4096;
  }

  private get webChatConfig(): WebChatConfig {
    return this.config as WebChatConfig;
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Start the HTTP and WebSocket servers.
   *
   * Server-side adapter — this hosts a WebSocket *server* that browsers
   * connect *into*; it does not dial out to a remote endpoint that could
   * drop, so there is nothing to reconnect to and ReconnectionManager is N/A.
   * (Per-client socket drops are handled by the connections map, not by
   * re-establishing an outbound link.)
   */
  async connect(): Promise<void> {
    let WebSocketModule: typeof import('ws');
    try {
      WebSocketModule = await import('ws');
    } catch {
      throw new Error(
        'WebChat channel requires the ws package. Install it with: npm install ws'
      );
    }

    const port = this.webChatConfig.port ?? 3001;
    const host = this.webChatConfig.host ?? '127.0.0.1';
    // Every message reaches the tool-capable channel agent: no network bind
    // without a credential, like `buddy server` (exposure-diagnostic.ts).
    if (!isLoopbackHost(host) && !this.webChatConfig.authToken && !isUnauthenticatedNetworkAllowed()) {
      throw new Error(
        `WebChat refuses to listen on ${host} without authToken: set "authToken" in the webchat entry of channels.json, ` +
        `or keep the default host 127.0.0.1 (${ALLOW_UNAUTHENTICATED_NETWORK_ENV}=true overrides, at your own risk).`,
      );
    }
    if (!isLoopbackHost(host) && !this.webChatConfig.authToken) {
      logger.warn(`WebChat listens on ${host} without authToken (${ALLOW_UNAUTHENTICATED_NETWORK_ENV}=true)`);
    }
    if ((this.config.allowedUsers?.length ?? 0) > 0 && !this.webChatConfig.authToken) {
      logger.warn('WebChat allowedUsers needs authToken: without it no identity is authenticated and nobody is admitted');
    }

    return new Promise<void>((resolve, reject) => {
      try {
        // Create HTTP server
        this.server = http.createServer((req, res) => {
          this.handleHttpRequest(req, res);
        });

        // Create WebSocket server attached to the HTTP server
        const WebSocketServer = WebSocketModule.WebSocketServer;
        this.wss = new WebSocketServer({
          server: this.server,
          // Same rule as the HTTP API: no page of another site, no foreign Host.
          verifyClient: (info, cb) => {
            const reason = browserRequestRefusal(info.req.headers, {
              bindHost: host,
              corsOrigins: this.webChatConfig.corsOrigins ?? [],
            });
            if (reason) {
              logger.warn(`WebChat refused a WebSocket connection: ${reason}`);
              cb(false, 403, 'Forbidden');
              return;
            }
            cb(true);
          },
        });

        this.wss.on('connection', (ws, req) => {
          this.handleWsConnection(ws, req);
        });

        this.wss.on('error', (err) => {
          logger.debug('WebChat WS server error', {
            error: err instanceof Error ? err.message : String(err),
          });
          this.emit('error', 'webchat', err);
        });

        this.server.on('error', (err) => {
          this.emit('error', 'webchat', err);
          reject(err);
        });

        this.server.listen(port, host, () => {
          const readAddress = this.server?.address;
          const bound = typeof readAddress === 'function' ? readAddress.call(this.server) : undefined;
          const boundPort = bound && typeof bound === 'object' ? bound.port : port;
          this.status.connected = true;
          this.status.authenticated = true;
          this.status.info = {
            port: boundPort,
            host,
            url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${boundPort}`,
          };

          logger.debug('WebChat server started', { port, host });
          this.emit('connected', 'webchat');
          resolve();
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Stop the servers and disconnect all clients
   */
  async disconnect(): Promise<void> {
    // Close every WebSocket connection, admitted or not: one left open would
    // keep the HTTP server from ever closing.
    for (const ws of this.wss?.clients ?? []) {
      try {
        ws.close(1000, 'Server shutting down');
      } catch {
        // Ignore close errors
      }
    }
    this.clients.clear();
    this.closedConversations.clear();

    // Close WebSocket server
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }

    // Close HTTP server
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
    }

    this.status.connected = false;
    this.status.authenticated = false;
    this.emit('disconnected', 'webchat');
  }

  /**
   * Send a message to a specific client or broadcast to all
   */
  async send(message: OutboundMessage): Promise<DeliveryResult> {
    if (!this.status.connected) {
      return { success: false, error: 'WebChat not connected', timestamp: new Date() };
    }

    const now = new Date();
    const msgId = randomUUID();

    const wsMsg: WsMessage = {
      type: 'message',
      id: msgId,
      content: message.content,
      user: { id: 'bot', username: 'assistant', displayName: 'Assistant', isBot: true },
      timestamp: now.toISOString(),
      replyTo: message.replyTo,
    };

    const broadcast = message.channelId === '*' || message.channelId === 'broadcast';
    const conversation = this.clients.get(message.channelId)?.conversation
      ?? this.closedConversations.get(message.channelId);

    // Store in history. A reply belongs to the conversation it answers.
    if (broadcast || conversation) {
      this.addToHistory({
        id: msgId,
        content: message.content,
        user: wsMsg.user!,
        timestamp: now.toISOString(),
        replyTo: message.replyTo,
        ...(broadcast ? {} : { conversation }),
      });
    }

    const payload = JSON.stringify(wsMsg);

    if (broadcast) {
      // Broadcast to all connected clients
      let sent = 0;
      for (const [, client] of this.clients) {
        try {
          if (client.ws.readyState === 1) { // WebSocket.OPEN = 1
            client.ws.send(payload);
            sent++;
          }
        } catch {
          // Individual send failures are non-fatal
        }
      }
      return {
        success: sent > 0 || this.clients.size === 0,
        messageId: msgId,
        timestamp: now,
      };
    }

    // Send to specific client
    // After a reload, the same page is there under another connection.
    const client = this.clients.get(message.channelId)
      ?? [...this.clients.values()].find((item) => conversation && item.conversation === conversation);
    if (!client) {
      return {
        success: false,
        error: `Client ${message.channelId} not found`,
        timestamp: now,
      };
    }

    try {
      if (client.ws.readyState === 1) {
        client.ws.send(payload);
        return { success: true, messageId: msgId, timestamp: now };
      }
      return { success: false, error: 'Client WebSocket not open', timestamp: now };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        timestamp: now,
      };
    }
  }

  /**
   * Get number of connected clients
   */
  getClientCount(): number {
    return this.clients.size;
  }

  /**
   * Get connected client IDs
   */
  getClientIds(): string[] {
    return Array.from(this.clients.keys());
  }

  /**
   * Broadcast a system message to all clients
   */
  async broadcastSystem(content: string): Promise<void> {
    const msg: WsMessage = {
      type: 'system',
      content,
      timestamp: new Date().toISOString(),
    };
    const payload = JSON.stringify(msg);

    for (const [, client] of this.clients) {
      try {
        if (client.ws.readyState === 1) {
          client.ws.send(payload);
        }
      } catch {
        // Ignore individual failures
      }
    }
  }

  // ==========================================================================
  // HTTP Handler
  // ==========================================================================

  /**
   * Handle incoming HTTP requests
   */
  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '/';
    const corsOrigins = this.webChatConfig.corsOrigins ?? [];
    const origin = req.headers.origin;

    const refusal = browserRequestRefusal(req.headers, {
      bindHost: this.webChatConfig.host ?? '127.0.0.1',
      corsOrigins,
    });
    if (refusal) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden', message: refusal }));
      return;
    }

    // CORS headers (same-origin pages need none)
    const allowedOrigin = corsOrigins.includes('*')
      ? '*'
      : (origin && isOriginAllowed(origin, corsOrigins) ? origin : '');
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(this.getChatHtml());
      return;
    }

    if (url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        clients: this.clients.size,
        uptime: process.uptime(),
      }));
      return;
    }

    if (url === '/api/history' || url.startsWith('/api/history?')) {
      if (!this.historyAuthorized(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Authentication required' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messages: this.historyFor(conversationOf(url)) }));
      return;
    }

    // 404 for everything else
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  // ==========================================================================
  // WebSocket Handler
  // ==========================================================================

  /**
   * HTTP history is public only when no auth token is configured.
   * A configured token is required as `Authorization: Bearer`, same secret as the WebSocket `auth` frame.
   */
  private historyAuthorized(req: http.IncomingMessage): boolean {
    const expected = this.webChatConfig.authToken;
    if (!expected) return true;
    const raw = req.headers.authorization;
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (!header) return false;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    return this.tokenMatches(match?.[1]);
  }

  private tokenMatches(provided: unknown): boolean {
    const expected = this.webChatConfig.authToken;
    if (!expected || typeof provided !== 'string' || !provided) return false;
    const given = Buffer.from(provided);
    const want = Buffer.from(expected);
    if (given.length !== want.length) return false;
    return timingSafeEqual(given, want);
  }

  /**
   * Handle a new WebSocket connection
   */
  private handleWsConnection(ws: import('ws').WebSocket, req: http.IncomingMessage): void {
    const clientId = randomUUID();
    const ip = req.headers['x-forwarded-for'] as string ?? req.socket.remoteAddress ?? 'unknown';

    // If auth token is required, wait for auth message
    const needsAuth = !!this.webChatConfig.authToken;
    let authenticated = !needsAuth;

    const client: WebChatClient = {
      id: clientId,
      conversation: conversationOf(req.url) ?? randomBytes(16).toString('hex'),
      ws,
      user: {
        id: clientId,
        username: `user-${clientId.slice(0, 8)}`,
        displayName: `User ${clientId.slice(0, 8)}`,
        isBot: false,
      },
      connectedAt: new Date(),
      lastActivity: new Date(),
    };

    if (!needsAuth) {
      if (this.isSenderAllowed(client)) {
        this.clients.set(clientId, client);
        this.sendWelcome(client);
      } else {
        this.sendNotAllowed(client);
      }
    }

    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString()) as WsMessage;
        client.lastActivity = new Date();

        // Handle auth
        if (msg.type === 'auth') {
          if (needsAuth && !this.tokenMatches(msg.token)) {
            ws.send(JSON.stringify({ type: 'system', content: 'Authentication failed' }));
            ws.close(4001, 'Unauthorized');
            return;
          }
          // Update user info from auth message. Without a token the frame proves
          // nothing: it may choose a display name, never a sender id.
          if (msg.user) {
            client.user = {
              ...client.user,
              ...msg.user,
              id: (needsAuth ? msg.user.id : undefined) ?? clientId,
            };
          }
          if (!this.isSenderAllowed(client)) {
            // Refused before the welcome, the history and the broadcasts.
            authenticated = false;
            this.clients.delete(clientId);
            this.sendNotAllowed(client);
            return;
          }
          authenticated = true;
          this.clients.set(clientId, client);
          this.sendWelcome(client);
          return;
        }

        if (!authenticated) {
          ws.send(JSON.stringify({ type: 'system', content: 'Please authenticate first' }));
          return;
        }

        if (!this.isSenderAllowed(client)) {
          this.sendNotAllowed(client);
          return;
        }

        // Handle message
        if (msg.type === 'message') {
          await this.handleWsMessage(client, msg);
          return;
        }

        // Handle typing
        if (msg.type === 'typing') {
          this.emit('typing', {
            id: clientId,
            type: 'webchat',
          }, client.user);
          // Broadcast typing to other clients
          this.broadcastExcept(clientId, JSON.stringify({
            type: 'typing',
            user: client.user,
            timestamp: new Date().toISOString(),
          }));
          return;
        }

        // Handle history request
        if (msg.type === 'history') {
          ws.send(JSON.stringify({
            type: 'history',
            messages: this.historyFor(client.conversation),
          }));
          return;
        }
      } catch (err) {
        logger.debug('WebChat: error processing WS message', {
          clientId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    ws.on('close', () => {
      // Never welcomed: nobody was told that it came.
      if (!this.clients.delete(clientId)) return;
      this.closedConversations.set(clientId, client.conversation);
      if (this.closedConversations.size > MAX_CLOSED_CONVERSATIONS) {
        this.closedConversations.delete(this.closedConversations.keys().next().value!);
      }
      logger.debug('WebChat: client disconnected', { clientId });
      // Notify other clients
      this.broadcastExcept(clientId, JSON.stringify({
        type: 'system',
        content: `${client.user.displayName ?? clientId} has left the chat`,
        timestamp: new Date().toISOString(),
      }));
    });

    ws.on('error', (err) => {
      logger.debug('WebChat: client error', {
        clientId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    ws.on('pong', () => {
      client.lastActivity = new Date();
    });

    logger.debug('WebChat: client connected', { clientId, ip });
  }

  /**
   * Handle an incoming WebSocket chat message
   */
  private async handleWsMessage(client: WebChatClient, msg: WsMessage): Promise<void> {
    const content = (msg.content ?? '').trim();
    if (!content) return;

    // Enforce max message length
    const maxLen = this.webChatConfig.maxMessageLength ?? 4096;
    if (content.length > maxLen) {
      client.ws.send(JSON.stringify({
        type: 'system',
        content: `Message too long (max ${maxLen} characters)`,
      }));
      return;
    }

    // Check user allowlist against the token-authenticated identity
    if (!this.isSenderAllowed(client)) {
      // Say why instead of dropping silently: the page asks for a user name
      // when allowedUsers is set (2026-10-22 review of finding 7).
      this.sendNotAllowed(client);
      return;
    }

    const now = new Date();
    const msgId = msg.id ?? randomUUID();

    // Store in history
    this.addToHistory({
      id: msgId,
      content,
      user: client.user,
      timestamp: now.toISOString(),
      replyTo: msg.replyTo,
      conversation: client.conversation,
    });

    // Build InboundMessage
    const inbound: InboundMessage = {
      id: msgId,
      channel: {
        id: client.id,
        type: 'webchat',
        name: 'WebChat',
        isDM: true,
        isGroup: false,
      },
      sender: client.user,
      content,
      contentType: this.determineContentType(content, msg.attachments),
      attachments: msg.attachments,
      replyTo: msg.replyTo,
      timestamp: now,
      raw: msg,
    };

    const parsed = this.parseCommand(inbound);
    parsed.sessionKey = getSessionKey(parsed);

    // DM pairing check
    const pairingStatus = await checkDMPairing(parsed, this.getAllowedUsers());
    if (!pairingStatus.approved) {
      const { getDMPairing } = await import('../dm-pairing.js');
      const pairingMessage = getDMPairing().getPairingMessage(pairingStatus);
      if (pairingMessage) {
        await this.send({ channelId: client.id, content: pairingMessage });
      }
      return;
    }

    this.status.lastActivity = now;
    this.emit('message', parsed);

    if (parsed.isCommand) {
      this.emit('command', parsed);
    }
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  /**
   * `allowedUsers` applies to the identity declared in the `auth` frame, which
   * only a holder of `authToken` can send. Without a token no identity is
   * authenticated, so a configured allowlist admits nobody (fail closed). The
   * per-connection UUID is never compared: it is random, so it matched no one.
   */
  private isSenderAllowed(client: WebChatClient): boolean {
    const allowed = this.config.allowedUsers;
    if (!allowed || allowed.length === 0) return true;
    if (!this.webChatConfig.authToken) return false;
    return this.isUserAllowed(client.user.id);
  }

  private sendNotAllowed(client: WebChatClient): void {
    client.ws.send(JSON.stringify({
      type: 'system',
      content: 'This user is not allowed on this WebChat (allowedUsers). Reload and enter an allowed user name.',
    }));
  }

  /** Broadcasts, plus the messages of this conversation only. */
  private historyFor(conversation: string | undefined): Array<Omit<HistoryEntry, 'conversation'>> {
    return this.messageHistory
      .filter((entry) => entry.conversation === undefined || entry.conversation === conversation)
      .map(({ conversation: _owner, ...entry }) => entry);
  }

  /**
   * Send welcome message and history to a newly connected client
   */
  private sendWelcome(client: WebChatClient): void {
    // Send system welcome
    client.ws.send(JSON.stringify({
      type: 'system',
      content: `Welcome to ${this.webChatConfig.title ?? 'Code Buddy WebChat'}! You are connected as ${client.user.displayName}.`,
      timestamp: new Date().toISOString(),
    }));

    // Send recent history
    const messages = this.historyFor(client.conversation);
    if (messages.length > 0) {
      client.ws.send(JSON.stringify({
        type: 'history',
        messages,
      }));
    }

    // Notify other clients
    this.broadcastExcept(client.id, JSON.stringify({
      type: 'system',
      content: `${client.user.displayName ?? client.id} has joined the chat`,
      timestamp: new Date().toISOString(),
    }));
  }

  /**
   * Broadcast a message to all clients except the sender
   */
  private broadcastExcept(excludeId: string, payload: string): void {
    for (const [id, client] of this.clients) {
      if (id === excludeId) continue;
      try {
        if (client.ws.readyState === 1) {
          client.ws.send(payload);
        }
      } catch {
        // Ignore individual send failures
      }
    }
  }

  /**
   * Add a message to the history ring buffer
   */
  private addToHistory(msg: HistoryEntry): void {
    this.messageHistory.push(msg);
    const same = (entry: HistoryEntry) => entry.conversation === msg.conversation;
    if (this.messageHistory.filter(same).length > this.maxHistory) {
      this.messageHistory.splice(this.messageHistory.findIndex(same), 1);
    }
    if (this.messageHistory.length > this.maxTotalHistory) this.messageHistory.shift();
  }

  /**
   * Determine content type from message content
   */
  private determineContentType(content: string, attachments?: MessageAttachment[]): ContentType {
    const firstAttachment = attachments?.[0];
    if (firstAttachment) return firstAttachment.type;
    if (content.startsWith('/')) return 'command';
    return 'text';
  }

  /**
   * Generate the HTML for the chat interface
   */
  private getChatHtml(): string {
    const title = this.webChatConfig.title ?? 'Code Buddy WebChat';
    const wsProtocol = 'ws';
    const identityRequired = !!this.webChatConfig.authToken && (this.config.allowedUsers?.length ?? 0) > 0;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${this.escapeHtml(title)}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #1a1a2e; color: #e0e0e0; height: 100vh; display: flex; flex-direction: column; }
  #header { padding: 12px 20px; background: #16213e; border-bottom: 1px solid #0f3460; display: flex; align-items: center; justify-content: space-between; }
  #header h1 { font-size: 16px; color: #e94560; }
  #header .status { font-size: 12px; color: #888; }
  #header .status.connected { color: #4caf50; }
  #messages { flex: 1; overflow-y: auto; padding: 16px 20px; display: flex; flex-direction: column; gap: 8px; }
  .message { max-width: 75%; padding: 10px 14px; border-radius: 12px; line-height: 1.5; word-wrap: break-word; white-space: pre-wrap; }
  .message.user { align-self: flex-end; background: #0f3460; color: #e0e0e0; border-bottom-right-radius: 4px; }
  .message.bot { align-self: flex-start; background: #1a1a3e; border: 1px solid #333; border-bottom-left-radius: 4px; }
  .message.system { align-self: center; background: transparent; color: #666; font-size: 12px; font-style: italic; }
  .message .sender { font-size: 11px; color: #888; margin-bottom: 4px; }
  .message .time { font-size: 10px; color: #555; margin-top: 4px; text-align: right; }
  #input-area { padding: 12px 20px; background: #16213e; border-top: 1px solid #0f3460; display: flex; gap: 8px; }
  #input-area input { flex: 1; padding: 10px 14px; border: 1px solid #333; border-radius: 8px; background: #1a1a2e; color: #e0e0e0; font-size: 14px; outline: none; }
  #input-area input:focus { border-color: #e94560; }
  #input-area button { padding: 10px 20px; border: none; border-radius: 8px; background: #e94560; color: white; font-size: 14px; cursor: pointer; }
  #input-area button:hover { background: #c73650; }
  #input-area button:disabled { background: #555; cursor: not-allowed; }
  #auth-area { display: none; padding: 12px 20px; background: #16213e; gap: 8px; align-items: center; }
  #auth-area input { flex: 1; padding: 10px 14px; border: 1px solid #333; border-radius: 8px; background: #1a1a2e; color: #e0e0e0; font-size: 14px; outline: none; }
  #auth-area button { padding: 10px 20px; border: none; border-radius: 8px; background: #0f3460; color: white; font-size: 14px; cursor: pointer; }
</style>
</head>
<body>
<div id="header">
  <h1>${this.escapeHtml(title)}</h1>
  <span id="status" class="status">Connecting...</span>
</div>
<div id="messages"></div>
<div id="auth-area">
  <input id="user-input" type="text" placeholder="User name" autocomplete="username"${identityRequired ? '' : ' hidden'}>
  <input id="token-input" type="password" placeholder="Access token" autocomplete="off">
  <button id="auth-btn" type="button">Unlock</button>
</div>
<div id="input-area">
  <input id="msg-input" type="text" placeholder="Type a message..." autocomplete="off" disabled>
  <button id="send-btn" disabled>Send</button>
</div>
<script>
(function() {
  const authRequired = ${this.webChatConfig.authToken ? 'true' : 'false'};
  // With allowedUsers, the identity sent in the auth frame is what is checked.
  const identityRequired = ${identityRequired ? 'true' : 'false'};
  const userInput = document.getElementById('user-input');
  const messagesEl = document.getElementById('messages');
  const inputEl = document.getElementById('msg-input');
  const sendBtn = document.getElementById('send-btn');
  const statusEl = document.getElementById('status');
  const tokenInput = document.getElementById('token-input');
  const authBtn = document.getElementById('auth-btn');
  const authArea = document.getElementById('auth-area');
  let ws = null;
  let reconnectTimer = null;
  let typingTimer = null;
  let authenticated = !authRequired;
  let heldToken = '';
  if (authRequired && location.hash && location.hash.indexOf('#token=') === 0) {
    try { heldToken = decodeURIComponent(location.hash.slice(7)); } catch (e) { heldToken = ''; }
    if (history && history.replaceState) history.replaceState(null, '', location.pathname + location.search);
  }

  // One secret per tab: a reload finds its own exchange again, and only its own.
  function conversationSecret() {
    try {
      const kept = sessionStorage.getItem('codebuddy-conversation');
      if (kept) return kept;
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const secret = Array.from(bytes, function(b) { return ('0' + b.toString(16)).slice(-2); }).join('');
      sessionStorage.setItem('codebuddy-conversation', secret);
      return secret;
    } catch (e) { return ''; }
  }
  const conversation = conversationSecret();

  function enableChat() {
    authenticated = true;
    inputEl.disabled = false;
    sendBtn.disabled = false;
    if (authArea) authArea.style.display = 'none';
    inputEl.focus();
  }

  function lockChat() {
    authenticated = false;
    inputEl.disabled = true;
    sendBtn.disabled = true;
  }

  function sendAuth(token) {
    if (!token) return;
    heldToken = token;
    if (!ws || ws.readyState !== 1) return;
    const userId = identityRequired && userInput ? userInput.value.trim() : '';
    // With allowedUsers, wait for the user name (a #token= link would otherwise
    // authenticate an anonymous identity that the allowlist then refuses).
    if (identityRequired && !userId) {
      if (tokenInput && !tokenInput.value) tokenInput.value = token;
      if (authArea) authArea.style.display = 'flex';
      if (userInput) userInput.focus();
      return;
    }
    const frame = userId
      ? { type: 'auth', token: token, user: { id: userId, username: userId, displayName: userId } }
      : { type: 'auth', token: token };
    ws.send(JSON.stringify(frame));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(proto + '://' + location.host + (conversation ? '/?conversation=' + conversation : ''));

    ws.onopen = function() {
      if (!authRequired) {
        statusEl.textContent = 'Connected';
        statusEl.className = 'status connected';
        enableChat();
        return;
      }
      statusEl.textContent = 'Authentication required';
      statusEl.className = 'status';
      lockChat();
      if (authArea) authArea.style.display = 'flex';
      if (heldToken) sendAuth(heldToken);
    };

    ws.onclose = function() {
      statusEl.textContent = 'Disconnected';
      statusEl.className = 'status';
      lockChat();
      if (authRequired && authArea) authArea.style.display = 'flex';
      reconnectTimer = setTimeout(connect, 3000);
    };

    ws.onerror = function() {
      statusEl.textContent = 'Error';
      statusEl.className = 'status';
    };

    ws.onmessage = function(event) {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'history' && msg.messages) {
          msg.messages.forEach(function(m) { addMessage(m.content, m.user, m.timestamp); });
          scrollBottom();
        } else if (msg.type === 'message') {
          addMessage(msg.content, msg.user, msg.timestamp);
          scrollBottom();
        } else if (msg.type === 'system') {
          if (msg.content === 'Authentication failed') {
            heldToken = '';
          }
          if (msg.content === 'Authentication failed' || msg.content === 'Please authenticate first') {
            lockChat();
            if (authArea) authArea.style.display = 'flex';
            statusEl.textContent = msg.content;
            statusEl.className = 'status';
          } else if (authRequired && !authenticated && msg.content && String(msg.content).indexOf('Welcome to ') === 0) {
            enableChat();
            statusEl.textContent = 'Connected';
            statusEl.className = 'status connected';
          }
          addSystemMessage(msg.content);
          scrollBottom();
        }
      } catch (e) { statusEl.textContent = 'Error'; }
    };
  }

  function addMessage(content, user, timestamp) {
    const div = document.createElement('div');
    const isBot = user && user.isBot;
    div.className = 'message ' + (isBot ? 'bot' : 'user');
    let html = '';
    if (user && user.displayName) {
      html += '<div class="sender">' + escapeHtml(user.displayName) + '</div>';
    }
    html += escapeHtml(content);
    if (timestamp) {
      const t = new Date(timestamp);
      html += '<div class="time">' + t.toLocaleTimeString() + '</div>';
    }
    div.innerHTML = html;
    messagesEl.appendChild(div);
  }

  function addSystemMessage(content) {
    const div = document.createElement('div');
    div.className = 'message system';
    div.textContent = content;
    messagesEl.appendChild(div);
  }

  function scrollBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function sendMessage() {
    const text = inputEl.value.trim();
    if (!authenticated || !text || !ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: 'message', content: text }));
    addMessage(text, { displayName: 'You', isBot: false }, new Date().toISOString());
    scrollBottom();
    inputEl.value = '';
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  sendBtn.addEventListener('click', sendMessage);
  authBtn.addEventListener('click', function() { sendAuth(tokenInput.value.trim()); });
  tokenInput.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') sendAuth(tokenInput.value.trim());
  });
  inputEl.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') sendMessage();
    if (!authenticated || !ws || ws.readyState !== 1) return;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(function() {
      ws.send(JSON.stringify({ type: 'typing' }));
    }, 300);
  });

  connect();
})();
</script>
</body>
</html>`;
  }

  /**
   * Escape HTML entities
   */
  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

export default WebChatChannel;
