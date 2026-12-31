/**
 * Strategy composition — the Compose step after framed proposers.
 *
 * Idea (not code) from Harness² (Google Research, arXiv 2610.14224, Apache-2.0):
 * candidates are probed separately, then a composer keeps, revises or drops each
 * modification on its own evidence and writes one line per decision. Rewritten
 * for our strategy surface; the gate stays the ONLY judge.
 *
 *   1. every framed candidate passes the unchanged gate G1–G5 SEPARATELY, never
 *      installed (`keepOnAccept: false`);
 *   2. a candidate is KEPT when the gate accepts it, or when it is undecided with
 *      at least one paired win and NO paired loss ("undecided, not losing").
 *      Everything else is DROPPED: a G1–G4 rejection, a regression, the cost
 *      guard, an undecided candidate with a loss, and an undecided candidate with
 *      ties only ("no observed effect" — what every directive scores under replay);
 *   3. `composeStrategies` merges the field changes of the kept candidates (pure);
 *   4. the composite RE-PASSES G1–G5 with the same options; only the composite can
 *      be installed. If it fails the cost guard or regresses, ONE operator is
 *      dropped (highest cost ratio, resp. fewest wins) and the composite is
 *      re-gated — never with a looser gate, at most once per kept operator;
 *   5. KEEP_BASE (nothing kept, or every repair exhausted) is a normal outcome:
 *      nothing is installed.
 *
 * Each decision is written `kept|revised|dropped -> frame:operator -> wins/losses/ties …`
 * into the composite's provenance (`provenance.decisions`, audit only).
 *
 * @module agent/self-improvement/strategy-compose
 */

import { createHash } from 'crypto';
import type { FramedStrategyCandidate, FramedStrategyProposer, StrategyFrame } from './strategy-framed.js';
import { validateStrategyProposal, type StrategyEvaluator, type ValidateStrategyOptions } from './strategy-gate.js';
import type { StrategyStore } from './strategy-store.js';
import {
  STRATEGY_LIMITS,
  type StrategyGateOutcome,
  type StrategyProposal,
  type StrategyScope,
  type StrategySpec,
} from './strategy-types.js';
import type { Experience } from './types.js';

export type CompositionVerdict = 'kept' | 'revised' | 'dropped';

export interface CompositionDecision {
  verdict: CompositionVerdict;
  operator: string;
  frame: StrategyFrame;
  /** Where the decision was taken: the candidate's own gate, the merge, or the composite's gate. */
  stage: 'candidate' | 'merge' | 'composite';
  wins: number;
  losses: number;
  ties: number;
  costRatio?: number;
  reason: string;
}

export const MAX_PROVENANCE_DECISIONS = 20;

export function formatDecision(d: CompositionDecision): string {
  const cost = typeof d.costRatio === 'number' ? ` cost ${d.costRatio.toFixed(3)}` : '';
  const stage = d.stage === 'candidate' ? '' : ` [${d.stage}]`;
  return `${d.verdict} -> ${d.operator} -> ${d.wins}/${d.losses}/${d.ties}${cost}${stage} (${d.reason})`.slice(0, 200);
}

/** Step 2: does the candidate's own gate outcome let it into the composite? */
export function classifyFramedOutcome(outcome: StrategyGateOutcome): { keep: boolean; reason: string } {
  const p = outcome.paired;
  if (outcome.accepted) return { keep: true, reason: 'accepted by its own gate' };
  if (outcome.rejectionReason === 'undecided' && p) {
    if (p.losses === 0 && p.wins > 0) return { keep: true, reason: 'undecided, not losing' };
    if (p.wins === 0 && p.losses === 0) return { keep: false, reason: 'no observed effect' };
    return { keep: false, reason: 'undecided with a paired loss' };
  }
  return { keep: false, reason: `rejected: ${outcome.rejectionReason ?? 'unknown'}` };
}

const LIMIT_KEYS = ['maxToolRounds', 'maxCostUsd', 'contextCompactPct'] as const;
const VERIFICATION_KEYS = ['testsForTouchedFiles', 'commitPerStep'] as const;

export interface ComposeResult {
  /** The composite, or null when no kept candidate contributed any change. */
  spec: StrategySpec | null;
  /** Merge-stage decisions (revised / dropped during the merge). */
  mergeDecisions: CompositionDecision[];
  /** Operators that actually contributed to `spec`. */
  contributors: string[];
}

/**
 * Step 3 (pure): merge the field changes each kept candidate makes relative to
 * `parent`. A field already set by an earlier operator, a directive already
 * present, or a directive that would overflow the list is NOT merged; the
 * operator is then `revised` (part kept) or `dropped` (nothing left). Parent
 * directives are never pushed out.
 */
export function composeStrategies(
  parent: StrategySpec,
  kept: readonly FramedStrategyCandidate[],
  options: { scope?: StrategyScope; createdAt: string; priorDecisions?: readonly CompositionDecision[]; evidence?: ReadonlyMap<string, { wins: number; losses: number; ties: number; costRatio?: number }> },
): ComposeResult {
  const scope = options.scope ?? parent.scope;
  const limits: StrategySpec['limits'] = { ...parent.limits };
  const verification: StrategySpec['verification'] = { ...parent.verification };
  let reasoning = parent.reasoning;
  const directives = [...parent.directives];
  const setBy = new Map<string, string>();
  const mergeDecisions: CompositionDecision[] = [];
  const contributors: string[] = [];
  const experienceIds: string[] = [];

  for (const c of kept) {
    const cand = c.proposal.candidate as StrategySpec;
    const ev = options.evidence?.get(c.operator) ?? { wins: 0, losses: 0, ties: 0 };
    let applied = 0;
    const skipped: string[] = [];
    const take = (field: string, apply: () => void): void => {
      const owner = setBy.get(field);
      if (owner) {
        skipped.push(`${field} already set by ${owner}`);
        return;
      }
      setBy.set(field, c.operator);
      apply();
      applied++;
    };
    for (const k of LIMIT_KEYS) {
      if (cand.limits[k] !== parent.limits[k]) take(`limits.${k}`, () => Object.assign(limits, { [k]: cand.limits[k] }));
    }
    for (const k of VERIFICATION_KEYS) {
      if (cand.verification[k] !== parent.verification[k]) take(`verification.${k}`, () => (verification[k] = cand.verification[k]));
    }
    if (cand.reasoning !== parent.reasoning) take('reasoning', () => (reasoning = cand.reasoning));
    for (const d of cand.directives.filter((x) => !parent.directives.includes(x))) {
      if (directives.includes(d)) skipped.push('directive already added by another operator');
      else if (directives.length >= STRATEGY_LIMITS.maxDirectives) skipped.push('directive list full');
      else {
        directives.push(d);
        applied++;
      }
    }
    if (applied > 0) {
      contributors.push(c.operator);
      for (const id of c.proposal.experienceIds) if (!experienceIds.includes(id)) experienceIds.push(id);
    }
    if (skipped.length > 0) {
      mergeDecisions.push({
        verdict: applied > 0 ? 'revised' : 'dropped',
        operator: c.operator,
        frame: c.frame,
        stage: 'merge',
        ...ev,
        reason: skipped.join('; '),
      });
    }
  }

  if (contributors.length === 0) return { spec: null, mergeDecisions, contributors };

  const version = parent.version + 1;
  const hash = createHash('sha256')
    .update(`${parent.id}:compose:${contributors.join('+')}:${version}:${scope}`)
    .digest('hex')
    .slice(0, 6);
  const decisions = [...(options.priorDecisions ?? []), ...mergeDecisions].map(formatDecision);
  const spec: StrategySpec = {
    ...parent,
    id: `strat-${scope}-v${version}-cmp-${hash}`,
    version,
    parentId: parent.id,
    scope,
    limits,
    verification,
    reasoning,
    directives,
    provenance: {
      source: 'heuristic',
      experienceIds: experienceIds.slice(0, 50),
      createdAt: options.createdAt,
      operator: `compose:${contributors.join('+')}`.slice(0, 80),
      decisions: decisions.slice(-MAX_PROVENANCE_DECISIONS),
    },
  };
  return { spec, mergeDecisions, contributors };
}

export interface FramedCandidateResult {
  operator: string;
  frame: StrategyFrame;
  failureKey: string;
  proposalId: string;
  candidate: StrategySpec | null;
  gate: StrategyGateOutcome;
  kept: boolean;
  reason: string;
}

export interface CompositionReport {
  candidates: FramedCandidateResult[];
  decisions: CompositionDecision[];
  /** The last composite gated (installed when `gate.appliedRef` is set), or null. */
  composite: StrategySpec | null;
  compositeProposal: StrategyProposal | null;
  gate: StrategyGateOutcome | null;
  /** True when nothing is installed or accepted — a normal outcome. */
  keepBase: boolean;
  /** Composite gate passes run (repairs included). */
  compositeAttempts: number;
  notes: string[];
}

export interface RunCompositionOptions {
  parent: StrategySpec;
  experiences: Experience[];
  proposers: readonly FramedStrategyProposer[];
  evaluator: StrategyEvaluator | null;
  store: StrategyStore;
  gateOptions: ValidateStrategyOptions;
  now?: () => Date;
}

function evidenceOf(gate: StrategyGateOutcome): { wins: number; losses: number; ties: number; costRatio?: number } {
  return {
    wins: gate.paired?.wins ?? 0,
    losses: gate.paired?.losses ?? 0,
    ties: gate.paired?.ties ?? 0,
    ...(typeof gate.costRatio === 'number' ? { costRatio: gate.costRatio } : {}),
  };
}

/** Steps 1–5. Never relaxes the gate: candidates and composite get the same options. */
export async function runComposition(options: RunCompositionOptions): Promise<CompositionReport> {
  const { parent, experiences, proposers, evaluator, store, gateOptions } = options;
  const now = options.now ?? (() => new Date());
  const scope = gateOptions.scope ?? parent.scope;
  const notes: string[] = [];
  const decisions: CompositionDecision[] = [];
  const results: FramedCandidateResult[] = [];

  const candidates: FramedStrategyCandidate[] = [];
  for (const p of proposers) candidates.push(...(await p.proposeAll(parent, experiences, scope)));
  const empty = (why: string): CompositionReport => ({
    candidates: results,
    decisions,
    composite: null,
    compositeProposal: null,
    gate: null,
    keepBase: true,
    compositeAttempts: 0,
    notes: [...notes, why],
  });
  if (candidates.length === 0) return empty('KEEP_BASE: no failure signal in the experiences — nothing to mutate');

  // Step 1–2: each candidate on its own, never installed.
  const kept: FramedStrategyCandidate[] = [];
  const evidence = new Map<string, { wins: number; losses: number; ties: number; costRatio?: number }>();
  for (const c of candidates) {
    const gate = await validateStrategyProposal(c.proposal, parent, evaluator, store, { ...gateOptions, keepOnAccept: false, scope });
    const verdict = classifyFramedOutcome(gate);
    const ev = evidenceOf(gate);
    evidence.set(c.operator, ev);
    results.push({
      operator: c.operator,
      frame: c.frame,
      failureKey: c.failureKey,
      proposalId: c.proposal.id,
      candidate: gate.rejectionReason === 'schema' ? null : (c.proposal.candidate as StrategySpec),
      gate,
      kept: verdict.keep,
      reason: verdict.reason,
    });
    decisions.push({ verdict: verdict.keep ? 'kept' : 'dropped', operator: c.operator, frame: c.frame, stage: 'candidate', ...ev, reason: verdict.reason });
    if (verdict.keep) kept.push(c);
  }
  if (kept.length === 0) return empty('KEEP_BASE: no candidate survived its own gate');

  // Step 3–4: compose, re-gate, repair by dropping one operator at a time.
  let active = [...kept];
  let attempts = 0;
  let lastGate: StrategyGateOutcome | null = null;
  let lastSpec: StrategySpec | null = null;
  let lastProposal: StrategyProposal | null = null;
  const repairDrops: CompositionDecision[] = [];
  while (active.length > 0) {
    const createdAt = now().toISOString();
    const priorDecisions = [...decisions, ...repairDrops];
    const composed = composeStrategies(parent, active, { scope, createdAt, priorDecisions, evidence });
    if (!composed.spec) {
      decisions.push(...repairDrops, ...composed.mergeDecisions);
      return empty('KEEP_BASE: the kept candidates contributed no change once merged');
    }
    lastSpec = composed.spec;
    lastProposal = {
      id: `proposal:${composed.spec.id}`,
      kind: 'strategy',
      parentId: parent.id,
      candidate: composed.spec,
      experienceIds: composed.spec.provenance.experienceIds,
      rationale: `composition of ${composed.contributors.length} operator(s): ${composed.contributors.join(', ')}`,
    };
    attempts++;
    lastGate = await validateStrategyProposal(lastProposal, parent, evaluator, store, { ...gateOptions, scope });
    if (lastGate.accepted) {
      decisions.push(...repairDrops, ...composed.mergeDecisions);
      return {
        candidates: results,
        decisions,
        composite: lastSpec,
        compositeProposal: lastProposal,
        gate: lastGate,
        keepBase: false,
        compositeAttempts: attempts,
        notes,
      };
    }
    const reason = lastGate.rejectionReason;
    const contributors = active.filter((c) => composed.contributors.includes(c.operator));
    if ((reason !== 'cost' && reason !== 'regression') || contributors.length <= 1) {
      decisions.push(...repairDrops, ...composed.mergeDecisions);
      return {
        candidates: results,
        decisions,
        composite: lastSpec,
        compositeProposal: lastProposal,
        gate: lastGate,
        keepBase: true,
        compositeAttempts: attempts,
        notes: [...notes, `KEEP_BASE: composite rejected (${reason ?? 'unknown'}) — ${lastGate.reasons.join('; ')}`],
      };
    }
    // Drop ONE operator: the costliest for `cost`, the least supported for `regression` (last on ties).
    let culprit = contributors[contributors.length - 1]!;
    for (const c of contributors) {
      const a = evidence.get(c.operator)!;
      const b = evidence.get(culprit.operator)!;
      const worse =
        reason === 'cost' ? (a.costRatio ?? 1) > (b.costRatio ?? 1) + 1e-9 : a.wins < b.wins;
      if (worse) culprit = c;
    }
    const ev = evidence.get(culprit.operator)!;
    repairDrops.push({
      verdict: 'dropped',
      operator: culprit.operator,
      frame: culprit.frame,
      stage: 'composite',
      ...ev,
      reason: `composite rejected (${reason}${typeof lastGate.costRatio === 'number' ? ` ${lastGate.costRatio.toFixed(3)}` : ''}), operator removed`,
    });
    active = active.filter((c) => c !== culprit);
  }
  decisions.push(...repairDrops);
  return {
    candidates: results,
    decisions,
    composite: lastSpec,
    compositeProposal: lastProposal,
    gate: lastGate,
    keepBase: true,
    compositeAttempts: attempts,
    notes: [...notes, 'KEEP_BASE: every operator was removed by the composite repairs'],
  };
}
