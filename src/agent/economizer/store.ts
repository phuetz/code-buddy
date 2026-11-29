import { createHash } from 'node:crypto';
import { realpathSync, readFileSync, statSync, mkdirSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { findProjectRoot } from '../../context/project-context.js';
import { writeJsonAtomicSync } from '../../utils/atomic-write.js';
import { userStateRoot, type EconomizerConfig } from './config.js';

const evidence = z.object({ session: z.string(), prompts: z.number().int().nonnegative() });
const fact = z.object({ failed: z.string(), working: z.string(), confirmations: z.array(z.string()), retired: z.boolean(), lessonId: z.string().optional() });
const schema = z.object({
  version: z.literal(1),
  tools: z.record(z.object({ used: z.boolean(), evidence: z.array(evidence) })),
  facts: z.array(fact),
  sessions: z.array(z.string()),
  recent: z.array(z.object({ session: z.string(), commands: z.array(z.object({ command: z.string(), success: z.boolean() })) })).default([]),
  proposals: z.array(z.object({ failed: z.string(), working: z.string() })).default([]),
  lastAnalysisSession: z.string().optional(),
  metrics: z.object({ schemasRemoved: z.number(), schemaCharsRemoved: z.number(), factsInjected: z.number(), redirects: z.number(), auxiliaryCalls: z.number(), auxiliaryUsd: z.number(), mainUsd: z.number(), unpricedCalls: z.number(), judgeUsd: z.number().default(0), analysisUsd: z.number().default(0) }),
});
export type EconomizerState = z.infer<typeof schema>;
export function emptyState(): EconomizerState {
  return { version: 1, tools: {}, facts: [], sessions: [], recent: [], proposals: [], metrics: { schemasRemoved: 0, schemaCharsRemoved: 0, factsInjected: 0, redirects: 0, auxiliaryCalls: 0, auxiliaryUsd: 0, mainUsd: 0, unpricedCalls: 0, judgeUsd: 0, analysisUsd: 0 } };
}
export function repositoryStateDirectory(cwd: string): string {
  const canonical = realpathSync(cwd);
  const root = findProjectRoot(canonical, ['.git']) ?? canonical;
  const id = createHash('sha256').update(realpathSync(root)).digest('hex');
  return join(userStateRoot(), 'economizer', id);
}
export function readState(directory: string, config: EconomizerConfig): EconomizerState {
  const file = join(directory, 'state.json');
  try {
    if (statSync(file).size > config.maxStateBytes) return emptyState();
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch { return emptyState(); }
}
/** Synchronous read/modify/write under an exclusive lock; a competing process skips learning. */
export function updateState(directory: string, config: EconomizerConfig, mutate: (state: EconomizerState) => void): boolean {
  let lock: number | undefined;
  const file = join(directory, '.lock');
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    lock = openSync(file, 'wx', 0o600);
    const state = readState(directory, config);
    mutate(state);
    state.sessions = state.sessions.slice(-config.maxSessions);
    state.facts = state.facts.slice(-config.maxFacts);
    state.recent = state.recent.slice(-config.analysisEverySessions);
    state.proposals = state.proposals.slice(-config.maxFacts);
    for (const tool of Object.values(state.tools)) tool.evidence = tool.evidence.slice(-config.maxSessions);
    if (Object.keys(state.tools).length > config.maxTools || Buffer.byteLength(JSON.stringify(state)) > config.maxStateBytes) return false;
    writeJsonAtomicSync(join(directory, 'state.json'), schema.parse(state));
    return true;
  } catch { return false; }
  finally {
    if (lock !== undefined) { closeSync(lock); try { unlinkSync(file); } catch { /* best effort */ } }
  }
}
