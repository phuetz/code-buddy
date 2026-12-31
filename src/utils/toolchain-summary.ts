/**
 * Which interpreters the shell can actually launch, read from PATH without
 * spawning anything. Small local models type `python` by reflex; on a host
 * that only ships `python3` the call fails with exit 127 and the model then
 * concludes Python is absent (banc Hermes 20/10, 10 essais sur 36).
 *
 * The scan is synchronous and memoized per PATH so the compact system prompt
 * stays byte-identical from one turn to the next (prefix cache).
 */
import fs from 'node:fs';
import path from 'node:path';

const cache = new Map<string, string | null>();

function executableNames(name: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32') return [name];
  const exts = (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean);
  return [name, ...exts.map(ext => name + ext.toLowerCase()), ...exts.map(ext => name + ext)];
}

/** Absolute path of `name` on PATH, or null. Never spawns a process. */
export function resolveOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!/^[\w.+-]+$/.test(name)) return null;
  const key = `${env.PATH ?? ''}\0${name}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  let found: string | null = null;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const candidate of executableNames(name, env)) {
      const full = path.join(dir, candidate);
      try {
        if (fs.statSync(full).isFile()) {
          fs.accessSync(full, fs.constants.X_OK);
          found = full;
          break;
        }
      } catch { /* absent or not executable */ }
    }
    if (found) break;
  }
  cache.set(key, found);
  return found;
}

/**
 * One prompt line, e.g. `python3=available, python=missing (use python3)`.
 * Null when neither interpreter exists, so nothing is claimed.
 */
export function describePythonToolchain(env: NodeJS.ProcessEnv = process.env): string | null {
  const py3 = resolveOnPath('python3', env) !== null;
  const py = resolveOnPath('python', env) !== null;
  if (!py3 && !py) return null;
  if (py3 && !py) return 'python3=available, python=missing (use python3)';
  if (!py3 && py) return 'python=available, python3=missing (use python)';
  return 'python3=available, python=available';
}

/**
 * After `sh: 1: python: not found` (exit 127), name the sibling that exists.
 * Generic: any missing `X` whose `X3` is on PATH (python, pip).
 */
export function missingCommandHint(output: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const match = /(?:^|[\s:])([\w.+-]+): (?:command )?not found/m.exec(output);
  const name = match?.[1];
  if (!name || resolveOnPath(name, env)) return null;
  const sibling = resolveOnPath(`${name}3`, env);
  if (!sibling) return null;
  return `[hint: \`${name}\` is not installed here; \`${name}3\` is available (${sibling}). Re-run the command with \`${name}3\`.]`;
}

/** Test seam: forget memoized PATH lookups. */
export function resetToolchainCache(): void {
  cache.clear();
}
