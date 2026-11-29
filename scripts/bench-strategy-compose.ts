/**
 * Bench — Harness² lot B: framed INV/DOM proposers + composition vs the historical
 * single-operator heuristic proposer, on three frozen corpora (replay, $0).
 *
 *   mixed   6 × failure=max-rounds + 5 × failure=unverified
 *   single  6 × failure=max-rounds + 2 successes (control: must not change)
 *   trap    parent at 75 rounds; the next raise (75 → 113) breaks the 1.5 cost
 *           guard on its runs; the composite must DROP that operator and still
 *           fix the unverified runs instead of rejecting everything.
 *
 * The OLD logic is the real `HeuristicStrategyProposer` through the real
 * `StrategyImprovementEngine.runCycle` (nothing reconstructed). Each logic runs in
 * its own throwaway workspace in auto-apply, then every experience is replayed
 * under the strategy that ends up ACTIVE: lost / recovered, per run.
 *
 * Honesty: replay mechanically favours any ceiling raise and never sees a
 * directive. This proves the composition and decision logic, not a real gain.
 *
 * Usage: npx tsx scripts/bench-strategy-compose.ts [--work DIR] [--json FILE]
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { StrategyImprovementEngine, type StrategyCycleResult } from '../src/agent/self-improvement/strategy-engine.js';
import { HeuristicStrategyProposer } from '../src/agent/self-improvement/strategy-proposer.js';
import { parseRunFacts, replayUnder } from '../src/agent/self-improvement/strategy-replay.js';
import { StrategyStore } from '../src/agent/self-improvement/strategy-store.js';
import { EvolutionaryArchive } from '../src/agent/self-improvement/evolutionary-archive.js';
import type { StrategyScope, StrategySpec } from '../src/agent/self-improvement/strategy-types.js';
import type { CompositionReport } from '../src/agent/self-improvement/strategy-compose.js';
import type { Experience } from '../src/agent/self-improvement/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, '..', 'tests', 'fixtures');
const SCOPE: StrategyScope = 'headless';
const NOW = () => new Date('2026-10-20T12:00:00.000Z');

export function loadExperiences(file: string): Experience[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Experience);
}

export interface PerRun {
  id: string;
  failure: string;
  underParent: boolean;
  underFinal: boolean;
}

export interface LogicRun {
  logic: 'old' | 'new';
  installed: string | null;
  final: StrategySpec;
  gate: string;
  decisions: string[];
  runs: PerRun[];
  recovered: number;
  stillLost: number;
  cycle: StrategyCycleResult & { composition?: CompositionReport };
}

function stripIdentity(s: StrategySpec): string {
  const { id: _i, version: _v, parentId: _p, provenance: _pr, ...rest } = s;
  return JSON.stringify(rest);
}

async function runLogic(
  logic: 'old' | 'new',
  experiences: Experience[],
  workRoot: string,
  corpus: string,
  parentSpec: StrategySpec | null,
): Promise<LogicRun> {
  const workDir = path.join(workRoot, `${corpus}-${logic}`);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(workDir, '.codebuddy'), { recursive: true });
  const store = new StrategyStore({ workDir });
  if (parentSpec) {
    store.save(parentSpec);
    store.activate(SCOPE, parentSpec.id);
  }
  const parent = store.resolveActive(SCOPE);
  const engine = new StrategyImprovementEngine({
    proposer: new HeuristicStrategyProposer(NOW),
    scope: SCOPE,
    store,
    archive: new EvolutionaryArchive({ workDir }),
    autonomy: 'auto-apply',
    now: NOW,
  });
  const cycle = logic === 'old' ? await engine.runCycle(experiences) : await engine.runComposedCycle(experiences);
  const final = store.resolveActive(SCOPE);
  const runs: PerRun[] = experiences.map((exp) => {
    const facts = parseRunFacts(exp);
    return {
      id: exp.id,
      failure: facts.failure ?? (facts.outcome === 'success' ? 'success' : '—'),
      underParent: replayUnder(facts, parent)?.ok ?? false,
      underFinal: replayUnder(facts, final)?.ok ?? false,
    };
  });
  const gate = cycle.gate
    ? `${cycle.gate.accepted ? 'accepted' : `rejected (${cycle.gate.rejectionReason})`}` +
      (cycle.gate.paired ? ` ${cycle.gate.paired.wins}/${cycle.gate.paired.losses}/${cycle.gate.paired.ties}` : '') +
      (typeof cycle.gate.costRatio === 'number' ? ` cost ${cycle.gate.costRatio.toFixed(3)}` : '')
    : 'none';
  const composed = (cycle as { composition?: CompositionReport }).composition;
  return {
    logic,
    installed: cycle.applied ? (cycle.gate?.appliedRef ?? null) : null,
    final,
    gate,
    decisions: composed ? (final.provenance.decisions ?? composed.decisions.map((d) => `${d.verdict} -> ${d.operator} (${d.reason})`)) : [],
    runs,
    recovered: runs.filter((r) => !r.underParent && r.underFinal).length,
    stillLost: runs.filter((r) => !r.underFinal).length,
    cycle,
  };
}

export interface CorpusVerdict {
  corpus: string;
  criterion: string;
  old: LogicRun;
  neu: LogicRun;
  oldPasses: boolean;
  newPasses: boolean;
}

export async function runStrategyComposeBench(workRoot: string): Promise<CorpusVerdict[]> {
  const mixed = loadExperiences(path.join(FIXTURES, 'strategy-mixed-failures.jsonl'));
  const single = loadExperiences(path.join(FIXTURES, 'strategy-single-failure.jsonl'));
  const trap = loadExperiences(path.join(FIXTURES, 'strategy-cost-trap.jsonl'));
  const trapParent = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'strategy-cost-trap-parent.json'), 'utf8')) as StrategySpec;
  const out: CorpusVerdict[] = [];

  {
    const old = await runLogic('old', mixed, workRoot, 'mixed', null);
    const neu = await runLogic('new', mixed, workRoot, 'mixed', null);
    const pass = (r: LogicRun) => r.stillLost === 0 && r.recovered === mixed.length;
    out.push({ corpus: 'mixed', criterion: 'all 11 failed runs recovered under the installed strategy', old, neu, oldPasses: pass(old), newPasses: pass(neu) });
  }
  {
    const old = await runLogic('old', single, workRoot, 'single', null);
    const neu = await runLogic('new', single, workRoot, 'single', null);
    const same =
      stripIdentity(old.final) === stripIdentity(neu.final) &&
      JSON.stringify(old.cycle.gate?.paired && { ...old.cycle.gate.paired }) === JSON.stringify(neu.cycle.gate?.paired && { ...neu.cycle.gate.paired }) &&
      old.runs.every((r, i) => r.underFinal === neu.runs[i]!.underFinal);
    out.push({ corpus: 'single', criterion: 'control: same spec (modulo identity), same paired wins/losses/ties, same per-run outcome', old, neu, oldPasses: true, newPasses: same });
  }
  {
    const old = await runLogic('old', trap, workRoot, 'trap', trapParent);
    const neu = await runLogic('new', trap, workRoot, 'trap', trapParent);
    const pass = (r: LogicRun) =>
      r.installed !== null &&
      r.final.limits.maxToolRounds === trapParent.limits.maxToolRounds &&
      r.runs.filter((x) => x.failure === 'unverified').every((x) => x.underFinal) &&
      (r.logic === 'old' || r.decisions.some((d) => d.startsWith('dropped -> inv:raise-max-tool-rounds')));
    out.push({ corpus: 'trap', criterion: 'costly operator dropped, the rest installed (unverified recovered, ceiling unchanged)', old, neu, oldPasses: pass(old), newPasses: pass(neu) });
  }
  return out;
}

function render(verdicts: CorpusVerdict[]): string {
  const lines: string[] = [];
  for (const v of verdicts) {
    lines.push(`## ${v.corpus} — ${v.criterion}`);
    lines.push(`OLD: ${v.oldPasses ? 'PASS' : 'FAIL'} · NEW: ${v.newPasses ? 'PASS' : 'FAIL'}`);
    for (const r of [v.old, v.neu]) {
      const f = r.final;
      lines.push(
        `  [${r.logic}] gate: ${r.gate} · installed: ${r.installed ?? 'nothing'} · active: rounds ${f.limits.maxToolRounds}, cost $${f.limits.maxCostUsd}, tests:${f.verification.testsForTouchedFiles ? 'yes' : 'no'}, commit:${f.verification.commitPerStep ? 'yes' : 'no'}, ${f.directives.length} directive(s) · recovered ${r.recovered}, still lost ${r.stillLost}`,
      );
      for (const d of r.decisions) lines.push(`      ${d}`);
    }
    lines.push('  run                       failure      parent  old    new');
    for (let i = 0; i < v.old.runs.length; i++) {
      const o = v.old.runs[i]!;
      const n = v.neu.runs[i]!;
      const s = (b: boolean) => (b ? 'ok  ' : 'LOST');
      lines.push(`  ${o.id.padEnd(25)} ${o.failure.padEnd(12)} ${s(o.underParent)}    ${s(o.underFinal)}   ${s(n.underFinal)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const workRoot = opt('--work') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'bench-strategy-compose-'));
  const verdicts = await runStrategyComposeBench(workRoot);
  process.stdout.write(`${render(verdicts)}\n`);
  const jsonFile = opt('--json');
  if (jsonFile) {
    const summary = verdicts.map((v) => ({
      corpus: v.corpus,
      criterion: v.criterion,
      oldPasses: v.oldPasses,
      newPasses: v.newPasses,
      old: { gate: v.old.gate, installed: v.old.installed, recovered: v.old.recovered, stillLost: v.old.stillLost, final: v.old.final },
      new: { gate: v.neu.gate, installed: v.neu.installed, recovered: v.neu.recovered, stillLost: v.neu.stillLost, final: v.neu.final, decisions: v.neu.decisions },
    }));
    fs.writeFileSync(jsonFile, `${JSON.stringify(summary, null, 2)}\n`);
  }
  const ok = verdicts.every((v) => v.newPasses);
  process.exitCode = ok ? 0 : 1;
}
