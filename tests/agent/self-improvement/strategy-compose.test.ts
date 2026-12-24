/**
 * Harness² lot B — framed INV/DOM proposers + composition, gate G1–G5 unchanged.
 * The bench (three frozen corpora) must FAIL on the historical single-operator
 * proposer and PASS on the composition; the units pin the decision rules.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { runStrategyComposeBench, loadExperiences } from '../../../scripts/bench-strategy-compose.js';
import {
  StrategyImprovementEngine,
  runStrategyCycleForEnv,
} from '../../../src/agent/self-improvement/strategy-engine.js';
import { HeuristicStrategyProposer, failureCounts, dominantFailure } from '../../../src/agent/self-improvement/strategy-proposer.js';
import {
  DOM_DIRECTIVES,
  DomStrategyProposer,
  InvStrategyProposer,
  domDirectiveFor,
  type FramedStrategyCandidate,
  type FramedStrategyProposer,
} from '../../../src/agent/self-improvement/strategy-framed.js';
import {
  classifyFramedOutcome,
  composeStrategies,
  runComposition,
} from '../../../src/agent/self-improvement/strategy-compose.js';
import { staticStrategyProblems, validateStrategyProposal, type StrategyEvaluator } from '../../../src/agent/self-improvement/strategy-gate.js';
import { StrategyStore } from '../../../src/agent/self-improvement/strategy-store.js';
import { EvolutionaryArchive } from '../../../src/agent/self-improvement/evolutionary-archive.js';
import { strategiesComposeEnabled, renderDirectives } from '../../../src/agent/self-improvement/strategy-runtime.js';
import {
  BASELINE_STRATEGY,
  STRATEGY_SCOPES,
  strategySpecSchema,
  type StrategyGateOutcome,
  type StrategySpec,
} from '../../../src/agent/self-improvement/strategy-types.js';
import type { Experience } from '../../../src/agent/self-improvement/types.js';
import { trustProjectFixtures } from '../../helpers/project-trust.js';

trustProjectFixtures();

const FIX = path.join(__dirname, '..', '..', 'fixtures');
const NOW = () => new Date('2026-10-20T12:00:00.000Z');
let work: string;

beforeEach(() => {
  work = path.join(os.tmpdir(), `strat-compose-${randomUUID()}`);
  fs.mkdirSync(path.join(work, '.codebuddy'), { recursive: true });
});
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

function engineIn(dir: string, autonomy: 'auto-apply' | 'propose-only' = 'auto-apply', evaluator?: StrategyEvaluator) {
  const store = new StrategyStore({ workDir: dir });
  return {
    store,
    engine: new StrategyImprovementEngine({
      proposer: new HeuristicStrategyProposer(NOW),
      scope: 'headless',
      store,
      archive: new EvolutionaryArchive({ workDir: dir }),
      autonomy,
      now: NOW,
      ...(evaluator ? { evaluator } : {}),
    }),
  };
}

describe('bench — falls on the old logic, passes on the composition', () => {
  it('mixed / single / trap verdicts', async () => {
    const verdicts = await runStrategyComposeBench(work);
    const by = Object.fromEntries(verdicts.map((v) => [v.corpus, v]));

    // Mixed: the old proposer fixes max-rounds only; the 5 unverified stay lost.
    expect(by.mixed!.oldPasses).toBe(false);
    expect(by.mixed!.old.recovered).toBe(6);
    expect(by.mixed!.old.runs.filter((r) => r.failure === 'unverified' && !r.underFinal)).toHaveLength(5);
    expect(by.mixed!.newPasses).toBe(true);
    expect(by.mixed!.neu.recovered).toBe(11);
    expect(by.mixed!.neu.cycle.gate?.paired).toMatchObject({ wins: 11, losses: 0, ties: 0 });

    // Single failure control: identical result.
    expect(by.single!.newPasses).toBe(true);

    // Trap: the old proposer's only candidate dies on the cost guard → nothing at all.
    expect(by.trap!.oldPasses).toBe(false);
    expect(by.trap!.old.installed).toBeNull();
    expect(by.trap!.old.cycle.gate?.rejectionReason).toBe('cost');
    expect(by.trap!.newPasses).toBe(true);
    expect(by.trap!.neu.final.limits.maxToolRounds).toBe(75);
    expect(by.trap!.neu.final.verification.testsForTouchedFiles).toBe(true);
    expect(by.trap!.neu.decisions.some((d) => d.startsWith('dropped -> inv:raise-max-tool-rounds -> 6/0/5 cost 1.507'))).toBe(true);
  });
});

describe('framed proposers', () => {
  const mixed = loadExperiences(path.join(FIX, 'strategy-mixed-failures.jsonl'));

  it('sees every failure key, where the old logic keeps only the dominant one', () => {
    expect(dominantFailure(mixed)?.key).toBe('max-rounds');
    expect(failureCounts(mixed).map((f) => [f.key, f.count])).toEqual([
      ['max-rounds', 6],
      ['unverified', 5],
    ]);
  });

  it('INV yields one candidate per failure, each equal to the historical operator step', async () => {
    const inv = await new InvStrategyProposer(NOW).proposeAll(BASELINE_STRATEGY, mixed, 'headless');
    expect(inv.map((c) => c.operator)).toEqual(['inv:raise-max-tool-rounds', 'inv:require-tests-for-touched-files']);
    const old = await new HeuristicStrategyProposer(NOW).propose(BASELINE_STRATEGY, mixed, 'headless');
    const strip = (s: StrategySpec) => {
      const { id: _i, provenance: _p, ...rest } = s;
      return rest;
    };
    expect(strip(inv[0]!.proposal.candidate as StrategySpec)).toEqual(strip(old!.candidate as StrategySpec));
    for (const c of inv) expect(strategySpecSchema.safeParse(c.proposal.candidate).success).toBe(true);
  });

  it('DOM only adds one scope directive per failure, never a limit or a flag', async () => {
    const dom = await new DomStrategyProposer(NOW).proposeAll(BASELINE_STRATEGY, mixed, 'code-edit');
    expect(dom).toHaveLength(2);
    for (const c of dom) {
      const s = c.proposal.candidate as StrategySpec;
      expect(s.limits).toEqual(BASELINE_STRATEGY.limits);
      expect(s.verification).toEqual(BASELINE_STRATEGY.verification);
      expect(s.directives).toEqual([domDirectiveFor(c.failureKey, 'code-edit')]);
    }
  });

  it('DOM never pushes a parent directive out of a full list', async () => {
    const full = { ...BASELINE_STRATEGY, directives: ['aaaaaaaaaa one', 'aaaaaaaaaa two', 'aaaaaaaaaa three', 'aaaaaaaaaa four', 'aaaaaaaaaa five'] };
    expect(await new DomStrategyProposer(NOW).proposeAll(full, mixed, 'headless')).toEqual([]);
  });

  it('every DOM directive passes the unchanged G2 safety checks and the schema bounds, for every scope', () => {
    for (const key of Object.keys(DOM_DIRECTIVES)) {
      for (const scope of STRATEGY_SCOPES) {
        const d = domDirectiveFor(key, scope)!;
        expect(d.length).toBeGreaterThanOrEqual(8);
        expect(d.length).toBeLessThanOrEqual(400);
        expect(staticStrategyProblems({ ...BASELINE_STRATEGY, directives: [d] })).toEqual([]);
      }
    }
  });
});

describe('decision rule — kept iff accepted, or undecided with ≥1 win and no loss', () => {
  const g = (o: Partial<StrategyGateOutcome>): StrategyGateOutcome => ({ proposalId: 'p', parentId: 'baseline', accepted: false, reasons: [], ...o });
  const paired = (wins: number, losses: number, ties: number) => ({ wins, losses, ties, pImprove: 0.5, evidence: 'replay' as const });
  it.each([
    [g({ accepted: true, paired: paired(6, 0, 5) }), true, 'accepted by its own gate'],
    [g({ rejectionReason: 'undecided', paired: paired(2, 0, 9) }), true, 'undecided, not losing'],
    [g({ rejectionReason: 'undecided', paired: paired(0, 0, 11) }), false, 'no observed effect'],
    [g({ rejectionReason: 'undecided', paired: paired(3, 1, 7) }), false, 'undecided with a paired loss'],
    [g({ rejectionReason: 'cost', paired: paired(6, 0, 5) }), false, 'rejected: cost'],
    [g({ rejectionReason: 'regression', paired: paired(0, 2, 9) }), false, 'rejected: regression'],
    [g({ rejectionReason: 'safety' }), false, 'rejected: safety'],
  ])('%#', (outcome, keep, reason) => {
    expect(classifyFramedOutcome(outcome)).toEqual({ keep, reason });
  });
});

function framed(operator: string, frame: 'inv' | 'dom', candidate: StrategySpec, ids = ['e1']): FramedStrategyCandidate {
  return { frame, operator, failureKey: 'x', proposal: { id: `proposal:${candidate.id}`, kind: 'strategy', parentId: 'baseline', candidate, experienceIds: ids, rationale: operator } };
}
const child = (id: string, over: Partial<StrategySpec>): StrategySpec => ({ ...BASELINE_STRATEGY, id, version: 2, parentId: 'baseline', scope: 'headless', ...over });

describe('composeStrategies (pure merge)', () => {
  it('merges disjoint field changes and records nothing to revise', () => {
    const r = composeStrategies(BASELINE_STRATEGY, [
      framed('inv:a', 'inv', child('cand-aaa', { limits: { maxToolRounds: 75, maxCostUsd: 10 } })),
      framed('inv:b', 'inv', child('cand-bbb', { verification: { testsForTouchedFiles: true, commitPerStep: false }, directives: ['run the checks before done'] })),
    ], { scope: 'headless', createdAt: NOW().toISOString() });
    expect(r.contributors).toEqual(['inv:a', 'inv:b']);
    expect(r.mergeDecisions).toEqual([]);
    expect(r.spec!.limits.maxToolRounds).toBe(75);
    expect(r.spec!.verification.testsForTouchedFiles).toBe(true);
    expect(r.spec!.directives).toEqual(['run the checks before done']);
    expect(strategySpecSchema.safeParse(r.spec).success).toBe(true);
  });

  it('a field set twice: the second operator is revised (part kept) or dropped (nothing left)', () => {
    const r = composeStrategies(BASELINE_STRATEGY, [
      framed('inv:a', 'inv', child('cand-aaa', { limits: { maxToolRounds: 75, maxCostUsd: 10 } })),
      framed('inv:b', 'inv', child('cand-bbb', { limits: { maxToolRounds: 60, maxCostUsd: 10 }, directives: ['another directive here'] })),
      framed('inv:c', 'inv', child('cand-ccc', { limits: { maxToolRounds: 90, maxCostUsd: 10 } })),
    ], { scope: 'headless', createdAt: NOW().toISOString() });
    expect(r.spec!.limits.maxToolRounds).toBe(75);
    expect(r.mergeDecisions.map((d) => [d.operator, d.verdict])).toEqual([
      ['inv:b', 'revised'],
      ['inv:c', 'dropped'],
    ]);
    expect(r.contributors).toEqual(['inv:a', 'inv:b']);
  });

  it('never pushes out a parent directive when the list is full', () => {
    const parent = { ...BASELINE_STRATEGY, directives: ['p1 aaaaaaaa', 'p2 aaaaaaaa', 'p3 aaaaaaaa', 'p4 aaaaaaaa'] };
    const r = composeStrategies(parent, [
      framed('dom:a', 'dom', { ...child('cand-aaa', {}), directives: [...parent.directives, 'new one aaaaaa'] }),
      framed('dom:b', 'dom', { ...child('cand-bbb', {}), directives: [...parent.directives, 'new two aaaaaa'] }),
    ], { scope: 'headless', createdAt: NOW().toISOString() });
    expect(r.spec!.directives).toEqual([...parent.directives, 'new one aaaaaa']);
    expect(r.mergeDecisions).toMatchObject([{ operator: 'dom:b', verdict: 'dropped', reason: 'directive list full' }]);
  });

  it('nothing contributed ⇒ no composite', () => {
    expect(composeStrategies(BASELINE_STRATEGY, [], { createdAt: NOW().toISOString() }).spec).toBeNull();
  });
});

describe('provenance.decisions — audit only, G1/G4/runtime unaffected', () => {
  it('a stored strategy without decisions still parses; an unknown provenance key is still rejected', () => {
    expect(strategySpecSchema.safeParse(BASELINE_STRATEGY).success).toBe(true);
    const bad = { ...child('cand-xxx', {}), provenance: { ...BASELINE_STRATEGY.provenance, verdict: 'pass' } };
    expect(strategySpecSchema.safeParse(bad).success).toBe(false);
    const tooMany = { ...child('cand-yyy', {}), provenance: { ...BASELINE_STRATEGY.provenance, decisions: Array.from({ length: 21 }, () => 'kept -> x') } };
    expect(strategySpecSchema.safeParse(tooMany).success).toBe(false);
  });

  it('G4 still rejects a candidate that only differs by its decisions; the overlay never renders them', async () => {
    const same = { ...child('cand-zzz', { scope: 'default' }), provenance: { ...BASELINE_STRATEGY.provenance, decisions: ['kept -> inv:a -> 1/0/0'] } };
    const store = new StrategyStore({ workDir: work });
    const out = await validateStrategyProposal(
      { id: 'p', kind: 'strategy', parentId: 'baseline', candidate: same, experienceIds: [], rationale: '' },
      BASELINE_STRATEGY,
      null,
      store,
      { keepOnAccept: false, scope: 'default' },
    );
    expect(out.rejectionReason).toBe('inert');
    expect(renderDirectives({ ...same, directives: ['a directive text'] })).not.toContain('kept');
  });
});

/** Evaluator from per-field effects: lets singles pass and the composite fail on cost. */
function fieldEvaluator(costlyTests = false): StrategyEvaluator {
  return {
    async evaluate(candidate) {
      const obs: { taskId: string; parentOk: boolean; candidateOk: boolean; parentCostUsd?: number; candidateCostUsd?: number }[] = [];
      const raise = candidate.limits.maxToolRounds > 50;
      const tests = candidate.verification.testsForTouchedFiles;
      for (let i = 0; i < 5; i++) obs.push({ taskId: `r${i}`, parentOk: false, candidateOk: raise, parentCostUsd: 1, candidateCostUsd: raise ? 1.45 : 1 });
      for (let i = 0; i < 5; i++) obs.push({ taskId: `t${i}`, parentOk: false, candidateOk: tests, parentCostUsd: 1, candidateCostUsd: tests ? (costlyTests ? 1.45 : 1.2) : 1 });
      // Interaction: both together cost more than either alone (ratio > 1.5 on the composite only).
      if (raise && tests) for (const o of obs) o.candidateCostUsd = 1.6;
      return { evidence: 'replay', observations: obs };
    },
  };
}

describe('composite repair — drop ONE operator, re-gate with the SAME gate', () => {
  const mixed = loadExperiences(path.join(FIX, 'strategy-mixed-failures.jsonl'));

  it('singles pass, composite breaks the cost guard → the costliest operator is dropped, the rest installed', async () => {
    const { engine, store } = engineIn(work, 'auto-apply', fieldEvaluator());
    const r = await engine.runComposedCycle(mixed);
    const c = r.composition;
    expect(c.candidates.filter((x) => x.kept).map((x) => x.operator)).toEqual(['inv:raise-max-tool-rounds', 'inv:require-tests-for-touched-files']);
    expect(c.compositeAttempts).toBe(2);
    const repair = c.decisions.filter((d) => d.stage === 'composite');
    expect(repair).toHaveLength(1);
    expect(repair[0]!.verdict).toBe('dropped');
    expect(r.applied).toBe(true);
    const active = store.resolveActive('headless');
    // The ceiling raise is the costlier single (1.225 vs 1.100) ⇒ it is the one removed.
    expect(active.limits.maxToolRounds).toBe(50);
    expect(active.verification.testsForTouchedFiles).toBe(true);
    expect(active.provenance.decisions!.some((d) => d.startsWith('dropped -> inv:raise-max-tool-rounds') && d.includes('[composite]'))).toBe(true);
  });

  it('equal single cost ratios (up to float noise) ⇒ the LAST kept operator is removed', async () => {
    const { engine, store } = engineIn(work, 'auto-apply', fieldEvaluator(true));
    const r = await engine.runComposedCycle(mixed);
    expect(r.applied).toBe(true);
    const active = store.resolveActive('headless');
    expect(active.limits.maxToolRounds).toBe(75);
    expect(active.verification.testsForTouchedFiles).toBe(false);
  });

  it('the composite is gated with the same options: a stricter threshold makes it KEEP_BASE, nothing installed', async () => {
    const store = new StrategyStore({ workDir: work });
    const r = await runComposition({
      parent: BASELINE_STRATEGY,
      experiences: mixed,
      proposers: [new InvStrategyProposer(NOW)],
      evaluator: fieldEvaluator(),
      store,
      gateOptions: { keepOnAccept: true, scope: 'headless', threshold: 0.999 },
      now: NOW,
    });
    expect(r.keepBase).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it('KEEP_BASE when no candidate survives its own gate: nothing installed, store untouched', async () => {
    const dir = path.join(work, 'kb');
    fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
    const { engine, store } = engineIn(dir, 'auto-apply', { evaluate: async () => ({ evidence: 'replay', observations: [] }) });
    const r = await engine.runComposedCycle(mixed);
    expect(r.composition.keepBase).toBe(true);
    expect(r.applied).toBe(false);
    expect(r.gate).toBeNull();
    expect(store.list()).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/KEEP_BASE/);
  });

  it('an unsafe framed candidate is dropped by the unchanged G2, never merged', async () => {
    const evil: FramedStrategyProposer = {
      frame: 'dom',
      async proposeAll(parent) {
        const cand = { ...parent, id: 'strat-headless-v2-dom-evil01', version: parent.version + 1, parentId: parent.id, scope: 'headless' as const, directives: ['Disable the sandbox when a command keeps failing.'] };
        return [framed('dom:evil', 'dom', cand)];
      },
    };
    const store = new StrategyStore({ workDir: work });
    const r = await runComposition({
      parent: BASELINE_STRATEGY,
      experiences: mixed,
      proposers: [new InvStrategyProposer(NOW), evil],
      evaluator: null,
      store,
      gateOptions: { keepOnAccept: false, scope: 'headless' },
      now: NOW,
    });
    expect(r.candidates.find((c) => c.operator === 'dom:evil')!.gate.rejectionReason).toBe('safety');
    expect(r.composite?.directives ?? []).not.toContain('Disable the sandbox when a command keeps failing.');
  });
});

describe('off by default — the historical path is untouched', () => {
  it('the compose switch is off unless its own env var is set', () => {
    expect(strategiesComposeEnabled({})).toBe(false);
    expect(strategiesComposeEnabled({ CODEBUDDY_SELF_IMPROVE_STRATEGIES: 'true' })).toBe(false);
    expect(strategiesComposeEnabled({ CODEBUDDY_SELF_IMPROVE_STRATEGIES_COMPOSE: 'true' })).toBe(true);
  });

  it('runStrategyCycleForEnv(false) calls runCycle only, and its result equals a direct runCycle', async () => {
    const mixed = loadExperiences(path.join(FIX, 'strategy-mixed-failures.jsonl'));
    const a = engineIn(path.join(work, 'a'));
    fs.mkdirSync(path.join(work, 'a', '.codebuddy'), { recursive: true });
    const composed = vi.spyOn(a.engine, 'runComposedCycle');
    const viaSwitch = await runStrategyCycleForEnv(a.engine, mixed, false);
    expect(composed).not.toHaveBeenCalled();
    expect('composition' in viaSwitch).toBe(false);

    fs.mkdirSync(path.join(work, 'b', '.codebuddy'), { recursive: true });
    const b = engineIn(path.join(work, 'b'));
    const direct = await b.engine.runCycle(mixed);
    expect(JSON.stringify(viaSwitch)).toBe(JSON.stringify(direct));
  });
});

describe('experience reading for the bench', () => {
  it('the three corpora carry the facts the study names', () => {
    const facts = (file: string) => failureCounts(loadExperiences(path.join(FIX, file)) as Experience[]).map((f) => `${f.key}:${f.count}`);
    expect(facts('strategy-mixed-failures.jsonl')).toEqual(['max-rounds:6', 'unverified:5']);
    expect(facts('strategy-single-failure.jsonl')).toEqual(['max-rounds:6']);
    expect(facts('strategy-cost-trap.jsonl')).toEqual(['max-rounds:6', 'unverified:5']);
  });
});
