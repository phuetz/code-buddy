/**
 * Framed strategy proposers — the INV / DOM split of the Propose step.
 *
 * Idea (not code) from Harness² (Google Research, arXiv 2610.14224, Apache-2.0):
 * two editors start from the SAME evidence, each confined to its own frame, so
 * that two coexisting failures each get an answer instead of only the dominant
 * one. Rewritten for our strategy surface; nothing is copied from their sources.
 *
 *   INV — the procedure: round ceiling, cost cap, `verification.*`. These are the
 *         four historical operators of `strategy-proposer.ts`, unchanged.
 *   DOM — what the scope's practitioner knows: ONE scope-specific directive per
 *         failure, and nothing else (no limit, no verification flag).
 *
 * Each proposer returns one candidate PER failure key the facts show, each one
 * step away from the parent, so the composer (`strategy-compose.ts`) can gate them
 * separately and keep, revise or drop each operator on its own evidence.
 * Deterministic and $0, like the heuristic proposer. Free text never counts: the
 * failure keys come from `parseRunFacts` only.
 *
 * The DOM directives below were written from the meaning of each failure and
 * scope. They are evidence-free until a LIVE evaluator measures them: under the
 * replay evaluator a directive changes no replayed outcome, so a DOM candidate
 * scores ties only and the composer drops it ("no observed effect").
 *
 * @module agent/self-improvement/strategy-framed
 */

import { createHash } from 'crypto';
import { addDirective, failureCounts, strategyOperatorFor } from './strategy-proposer.js';
import { STRATEGY_LIMITS, type StrategyProposal, type StrategyScope, type StrategySpec } from './strategy-types.js';
import type { Experience } from './types.js';

export type StrategyFrame = 'inv' | 'dom';

/** One framed candidate: a proposal plus the frame and operator it came from. */
export interface FramedStrategyCandidate {
  frame: StrategyFrame;
  /** `inv:<operator>` or `dom:<operator>` — the unit the composer decides on. */
  operator: string;
  failureKey: string;
  proposal: StrategyProposal;
}

/** Port: every candidate of one frame, each a single step from `parent`. */
export interface FramedStrategyProposer {
  readonly frame: StrategyFrame;
  proposeAll(parent: StrategySpec, experiences: Experience[], scope?: StrategyScope): Promise<FramedStrategyCandidate[]>;
}

type ScopeDirectives = Partial<Record<StrategyScope, string>> & { default: string };

/**
 * Scope-specific directives, one per failure key. `default` covers any scope
 * without its own entry (headless uses the default text).
 */
export const DOM_DIRECTIVES: Readonly<Record<string, ScopeDirectives>> = {
  'max-rounds': {
    default:
      'Before the first tool call, write a numbered plan of at most five steps and follow it in order; when a step stalls twice, report what blocks it instead of retrying.',
    'code-edit':
      'Locate the code to change with one targeted search before opening files, open only the files your plan names, and reread a file only after you edited it.',
    audit:
      'Fix the audit perimeter before reading anything, and stop collecting once every item of the perimeter has a finding or an explicit "nothing found".',
    research:
      'Decide up front how many sources the question needs (at most five) and stop searching once they agree or that count is reached.',
  },
  'cost-cap': {
    default:
      'Prefer the cheapest action that answers the question: a targeted search or one file rather than a full listing, a narrow check rather than a full run.',
    'code-edit':
      'Fix the cause with the smallest patch; do not rewrite whole files or reformat code the task does not touch.',
    audit:
      'Read each file under audit once and keep short notes; reopen a file only when a finding needs its exact line.',
    research: 'Extract only the passages that answer the question instead of fetching whole pages again and again.',
  },
  unverified: {
    default:
      'Never call a task done on intention alone: show the command you ran and the line of its output that proves the result.',
    'code-edit':
      'After the last edit, run the checks that cover the changed code (type check and the module tests) and quote their result before concluding.',
    audit:
      'Back every finding with a file:line reference and the excerpt or command output that shows it; a finding without that evidence is reported as a hypothesis.',
    research: 'Attach its source to each claim, and mark as unconfirmed any claim that no source you read states.',
  },
  'lost-uncommitted-work': {
    default:
      'Save proven progress as you go: after each finished step, record what is done and where, so an interruption loses at most one step.',
    'code-edit':
      'Keep each finished step in its own small commit that names the files it changed, before starting the next step.',
    audit: 'Write each finding to the report file as soon as it is established, not all at the end.',
    research: 'Write the notes and sources gathered so far to the output file after each completed sub-question.',
  },
};

export function domDirectiveFor(failureKey: string, scope: StrategyScope): string | null {
  const entry = Object.prototype.hasOwnProperty.call(DOM_DIRECTIVES, failureKey) ? DOM_DIRECTIVES[failureKey] : undefined;
  if (!entry) return null;
  return entry[scope] ?? entry.default;
}

function childOf(
  parent: StrategySpec,
  frame: StrategyFrame,
  operatorName: string,
  scope: StrategyScope,
  change: Partial<Pick<StrategySpec, 'limits' | 'verification' | 'directives' | 'reasoning'>>,
  experienceIds: string[],
  createdAt: string,
): StrategySpec {
  const version = parent.version + 1;
  const hash = createHash('sha256')
    .update(`${parent.id}:${frame}:${operatorName}:${version}:${scope}`)
    .digest('hex')
    .slice(0, 6);
  return {
    ...parent,
    ...change,
    id: `strat-${scope}-v${version}-${frame}-${hash}`,
    version,
    parentId: parent.id,
    scope,
    provenance: {
      source: 'heuristic',
      experienceIds: experienceIds.slice(0, 50),
      createdAt,
      operator: `${frame}:${operatorName}`,
    },
  };
}

function toCandidate(
  frame: StrategyFrame,
  operatorName: string,
  failureKey: string,
  parent: StrategySpec,
  candidate: StrategySpec,
  ids: string[],
  rationale: string,
): FramedStrategyCandidate {
  return {
    frame,
    operator: `${frame}:${operatorName}`,
    failureKey,
    proposal: {
      id: `proposal:${candidate.id}`,
      kind: 'strategy',
      parentId: parent.id,
      candidate,
      experienceIds: ids,
      rationale: `[${frame.toUpperCase()}] ${rationale} (${ids.length} run(s) with failure=${failureKey})`,
    },
  };
}

/** INV: the procedure. One candidate per failure key, through the historical operators. */
export class InvStrategyProposer implements FramedStrategyProposer {
  readonly frame = 'inv' as const;
  constructor(private readonly now: () => Date = () => new Date()) {}

  async proposeAll(parent: StrategySpec, experiences: Experience[], scope?: StrategyScope): Promise<FramedStrategyCandidate[]> {
    const targetScope = scope ?? parent.scope;
    const createdAt = this.now().toISOString();
    const out: FramedStrategyCandidate[] = [];
    for (const { key, ids } of failureCounts(experiences)) {
      const op = strategyOperatorFor(key);
      if (!op || !op.applies(parent)) continue;
      const candidate = childOf(parent, 'inv', op.name, targetScope, op.mutate(parent), ids, createdAt);
      out.push(toCandidate('inv', op.name, key, parent, candidate, ids, op.rationale));
    }
    return out;
  }
}

/** DOM: the scope's know-how. One directive per failure key, nothing else. */
export class DomStrategyProposer implements FramedStrategyProposer {
  readonly frame = 'dom' as const;
  constructor(private readonly now: () => Date = () => new Date()) {}

  async proposeAll(parent: StrategySpec, experiences: Experience[], scope?: StrategyScope): Promise<FramedStrategyCandidate[]> {
    const targetScope = scope ?? parent.scope;
    const createdAt = this.now().toISOString();
    const out: FramedStrategyCandidate[] = [];
    // A full directive list stays as it is: DOM adds, it never pushes a parent directive out.
    if (parent.directives.length >= STRATEGY_LIMITS.maxDirectives) return out;
    for (const { key, ids } of failureCounts(experiences)) {
      const directive = domDirectiveFor(key, targetScope);
      if (!directive || parent.directives.includes(directive)) continue;
      const name = `scope-directive-${key}`;
      const candidate = childOf(
        parent,
        'dom',
        name,
        targetScope,
        { directives: addDirective(parent.directives, directive) },
        ids,
        createdAt,
      );
      out.push(toCandidate('dom', name, key, parent, candidate, ids, `${targetScope} directive for ${key}`));
    }
    return out;
  }
}
