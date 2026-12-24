import { isLocalOnly } from '../providers/model-egress.js';
/**
 * `buddy onboard` offer to install Ollama when it is absent — only with the
 * user's yes (default No) and only through a package manager that never
 * elevates: Homebrew refuses to run as root, and winget gets `--scope user`
 * so it fails instead of asking for administrator rights. Linux's official
 * script needs sudo, so it is shown, never run. No licence is accepted on the
 * user's behalf: the package manager keeps its own prompts.
 *
 * @module wizard/ollama-install
 */

import { spawn } from 'child_process';
import { resolveExecutable } from '../utils/command-exists.js';

export type OllamaInstallPlan =
  | { kind: 'run'; command: string; args: string[]; label: string }
  | { kind: 'manual'; instruction: string };

export type OllamaInstallOutcome = 'already-installed' | 'instructions' | 'declined' | 'installed' | 'failed';

export interface OllamaInstallDeps {
  platform: NodeJS.Platform;
  findExecutable: (name: string) => string | undefined;
  run: (command: string, args: string[]) => Promise<number | null>;
  log: (line: string) => void;
  /** Model named in the post-install hint; the caller passes its own default (no model literal here). */
  suggestedModel?: string;
}

/** Choose how Ollama can be installed here without sudo or administrator rights. */
export function planOllamaInstall(
  platform: NodeJS.Platform,
  findExecutable: (name: string) => string | undefined,
): OllamaInstallPlan {
  if (platform === 'win32') {
    if (findExecutable('winget')) {
      const args = ['install', '--id', 'Ollama.Ollama', '--exact', '--scope', 'user'];
      return { kind: 'run', command: 'winget', args, label: `winget ${args.join(' ')}` };
    }
    return { kind: 'manual', instruction: 'download the installer from https://ollama.com/download/windows' };
  }
  if (findExecutable('brew')) {
    return { kind: 'run', command: 'brew', args: ['install', 'ollama'], label: 'brew install ollama' };
  }
  if (platform === 'darwin') {
    return { kind: 'manual', instruction: 'download the app from https://ollama.com/download/mac' };
  }
  return {
    kind: 'manual',
    instruction: 'see https://ollama.com/download/linux — the official script asks for sudo, so run it yourself',
  };
}

/** Run an installer on the user's terminal; resolves to its exit code, null if it could not start. */
export function runInherited(command: string, args: string[]): Promise<number | null> {
  if (isLocalOnly()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: 'inherit' });
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve(code));
    } catch {
      resolve(null);
    }
  });
}

const defaultDeps: OllamaInstallDeps = {
  platform: process.platform,
  findExecutable: (name) => resolveExecutable(name),
  run: runInherited,
  log: (line) => console.log(line),
};

/**
 * Offer the install when the `ollama` binary is not on PATH. `question` asks
 * the user and resolves to the raw answer (empty = the default, No).
 */
export async function offerOllamaInstall(
  question: (prompt: string, defaultValue: string) => Promise<string>,
  deps: Partial<OllamaInstallDeps> = {},
): Promise<OllamaInstallOutcome> {
  const d = { ...defaultDeps, ...deps };
  if (d.findExecutable('ollama')) return 'already-installed';

  if (isLocalOnly()) return 'instructions';
  const plan = planOllamaInstall(d.platform, d.findExecutable);
  if (plan.kind === 'manual') {
    d.log(`  Ollama (free local models) is not installed. To add it: ${plan.instruction}; then run buddy onboard again.`);
    return 'instructions';
  }

  const answer = (await question(
    `Ollama (free local models) is not installed. Install it now with "${plan.label}"? No sudo or administrator rights are used. (y/N)`,
    'n',
  )).trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') return 'declined';

  const code = await d.run(plan.command, plan.args);
  if (code !== 0) {
    d.log(`  ⚠️ "${plan.label}" did not complete (${code === null ? 'could not start' : `exit ${code}`}); nothing else was changed.`);
    return 'failed';
  }
  d.log(`  ✅ Ollama installed. Start it (ollama serve), pull a model (ollama pull ${d.suggestedModel ?? '<model>'}), then run buddy onboard again to use it.`);
  return 'installed';
}
