/**
 * Inspirations for the LLM tool proposer: a few authored tools already KEPT for
 * other scenarios, shown in the draft prompt so the model reuses the house
 * conventions (input parsing, stdout-only output) instead of guessing them.
 *
 * Idea taken from ShinkaEvolve (Sakana AI, Apache-2.0), which shows prior archive
 * programs to the mutation model as context; no line of ShinkaEvolve is copied.
 *
 * Anti-gaming: only a tool with an archive entry (`kind: 'tool'`, i.e. it passed
 * the visible AND held-out gates of its own scenario) is eligible, and never one
 * archived for the scenario being drafted — otherwise the proposer could copy a
 * known solution of that very scenario. An `AuthoredToolSpec` carries no test
 * case, so nothing of any held-out set reaches the prompt.
 *
 * @module agent/self-improvement/tool-inspirations
 */

import type { AuthoredToolSpec } from './authored-tool-runtime.js';
import type { ArchiveEntry } from './types.js';

export interface ToolInspiration {
  name: string;
  description: string;
  language: string;
  code: string;
}

export interface ToolInspirationInputs {
  tools: AuthoredToolSpec[];
  archive: ArchiveEntry[];
}

/** Per-inspiration code cap: context grows on every cycle of the idle loop. */
export const INSPIRATION_CODE_MAX_CHARS = 1200;
/** Two inspirations whose token sets overlap this much are near-duplicates. */
const NEAR_DUPLICATE_JACCARD = 0.9;

function tokens(code: string): Set<string> {
  return new Set(code.match(/[A-Za-z_$][\w$]*|\d+|\S/g) ?? []);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function truncate(code: string): string {
  return code.length <= INSPIRATION_CODE_MAX_CHARS
    ? code
    : `${code.slice(0, INSPIRATION_CODE_MAX_CHARS)}\n… (truncated)`;
}

/**
 * Pick up to `count` kept tools for `scenarioId`: most recently archived first,
 * skipping tools archived for that scenario, unarchived tools and near-duplicates
 * of an already picked inspiration. Pure and deterministic.
 */
export function selectToolInspirations(
  inputs: ToolInspirationInputs,
  scenarioId: string,
  count: number,
): ToolInspiration[] {
  if (count <= 0) return [];
  const byName = new Map(inputs.tools.map((t) => [t.name, t]));
  const scenariosByTool = new Map<string, Set<string>>();
  const latestByTool = new Map<string, string>();
  for (const e of inputs.archive) {
    if (e.kind !== 'tool' || !e.appliedRef) continue;
    const set = scenariosByTool.get(e.appliedRef) ?? new Set<string>();
    set.add(e.targetScenarioId);
    scenariosByTool.set(e.appliedRef, set);
    const prev = latestByTool.get(e.appliedRef);
    if (!prev || e.createdAt > prev) latestByTool.set(e.appliedRef, e.createdAt);
  }

  const candidates = [...latestByTool.entries()]
    .filter(([name]) => byName.has(name) && !scenariosByTool.get(name)!.has(scenarioId))
    .sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : b[1].localeCompare(a[1])));

  const picked: Array<{ insp: ToolInspiration; toks: Set<string> }> = [];
  for (const [name] of candidates) {
    if (picked.length >= count) break;
    const spec = byName.get(name)!;
    const toks = tokens(spec.code);
    if (picked.some((p) => jaccard(p.toks, toks) >= NEAR_DUPLICATE_JACCARD)) continue;
    picked.push({
      insp: { name: spec.name, description: spec.description, language: spec.language, code: truncate(spec.code) },
      toks,
    });
  }
  return picked.map((p) => p.insp);
}

/** Prompt lines for the inspirations (empty when there are none). */
export function formatInspirationSection(inspirations: ToolInspiration[]): string[] {
  if (inspirations.length === 0) return [];
  return [
    `Tools already kept for OTHER capabilities (they passed their own validation).`,
    `Reuse their conventions for reading input and printing output; do not copy their logic:`,
    ...inspirations.flatMap((t) => [`--- ${t.name} (${t.language}): ${t.description}`, t.code]),
    `---`,
    ``,
  ];
}

/** Default source: the project's kept-tool store and evolutionary archive (read-only). */
export async function loadToolInspirationInputs(workDir?: string): Promise<ToolInspirationInputs> {
  const { AuthoredToolStore } = await import('./authored-tool-store.js');
  const { EvolutionaryArchive } = await import('./evolutionary-archive.js');
  return {
    tools: new AuthoredToolStore({ workDir }).list(),
    archive: new EvolutionaryArchive({ workDir }).list(),
  };
}
