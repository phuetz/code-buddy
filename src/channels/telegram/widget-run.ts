import { loadTelegramWidgetsConfig } from '../../config/telegram-widgets.js';
import type { StreamingChunk } from '../../agent/types.js';
import type { RunTracker } from '../pro/run-tracker.js';
import type { TelegramWidgetOptions } from './types.js';

interface RunTarget {
  sendWidget(chat: string, options: TelegramWidgetOptions): Promise<{ message_id: number }>;
  editMessageWidgetData(chat: string, id: number, data: { chat_data: string }): Promise<boolean>;
  send(message: { channelId: string; content: string }): Promise<unknown>;
  warnWidgetFallback(): void;
}

/** No model text, arguments, file names or output ever enters widget state. */
export class TelegramRunWidget {
  private config = loadTelegramWidgetsConfig();
  private started = Date.now();
  private lastSent = 0;
  private message?: number;
  private broken = false;
  private settled = false;
  private dirty = false;
  private worker?: Promise<void>;
  private runId?: string;
  private tokens = 0;
  private activeTools = new Map<string, { name: string; step?: string }>();
  private state = { status: 'running', step: 0, tool: '', seconds: 0, cost: 0 };
  constructor(private target: RunTarget, private chat: string, private tracker?: RunTracker,
    private cost: () => number = () => 0) {}

  async start(): Promise<void> {
    this.runId = this.tracker?.startRun(this.chat, 'Telegram run', { chatId: this.chat }).id;
    try {
      const result = await this.target.sendWidget(this.chat, {
        html: this.config.runHtml, chat_data: this.data(), caption: 'Code Buddy travaille. Le résultat sera envoyé en texte.',
      });
      this.message = result.message_id;
      this.lastSent = Date.now();
    } catch {
      this.broken = true; this.target.warnWidgetFallback();
    }
  }

  observe = (event: StreamingChunk): void => {
    if (this.settled) return;
    if (event.type === 'tool_calls') {
      for (const call of event.toolCalls ?? []) {
        // Only fixed tool categories are exposed; arbitrary MCP names may contain private data.
        const name = call.function.name;
        this.state.tool = ['bash', 'view_file', 'create_file', 'str_replace', 'search', 'list_directory'].includes(name) ? name : 'outil';
        this.state.step++;
        const step = this.runId ? this.tracker?.addStep(this.runId, this.state.tool, {}) : undefined;
        this.activeTools.set(call.id, { name: this.state.tool, step: step?.stepId });
      }
    }
    if (event.type === 'tool_result' && event.toolCall) {
      const item = this.activeTools.get(event.toolCall.id);
      if (this.runId && item?.step) this.tracker?.completeStep(this.runId, item.step, '', event.toolResult?.success === true);
      this.activeTools.delete(event.toolCall.id);
      this.state.tool = [...this.activeTools.values()].at(-1)?.name ?? '';
    }
    if (event.tokenCount !== undefined) this.tokens = event.tokenCount;
    this.state.cost = this.finiteCost(this.cost());
    if (this.runId) this.tracker?.updateUsage(this.runId, this.tokens, this.state.cost);
    if (!this.broken && (event.type === 'tool_calls' || event.type === 'tool_result' || event.type === 'token_count')) {
      this.dirty = true; this.pump();
    }
  };

  private finiteCost(cost: number): number { return Number.isFinite(cost) && cost >= 0 ? cost : 0; }
  private data(): string {
    this.state.seconds = Math.max(0, Math.floor((Date.now() - this.started) / 1000));
    return JSON.stringify(this.state);
  }
  private pump(): void {
    if (this.worker) return;
    this.worker = this.flush().finally(() => { this.worker = undefined; if (this.dirty && !this.broken) this.pump(); });
  }
  private async flush(): Promise<void> {
    while (this.dirty && !this.broken && this.message !== undefined) {
      const wait = Math.max(0, this.lastSent + this.config.updateIntervalMs - Date.now());
      if (wait) await new Promise<void>(resolve => setTimeout(resolve, wait));
      this.dirty = false;
      try {
        await this.target.editMessageWidgetData(this.chat, this.message, { chat_data: this.data() });
        this.lastSent = Date.now();
      } catch {
        this.broken = true; this.target.warnWidgetFallback();
      }
    }
  }
  async finish(status: 'completed' | 'failed' | 'cancelled', cost = this.cost()): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    this.state.status = status; this.state.tool = ''; this.state.cost = this.finiteCost(cost);
    if (this.runId) {
      this.tracker?.updateUsage(this.runId, this.tokens, this.state.cost);
      this.tracker?.endRun(this.runId, status);
    }
    if (!this.broken) {
      this.dirty = true; this.pump();
      while (this.worker) await this.worker;
    }
    if (this.broken) await this.target.send({ channelId: this.chat, content: `Code Buddy : ${status} · ${this.state.step} étape(s)` });
  }
}
