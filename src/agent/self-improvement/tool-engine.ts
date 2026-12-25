/**
 * ToolImprovementEngine — the tool sibling of SelfImprovementEngine. One cycle:
 *   pick an uncovered tool scenario → propose (redacted view) → tool gate
 *   (static scan → visible → held-out) → keep+archive (auto-apply) or report.
 *
 * Autonomy is the same fail-safe toggle: 'propose-only' (default, including
 * CODEBUDDY_SELF_IMPROVE=true) validates and reports; 'auto-apply'
 * (CODEBUDDY_SELF_IMPROVE=auto-apply or `--apply`) keeps only tools that pass
 * the behavioural held-out gate, and archives them (reversible — un-registerable).
 *
 * Opt-in bounded repair (CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR=1..3; idea taken from
 * ShinkaEvolve, Sakana AI, Apache-2.0 — no line copied): a draft refused for a parse
 * error, a G1 static-scan reason, an invalid name or a G3 VISIBLE-case failure is
 * sent back once per attempt with that feedback. A held-out (G4) failure is NEVER
 * repaired: its messages name the hidden cases, and even a blind retry would give
 * the proposer several shots at the held-out set. Off ⇒ byte-identical cycle.
 *
 * @module agent/self-improvement/tool-engine
 */

import { EvolutionaryArchive } from './evolutionary-archive.js';
import { resolveAutonomy, type Autonomy } from './engine.js';
import { PendingProposalStore } from './proposal-store.js';
import { validateToolProposal } from './tool-gate.js';
import { LiveToolMutator, type ToolMutatorPort } from './tool-skill-mutator.js';
import { resolveToolRepairAttempts } from './tool-evolution-options.js';
import { toProposerView, type ToolProposer, type ToolRepairRequest } from './tool-proposer.js';
import type { ToolBenchmarkScenario, ToolGateOutcome, ToolGateRejection, ToolProposal } from './tool-types.js';

/** Refusals whose feedback only concerns what the proposer already saw. */
const REPAIRABLE: ReadonlySet<ToolGateRejection> = new Set(['static-scan', 'name-invalid', 'visible-fail']);

export interface ToolCycleResult {
  kind: 'tool_improvement_cycle';
  startedAt: string;
  autonomy: Autonomy;
  selectedScenarioId: string | null;
  proposalId: string | null;
  gate: ToolGateOutcome | null;
  applied: boolean;
  notes: string[];
  /** Repair drafts spent on the selected scenario (present only when repair is enabled). */
  repairAttempts?: number;
}

export interface ToolImprovementEngineOptions {
  scenarios: ToolBenchmarkScenario[];
  proposer: ToolProposer;
  mutator?: ToolMutatorPort;
  archive?: EvolutionaryArchive;
  autonomy?: Autonomy;
  now?: () => Date;
  /** Workspace root for pending propose-only candidates (default cwd). */
  workDir?: string;
  proposalStore?: PendingProposalStore;
  /** Bounded repair budget; defaults to CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR, read per cycle (0 = off). */
  repairAttempts?: number;
}

type CycleBase = { kind: 'tool_improvement_cycle'; startedAt: string; autonomy: Autonomy };

export class ToolImprovementEngine {
  private readonly scenarios: ToolBenchmarkScenario[];
  private readonly proposer: ToolProposer;
  private readonly mutator: ToolMutatorPort;
  private readonly archive: EvolutionaryArchive;
  private readonly autonomy: Autonomy;
  private readonly now: () => Date;
  private readonly proposals: PendingProposalStore;
  private readonly repairAttempts: number | undefined;
  /** Repair-mode drafts that never reached the gate, reported on the next result (cost stays visible). */
  private readonly repairNotes: string[] = [];
  /** Scenario ids already satisfied this run (coverage is per-scenario, not per tool name). */
  private readonly covered = new Set<string>();
  /** Scenario ids already attempted during this engine instance lifetime. */
  private readonly attempted = new Set<string>();

  constructor(options: ToolImprovementEngineOptions) {
    this.scenarios = options.scenarios;
    this.proposer = options.proposer;
    this.mutator = options.mutator ?? new LiveToolMutator();
    this.archive = options.archive ?? new EvolutionaryArchive({ workDir: options.workDir });
    this.autonomy = options.autonomy ?? resolveAutonomy();
    this.now = options.now ?? (() => new Date());
    this.proposals = options.proposalStore ?? new PendingProposalStore({ workDir: options.workDir });
    this.repairAttempts = options.repairAttempts;
  }

  /** Run exactly one tool-improvement cycle. */
  async runCycle(): Promise<ToolCycleResult> {
    const startedAt = this.now().toISOString();
    const base = { kind: 'tool_improvement_cycle' as const, startedAt, autonomy: this.autonomy };
    const repairBudget = this.proposer.draft ? (this.repairAttempts ?? resolveToolRepairAttempts()) : 0;

    for (const scenario of this.scenarios) {
      // Coverage is per-scenario: once a tool has satisfied this scenario's gate,
      // don't re-author it (even if the model would pick a different name).
      if (this.covered.has(scenario.id) || this.attempted.has(scenario.id)) continue;

      if (this.autonomy === 'auto-apply') {
        const pending = this.proposals.loadTool(scenario.id);
        if (pending) {
          const appliedPending = await this.finishCycle(base, scenario, pending.proposal, true);
          if (appliedPending.applied) this.proposals.remove('tool', scenario.id);
          return appliedPending;
        }
      }

      if (repairBudget > 0) {
        const repaired = await this.draftWithRepair(base, scenario, repairBudget);
        if (repaired) return { ...repaired, notes: [...this.drainRepairNotes(), ...repaired.notes] };
        continue;
      }

      const proposal = await this.proposer.propose(toProposerView(scenario));
      if (!proposal) {
        this.attempted.add(scenario.id);
        continue;
      }
      // A tool with this exact name already exists — skip (avoid dup-register).
      if (this.mutator.has(proposal.spec.name)) {
        this.covered.add(scenario.id);
        this.attempted.add(scenario.id);
        continue;
      }

      return this.finishCycle(base, scenario, proposal, this.autonomy === 'auto-apply');
    }

    return {
      ...base,
      selectedScenarioId: null,
      proposalId: null,
      gate: null,
      applied: false,
      notes: ['no uncovered tool scenario with an available proposal', ...this.drainRepairNotes()],
    };
  }

  /** Run cycles until nothing new is applied or all scenarios are evaluated (or maxCycles). */
  async runLoop(maxCycles?: number): Promise<ToolCycleResult[]> {
    const cap = Math.max(1, maxCycles ?? this.scenarios.length + 1);
    const results: ToolCycleResult[] = [];
    for (let i = 0; i < cap; i++) {
      const r = await this.runCycle();
      results.push(r);
      if (!r.selectedScenarioId) break;
    }
    return results;
  }

  status(): { autonomy: Autonomy; scenarios: number; archive: ReturnType<EvolutionaryArchive['summary']> } {
    return { autonomy: this.autonomy, scenarios: this.scenarios.length, archive: this.archive.summary() };
  }

  /**
   * Draft, gate, and repair a refused draft up to `budget` times. Returns null when
   * the scenario yields no gated proposal (declined, still unparseable, or the
   * tool name already exists) — the caller moves on exactly as in the plain path.
   */
  private async draftWithRepair(
    base: CycleBase,
    scenario: ToolBenchmarkScenario,
    budget: number,
  ): Promise<ToolCycleResult | null> {
    const view = toProposerView(scenario);
    const keepOnAccept = this.autonomy === 'auto-apply';
    let request: ToolRepairRequest | undefined;
    let unparseable = 0;
    for (let attempt = 0; attempt <= budget; attempt++) {
      const result = await this.proposer.draft!(view, request);
      const proposal = result.proposal;
      if (!proposal) {
        if (result.rawDraft !== undefined) unparseable++;
        if (result.rawDraft === undefined || attempt === budget) break;
        request = {
          previousDraft: result.rawDraft,
          feedback: [result.parseError ?? 'the answer could not be parsed'],
          attempt: attempt + 1,
        };
        continue;
      }
      if (this.mutator.has(proposal.spec.name)) {
        this.covered.add(scenario.id);
        unparseable = 0;
        break;
      }
      this.attempted.add(scenario.id);
      const gate = await validateToolProposal(proposal, scenario, this.mutator, { keepOnAccept });
      const repairable = gate.rejectionReason !== undefined && REPAIRABLE.has(gate.rejectionReason);
      if (gate.accepted || !repairable || attempt === budget) {
        return { ...this.recordCycle(base, scenario, proposal, keepOnAccept, gate), repairAttempts: attempt };
      }
      request = {
        previousDraft: result.rawDraft ?? JSON.stringify(proposal.spec),
        feedback: gate.reasons,
        attempt: attempt + 1,
      };
    }
    this.attempted.add(scenario.id);
    if (unparseable > 0) this.repairNotes.push(`${scenario.id}: ${unparseable} unparseable draft(s), no gated proposal`);
    return null;
  }

  private drainRepairNotes(): string[] {
    return this.repairNotes.splice(0, this.repairNotes.length);
  }

  private async finishCycle(
    base: CycleBase,
    scenario: ToolBenchmarkScenario,
    proposal: ToolProposal,
    keepOnAccept: boolean,
  ): Promise<ToolCycleResult> {
    this.attempted.add(scenario.id);
    const gate = await validateToolProposal(proposal, scenario, this.mutator, { keepOnAccept });
    return this.recordCycle(base, scenario, proposal, keepOnAccept, gate);
  }

  private recordCycle(
    base: CycleBase,
    scenario: ToolBenchmarkScenario,
    proposal: ToolProposal,
    keepOnAccept: boolean,
    gate: ToolGateOutcome,
  ): ToolCycleResult {
    this.attempted.add(scenario.id);
    const applied = gate.accepted && !!gate.appliedRef;

    if (gate.accepted && !keepOnAccept) {
      this.proposals.saveTool({
        scenarioId: scenario.id,
        acceptedAt: this.now().toISOString(),
        proposal,
        gate,
      });
    }

    if (applied) {
      this.covered.add(scenario.id);
      this.archive.append({
        proposalId: proposal.id,
        kind: 'tool',
        targetScenarioId: scenario.id,
        experienceId: proposal.experienceId,
        delta: 1,
        scoreAfter: gate.visiblePassed + gate.heldOutPassed,
        appliedRef: gate.appliedRef,
      });
    }

    return {
      ...base,
      selectedScenarioId: scenario.id,
      proposalId: proposal.id,
      gate,
      applied,
      notes: gate.reasons,
    };
  }
}
