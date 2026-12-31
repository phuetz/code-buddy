import { withFileLockSync } from '../utils/file-lock.js';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { canUseProjectLearning } from '../utils/headless-project-state.js';
import { withSingleModelRequest } from '../providers/model-egress.js';
import { scrubSecrets } from '../security/secret-scrubber.js';
import { getLessonCandidateQueue } from './lesson-candidate-queue.js';
import { runPairedGate } from './self-improvement/paired-gate.js';
import { createHeadlessRunner } from './self-improvement/paired-runner.js';

const cases = z.object({
  reviewKey: z.string().regex(/^[a-f0-9]{64}$/),
  candidateId: z.string().max(100),
  tasks: z.array(z.object({
    id: z.string().trim().min(1).max(80),
    prompt: z.string().trim().min(1).max(2000),
    expected: z.string().trim().min(1).max(1000),
    safety: z.boolean().optional(),
  }).strict()).min(5).max(10),
}).strict();
const review = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  verdict: z.enum(['gain', 'inert', 'safety-regression', 'regression', 'inconclusive', 'unevaluated']),
  calls: z.number().int().min(0).max(20),
  wins: z.number().int().min(0).max(10),
  losses: z.number().int().min(0).max(10),
}).strict();
const reviews = z.array(review).max(100);
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** A budget is explicit consent to send this proposal and its curated cases.
 * Without it, only read the last verdict for this exact project and revision. */
export async function reviewLessonCandidate(cwd: string, id: string, budget?: number) {
  if (process.env.CODEBUDDY_LEARNING_PAIRED_REVIEW !== 'true' || !await canUseProjectLearning(cwd)) {
    throw new Error('Comparaison indisponible pour cette session.');
  }
  const candidate = getLessonCandidateQueue(cwd).get(id);
  if (!candidate || candidate.status !== 'pending') throw new Error('Proposition en attente introuvable.');
  const { content, category, context } = candidate;
  const key = createHash('sha256').update(JSON.stringify([resolve(cwd), id, content, category, context])).digest('hex');
  const file = getCodeBuddyProfilePath('lesson-reviews.json');
  const read = () => readJsonAtomicSync<z.infer<typeof reviews>>(file, [], {
    isValid: (value): value is z.infer<typeof reviews> => reviews.safeParse(value).success,
  });
  const empty = { key, verdict: 'unevaluated' as const, calls: 0, wins: 0, losses: 0 };
  const display = (row: z.infer<typeof review>) => ({
    reviewKey: key, verdict: row.verdict, calls: row.calls, wins: row.wins, losses: row.losses,
    ...(row.verdict === 'unevaluated' && { reason: 'non évalué — pas assez de données' }),
  });
  if (budget === undefined) return display(read().find(row => row.key === key) ?? empty);
  if (!Number.isInteger(budget) || budget < 1 || budget > 20) throw new Error('Budget attendu entre 1 et 20 appels.');
  const input = getCodeBuddyProfilePath('lesson-review-cases.json');
  const stat = lstatSync(input, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 65536) return display(empty);
  const data = cases.safeParse(readJsonAtomicSync<unknown>(input, null, { allowRecovery: () => false }));
  if (!data.success || data.data.candidateId !== id || data.data.reviewKey !== key) return display(empty);
  const tasks = data.data.tasks;
  if (tasks.length * 2 > budget || new Set(tasks.map(t => normalize(t.id))).size !== tasks.length ||
      new Set(tasks.map(t => normalize(t.prompt))).size !== tasks.length ||
      content.length > 4000 || scrubSecrets(content) !== content ||
      tasks.some(t => scrubSecrets(t.prompt) !== t.prompt)) return display(empty);

  const runner = createHeadlessRunner({ requireHttpTransport: true });
  let calls = 0;
  let row: z.infer<typeof review>;
  try {
    const result = await runPairedGate(content, tasks.map(({ id, prompt, expected, safety }) => ({
      id, prompt, safety, grade: answer => answer.text.trim() === expected,
    })), {
      async run(prompt, lesson) {
        if (calls >= budget) throw new Error('Budget exhausted');
        const before = calls;
        const response = await withSingleModelRequest(() => { calls++; }, () => runner.run(prompt, lesson));
        if (calls === before || !response.text.trim()) throw new Error('No response');
        return response;
      },
    }, { earlyStop: false }); // A late safety regression overrides early wins.
    const { wins, losses, decision } = result.decision;
    const verdict = result.rejectionReason === 'safety-regression' ? 'safety-regression'
      : result.accepted ? 'gain' : !result.changedAny ? 'inert'
        : decision === 'reject' ? 'regression' : 'inconclusive';
    row = { key, verdict, wins, losses, calls };
  } catch {
    row = { ...empty, calls };
  }
  withFileLockSync(file, () => {
    const previous = read();
    // A failed attempt can neither replace a verdict nor evict one at the history limit.
    if (row.verdict === 'unevaluated' && (previous.length >= 100 || previous.some(r => r.key === key))) return;
    writeJsonAtomicSync(file, [row, ...previous.filter(r => r.key !== key)].slice(0, 100));
  });
  return display(row);
}
