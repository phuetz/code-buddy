import type { Writable } from 'node:stream';
import type { StreamingChunk } from '../agent/types.js';
import type { CodeBuddyToolCall } from '../codebuddy/client.js';
import { StreamJsonFormatter } from '../utils/stream-json-formatter.js';

/** Progress for the opted-in headless CLI, without exposing unvalidated final text. */
export class HeadlessLiveEvents {
  private readonly formatter = new StreamJsonFormatter();
  private readonly announcedCalls = new Set<string | CodeBuddyToolCall>();
  private failure: Error | undefined;

  constructor(private readonly output: Writable) {}

  private async write(line: string): Promise<void> {
    if (this.failure) throw this.failure;
    try {
      // The write callback is invoked only once the stream has consumed this
      // chunk. Awaiting it stops the producer if stdout is backpressured.
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        this.output.once('error', onError);
        try {
          this.output.write(line, (error?: Error | null) => {
            if (error) reject(error);
            else {
              this.output.removeListener('error', onError);
              resolve();
            }
          });
        } catch (error) {
          this.output.removeListener('error', onError);
          reject(error);
        }
      });
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      throw this.failure;
    }
  }

  start(sessionId: string, model: string): Promise<void> {
    return this.write(this.formatter.start(sessionId, model));
  }

  private async toolUse(call: CodeBuddyToolCall): Promise<void> {
    const key = call.id || call;
    if (this.announcedCalls.has(key)) return;
    this.announcedCalls.add(key);
    let input: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
    } catch {
      // Invalid arguments are reported by the real tool result, not repaired here.
    }
    await this.write(this.formatter.toolUse(call.function.name, input, call.id));
  }

  async observe(event: StreamingChunk): Promise<void> {
    if (event.type === 'tool_calls_ready') {
      // Providers can reuse call IDs in the next response.
      this.announcedCalls.clear();
      for (const call of event.toolCalls ?? []) await this.toolUse(call);
    } else if (event.type === 'tool_result' && event.toolCall && event.toolResult) {
      // Deferred calls can have a synthetic result without an earlier announcement.
      await this.toolUse(event.toolCall);
      const result = event.toolResult;
      await this.write(this.formatter.toolResult(
        event.toolCall.function.name,
        result.success ? result.output || 'Success' : result.error || 'Error occurred',
        result.success,
        event.toolCall.id,
      ));
    }
  }

  get outputError(): Error | undefined {
    return this.failure;
  }

  summary(data: Record<string, unknown>): Promise<void> {
    return this.write(JSON.stringify(data) + '\n');
  }
}
