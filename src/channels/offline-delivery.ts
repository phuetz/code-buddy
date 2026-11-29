/** In-memory reconnect buffer. Delivery uncertainty is never retried automatically. */
import { OfflineQueue } from './offline-queue.js';
import type { BaseChannel, DeliveryResult, OutboundMessage } from './core.js';
import { logger } from '../utils/logger.js';

export class ChannelOfflineDelivery {
  private readonly queue = new OfflineQueue();
  private flushing: Promise<void> | undefined;
  private readonly sendOriginal: BaseChannel['send'];
  private readonly sendTransport: BaseChannel['send'];

  constructor(private readonly channel: BaseChannel) {
    this.sendOriginal = channel.send;
    this.sendTransport = channel.send.bind(channel);
    channel.send = async (message) => {
      if (!channel.getStatus().connected || !this.queue.isEmpty()) {
        if (message.ephemeral) return { success: false, error: 'Channel is offline', timestamp: new Date() };
        if (this.queue.isFull()) return { success: false, error: 'Offline queue is full', timestamp: new Date() };
        // Keep attachments, reply/thread IDs, formatting and buttons intact.
        this.queue.enqueue({ channelId: message.channelId, content: message.content, metadata: { outbound: structuredClone(message) } });
        logger.info('Channel outbound queued while offline', { type: channel.type, queued: this.queue.size() });
        return { success: false, queued: true, timestamp: new Date() };
      }
      return this.sendTransport(message);
    };
  }

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.replay().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  private async replay(): Promise<void> {
    while (this.channel.getStatus().connected && !this.queue.isEmpty()) {
      const next = this.queue.peek()!;
      let result: DeliveryResult;
      try {
        result = await this.sendTransport(next.metadata!.outbound as OutboundMessage);
      } catch (error) {
        logger.warn('Offline channel replay stopped', { type: this.channel.type, error: String(error) });
        return;
      }
      if (!result.success) {
        logger.warn('Offline channel replay refused', { type: this.channel.type, queued: this.queue.size(), error: result.error });
        return;
      }
      logger.info('Offline channel message replayed', { type: this.channel.type });
      this.queue.shift();
    }
  }

  dispose(): void {
    this.channel.send = this.sendOriginal;
    this.queue.clear();
  }
}
