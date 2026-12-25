import {
  getAdvisorSettings,
  warnExpensiveAdvisor,
  type AdvisorSettings,
} from '../../config/advisor-config.js';
import { getModelPricing, hasModelPricing } from '../../config/model-pricing.js';
import type { CodeBuddyMessage, CodeBuddyTool } from '../client.js';
import type { AnthropicContentBlock, AnthropicUsage } from './anthropic-message-codec.js';

export interface AdvisorConversationState {
  calls: string[];
}

export interface AdvisorCostPart {
  role: 'executor' | 'advisor';
  model: string;
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

/** Price every sub-inference separately, including both cache write durations. */
export function advisorCostParts(
  usage: AnthropicUsage,
  executor: string,
  cfg = getAdvisorSettings()
): AdvisorCostPart[] {
  return (usage.iterations?.length ? usage.iterations : [{ ...usage, type: 'message' }]).map((iteration) => {
    const role = iteration.type === 'advisor_message' ? 'advisor' : 'executor';
    const model = role === 'advisor' ? iteration.model : executor;
    if (!model) throw new Error('Advisor usage missing model');
    const input = iteration.input_tokens ?? 0;
    const read = iteration.cache_read_input_tokens ?? 0;
    const write = iteration.cache_creation_input_tokens ?? 0;
    const output = iteration.output_tokens ?? 0;
    const pricing = getModelPricing(model, input + read + write);
    const ttl = role === 'advisor' ? cfg.cache_ttl : cfg.executor_cache_ttl;
    const writes = iteration.cache_creation ?? {
      ephemeral_5m_input_tokens: ttl === '5m' ? write : 0,
      ephemeral_1h_input_tokens: ttl === '1h' ? write : 0,
    };
    const cost =
      (input * pricing.inputPerMillion +
        read * (pricing.cachedInputPerMillion ?? pricing.inputPerMillion) +
        writes.ephemeral_5m_input_tokens * pricing.inputPerMillion * cfg.cache_write_multipliers['5m'] +
        writes.ephemeral_1h_input_tokens * pricing.inputPerMillion * cfg.cache_write_multipliers['1h'] +
        output * pricing.outputPerMillion) /
      1e6;
    return { role, model, promptTokens: input + read + write, completionTokens: output, cost };
  });
}

/** One instance per provider conversation; IDs also recover counts from saved transcripts. */
export class AnthropicAdvisor {
  private readonly calls = new Set<string>();
  private disabledByError = false;
  private turnKey: string | undefined;
  private definition: Record<string, unknown> | undefined;
  private config: AdvisorSettings | undefined;

  snapshot(): AdvisorConversationState {
    return { calls: [...this.calls] };
  }

  observe(blocks: AnthropicContentBlock[]): void {
    for (const block of blocks) {
      if (block.type === 'server_tool_use' && block.name === 'advisor') this.calls.add(String(block.id));
      if (block.type === 'advisor_tool_result' && block.content && typeof block.content === 'object') {
        const result = block.content as { type?: string; error_code?: string };
        if (
          result.type === 'advisor_tool_result_error' &&
          result.error_code &&
          this.config?.error_actions[result.error_code] === 'disable'
        )
          this.disabledByError = true;
      }
    }
  }

  prepare(messages: CodeBuddyMessage[], tools: CodeBuddyTool[], executor: string) {
    const cfg = this.config ?? getAdvisorSettings();
    const blocks = messages.flatMap((message) => message.anthropic_content ?? []);
    const historical = blocks.some(
      (block) =>
        block.type === 'advisor_tool_result' || (block.type === 'server_tool_use' && block.name === 'advisor')
    );
    if (!cfg.native_enabled && !historical) return undefined;
    this.config ??= cfg;
    for (const message of messages) {
      for (const id of message.anthropic_advisor_state?.calls ?? []) this.calls.add(id);
    }
    this.observe(blocks);
    const results = new Set(
      blocks.filter((block) => block.type === 'advisor_tool_result').map((block) => block.tool_use_id)
    );
    const pending = blocks.some(
      (block) => block.type === 'server_tool_use' && block.name === 'advisor' && !results.has(block.id)
    );
    const currentTurnStart = messages.findLastIndex((message) => message.role === 'user');
    const turnCalls = new Set(
      messages
        .slice(currentTurnStart)
        .flatMap((message) => message.anthropic_content ?? [])
        .filter((block) => block.type === 'server_tool_use' && block.name === 'advisor')
        .map((block) => String(block.id))
    ).size;
    const remainingAtTurnStart = cfg.conversation_max_uses - (this.calls.size - turnCalls);
    const model = cfg.model ?? cfg.defaults[executor];
    const available =
      cfg.enabled &&
      cfg.native_enabled &&
      !this.disabledByError &&
      this.calls.size < cfg.conversation_max_uses;
    let tool: Record<string, unknown> | undefined;
    if (pending || available) {
      if (!model || !cfg.pairs[executor]?.includes(model))
        throw new Error(
          `Invalid advisor pair: ${executor} / ${model ?? 'no economical default; configure advisor.model explicitly'}`
        );
      if (!hasModelPricing(executor) || !hasModelPricing(model))
        throw new Error('Native advisor requires configured prices for both models');
      if (cfg.model) warnExpensiveAdvisor(model, cfg);
      const userTurns = messages.filter((message) => message.role === 'user');
      const turnKey = JSON.stringify([userTurns.length, userTurns.at(-1)?.content]);
      if (!this.definition || (!pending && turnKey !== this.turnKey)) {
        this.turnKey = turnKey;
        this.definition = {
          type: cfg.tool_type,
          name: 'advisor',
          model,
          max_uses: Math.min(cfg.max_uses, Math.max(turnCalls, remainingAtTurnStart)),
          max_tokens: cfg.max_tokens,
          caching:
            cfg.expected_calls >= cfg.cache_threshold ? { type: cfg.cache_type, ttl: cfg.cache_ttl } : null,
        };
      }
      tool = this.definition;
    }
    return {
      cfg,
      tool,
      tools: tools.filter((t) => t.function.name !== 'advisor'),
      // Retain the beta when old opaque blocks remain, even after removing the tool.
      headers: {
        'anthropic-beta': [cfg.beta_header, ...(historical ? [cfg.binding_beta_header] : [])].join(','),
      },
      historical,
    };
  }
}

/** The SDK consumes server pings. Keep the outer stall guard alive without text. */
export async function* advisorHeartbeats<T>(
  stream: AsyncIterable<T>,
  interval?: number
): AsyncGenerator<T | null> {
  if (!interval) {
    yield* stream;
    return;
  }
  const iterator = stream[Symbol.asyncIterator]();
  let next = iterator.next();
  while (true) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const event = await Promise.race([
        next,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), interval);
        }),
      ]);
      if (event === null) {
        yield null;
        continue;
      }
      if (event.done) return;
      yield event.value;
      next = iterator.next();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
