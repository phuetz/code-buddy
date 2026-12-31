/**
 * Fingerprints of a proposal: the only proof a resumed run accepts about the
 * files it finds. Edits are written in order, so an interruption can only leave
 * the first N edits done and all the others still to do. The files are therefore
 * judged together: any other mix, even of individually known contents, is refused.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { AgenticCodingTaskContract } from './agentic-coding-contract.js';
import type { AgenticCodingEditResult } from './agentic-coding-runner.js';
import { isPathAllowedByContract, normalizeScopePath, resolveScopedFile } from './agentic-coding-paths.js';

type Edit = AgenticCodingTaskContract['edits'][number];

/** Per file, SHA-256 of its bytes before the proposal and after each of its edits. */
export type EditFingerprints = Record<string, string[]>;

export class ScopedEditsError extends Error {
  constructor(readonly results: AgenticCodingEditResult[]) {
    super(`Scoped edits failed: ${results.map(({ path: file, reason, status }) => `${file} (${reason ?? status})`).join(', ')}`);
  }
}

function refuse(file: string, reason: string, occurrences = 0): ScopedEditsError {
  return new ScopedEditsError([{ path: file, occurrences, reason, status: 'blocked' }]);
}

function digest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function replaceDeclared(text: string, edit: Edit): string {
  const parts = text.split(edit.find);
  const occurrences = parts.length - 1;
  if (!edit.find || occurrences !== edit.expectedOccurrences) {
    throw refuse(edit.path, `expected ${edit.expectedOccurrences} occurrence(s), found ${occurrences}`, occurrences);
  }
  return parts.join(edit.replace);
}

export interface Target {
  /** One key per real file, whatever names the edits give it. */
  key: string;
  identity: string;
  bytes: Buffer;
}

export async function readTargetIdentity(real: string): Promise<string> {
  const { dev, ino } = await fs.stat(real, { bigint: true });
  // Some network file systems report no inode: their real path must do.
  return ino ? `${dev}:${ino}` : real;
}

export type EditTargets = Map<string, Target>;

/** Reads every edited file once, or refuses all of them. The map is keyed by `edit.path`. */
export async function readEditTargets(contract: AgenticCodingTaskContract): Promise<EditTargets> {
  const targets: EditTargets = new Map();
  const byIdentity = new Map<string, Target>();
  const failures: AgenticCodingEditResult[] = [];
  for (const file of new Set(contract.edits.map(edit => edit.path))) {
    if (!isPathAllowedByContract(file, contract.allowedPaths)) {
      failures.push(...refuse(file, `edit path is outside allowedPaths: ${file}`).results);
      continue;
    }
    try {
      const { real, relative } = await resolveScopedFile(contract.repo, file, contract.allowedPaths);
      const logical = normalizeScopePath(file);
      const identity = await readTargetIdentity(real);
      const target = byIdentity.get(real) ?? byIdentity.get(identity) ?? {
        // Bind a link to its destination even when the new file has identical bytes.
        key: logical === relative ? logical : `${logical}\0${relative}`,
        identity,
        bytes: await fs.readFile(real),
      };
      byIdentity.set(real, target).set(identity, target);
      targets.set(file, target);
    } catch (error) {
      failures.push({
        path: file,
        occurrences: 0,
        reason: `missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
        status: 'failed',
      });
    }
  }
  if (failures.length) throw new ScopedEditsError(failures);
  return targets;
}

/** Computes every state the proposal goes through, without writing anything. */
export function fingerprintProposal(contract: AgenticCodingTaskContract, targets: EditTargets): EditFingerprints {
  const texts = new Map<string, string>();
  const fingerprints: EditFingerprints = Object.create(null);
  const failures: AgenticCodingEditResult[] = [];
  for (const edit of contract.edits) {
    const { key, bytes } = targets.get(edit.path)!;
    const states = fingerprints[key] ??= [digest(bytes)];
    try {
      const next = replaceDeclared(texts.get(key) ?? bytes.toString('utf8'), edit);
      texts.set(key, next);
      states.push(digest(next));
    } catch (error) {
      if (!(error instanceof ScopedEditsError)) throw error;
      failures.push(...error.results);
    }
  }
  if (failures.length) throw new ScopedEditsError(failures);
  return fingerprints;
}

function validHistory(states: string[] | undefined, total: number): states is string[] {
  return Array.isArray(states) && states.length === total + 1
    && states.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash));
}

/**
 * Number of leading edits already written, proven by the files as a whole.
 * Throws when no interruption, or more than one, explains what is on disk.
 */
export function countWrittenEdits(
  contract: AgenticCodingTaskContract,
  targets: EditTargets,
  fingerprints: EditFingerprints | undefined,
): number {
  const { edits } = contract;
  const position = new Map<string, number>();
  const current = new Map<string, string>();
  for (const [file, { key, bytes }] of targets) {
    if (current.has(key)) continue;
    const states = fingerprints?.[key];
    const total = edits.filter(edit => targets.get(edit.path)?.key === key).length;
    if (!validHistory(states, total)) {
      throw refuse(file, 'ambiguous proposal: cannot tell whether its edits were already written without valid fingerprints; nothing was written; check this file, then start a new run');
    }
    const hash = digest(bytes);
    if (!states.includes(hash)) {
      throw refuse(file, 'unexpected or ambiguous file content on resume: it matches no saved state; nothing was written');
    }
    current.set(key, hash);
    position.set(key, 0);
  }

  const candidates: number[] = [];
  for (let written = 0; written <= edits.length; written++) {
    if (written > 0) {
      const { key } = targets.get(edits[written - 1]!.path)!;
      position.set(key, position.get(key)! + 1);
    }
    if ([...current].every(([key, hash]) => fingerprints![key]![position.get(key)!] === hash)) candidates.push(written);
  }
  if (candidates.length !== 1) {
    throw refuse([...targets.keys()].join(', '), candidates.length
      ? 'unexpected or ambiguous file content on resume: several saved states match; nothing was written'
      : 'unexpected or ambiguous file content on resume: the written edits are not the first ones of the proposal; nothing was written');
  }
  const written = candidates[0]!;

  // Replay what remains: the saved edits must lead to the saved states.
  const texts = new Map<string, string>();
  const reached = new Map<string, number>();
  for (const [index, edit] of edits.entries()) {
    const { key, bytes } = targets.get(edit.path)!;
    const state = (reached.get(key) ?? 0) + 1;
    reached.set(key, state);
    if (index < written) continue;
    const next = replaceDeclared(texts.get(key) ?? bytes.toString('utf8'), edit);
    texts.set(key, next);
    if (digest(next) !== fingerprints![key]![state]) {
      throw refuse(edit.path, 'inconsistent proposal fingerprints; nothing was written');
    }
  }
  return written;
}

/** Explains why the files do not hold the complete proposal; undefined when they provably do. */
export async function findUnappliedEdits(
  contract: AgenticCodingTaskContract,
  fingerprints: EditFingerprints | undefined,
  targets?: EditTargets,
): Promise<string | undefined> {
  try {
    const files = targets ?? await readEditTargets(contract);
    for (const [file, { key, bytes }] of files) {
      const states = fingerprints?.[key];
      const total = contract.edits.filter(edit => files.get(edit.path)?.key === key).length;
      if (!validHistory(states, total) || states.at(-1) !== digest(bytes)) {
        throw refuse(file, states
          ? 'its content is not the one the edits produce'
          : 'no fingerprint proves that its edits are still there');
      }
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
