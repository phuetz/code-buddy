import { withGitSafety } from '../../utils/git-safety.js';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { isPathAllowedByContract, isSameDirectory, normalizeScopePath, resolveRepoPath, resolveScopedFile } from './agentic-coding-paths.js';
import {
  validateAgenticCodingTaskContract,
  type AgenticCodingTaskContract,
} from './agentic-coding-contract.js';
import type {
  AgenticCodingEditProposalProducerDispatch,
  AgenticCodingEditResult,
  AgenticCodingRunOptions,
  AgenticCodingRunStatus,
  AgenticCodingVerificationResult,
} from './agentic-coding-runner.js';
import {
  applyDeclaredEdits,
  runVerificationCommands,
} from './agentic-coding-edits.js';
import { renderCodexAutonomyDirective } from './codex-autonomy-directive.js';
import { generateEditProposal } from './edit-proposal-producer.js';
import { CodeBuddyClient } from '../../codebuddy/client.js';
import type { CodeBuddyMessage, CodeBuddyTool } from '../../codebuddy/client.js';
import type { ChatOptions, SearchOptions } from '../../codebuddy/client.js';
import {
  countWrittenEdits,
  findUnappliedEdits,
  fingerprintProposal,
  readEditTargets,
  readTargetIdentity,
  ScopedEditsError,
  type EditFingerprints,
  type Target,
} from './edit-fingerprints.js';
import { createAuxiliaryClient } from '../../providers/auxiliary-llm.js';
import { getCostTracker } from '../../utils/cost-tracker.js';
import { restrictionPath } from '../../security/path-comparison.js';
import { rootForms } from '../../security/protected-project-paths.js';
import { getCheckpointPath, saveCheckpoint, loadCheckpoint, type AgenticCodingCheckpoint } from './checkpoint-manager.js';

const execFileAsync = promisify(execFile);

// Shared with subtasks in this invocation only. A JSON checkpoint cannot carry this proof.
export const editedRepositories = Symbol('editedRepositories');

export type RollbackBaseline = Map<string, Buffer | string | null>;

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

export class ProposalRollbackError extends ScopedEditsError {
  constructor(error: unknown, failures: AgenticCodingEditResult[]) {
    super(failures);
    this.message = `${errorMessage(error)}. ${describeRollbackFailure(failures)}`;
  }
}

function describeRollbackFailure(failures: AgenticCodingEditResult[]): string {
  const files = failures.map(failure => failure.path).join(', ');
  const details = failures.map(failure => `${failure.path} (${failure.reason})`).join(', ');
  return `Files remain modified or could not be confirmed restored: ${files}. ${details}.`;
}

function rollbackFailure(file: string, reason: string): AgenticCodingEditResult {
  return { path: file, status: 'failed', occurrences: 0, reason };
}

/** Account for every path without changing files or retiring the interrupted checkpoint. */
export function preservedEditReport(contract: AgenticCodingTaskContract, detail = 'earlier writes left in place, checkpoint preserved') {
  const editResults = [...new Set(contract.edits.map(edit => edit.path))].map(file => rollbackFailure(file, detail));
  return { editResults, reason: editResults.length ? describeRollbackFailure(editResults) : '' };
}

/** A rollback refused for one file touches none: every file of the proposal must be named. */
function nothingRestored(paths: Iterable<string>, failures: AgenticCodingEditResult[]): AgenticCodingEditResult[] {
  return [...paths].map(file => failures.find(failure => normalizeScopePath(failure.path) === normalizeScopePath(file))
    ?? rollbackFailure(file, 'not restored because another file of the proposal cannot be'));
}

/**
 * Remembers, per edited path, the content the file had before edits already on
 * disk, so a rollback restores the user's work instead of HEAD. It inverts the
 * replace_text edits, kept only when replaying them reproduces the current
 * content exactly; otherwise the path stays unknown.
 */
async function rememberRollbackBaseline(
  contract: AgenticCodingTaskContract,
  baseline: RollbackBaseline,
  observed: Map<string, ObservedFile>,
): Promise<AgenticCodingEditResult[]> {
  const failures: AgenticCodingEditResult[] = [];
  const paths = new Set(contract.edits.map(edit => normalizeScopePath(edit.path)));
  for (const relPath of paths) {
    if (baseline.has(relPath)) continue;
    try {
      const snapshot = await readRollbackFile(contract, relPath);
      if (snapshot === null) {
        baseline.set(relPath, null);
        continue;
      }
      const edits = contract.edits.filter(edit => normalizeScopePath(edit.path) === relPath);
      const text = snapshot.bytes.toString('utf8');
      // Direct callers can supply a reversible proposal that is still unapplied.
      const untouched = edits.every(edit => edit.replace) && replayEdits(text, edits) !== undefined;
      const original = invertEdits(text, edits) ?? (untouched ? text : undefined);
      if (original === undefined || !Buffer.from(text).equals(snapshot.bytes)) {
        throw new Error('edits cannot be reversed exactly');
      }
      baseline.set(relPath, original);
      observed.set(relPath, { identity: await readTargetIdentity(snapshot.real), bytes: snapshot.bytes });
    } catch (error) {
      failures.push(rollbackFailure(relPath, `no restorable pre-edit snapshot: ${errorMessage(error)}`));
    }
  }
  return failures;
}

type Edits = AgenticCodingTaskContract['edits'];

/** What a file was when its baseline was worked out. */
type ObservedFile = Pick<Target, 'identity' | 'bytes'>;

function invertEdits(current: string, edits: Edits): string | undefined {
  let original = current;
  for (const edit of [...edits].reverse()) {
    if (!edit.replace || original.split(edit.replace).length - 1 !== edit.expectedOccurrences) return;
    original = original.split(edit.replace).join(edit.find);
  }
  return replayEdits(original, edits) === current ? original : undefined;
}

function replayEdits(text: string, edits: Edits): string | undefined {
  for (const edit of edits) {
    const parts = text.split(edit.find);
    if (parts.length - 1 !== edit.expectedOccurrences) return;
    text = parts.join(edit.replace);
  }
  return text;
}

async function readRollbackFile(
  contract: AgenticCodingTaskContract,
  file: string,
  expectedIdentity?: string,
): Promise<{ real: string; relative: string; bytes: Buffer } | null> {
  if (!isPathAllowedByContract(file, contract.allowedPaths)) throw new Error('path is outside allowedPaths');
  const resolved = resolveRepoPath(contract.repo, file);
  if (!resolved.path) throw new Error(resolved.reason);
  try {
    await fs.lstat(resolved.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const target = await resolveScopedFile(contract.repo, file, contract.allowedPaths);
  if (expectedIdentity !== undefined && await readTargetIdentity(target.real) !== expectedIdentity) {
    throw new Error('file now refers to a different target');
  }
  return { ...target, bytes: await fs.readFile(target.real) };
}

async function rollbackFiles(
  contract: AgenticCodingTaskContract,
  baseline: RollbackBaseline,
  relativePaths: Iterable<string>,
  expectedTargets?: ReadonlyMap<string, { identity: string }>,
): Promise<AgenticCodingEditResult[]> {
  const failures: AgenticCodingEditResult[] = [];
  for (const file of relativePaths) {
    try {
      const original = baseline.get(file);
      if (original === undefined) throw new Error('no restorable pre-edit snapshot');
      const identity = expectedTargets?.get(file)?.identity;
      const current = await readRollbackFile(contract, file, identity);
      if (original === null) {
        if (current === null) continue;
        const resolved = resolveRepoPath(contract.repo, file);
        if (current.relative !== normalizeScopePath(file) || !resolved.path) throw new Error('file now refers to a different target');
        await fs.rm(resolved.path, { force: true });
        if (await readRollbackFile(contract, file) !== null) throw new Error('file still exists after restoration');
      } else {
        const bytes = typeof original === 'string' ? Buffer.from(original) : original;
        if (!current) throw new Error('file is missing');
        if (current.bytes.equals(bytes)) continue;
        await fs.writeFile(current.real, bytes);
        if (!(await readRollbackFile(contract, file, identity))?.bytes.equals(bytes)) {
          throw new Error('restored bytes do not match the snapshot');
        }
      }
    } catch (error) {
      failures.push(rollbackFailure(file, errorMessage(error)));
    }
  }
  return failures;
}

/**
 * The only writer of proposals. Every target is checked before the first write,
 * and a new proposal saves its fingerprints first, so that no write of this run
 * can be on disk without a checkpoint able to recognize it.
 */
async function applyProposal(
  contract: AgenticCodingTaskContract,
  options: AgenticCodingRunOptions,
  baseline: RollbackBaseline,
  resumed?: AgenticCodingCheckpoint,
): Promise<EditFingerprints> {
  if (new Set(contract.edits.map(edit => normalizeScopePath(edit.path))).size > contract.maxFilesChanged) {
    throw new Error(`Proposal exceeds maxFilesChanged (${contract.maxFilesChanged}).`);
  }
  const targets = await readEditTargets(contract);
  const before: RollbackBaseline = new Map([...targets].map(([file, { bytes }]) => [file, bytes]));
  const written = resumed ? countWrittenEdits(contract, targets, resumed.proposalHashes) : 0;
  const proposalHashes = resumed?.proposalHashes ?? fingerprintProposal(contract, targets);
  const save = async (step: 'proposal_generated' | 'applied'): Promise<void> => {
    const runId = options.runId ?? resumed?.runId;
    if (!runId) return;
    await saveCheckpoint({ runId, options, contract, step, proposalHashes, timestamp: new Date().toISOString() });
  };
  if (!resumed) await save('proposal_generated');

  const attemptedWrites = new Set<string>();
  try {
    const results = await applyDeclaredEdits({ ...contract, edits: contract.edits.slice(written) }, attemptedWrites);
    const failures = results.filter(result => result.status !== 'applied');
    if (failures.length > 0) throw new ScopedEditsError(failures);
    await save('applied');
    if (attemptedWrites.size) options[editedRepositories]?.add(contract.repo);
  } catch (error) {
    // The run ends here: files written before an interruption must come back too.
    const earlier = contract.edits.slice(0, written);
    const originals: RollbackBaseline = new Map(before);
    const unproven = new Set<string>();
    // By target: two names of one file must come back to the same content.
    for (const [file, target] of targets) {
      const edits = earlier.filter(edit => targets.get(edit.path) === target);
      if (!edits.length) continue;
      const original = invertEdits(target.bytes.toString('utf8'), edits);
      if (original !== undefined && isOriginal(original, proposalHashes, target)) originals.set(file, original);
      else unproven.add(file);
    }
    const touched = new Set([...earlier.map(edit => edit.path), ...attemptedWrites]);
    const failures = await rollbackFiles(contract, originals, touched, targets);
    for (const file of unproven) {
      if (!failures.some(failure => failure.path === file)) {
        failures.push(rollbackFailure(file, 'the edit written before the interruption cannot be reversed exactly'));
      }
    }
    if (failures.length) throw new ProposalRollbackError(error, failures);
    throw error;
  }

  // A file already written before the interruption is not in its original state:
  // rememberRollbackBaseline works it out instead.
  const alreadyWritten = new Set(contract.edits.slice(0, written).map(edit => targets.get(edit.path)));
  for (const [file, original] of before) {
    if (!baseline.has(file) && !alreadyWritten.has(targets.get(file))) baseline.set(file, original);
  }
  return proposalHashes;
}

function isOriginal(content: Buffer | string, fingerprints: EditFingerprints, target: Target): boolean {
  return createHash('sha256').update(content).digest('hex') === fingerprints[target.key]?.[0];
}

/** Applies a proposal that no checkpoint describes yet. */
export async function applyNewProposal(
  contract: AgenticCodingTaskContract,
  options: AgenticCodingRunOptions,
  baseline: RollbackBaseline = new Map(),
): Promise<EditFingerprints> {
  return applyProposal(contract, options, baseline);
}

/** True when the checkpoint announces edits that may not all be written yet. */
export function hasPendingProposal(checkpoint: AgenticCodingCheckpoint | null): boolean {
  return checkpoint?.step === 'proposal_generated'
    || (checkpoint?.step === 'initialized' && checkpoint.contract.edits.length > 0);
}

export async function resumeProposal(
  checkpoint: AgenticCodingCheckpoint,
  options: AgenticCodingRunOptions,
  baseline: RollbackBaseline = new Map(),
): Promise<EditFingerprints> {
  return applyProposal(checkpoint.contract, options, baseline, checkpoint);
}

/** Restore only if the proposal and its exact original bytes are proven. */
export async function restoreAppliedProposal(
  contract: AgenticCodingTaskContract,
  fingerprints: EditFingerprints,
  baseline: RollbackBaseline,
): Promise<AgenticCodingEditResult[]> {
  const paths = [...new Set(contract.edits.map(edit => edit.path))];
  try {
    const targets = await readEditTargets(contract);
    const problem = await findUnappliedEdits(contract, fingerprints, targets);
    if (problem) return paths.map(file => rollbackFailure(file, problem));
    const originals: RollbackBaseline = new Map();
    const refused: AgenticCodingEditResult[] = [];
    for (const target of new Set(targets.values())) {
      const edits = contract.edits.filter(edit => targets.get(edit.path) === target);
      const file = edits[0]!.path;
      const original = baseline.get(file) ?? invertEdits(target.bytes.toString('utf8'), edits);
      if (original !== undefined && isOriginal(original, fingerprints, target)) {
        originals.set(file, original);
        continue;
      }
      const reason = original === undefined ? 'edits cannot be reversed exactly' : 'pre-edit bytes do not match the saved fingerprint';
      refused.push(...paths.filter(name => targets.get(name) === target).map(name => rollbackFailure(name, reason)));
    }
    if (refused.length) return nothingRestored(paths, refused);
    const failures = await rollbackFiles(contract, originals, originals.keys(), targets);
    if (failures.length) return failures;
    if (countWrittenEdits(contract, await readEditTargets(contract), fingerprints) !== 0) {
      return paths.map(file => rollbackFailure(file, 'files do not match the proposal baseline after rollback'));
    }
  } catch (error) {
    return error instanceof ScopedEditsError ? nothingRestored(paths, error.results)
      : paths.map(file => rollbackFailure(file, errorMessage(error)));
  }
  return [];
}

interface LoopResult {
  status: AgenticCodingRunStatus;
  verification: AgenticCodingVerificationResult[];
  iterations: number;
  contract: AgenticCodingTaskContract;
  reason?: string;
  editResults?: AgenticCodingEditResult[];
}

export async function runVerificationAndSelfCorrectionLoop(
  contract: AgenticCodingTaskContract,
  options: AgenticCodingRunOptions,
  dispatch: AgenticCodingEditProposalProducerDispatch,
  customClient?: CodeBuddyClient,
  maxIterations = 4,
  /** Proof and prior contents of the contract's edits, when the caller just applied them. */
  applied?: { proposalHashes: EditFingerprints; baseline: RollbackBaseline },
): Promise<LoopResult> {
  let currentContract = { ...contract };
  // Where an interruption during a correction must bring the run back to.
  let start: { contract: AgenticCodingTaskContract; proposalHashes?: EditFingerprints } = { contract, proposalHashes: applied?.proposalHashes };
  const refused = (reason: string, verification: AgenticCodingVerificationResult[] = []): LoopResult =>
    ({ status: 'blocked', verification, iterations: 0, contract, reason });
  const checkpointToResume = options.resume ? await loadCheckpoint(options.resume) : null;
  const checkResume = async (): Promise<string | undefined> => {
    if (!checkpointToResume) return options.resume ? 'The requested checkpoint is missing or unreadable.' : undefined;
    const saved = validateAgenticCodingTaskContract(checkpointToResume.contract);
    if (!saved.success) return `The checkpoint contains an invalid contract: ${saved.errors.join('; ')}`;
    checkpointToResume.contract = saved.contract;
    if (checkpointToResume.runId !== options.resume
      || !['initialized', 'proposal_generated', 'applied'].includes(checkpointToResume.step)) {
      return 'The requested checkpoint cannot be resumed by the verification loop.';
    }
    // The runner raises the risk of self-improvement even for older low-risk checkpoints.
    // Keep that stricter classification throughout verification and subsequent corrections.
    if (contract.riskLevel === 'high' && saved.contract.riskLevel !== 'high'
      && await isSameDirectory(contract.repo, process.cwd())) {
      saved.contract.riskLevel = 'high';
    }
    if (!isDeepStrictEqual(saved.contract, contract)) {
      return 'The requested contract differs from the checkpoint. Resume the saved proposal with --apply-edits.';
    }
    // The in-memory fingerprint dictionary has a null prototype, lost in JSON.
    if (applied && (checkpointToResume.step !== 'applied'
      || !isDeepStrictEqual(checkpointToResume.proposalHashes, { ...applied.proposalHashes }))) {
      return 'The checkpoint does not match the freshly applied proposal.';
    }
    return undefined;
  };
  const resumeError = await checkResume();
  // Later contracts come from a model or a checkpoint: their own checks grant nothing.
  const written = options.operatorVerification ?? contract.verification;
  const reportUnrestored = (reason: string, detail?: string): LoopResult => {
    const preserved = preservedEditReport(contract, detail);
    return { ...refused([reason, preserved.reason].filter(Boolean).join(' ')), editResults: preserved.editResults };
  };
  // The loop writes only when this call says so, whatever the checkpoint allowed.
  if (options.applyEdits !== true) {
    if (applied) return reportUnrestored(resumeError ?? 'Read-only verification cannot accept fresh writes.',
      'read-only verification cannot restore earlier writes');
    if (resumeError) return refused(resumeError);
    // Read-only: refuse to certify a proposal that is not on disk, but leave its
    // checkpoint alone so that it can still be resumed with --apply-edits.
    const findProblem = async () => checkpointToResume
      && await findUnappliedEdits(checkpointToResume.contract, checkpointToResume.proposalHashes);
    if (contract.edits.length && !checkpointToResume) {
      return refused('This run has no checkpoint proving that the proposed edits were applied. '
        + 'To verify edits from an earlier run, use --resume <runId> --run-verification. '
        + 'For a new run, use --apply-edits.');
    }
    const unapplied = await findProblem();
    if (unapplied) return refused(`${unapplied}; the edits of this run are not applied, resume it with --apply-edits`);
    const verification = await runVerificationCommands(contract, options.verificationTimeoutMs ?? 120000, written);
    const undone = await findProblem();
    if (undone) return refused(`${undone}; the files changed during the verification`, verification);
    const blocked = verification.some(result => result.status === 'blocked');
    return {
      status: blocked ? 'blocked' : verification.some(result => result.status !== 'passed') ? 'verification_failed' : 'verified',
      verification,
      iterations: 0,
      contract,
      ...(blocked ? { reason: 'Verification command blocked by safety policy check.' } : {}),
    };
  }

  const rollbackBaseline: RollbackBaseline = new Map(applied?.baseline);
  // Fingerprints of currentContract.edits once they are on disk.
  let proposalHashes = applied?.proposalHashes;
  let currentVerification: AgenticCodingVerificationResult[] = [];
  const saveBlockedCheckpoint = async (reason: string, verification = currentVerification): Promise<void> => {
    // A rejected checkpoint cannot supply its own destination.
    const runId = options.runId ?? (resumeError ? undefined : checkpointToResume?.runId);
    if (!runId) return;
    if (resumeError && options.resume) {
      const rejected = rootForms(getCheckpointPath(options.resume));
      if (rootForms(getCheckpointPath(runId)).some(file => rejected.some(saved => restrictionPath(file).same(saved)))) return;
    }
    await saveCheckpoint({
      runId,
      options,
      contract: currentContract,
      step: 'blocked',
      proposalHashes,
      blockedReasons: [reason],
      timestamp: new Date().toISOString(),
      verification,
    });
  };
  let restored = false;
  let baselineFailures: AgenticCodingEditResult[] = [];
  const observedFiles = new Map<string, ObservedFile>();
  const editedPaths = () => [...new Set(currentContract.edits.map(edit => edit.path))];
  const restoreCurrent = async (): Promise<AgenticCodingEditResult[]> => {
    if (restored) return [];
    if (!proposalHashes) {
      const refused = [...baselineFailures];
      for (const [file, observed] of observedFiles) {
        const current = await readRollbackFile(currentContract, file, observed.identity).catch(errorMessage);
        if (typeof current === 'string') refused.push(rollbackFailure(file, current));
        else if (!current?.bytes.equals(observed.bytes)) refused.push(rollbackFailure(file, 'its content changed since the edits'));
      }
      if (refused.length) return nothingRestored(editedPaths(), refused);
      const failures = await rollbackFiles(currentContract, rollbackBaseline, editedPaths().map(normalizeScopePath), observedFiles);
      if (failures.length) return failures;
    } else {
      const failures = await restoreAppliedProposal(currentContract, proposalHashes, rollbackBaseline);
      if (failures.length) return failures;
    }
    restored = true;
    rollbackBaseline.clear();
    return [];
  };
  const blockAfterRollback = async (
    reason: string,
    iterations: number,
    failures: AgenticCodingEditResult[],
    failureAlreadyReported = false,
  ): Promise<LoopResult> => {
    if (failures.length && !failureAlreadyReported) reason += ` ${describeRollbackFailure(failures)}`;
    try {
      await saveBlockedCheckpoint(reason);
    } catch (error) {
      reason += ` Failed to save blocked checkpoint: ${errorMessage(error)}`;
    }
    return {
      status: 'blocked', verification: currentVerification, iterations, contract: currentContract, reason,
      editResults: failures,
    };
  };
  // The only way out with success: the checks passed on files that hold the edits.
  const conclude = async (iterations: number): Promise<LoopResult> => {
    const unapplied = proposalHashes && await findUnappliedEdits(currentContract, proposalHashes);
    const result = { verification: currentVerification, iterations, contract: currentContract };
    if (unapplied) {
      return blockAfterRollback(`${unapplied}; the files changed during the verification`, iterations, await restoreCurrent());
    }
    const runId = options.runId ?? checkpointToResume?.runId;
    if (runId) {
      await saveCheckpoint({
        runId,
        options,
        contract: currentContract,
        step: 'verified',
        proposalHashes,
        timestamp: new Date().toISOString(),
        verification: currentVerification,
      });
    }
    return { ...result, status: 'verified' };
  };

  let iterations = 0;
  const refuseBeforeChecks = async (reason: string): Promise<LoopResult> => {
    // Earlier writes belong to the interrupted run. Preserve its proof for a later resume.
    if (!applied && (checkpointToResume?.step === 'applied' || checkpointToResume?.step === 'proposal_generated')) {
      return reportUnrestored(reason);
    }
    return blockAfterRollback(reason, 0, applied ? await restoreCurrent() : []);
  };
  const run = async (): Promise<LoopResult> => {
    if (resumeError) {
      // Only this call's writes are ours to undo. Never derive their proof from a refused checkpoint.
      return applied ? blockAfterRollback(resumeError, 0, await restoreCurrent()) : refused(resumeError);
    }
    const requestedMaxIterations = options.maxIterations ?? maxIterations;
    if (!Number.isInteger(requestedMaxIterations) || requestedMaxIterations < 1) {
      const reason = `maxIterations must be a positive integer; received ${String(requestedMaxIterations)}.`;
      return refuseBeforeChecks(reason);
    }
    const effectiveMaxIterations = requestedMaxIterations;
    const costLimit = options.maxCostUsd ?? 5.0;
    if (!Number.isFinite(costLimit) || costLimit < 0) {
      const reason = `maxCostUsd must be a finite non-negative number; received ${String(costLimit)}.`;
      return refuseBeforeChecks(reason);
    }
    if (costLimit < 0.01) {
      const reason = `Cost budget of $${costLimit.toFixed(5)} is too low to run the agent.`;
      return refuseBeforeChecks(reason);
    }

    if (checkpointToResume && (hasPendingProposal(checkpointToResume) || checkpointToResume.step === 'applied')) {
      currentContract = checkpointToResume.contract;
      if (checkpointToResume.step === 'applied') {
        proposalHashes = checkpointToResume.proposalHashes;
        const reason = await findUnappliedEdits(currentContract, proposalHashes);
        if (reason) return refuseBeforeChecks(reason);
      } else {
        try {
          proposalHashes = await resumeProposal(checkpointToResume, options, rollbackBaseline);
        } catch (error) {
          return blockAfterRollback(errorMessage(error), 0, error instanceof ProposalRollbackError ? error.results : [], true);
        }
      }
      start = { contract: currentContract, proposalHashes };
    }
    if (!proposalHashes) baselineFailures = await rememberRollbackBaseline(currentContract, rollbackBaseline, observedFiles);

    currentVerification = await runVerificationCommands(
      currentContract,
      options.verificationTimeoutMs ?? 120000,
      written
    );

    // If any verification command was blocked by safety checks, rollback files and return status 'blocked'
    const hasBlocked = currentVerification.some((result) => result.status === 'blocked');
    if (hasBlocked) {
      return blockAfterRollback('Verification command blocked by safety policy check.', 0, await restoreCurrent());
    }

    if (currentVerification.every(result => result.status === 'passed')) return await conclude(0);

    const baseClient = customClient ?? createAuxiliaryClient('verification');
    if (!baseClient) throw new Error('No LLM provider configuration found in environment.');
    let cumulativeCostUsd = 0;
    const tracker = getCostTracker();
    // Track cumulative model cost across proposals.
    const clientProxy = new Proxy(baseClient, {
      get(target, prop, receiver) {
        if (prop === 'chat') {
          return async function (
            messages: CodeBuddyMessage[],
            tools?: CodeBuddyTool[],
            chatOpts?: string | ChatOptions,
            searchOpts?: SearchOptions
          ) {
            if (cumulativeCostUsd >= costLimit) {
              throw new Error(`Cost budget of $${costLimit.toFixed(2)} exceeded. Blocking further LLM calls.`);
            }
            const response = await target.chat(messages, tools, chatOpts, searchOpts);
            const model = target.getCurrentModel();
            const choice = response.choices?.[0];
            const inputTokens = response.usage?.prompt_tokens ?? Math.ceil(JSON.stringify(messages).length / 4);
            const outputTokens = response.usage?.completion_tokens ?? Math.ceil((choice?.message?.content ?? '').length / 4);

            const usage = tracker.recordUsage(inputTokens, outputTokens, model);
            cumulativeCostUsd += usage.cost;

            if (cumulativeCostUsd >= costLimit) {
              throw new Error(`Cost budget of $${costLimit.toFixed(2)} exceeded. Blocking further LLM calls.`);
            }
            return response;
          };
        }
        return Reflect.get(target, prop, receiver);
      }
    });

    // Keep a copy of the messages history for self-correction turns
    const messagesHistory: AgenticCodingEditProposalProducerDispatch['messages'] = [...dispatch.messages];

    let lastProposalFailedValidation = false;
    let lastValidationError = '';

    if (currentContract.edits.length === 0) {
      let initialProposalEdits: Edits = [];
      try {
        const initialProposal = await generateEditProposal(dispatch, clientProxy, currentContract.allowedPaths);
        initialProposalEdits = initialProposal.edits;
        const proposedContract = { ...currentContract, edits: initialProposalEdits };

        proposalHashes = await applyNewProposal(proposedContract, options, rollbackBaseline);
        currentContract = proposedContract;
        restored = false;

        // Re-run verification after applying the newly generated edits
        currentVerification = await runVerificationCommands(
          currentContract,
          options.verificationTimeoutMs ?? 120000,
          written
        );

        // Check safety checks block
        const hasBlockedAfterInitial = currentVerification.some((result) => result.status === 'blocked');
        if (hasBlockedAfterInitial) {
          return blockAfterRollback(
            'Verification command blocked by safety policy check after applying initial edits.', 0, await restoreCurrent(),
          );
        }
      } catch (err) {
        if (err instanceof ProposalRollbackError) {
          proposalHashes = undefined;
          currentContract = { ...currentContract, edits: initialProposalEdits };
          return blockAfterRollback(err.message, 0, err.results, true);
        }
        const rollbackFailures = await restoreCurrent();
        if (cumulativeCostUsd >= costLimit) {
          const reason = `Cost budget of $${costLimit.toFixed(2)} exceeded during initial edit proposal generation.`;
          return blockAfterRollback(reason, 0, rollbackFailures);
        }

        lastValidationError = err instanceof Error ? err.message : String(err);
        if (rollbackFailures.length) {
          return blockAfterRollback(`Initial edit proposal failed: ${lastValidationError}`, 0, rollbackFailures);
        }
        // Instead of failing immediately, record validation error and let it self-correct in the loop
        lastProposalFailedValidation = true;
      }
      // Outside the try: a checkpoint that cannot be saved is not a bad proposal.
      if (!lastProposalFailedValidation && currentVerification.every(result => result.status === 'passed')) return await conclude(0);
    }

    for (let iter = 0; iter < effectiveMaxIterations; iter++) {
      iterations = iter + 1;
      if (lastProposalFailedValidation) {
        messagesHistory.push({
          role: 'user',
          content: `Your previous proposal failed validation or could not be applied: ${lastValidationError}. Please generate a new proposal that is valid JSON and contains at least one edit.`,
        });
        lastProposalFailedValidation = false;
      } else {
        // 1. Get current git diff before rolling back
        let diff = '';
        try {
          const diffResult = await execFileAsync('git', withGitSafety(['diff'], currentContract.repo), {
            cwd: currentContract.repo,
            windowsHide: true,
          });
          diff = diffResult.stdout;
        } catch {
          // Fallback if git diff fails
        }

        // 2. Format the failures and diff for the LLM
        const failedDetails = currentVerification
          .filter((v) => v.status !== 'passed')
          .map((v) => {
            return `Command: ${v.command}\nExit Code: ${v.exitCode}\nStdout:\n${v.stdout}\nStderr:\n${v.stderr}\nReason: ${v.reason ?? ''}`;
          })
          .join('\n\n');

        const promptContent = `Verification failed. Here are the details of the failures:

  ${failedDetails}

  Here is the git diff of the changes made:
  \`\`\`diff
  ${diff}
  \`\`\`

  Please analyze the failure and generate a new, corrected edit proposal to resolve the errors. Make sure the proposed changes fix the failing tests/checks and do not introduce new issues.`;
        const correctionDirective = renderCodexAutonomyDirective(currentContract, { mode: 'self-correction' });

        // 3. Construct message turns: previous assistant proposal + user feedback
        const previousProposal = {
          summary: `Attempt ${iter + 1} edits`,
          edits: currentContract.edits,
        };
        const assistantContent = JSON.stringify(previousProposal, null, 2);

        messagesHistory.push({
          role: 'assistant',
          content: `\`\`\`json\n${assistantContent}\n\`\`\``,
        });

        messagesHistory.push({
          role: 'user',
          content: `${promptContent}\n\n${correctionDirective}`,
        });
      }

      // 4. Restore the whole proposal exactly once, before requesting a correction.
      const rollbackFailures = await restoreCurrent();
      if (rollbackFailures.length) {
        const reason = 'Cannot prove a complete rollback of the current proposal. Check the files before retrying.';
        return blockAfterRollback(reason, iter, rollbackFailures);
      }
      // The files are back to their starting state: the checkpoint must say so too,
      // even when the last proposal could not be applied.
      const runId = options.runId ?? checkpointToResume?.runId;
      if (runId && (!start.contract.edits.length || start.proposalHashes)) {
        await saveCheckpoint({ runId, options, ...start, step: 'initialized', timestamp: new Date().toISOString() });
        proposalHashes = undefined;
      }

      // 5. Generate a new proposal using the producer
      const nextDispatch: AgenticCodingEditProposalProducerDispatch = {
        ...dispatch,
        messages: messagesHistory,
      };

      let newProposal;
      try {
        newProposal = await generateEditProposal(nextDispatch, clientProxy, currentContract.allowedPaths);
      } catch (err) {
        // The active proposal was restored before calling the provider.
        if (cumulativeCostUsd >= costLimit) {
          const reason = `Cost budget of $${costLimit.toFixed(2)} exceeded during self-correction iteration ${iter + 1}.`;
          return blockAfterRollback(reason, iter + 1, rollbackFailures);
        }

        // Record validation error and proceed to the next iteration
        lastProposalFailedValidation = true;
        lastValidationError = err instanceof Error ? err.message : String(err);
        continue;
      }

      // 6. Apply the new proposal
      const proposedContract = {
        ...currentContract,
        edits: newProposal.edits,
      };

      try {
        proposalHashes = await applyNewProposal(proposedContract, options, rollbackBaseline);
        currentContract = proposedContract;
        restored = false;
      } catch (err) {
        if (err instanceof ProposalRollbackError) {
          proposalHashes = undefined;
          currentContract = proposedContract;
          return blockAfterRollback(err.message, iterations, err.results, true);
        }
        lastProposalFailedValidation = true;
        lastValidationError = err instanceof Error ? err.message : String(err);
        continue;
      }

      // 7. Re-run verification commands
      currentVerification = await runVerificationCommands(
        currentContract,
        options.verificationTimeoutMs ?? 120000,
        written
      );

      // If safety checks blocked any verification command, rollback and block
      const hasBlockedInLoop = currentVerification.some((result) => result.status === 'blocked');
      if (hasBlockedInLoop) {
        return blockAfterRollback(
          'Verification command blocked by safety policy check during self-correction loop.', iter + 1, await restoreCurrent(),
        );
      }

      if (currentVerification.every(result => result.status === 'passed')) return await conclude(iter + 1);
    }

    let finalReason = `Maximum iterations (${effectiveMaxIterations}) reached without passing verification.`;
    if (lastProposalFailedValidation) {
      finalReason += ` Last proposal validation error: ${lastValidationError}`;
    }
    return blockAfterRollback(finalReason, effectiveMaxIterations, await restoreCurrent());
  };
  try {
    return await run();
  } catch (error) {
    return blockAfterRollback(`Verification execution failed: ${errorMessage(error)}`, iterations, await restoreCurrent());
  }
}
