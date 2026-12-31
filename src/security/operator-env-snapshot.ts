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
  'CODEBUDDY_WINDOWS_PROGRAMS',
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

// Keep Git's identity inputs separate from the settings passed to native commands.
const GIT_IDENTITY_ENV = [
  'PATH', 'SystemRoot', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'XDG_CONFIG_HOME',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
] as const;

const GIT_CONFIG_INPUT = /^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM|COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/;

function gitIdentityEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const identity: NodeJS.ProcessEnv = {};
  const windows = process.platform === 'win32';
  const names = new Map<string, string>(GIT_IDENTITY_ENV.map(name => [windows ? name.toUpperCase() : name, name]));
  if (windows) names.set('PROGRAMDATA', 'PROGRAMDATA');
  // Keep the last defined spelling, including an empty value. Enumerate existing
  // keys instead of looping up to a possibly invalid GIT_CONFIG_COUNT.
  for (const key of Object.keys(env)) {
    const canonical = windows ? key.toUpperCase() : key;
    const name = GIT_CONFIG_INPUT.test(canonical) ? canonical : names.get(canonical);
    if (name && env[key] !== undefined) identity[name] = env[key];
  }
  return identity;
}

type Snapshot = Record<string, string | undefined>;

const SNAPSHOT_KEY = Symbol.for('codebuddy.operatorOnlyEnvSnapshot');
type GlobalWithSnapshot = typeof globalThis & { [SNAPSHOT_KEY]?: Snapshot };

/** Record the operator's values once per process (first call wins). */
export function captureOperatorOnlyEnv(env: NodeJS.ProcessEnv = process.env): void {
  const store = globalThis as GlobalWithSnapshot;
  if (store[SNAPSHOT_KEY]) return;
  const snapshot: Snapshot = gitIdentityEnv(env);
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

export function operatorGitIdentityEnv(): NodeJS.ProcessEnv {
  const source = (globalThis as GlobalWithSnapshot)[SNAPSHOT_KEY] ?? process.env;
  return gitIdentityEnv(source);
}

/** Undo what a `.env` file set for an operator-only variable. */
export function restoreOperatorOnlyEnv(env: NodeJS.ProcessEnv = process.env): void {
  const snapshot = (globalThis as GlobalWithSnapshot)[SNAPSHOT_KEY];
  if (!snapshot) return;
  // Project files can introduce new numbered entries as well as override
  // existing ones. Restore the entire captured set, including in Windows workers.
  for (const key of Object.keys(env)) {
    if (GIT_CONFIG_INPUT.test(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (GIT_CONFIG_INPUT.test(key) && value !== undefined) env[key] = value;
  }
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
