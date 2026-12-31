/**
 * Tool proposer — authors a candidate tool for a scenario. It receives a REDACTED
 * view of the scenario (capability + visible cases only); the held-out cases are
 * never exposed, so a proposer (static or LLM) cannot overfit to them. This is the
 * structural half of the anti-gaming defence (the gate is the empirical half).
 *
 * @module agent/self-improvement/tool-proposer
 */

import type { AuthoredToolSpec } from './authored-tool-runtime.js';
import type { ToolBenchmarkScenario, ToolCase, ToolProposal } from './tool-types.js';

/** What a proposer is allowed to see — NO held-out cases. */
export interface ProposerScenarioView {
  id: string;
  capability: string;
  description: string;
  visibleCases: ToolCase[];
}

/** Redact a scenario down to what a proposer may see. */
export function toProposerView(scenario: ToolBenchmarkScenario): ProposerScenarioView {
  return {
    id: scenario.id,
    capability: scenario.capability,
    description: scenario.description,
    visibleCases: scenario.visibleCases,
  };
}

/**
 * Feedback for a bounded repair of a refused draft (opt-in, see
 * tool-evolution-options). It only ever carries the parse error, the G1 static-scan
 * reasons or the G3 VISIBLE-case failures — never anything from the held-out cases.
 */
export interface ToolRepairRequest {
  /** Raw model response of the refused draft. */
  previousDraft: string;
  /** Why the draft was refused. */
  feedback: string[];
  /** 1-based repair attempt number. */
  attempt: number;
}

export interface ToolDraftResult {
  proposal: ToolProposal | null;
  /** Raw model response; absent when the proposer declined (no client, call failed). */
  rawDraft?: string;
  /** Why an answered draft could not become a proposal. */
  parseError?: string;
}

export interface ToolProposer {
  propose(view: ProposerScenarioView): Promise<ToolProposal | null>;
  /**
   * Optional: draft (or repair, when `repair` is given) and return the raw answer
   * with the proposal. Used by the engine only when bounded repair is enabled.
   */
  draft?(view: ProposerScenarioView, repair?: ToolRepairRequest): Promise<ToolDraftResult>;
}

/**
 * Deterministic proposer backed by a fixture map (scenarioId → spec). Ships first
 * (testable, no LLM). The LLM proposer is Phase 3 and uses the same redacted view.
 */
export class StaticToolProposer implements ToolProposer {
  constructor(private readonly specs: Map<string, AuthoredToolSpec>) {}

  async propose(view: ProposerScenarioView): Promise<ToolProposal | null> {
    const spec = this.specs.get(view.id);
    if (!spec) return null;
    return { id: `tool-proposal:${view.id}`, targetScenarioId: view.id, spec };
  }
}
