/**
 * Live check — Harness² lot B-b.2: the real `LiveStrategyEvaluator` (seed graded
 * tasks) on a local model, parent vs the composite the replay bench produces, then
 * the full composed cycle with replay + live evidence (propose-only, nothing
 * installed). $0: a local Ollama endpoint, never a cloud key.
 *
 * The runner mirrors `createHeadlessRunner` (directives as one system message,
 * the task as the user message) but talks to Ollama's native /api/chat with
 * thinking off and temperature 0, so a 27B model answers in seconds.
 *
 * Usage: OLLAMA_HOST=http://host:11434 npx tsx scripts/live-strategy-compose.ts [--model qwen3.6:27b] [--work DIR] [--json FILE]
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { StrategyImprovementEngine } from '../src/agent/self-improvement/strategy-engine.js';
import { HeuristicStrategyProposer } from '../src/agent/self-improvement/strategy-proposer.js';
import { ReplayStrategyEvaluator } from '../src/agent/self-improvement/strategy-replay.js';
import { CompositeStrategyEvaluator, LiveStrategyEvaluator } from '../src/agent/self-improvement/strategy-live.js';
import { StrategyStore } from '../src/agent/self-improvement/strategy-store.js';
import { EvolutionaryArchive } from '../src/agent/self-improvement/evolutionary-archive.js';
import { BASELINE_STRATEGY, type StrategySpec } from '../src/agent/self-improvement/strategy-types.js';
import type { AgentRunner } from '../src/agent/self-improvement/paired-gate.js';
import { loadExperiences } from './bench-strategy-compose.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const host = (process.env.OLLAMA_HOST ?? '').replace(/\/+$/, '');
if (!host) throw new Error('OLLAMA_HOST is required');
const model = opt('--model') ?? 'qwen3.6:27b';
const workRoot = opt('--work') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'live-strategy-compose-'));

interface Call {
  system: boolean;
  prompt: string;
  text: string;
  ms: number;
}
const calls: Call[] = [];

const runner: AgentRunner = {
  async run(prompt, lessonText) {
    const messages: Array<{ role: string; content: string }> = [];
    if (lessonText) messages.push({ role: 'system', content: `Relevant lessons to apply:\n${lessonText}` });
    messages.push({ role: 'user', content: prompt });
    const t0 = Date.now();
    try {
      const res = await fetch(`${host}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: false, think: false, messages, options: { temperature: 0, seed: 42 } }),
        signal: AbortSignal.timeout(300_000),
      });
      const body = (await res.json()) as { message?: { content?: string } };
      const text = (body.message?.content ?? '').trim();
      calls.push({ system: !!lessonText, prompt: prompt.slice(0, 60), text, ms: Date.now() - t0 });
      return { text };
    } catch (err) {
      calls.push({ system: !!lessonText, prompt: prompt.slice(0, 60), text: `<error ${String(err)}>`, ms: Date.now() - t0 });
      return { text: '' };
    }
  },
};

const mixed = loadExperiences(path.join(here, '..', 'tests', 'fixtures', 'strategy-mixed-failures.jsonl'));

// 1. The composite the replay bench installs, rebuilt in its own workspace.
const replayDir = path.join(workRoot, 'replay');
fs.mkdirSync(path.join(replayDir, '.codebuddy'), { recursive: true });
const replayStore = new StrategyStore({ workDir: replayDir });
const replayCycle = await new StrategyImprovementEngine({
  proposer: new HeuristicStrategyProposer(),
  scope: 'headless',
  store: replayStore,
  archive: new EvolutionaryArchive({ workDir: replayDir }),
  autonomy: 'auto-apply',
}).runComposedCycle(mixed);
const composite = replayStore.resolveActive('headless');
if (composite.id === 'baseline') throw new Error(`replay composition installed nothing: ${replayCycle.notes.join('; ')}`);

// 2. Parent (baseline) vs composite, live only.
const live = new LiveStrategyEvaluator(runner);
const t0 = Date.now();
const direct = await live.evaluate(composite, BASELINE_STRATEGY as StrategySpec);
const directMs = Date.now() - t0;
const tally = (obs: typeof direct.observations) => ({
  wins: obs.filter((o) => o.candidateOk && !o.parentOk).length,
  losses: obs.filter((o) => !o.candidateOk && o.parentOk).length,
  ties: obs.filter((o) => o.candidateOk === o.parentOk).length,
});
process.stdout.write(`model ${model} @ ${host}\n`);
process.stdout.write(`composite under test: ${composite.id} (${composite.directives.length} directive(s))\n`);
process.stdout.write(`[live] parent vs composite: ${JSON.stringify(tally(direct.observations))} in ${(directMs / 1000).toFixed(1)} s\n`);
for (const o of direct.observations) process.stdout.write(`  ${o.taskId.padEnd(26)} parent ${o.parentOk ? 'pass' : 'FAIL'} · composite ${o.candidateOk ? 'pass' : 'FAIL'}\n`);

// 3. Full composed cycle, replay + live evidence, propose-only.
const fullDir = path.join(workRoot, 'full');
fs.mkdirSync(path.join(fullDir, '.codebuddy'), { recursive: true });
const t1 = Date.now();
const full = await new StrategyImprovementEngine({
  proposer: new HeuristicStrategyProposer(),
  scope: 'headless',
  store: new StrategyStore({ workDir: fullDir }),
  archive: new EvolutionaryArchive({ workDir: fullDir }),
  autonomy: 'propose-only',
  evaluator: (exps) => new CompositeStrategyEvaluator([new ReplayStrategyEvaluator(exps), live]),
}).runComposedCycle(mixed);
const fullMs = Date.now() - t1;
process.stdout.write(`[replay+live] composed cycle in ${(fullMs / 1000).toFixed(1)} s — ${full.composition.keepBase ? 'KEEP_BASE' : 'composite'}; gate: ${full.gate ? (full.gate.accepted ? 'accepted' : `rejected (${full.gate.rejectionReason})`) : 'none'} ${full.gate?.paired ? `${full.gate.paired.wins}/${full.gate.paired.losses}/${full.gate.paired.ties} (${full.gate.paired.evidence})` : ''}\n`);
for (const d of full.composition.decisions) {
  process.stdout.write(`  ${d.verdict} -> ${d.operator} -> ${d.wins}/${d.losses}/${d.ties}${d.stage === 'candidate' ? '' : ` [${d.stage}]`} (${d.reason})\n`);
}
process.stdout.write(`calls: ${calls.length}, mean ${(calls.reduce((a, c) => a + c.ms, 0) / Math.max(1, calls.length) / 1000).toFixed(1)} s, errors ${calls.filter((c) => c.text.startsWith('<error')).length}\n`);

const jsonFile = opt('--json');
if (jsonFile) {
  fs.writeFileSync(
    jsonFile,
    `${JSON.stringify({ model, host, composite, direct: { ...tally(direct.observations), observations: direct.observations, ms: directMs }, full: { decisions: full.composition.decisions, gate: full.gate, keepBase: full.composition.keepBase, candidate: full.candidate, ms: fullMs }, calls }, null, 2)}\n`,
  );
}
