import type { ToolResult } from '../types/index.js';

/** Shared by approval surfaces and the agent's refusal circuit breaker.
 * No error-text matching and no second LLM judge are needed to stop refusals.
 */
export interface ActionDecision {
  outcome: 'allow' | 'deny' | 'invalidated' | 'review_unavailable';
  source: string;
  scope: string;
  reason: string;
}

export function refusedAction(decision: ActionDecision): ToolResult {
  return { success: false, error: decision.reason, actionDecision: decision };
}

/** Per user turn. Inspired by Codex Guardian's refusal circuit breaker;
 * independently implemented and shared by streaming/sequential execution.
 */
export class ActionRefusalGuard {
  private consecutive = 0;
  private recent: boolean[] = [];

  observe(result: ToolResult): boolean {
    const refused = result.actionDecision !== undefined && result.actionDecision.outcome !== 'allow';
    this.consecutive = refused ? this.consecutive + 1 : 0;
    this.recent.push(refused);
    if (this.recent.length > 50) this.recent.shift();
    return this.consecutive >= 3 || this.recent.filter(Boolean).length >= 10;
  }
}
