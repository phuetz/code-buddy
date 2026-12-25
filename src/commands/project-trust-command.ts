/**
 * `buddy trust` and the first-run trust question (audit of 2026-10-21,
 * finding 1). The decision itself lives in `src/security/project-trust.ts`.
 */
import * as readline from 'readline';
import type { Readable, Writable } from 'stream';
import {
  PROJECT_TRUST_ENV,
  describeProjectExecutableConfig,
  isProjectConfigTrusted,
  listTrustedProjects,
  revokeProjectTrust,
  trustProject,
} from '../security/project-trust.js';

export interface TrustCommandOptions {
  list?: boolean;
  revoke?: boolean;
}

/** `buddy trust [dir] [--list] [--revoke]`; returns the process exit code. */
export function runTrustCommand(
  dir: string | undefined,
  options: TrustCommandOptions,
  print: (line: string) => void,
): number {
  const target = dir ?? process.cwd();
  if (options.list) {
    const folders = listTrustedProjects();
    if (folders.length === 0) print('No trusted folder.');
    for (const folder of folders) print(folder);
    return 0;
  }
  if (options.revoke) {
    const removed = revokeProjectTrust(target);
    print(removed ? `No longer trusted: ${target}` : `Not in the trusted list: ${target}`);
    return removed ? 0 : 1;
  }
  const result = trustProject(target);
  if (!result.ok) {
    print(`Not trusted: ${result.reason}`);
    return 1;
  }
  print(`Trusted: ${result.folder}`);
  const items = describeProjectExecutableConfig(result.folder);
  if (items.length > 0) {
    print('Its .codebuddy configuration will now be loaded:');
    for (const item of items) print(`  - ${item}`);
  }
  return 0;
}

export interface TrustQuestionIo {
  input: Readable;
  output: Writable;
}

/**
 * Ask once, in an interactive terminal, before an untrusted folder's
 * executable configuration would be loaded. Returns true when the folder is
 * (now) trusted. Nothing is asked when there is nothing executable to load.
 */
export async function askProjectTrust(
  cwd: string,
  io: TrustQuestionIo = { input: process.stdin, output: process.stdout },
): Promise<boolean> {
  if (isProjectConfigTrusted(cwd)) return true;
  const items = describeProjectExecutableConfig(cwd);
  if (items.length === 0) return false;

  const write = (line: string) => io.output.write(`${line}\n`);
  write('');
  const envOnly = items.length === 1 && items[0] === '.env';
  write(envOnly ? 'This folder provides environment settings for Code Buddy:' :
    `This folder's .codebuddy configuration can run commands on your machine:`);
  for (const item of items) write(`  - ${item}`);
  if (!envOnly) write('Only trust folders whose content you trust (a cloned repository chooses these commands).');
  const rl = readline.createInterface({ input: io.input, output: io.output, terminal: false });
  const answer = await new Promise<string>((resolve) => {
    rl.question(`Trust ${cwd} and load this configuration? [y/N] `, resolve);
    rl.once('close', () => resolve(''));
  });
  rl.close();
  if (/^\s*(y|yes|o|oui)\s*$/i.test(answer)) {
    const result = trustProject(cwd);
    write(result.ok ? `Trusted: ${result.folder}` : `Not trusted: ${result.reason}`);
    return result.ok;
  }
  write(`Ignored for this session. Run \`buddy trust\` here (or set ${PROJECT_TRUST_ENV}=true) to enable it later.`);
  return false;
}
