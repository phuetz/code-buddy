/**
 * GK23 harness — isolated HOME, store paths, CLI spawn, fake aplay PATH.
 * Never points at the operator's real ~/.codebuddy/reminders.json.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, chmodSync, copyFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/**
 * Racine du banc GK23, unique par fichier de test (chaque fichier charge son propre module) :
 * créée à la première demande sous `tmp/` du dépôt (ignoré, jamais `_qa/`), supprimée par
 * `removeGk23Root()` dans l'`afterAll`/`afterEach` du fichier. Dans le dépôt et non dans
 * os.tmpdir() : `runBuddy` lance le vrai CLI avec cwd = dépôt, et le PATH factice y pointe.
 */
let gk23Root: string | undefined;

export function gk23RootDir(): string {
  if (!gk23Root) gk23Root = makeTmpDir('gk23-', repoScratchRoot(REPO_ROOT));
  return gk23Root;
}

export function aplayBin(): string {
  return path.join(gk23RootDir(), 'bin', 'aplay');
}

/** Supprime la racine du banc ; à appeler après fermeture des serveurs et attente des écritures. */
export function removeGk23Root(): void {
  const root = gk23Root;
  gk23Root = undefined;
  removeTestDir(root);
}

/** Tracked fake player; copied into the ignored gk23RootDir()/bin at run time. */
export const APLAY_FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'audio', 'fake-aplay.py');
export const PIPER_BIN = process.env.CODEBUDDY_PIPER_BIN ?? 'piper';
export const PIPER_MODEL = path.join(os.homedir(), 'DEV/ai-stack/voice/voices/fr_FR-siwis-medium.onnx');
export const REAL_REMINDERS = path.join(os.homedir(), '.codebuddy/reminders.json');
export const REAL_PENDING = path.join(os.homedir(), '.codebuddy/companion/pending-acks.json');
export const REAL_LOG = path.join(os.homedir(), '.codebuddy/companion/reminder-log.jsonl');
export const REAL_SNOOZES = path.join(os.homedir(), '.codebuddy/companion/snoozes.json');

const KEYS = [
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'PATH',
  'CODEBUDDY_REMINDERS_FILE',
  'CODEBUDDY_REMINDER_LOG_FILE',
  'CODEBUDDY_REMINDER_PENDING_FILE',
  'CODEBUDDY_REMINDER_SNOOZE_FILE',
  'CODEBUDDY_REMINDER_ACK_WINDOW_MS',
  'CODEBUDDY_REMINDER_RENAG_MS',
  'CODEBUDDY_REMINDER_RENAG_MAX',
  'CODEBUDDY_REMINDER_TICK_MS',
  'CODEBUDDY_REMINDERS',
  'CODEBUDDY_TTS_ENGINE',
  'CODEBUDDY_TTS_PIPER_MODEL',
  'CODEBUDDY_TTS_VOICE',
  'CODEBUDDY_PIPER_BIN',
  'CODEBUDDY_TTS_CACHE',
  'CODEBUDDY_USER_NAME',
  'CODEBUDDY_SENSORY_ALERT_TOKEN',
  'CODEBUDDY_SENSORY_ALERT_CHAT',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_API_BASE',
  'ELEVENLABS_API_KEY',
  'CODEBUDDY_VOICE_TO_TELEGRAM',
  'CODEBUDDY_DISABLE_MCP',
  'GK23_APLAY_LOG_DIR',
] as const;

export function snapshotEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of KEYS) out[key] = process.env[key];
  return out;
}

export function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const key of KEYS) {
    const value = snap[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export function ensureFakeAplay(): void {
  const aplay = aplayBin();
  mkdirSync(path.dirname(aplay), { recursive: true });
  // Copy once: rewriting a script another fork is executing fails with ETXTBSY.
  if (!existsSync(aplay)) copyFileSync(APLAY_FIXTURE, aplay);
  chmodSync(aplay, 0o755);
  for (const alias of ['paplay', 'ffplay', 'play']) {
    const dest = path.join(gk23RootDir(), 'bin', alias);
    if (!existsSync(dest)) copyFileSync(aplay, dest);
    chmodSync(dest, 0o755);
  }
}

export async function makeWorkDir(prefix: string): Promise<string> {
  const base = path.join(gk23RootDir(), 'work');
  mkdirSync(base, { recursive: true });
  mkdirSync(path.join(gk23RootDir(), 'tmp'), { recursive: true });
  mkdirSync(path.join(gk23RootDir(), 'artifacts'), { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

export interface IsolatedStores {
  home: string;
  tmp: string;
  artifacts: string;
  remindersFile: string;
  logFile: string;
  pendingFile: string;
  snoozeFile: string;
}

/** Isolate every reminder store + HOME/TMPDIR. Paid TTS keys stripped. */
export function isolateStores(workDir: string, opts: { pendingEnv?: boolean } = {}): IsolatedStores {
  const home = path.join(workDir, 'home');
  const tmp = path.join(workDir, 'tmp');
  const artifacts = path.join(workDir, 'artifacts');
  const store = path.join(home, '.codebuddy');
  mkdirSync(path.join(store, 'companion'), { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(artifacts, { recursive: true });
  ensureFakeAplay();

  const remindersFile = path.join(store, 'reminders.json');
  const logFile = path.join(store, 'companion', 'reminder-log.jsonl');
  const pendingFile = path.join(store, 'companion', 'pending-acks.json');
  const snoozeFile = path.join(store, 'companion', 'snoozes.json');

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TMPDIR = tmp;
  process.env.PATH = [path.join(gk23RootDir(), 'bin'), process.env.PATH].filter(Boolean).join(path.delimiter);
  process.env.GK23_APLAY_LOG_DIR = artifacts;
  process.env.CODEBUDDY_REMINDERS_FILE = remindersFile;
  process.env.CODEBUDDY_REMINDER_LOG_FILE = logFile;
  if (opts.pendingEnv !== false) {
    process.env.CODEBUDDY_REMINDER_PENDING_FILE = pendingFile;
    process.env.CODEBUDDY_REMINDER_SNOOZE_FILE = snoozeFile;
  } else {
    delete process.env.CODEBUDDY_REMINDER_PENDING_FILE;
    delete process.env.CODEBUDDY_REMINDER_SNOOZE_FILE;
  }
  process.env.CODEBUDDY_REMINDERS = 'true';
  process.env.CODEBUDDY_TTS_ENGINE = 'piper';
  process.env.CODEBUDDY_TTS_PIPER_MODEL = PIPER_MODEL;
  process.env.CODEBUDDY_PIPER_BIN = PIPER_BIN;
  delete process.env.CODEBUDDY_TTS_VOICE;
  delete process.env.ELEVENLABS_API_KEY;
  process.env.CODEBUDDY_TTS_CACHE = 'false';
  process.env.CODEBUDDY_USER_NAME = 'Patrice';
  process.env.CODEBUDDY_VOICE_TO_TELEGRAM = 'false';
  process.env.CODEBUDDY_DISABLE_MCP = 'true';

  return { home, tmp, artifacts, remindersFile, logFile, pendingFile, snoozeFile };
}

export function localDateKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function runBuddy(
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  timeoutMs = 30_000,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const cleanEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...extraEnv }).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      // Load TypeScript in the CLI process; the tsx executable creates an IPC
      // socket whose path can exceed OS limits in a long isolated TMPDIR.
      ['--import', 'tsx/esm', path.join(REPO_ROOT, 'src/index.ts'), ...args],
      {
        cwd: REPO_ROOT,
        env: { ...cleanEnv, CODEBUDDY_DISABLE_MCP: 'true', NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out: buddy ${args.join(' ')}\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    });
  });
}
