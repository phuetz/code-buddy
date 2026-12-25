/**
 * Workspace learning store and the lessons mutator port.
 *
 * Split out of `index.ts` so digest sources can build a store without importing
 * the public barrel (that import closed digest-sources → index → experience-source).
 */

import { getLessonsTracker, lessonFormatProblem } from '../lessons-tracker.js';
import { SEED_BENCHMARK_SCENARIOS, scoreBenchmark } from './capability-benchmark.js';
import type { LessonMutatorPort } from './empirical-gate.js';
import { EvolutionaryArchive } from './evolutionary-archive.js';
import { LearningStore, type LearnableStatePort } from './learning-store.js';
import { RuleStore } from './rule-store.js';

/** Adapt the real (offline, deterministic) LessonsTracker to the mutator port. */
export function createLessonMutatorPort(workDir: string = process.cwd()): LessonMutatorPort {
  const tracker = getLessonsTracker(workDir);
  return {
    search: (query) =>
      tracker.search(query).map((l) => ({ id: l.id, content: l.content, context: l.context })),
    add: (category, content, context) => {
      const item = tracker.add(category, content, 'manual', context);
      return { id: item.id };
    },
    remove: (id) => tracker.remove(id),
  };
}

/**
 * Build a git-backed LearningStore wired to the workspace: it versions the live
 * lessons + archive + benchmark score so any applied improvement is reversible
 * (restore to the best-scoring version). Snapshot/restore go through the real
 * LessonsTracker API so in-memory state and `.codebuddy/lessons.md` stay
 * consistent.
 */
export function createWorkspaceLearningStore(options: { workDir?: string } = {}): LearningStore {
  const workDir = options.workDir ?? process.cwd();
  const tracker = getLessonsTracker(workDir);
  const ruleStore = new RuleStore({ workDir });
  const port: LearnableStatePort = {
    listLessons: () =>
      tracker.search('').map((l) => ({
        category: l.category,
        content: l.content,
        ...(l.context ? { context: l.context } : {}),
      })),
    setLessons: (lessons) => {
      // add() throws on a lesson that would corrupt lessons.md (an older snapshot may hold one):
      // refuse the whole restore BEFORE clearing, never leave the live lessons half-wiped.
      for (const l of lessons) {
        const problem = lessonFormatProblem(l.content, l.context);
        if (problem) throw new Error(`cannot restore lesson "${l.content.slice(0, 60)}": ${problem}`);
      }
      tracker.clearByCategory(); // clear all
      for (const l of lessons) tracker.add(l.category, l.content, 'manual', l.context);
    },
    archive: () => new EvolutionaryArchive({ workDir }).list(),
    score: () => scoreBenchmark(SEED_BENCHMARK_SCENARIOS, createLessonMutatorPort(workDir)),
    listRules: () => ruleStore.list(),
    setRules: (rules) => ruleStore.setAll(rules as ReturnType<RuleStore['list']>),
  };
  return new LearningStore({ workDir, port });
}
