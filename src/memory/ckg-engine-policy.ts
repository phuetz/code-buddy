/**
 * Policy for choosing the CKG backend: in-process TypeScript vs Rust sidecar.
 *
 * Default (env unset or `auto`): rust ONLY when the buddy-memory binary exists on disk,
 * the snapshot is loadable (missing snapshot is vacuously loadable; a corrupt or
 * unknown-version snapshot keeps TS), AND the binary declares the embeddings feature
 * with a model file on disk. A release build without ONNX would otherwise answer a
 * paraphrase with an empty keyword recall. Explicit `rust` still tries and falls back
 * on error. Explicit `ts`/`off`/`false` forces the in-process path.
 *
 * @module memory/ckg-engine-policy
 */

import { homedir } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonAtomicSync } from '../utils/atomic-write.js';

/** Literal kept in a buddy-memory binary built with `--features embeddings`. */
export const BUDDY_MEMORY_EMBEDDINGS_MARKER = 'buddy-memory-embeddings-onnx';

export type CkgEnginePreference = 'rust' | 'ts';

export function snapshotPathFor(ledgerPath: string): string {
  return `${ledgerPath}.snap`;
}

/** True when the snapshot is missing (rust will create one) or parses as v1/v2. */
export function isCkgSnapshotLoadable(snapshotPath: string): boolean {
  if (!existsSync(snapshotPath)) return true;
  try {
    const snap = readJsonAtomicSync<{ version?: unknown; offset?: unknown } | null>(snapshotPath, null, {
      mode: 0o600,
      isValid: (value): value is { version?: unknown; offset?: unknown } => Boolean(
        value && typeof value === 'object' && !Array.isArray(value),
      ),
    });
    if (!snap) return false;
    return (snap.version === 1 || snap.version === 2) && typeof snap.offset === 'number';
  } catch {
    return false;
  }
}

export function chooseCkgEngine(input: {
  env?: string | undefined;
  binaryPath: string | null;
  snapshotLoadable: boolean;
  /** Auto mode stays on TypeScript unless this is exactly true. Omitted means not ready. */
  semanticReady?: boolean;
}): CkgEnginePreference {
  const raw = (input.env ?? '').trim().toLowerCase();
  if (raw === 'ts' || raw === 'typescript' || raw === 'off' || raw === 'false') return 'ts';
  if (raw === 'rust') return 'rust';
  if (!input.binaryPath) return 'ts';
  if (!input.snapshotLoadable) return 'ts';
  if (input.semanticReady !== true) return 'ts';
  return 'rust';
}

/** True when the on-disk binary contains the embeddings build marker. Never spawns it. */
export function binaryDeclaresEmbeddings(binaryPath: string): boolean {
  try {
    const bytes = readFileSync(binaryPath);
    return bytes.includes(Buffer.from(BUDDY_MEMORY_EMBEDDINGS_MARKER));
  } catch {
    return false;
  }
}

/** Model path the sidecar uses: `BUDDY_MEMORY_EMBED_MODEL`, else the home default. */
export function buddyMemoryEmbedModelPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.BUDDY_MEMORY_EMBED_MODEL?.trim();
  if (explicit) return explicit;
  const home = env.CODEBUDDY_HOME?.trim()
    || join(env.HOME || env.USERPROFILE || homedir(), '.codebuddy');
  return join(home, 'models', 'buddy-memory', 'model.onnx');
}

/** Auto-switch is allowed only when the binary declares embeddings AND the model file exists. */
export function buddyMemorySemanticReady(
  binaryPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!binaryPath) return false;
  if (!binaryDeclaresEmbeddings(binaryPath)) return false;
  return existsSync(buddyMemoryEmbedModelPath(env));
}

/**
 * A bare JSON array is the keyword-only sidecar (no `semantic` field). Only an
 * object `{ semantic: true, results }` counts as a hybrid answer.
 */
export function engineHybridResponseIsSemantic(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return (payload as { semantic?: unknown }).semantic === true;
}

export function engineHybridResults<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const results = (payload as { results?: unknown }).results;
    if (Array.isArray(results)) return results as T[];
  }
  return [];
}
