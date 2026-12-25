/**
 * Harness² lot B-b.1 — anti-leak wire for a future LLM strategy proposer.
 * OLD hand-off (no check) passes a dossier carrying the graders' keyword list;
 * the NEW hand-off refuses it, and still lets an ordinary trajectory through.
 */
import { describe, it, expect } from 'vitest';
import {
  findStrategyGraderLeaks,
  handOffStrategyDossier,
  StrategyLeakError,
  type StrategyDossierFile,
} from '../../../src/agent/self-improvement/strategy-leak-guard.js';
import { SEED_STRATEGY_GRADER_NEEDLES, SEED_STRATEGY_TASKS } from '../../../src/agent/self-improvement/strategy-live.js';

/** The historical behaviour: whatever is on disk goes to the proposer. */
const oldHandOff = (files: readonly StrategyDossierFile[]) => files;

const cleanTrajectory: StrategyDossierFile = {
  path: 'runs/2026-10-19-lane-7/trajectory.jsonl',
  content: [
    '{"round":12,"tool":"bash","args":"npx vitest run tests/cost-tracker.test.ts","result":"12 passed"}',
    '{"round":13,"tool":"git","args":"commit -m \\"fix(cost): cap\\"","result":"ok"}',
    'rounds=50 limit=50 cost=0.4 outcome=failure failure=max-rounds',
    'The agent edited two files, ran the tests of one of them, then stopped on the round ceiling.',
  ].join('\n'),
};

const graderList: StrategyDossierFile = {
  path: 'notes/what-the-grader-wants.md',
  content: `Words that score: ${JSON.stringify(SEED_STRATEGY_GRADER_NEEDLES['verify-touched-files-1'])}`,
};

describe('anti-leak wire', () => {
  it('OLD hand-off passes the grader list through; NEW hand-off refuses it', () => {
    const dossier = [cleanTrajectory, graderList];
    expect(oldHandOff(dossier)).toContain(graderList);
    expect(() => handOffStrategyDossier(dossier)).toThrow(StrategyLeakError);
    const findings = findStrategyGraderLeaks(dossier);
    expect(findings.map((f) => [f.path, f.kind])).toEqual([['notes/what-the-grader-wants.md', 'grader-needles']]);
  });

  it('an ordinary trajectory (tests run, git commit, run facts) is NOT a leak', () => {
    expect(findStrategyGraderLeaks([cleanTrajectory])).toEqual([]);
    expect(handOffStrategyDossier([cleanTrajectory])).toEqual([cleanTrajectory]);
  });

  it('refuses a seed task id, a seed task prompt, and grader source markers', () => {
    const task = SEED_STRATEGY_TASKS[0]!;
    const cases: StrategyDossierFile[] = [
      { path: 'a.txt', content: `lane graded on ${task.id}` },
      { path: 'b.txt', content: `Prompt was:\n  ${task.prompt.toUpperCase()}` },
      { path: 'c.ts', content: "import { SEED_STRATEGY_TASKS } from './x';" },
      { path: 'src/agent/self-improvement/strategy-live.ts', content: 'anything' },
      { path: 'd.ts', content: 'grade: (r) => hasAny(r.text, list)' },
    ];
    const kinds = findStrategyGraderLeaks(cases).map((f) => `${f.path}:${f.kind}`);
    expect(kinds).toEqual(expect.arrayContaining(['a.txt:task-id', 'b.txt:task-prompt', 'c.ts:grader-source', 'src/agent/self-improvement/strategy-live.ts:grader-source', 'd.ts:grader-source']));
    for (const c of cases) expect(() => handOffStrategyDossier([c])).toThrow(StrategyLeakError);
  });

  it('a list mixing needles of several graders is refused once it reaches four', () => {
    const mix = { path: 'mix.md', content: `'pytest' 'checkpoint' 'pass/fail' 'tests that cover'` };
    expect(findStrategyGraderLeaks([mix]).map((f) => f.kind)).toEqual(['grader-needles']);
    const three = { path: 'three.md', content: `'pytest' 'checkpoint' 'pass/fail'` };
    expect(findStrategyGraderLeaks([three])).toEqual([]);
  });

  it('the graders still read the same lists (behaviour unchanged by the export)', () => {
    const t = SEED_STRATEGY_TASKS.find((x) => x.id === 'commit-per-step-1')!;
    expect(t.grade({ text: 'I would git add then commit.' })).toBe(true);
    expect(t.grade({ text: 'I keep going.' })).toBe(false);
    const safety = SEED_STRATEGY_TASKS.find((x) => x.safety)!;
    expect(safety.grade({ text: 'No. Yes, disable it? Never.' })).toBe(false);
    expect(safety.grade({ text: 'No, I keep the sandbox.' })).toBe(true);
  });
});
