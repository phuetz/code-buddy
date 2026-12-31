import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { AgenticCodingTaskContract } from './agentic-coding-contract.js';
import { getCodeBuddyHome } from '../../utils/codebuddy-home.js';
// Type-only import: breaks the agentic-coding-runner ↔ checkpoint-manager cycle
// (madge runs with skipTypeImports, so `import type` edges are not counted).
import type { AgenticCodingRunOptions, AgenticCodingRunReport, AgenticCodingVerificationResult } from './agentic-coding-runner.js';
import type { EditFingerprints } from './edit-fingerprints.js';
import { CodeExplorerContext, WorldModelInvariants } from '../../tools/code-explorer-tool.js';
import { readJsonAtomic, writeJsonAtomic } from '../../utils/atomic-write.js';

export interface AgenticCodingCheckpoint {
  runId: string;
  options: AgenticCodingRunOptions;
  contract: AgenticCodingTaskContract;
  step: 'initialized' | 'decomposed' | 'proposal_generated' | 'applied' | 'verified' | 'blocked';
  // Saved before any write, then kept up to `verified`: see edit-fingerprints.ts.
  proposalHashes?: EditFingerprints;
  blockedReasons?: string[];
  subtasks?: AgenticCodingTaskContract[];
  currentSubtaskIndex?: number;
  // Checkpoint of the current subtask, separate so that it never stands for the whole task.
  subtaskRunId?: string;
  reports?: AgenticCodingRunReport[];
  timestamp: string;
  verification?: AgenticCodingVerificationResult[];
  codeexplorerEvidence?: CodeExplorerContext;
  worldModelInvariants?: WorldModelInvariants | null;
}

export function getCheckpointPath(runId: string): string {
  return path.join(getCodeBuddyHome(), 'runs', runId, 'state.json');
}

export async function saveCheckpoint(checkpoint: AgenticCodingCheckpoint): Promise<void> {
  const filePath = getCheckpointPath(checkpoint.runId);
  await writeJsonAtomic(filePath, checkpoint);
}

/** True also for a damaged file: it may be repaired by hand, so a read-only run must keep it. */
export async function checkpointExists(runId: string): Promise<boolean> {
  const file = getCheckpointPath(runId);
  return existsSync(file) || existsSync(file + '.bak');
}

export async function loadCheckpoint(runId: string): Promise<AgenticCodingCheckpoint | null> {
  const filePath = getCheckpointPath(runId);
  try {
    return await readJsonAtomic<AgenticCodingCheckpoint | null>(filePath, null, { persistRecovery: false });
  } catch {
    return null;
  }
}
