/**
 * Remote Approval Forwarding
 *
 * Forward tool execution approval requests to messaging channels
 * (Telegram, Discord, Slack) for remote /approve or /deny.
 * Enterprise-grade remote authorization flow.
 */

import { EventEmitter } from 'events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'crypto';
import { logger } from '../utils/logger.js';

// ============================================================================
// Types
// ============================================================================

export interface ApprovalRequest {
  /** Unique request ID */
  id: string;
  /** Tool name requiring approval */
  toolName: string;
  /** Human-readable summary of what's being approved */
  summary: string;
  /** When the request was created */
  requestedAt: Date;
  /** When the request expires */
  expiresAt: Date;
  /** Current status */
  status: 'pending' | 'approved' | 'denied' | 'expired';
}

export type ChannelSendFn = (message: string, request: ApprovalRequest) => Promise<void>;

// ============================================================================
// Remote Approval Service
// ============================================================================

export class RemoteApprovalService extends EventEmitter {
  private readonly scope = new AsyncLocalStorage<string>();
  private readonly requestScopes = new Map<string, string>();

  withChannel<T>(channelKey: string, work: () => T): T {
    return this.scope.run(channelKey, work);
  }

  private pending = new Map<string, ApprovalRequest>();
  private resolvers = new Map<string, (approved: boolean) => void>();
  private channels = new Map<string, ChannelSendFn>();
  private defaultTimeoutMs = 120_000; // 2 minutes

  /**
   * Register a messaging channel for forwarding approvals
   */
  registerChannel(channelType: string, sendFn: ChannelSendFn): void {
    this.channels.set(channelType, sendFn);
    logger.debug(`Remote approval channel registered: ${channelType}`);
  }

  /**
   * Unregister a channel
   */
  unregisterChannel(channelType: string): void {
    this.channels.delete(channelType);
  }

  /**
   * Check if any channels are registered
   */
  hasChannels(): boolean {
    return this.channels.size > 0;
  }

  /**
   * Request approval via remote channels.
   * Returns a promise that resolves to true (approved) or false (denied/expired).
   */
  async requestApproval(req: {
    toolName: string;
    summary: string;
    timeoutMs?: number;
  }): Promise<boolean> {
    // 10 hex = 40 bits d'entropie : imprévisible pour un ID à TTL court, et tapable sur Telegram (« /approve approval-9f3c1a2b7e »)
    const id = `approval-${randomBytes(5).toString('hex')}`;
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;

    const request: ApprovalRequest = {
      id,
      toolName: req.toolName,
      summary: req.summary,
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + timeoutMs),
      status: 'pending',
    };

    this.pending.set(id, request);

    const channelScope = this.scope.getStore();
    if (channelScope) this.requestScopes.set(id, channelScope);
    // Install the resolver BEFORE transport I/O: a fast button press can arrive
    // before send() resolves, and the timeout must include delivery latency.
    const outcome = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (request.status !== 'pending') return;
        request.status = 'expired';
        this.resolvers.delete(id);
        this.pending.delete(id);
        this.requestScopes.delete(id);
        this.emit('approval-expired', request);
        resolve(false);
      }, timeoutMs);
      this.resolvers.set(id, (approved) => { clearTimeout(timer); resolve(approved); });
    });
    const message = this.formatApprovalMessage(request);
    const destinations = [...this.channels.entries()].filter(([key]) => !channelScope || key === channelScope);
    void Promise.allSettled(destinations.map(async ([type, send]) => {
      try { await send(message, request); }
      catch (err) { logger.warn(`Failed to send approval to ${type}`, { error: err }); }
    }));
    this.emit('approval-requested', request);
    return outcome;
  }

  /**
   * Handle an approval response (called when user sends /approve or /deny)
   */
  handleResponse(requestId: string, approved: boolean, channelKey?: string): boolean {
    const expectedScope = this.requestScopes.get(requestId);
    if (expectedScope && channelKey !== expectedScope) return false;
    const request = this.pending.get(requestId);
    const resolver = this.resolvers.get(requestId);

    if (!request || !resolver) {
      logger.warn(`Unknown or expired approval request: ${requestId}`);
      return false;
    }

    request.status = approved ? 'approved' : 'denied';
    this.pending.delete(requestId);
    this.resolvers.delete(requestId);
    this.requestScopes.delete(requestId);

    this.emit(approved ? 'approval-approved' : 'approval-denied', request);
    resolver(approved);
    return true;
  }

  /**
   * Get all pending approval requests
   */
  getPending(): ApprovalRequest[] {
    return Array.from(this.pending.values());
  }

  /**
   * Format the approval message for channels
   */
  private formatApprovalMessage(request: ApprovalRequest): string {
    const expiresIn = Math.round((request.expiresAt.getTime() - Date.now()) / 1000);
    return [
      `🔐 **Approval Required**`,
      `Tool: \`${request.toolName}\``,
      `Summary: ${request.summary}`,
      `Request ID: \`${request.id}\``,
      `Expires in: ${expiresIn}s`,
      ``,
      `Reply with \`/approve ${request.id}\` or \`/deny ${request.id}\``,
    ].join('\n');
  }
}

// ============================================================================
// Singleton
// ============================================================================

let remoteApprovalInstance: RemoteApprovalService | null = null;

export function getRemoteApprovalService(): RemoteApprovalService {
  if (!remoteApprovalInstance) {
    remoteApprovalInstance = new RemoteApprovalService();
  }
  return remoteApprovalInstance;
}

export function resetRemoteApprovalService(): void {
  remoteApprovalInstance = null;
}
