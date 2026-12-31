/**
 * Walks the help of every discoverable `buddy` command inside ONE process.
 *
 * Spawning the CLI once per command costs about 1.5 s per process (tsx +
 * index.ts bootstrap), i.e. several minutes for the 700+ commands. Here
 * `src/index.ts` is imported once, then Commander's global `program` is
 * re-parsed with `<command> --help` for each command: the same lazy stubs
 * load the same real command trees as in a fresh process. Help output and
 * `process.exit()` are captured instead of terminating the walker.
 *
 * Usage: node --import tsx tests/helpers/help-inventory-walker.ts <out.json>
 * Writes `[{ args, exitCode, stdout, stderr }]` to <out.json>.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { program } from 'commander';

export interface HelpEntry {
  args: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function childCommands(help: string): string[] {
  const section = help.split(/^Commands:\s*$/m)[1];
  if (!section) return [];
  const result: string[] = [];
  for (const line of section.split('\n')) {
    if (line && !/^\s/.test(line)) break;
    const name = /^ {2}([a-z][\w-]*)(?= |\||\[)/.exec(line)?.[1];
    if (name && name !== 'help') result.push(name);
  }
  return result;
}

class CapturedExit extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

async function walk(outFile: string): Promise<void> {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const realExit = process.exit.bind(process);
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  let stdout = '';
  let stderr = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  process.exit = ((code?: number | string | null) => {
    throw new CapturedExit(Number(code ?? 0));
  }) as typeof process.exit;

  const entries: HelpEntry[] = [];
  const record = (args: string[], exitCode: number) => {
    entries.push({ args, exitCode, stdout, stderr });
    stdout = '';
    stderr = '';
  };
  const exitCodeOf = (error: unknown): number => {
    if (error instanceof CapturedExit) return error.code;
    stderr += `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`;
    return 1;
  };

  try {
    // The root help is written while index.ts is evaluated (no parse).
    process.argv = [process.execPath, path.join(root, 'src/index.ts'), '--help-all'];
    try {
      await import(pathToFileURL(path.join(root, 'src/index.ts')).href);
      record([], 0);
    } catch (error) {
      record([], exitCodeOf(error));
    }

    const queue = childCommands(entries[0]?.stdout ?? '').map((name) => [name]);
    const seen = new Set<string>(['']);
    while (queue.length) {
      const args = queue.shift() as string[];
      const key = args.join(' ');
      if (seen.has(key)) continue;
      seen.add(key);
      process.argv = [process.execPath, path.join(root, 'src/index.ts'), ...args, '--help'];
      let exitCode = 0;
      try {
        await program.parseAsync(process.argv);
      } catch (error) {
        exitCode = exitCodeOf(error);
      }
      record(args, exitCode);
      for (const name of childCommands(entries.at(-1)?.stdout ?? '')) queue.push([...args, name]);
    }
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  writeFileSync(outFile, JSON.stringify(entries));
  // Imported command modules may hold timers or handles open.
  realExit(0);
}

const outFile = process.argv[2];
if (outFile && import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  void walk(path.resolve(outFile));
}
