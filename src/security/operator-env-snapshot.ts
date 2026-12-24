import { resolve } from 'node:path';

/**
 * Operator-only environment variables — audit of 2026-10-21, finding 1
 * (bypasses reported by the 2026-10-22 review).
 *
 * The CLI loads `.env` files into `process.env` at startup (launch directory,
 * cwd, `--directory`, `buddy dev`, `buddy goal`…). A repository could ship a
 * `.env` that sets `CODEBUDDY_TRUST_PROJECT` and trust itself — with `=` or
 * with dotenv's `KEY: value` syntax, from the folder or a parent.
 *
 * The CLI entries (`cli-boot.ts`, `index.ts`) import
 * `operator-env-capture.ts` FIRST, which records what the operator really set
 * before any `.env` is read; library code and tests take no snapshot. `restoreOperatorOnlyEnv()` is called after every
 * `dotenv.config()` and removes a value a file injected, so it neither counts
 * for this process nor leaks to child processes.
 */

export const USER_DATA_SCAN_LIMIT_ENV = 'CODEBUDDY_USER_DATA_SCAN_LIMIT';

/** Variables only the operator may set; a `.env` file never does. */
export const OPERATOR_ONLY_ENV = [
  'CODEBUDDY_HOME',
  'CODEBUDDY_CONFIG',
  'CODEBUDDY_MAX_CONTEXT',
  'CODEBUDDY_MODEL_CATALOG_URL',
  'CODEBUDDY_TRUST_PROJECT',
  'CODEBUDDY_LOCAL_SUBTASKS',
  'CODEBUDDY_ALLOW_SECRET_FILE_READ',
  USER_DATA_SCAN_LIMIT_ENV,
  'CODEBUDDY_VOICE_REACHY',
  'CODEBUDDY_VOICE_REACHY_CONFIG',
  'CODEBUDDY_VOICE_REACHY_URL',
  'CODEBUDDY_VOICE_REACHY_ENGINE',
  'CODEBUDDY_VOICE_REACHY_TOKEN',
  'CODEBUDDY_VOICE_REACHY_HF_TOKEN',
  'CODEBUDDY_ROBOT_GPU_BUDGET',
  'CODEBUDDY_ROBOT_GPU_UUID',
  'CODEBUDDY_STT_GPU',
  'CODEBUDDY_STT_GPU_PYTHON',
] as const;

type Snapshot = Record<string, string | undefined>;

const SNAPSHOT_KEY = Symbol.for('codebuddy.operatorOnlyEnvSnapshot');
type GlobalWithSnapshot = typeof globalThis & { [SNAPSHOT_KEY]?: Snapshot };

/** Record the operator's values once per process (first call wins). */
export function captureOperatorOnlyEnv(env: NodeJS.ProcessEnv = process.env): void {
  const store = globalThis as GlobalWithSnapshot;
  if (store[SNAPSHOT_KEY]) return;
  const snapshot: Snapshot = {};
  for (const name of OPERATOR_ONLY_ENV) snapshot[name] = env[name];
  const profile = snapshot.CODEBUDDY_HOME?.trim();
  // Resolve once before a CLI option changes the working directory.
  if (profile) snapshot.CODEBUDDY_HOME = resolve(profile);
  store[SNAPSHOT_KEY] = snapshot;
}

/** The operator's value, or `null` when no snapshot was taken (library use, tests). */
export function operatorOnlyEnvValue(name: (typeof OPERATOR_ONLY_ENV)[number]): string | undefined | null {
  const snapshot = (globalThis as GlobalWithSnapshot)[SNAPSHOT_KEY];
  return snapshot ? snapshot[name] : null;
}

/** Undo what a `.env` file set for an operator-only variable. */
export function restoreOperatorOnlyEnv(env: NodeJS.ProcessEnv = process.env): void {
  const snapshot = (globalThis as GlobalWithSnapshot)[SNAPSHOT_KEY];
  if (!snapshot) return;
  for (const name of OPERATOR_ONLY_ENV) {
    const value = snapshot[name];
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
}

/** Tests only: forget the snapshot. */
export function resetOperatorOnlyEnvSnapshot(): void {
  delete (globalThis as GlobalWithSnapshot)[SNAPSHOT_KEY];
}
