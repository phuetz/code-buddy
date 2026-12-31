import type { spawn, SpawnOptions } from 'node:child_process';
import { assertHostLaunch, importedHostRefusal } from '../security/imported-skill-host.js';
import { trackedSecretShellRefusal } from '../security/tracked-secret-shell.js';
import { spawnTimed } from '../utils/child-timeout.js';

/** The context fields of the hook dialects with free keys. */
export const hookContextNames = ['file', 'files', 'command', 'oldContent', 'newContent', 'error'];

/** The placeholders of a hook dialect, and the values which it knows. */
export interface HookPlaceholders {
  /** The first group is the key. */
  pattern: RegExp;
  values: Record<string, unknown>;
  /** Refused even without a value: "rm -rf ${file}/x" must not become "rm -rf /x". */
  names: string[];
  /** What the hook receives as JSON in HOOK_INPUT. */
  hookInput: Record<string, unknown>;
}

/**
 * A value never enters the text of a command: the shell or the called program
 * could read it as code, an option or a target, and no list of safe tools holds.
 */
export function hookValueRefusal(command: string, placeholders?: HookPlaceholders): string | undefined {
  const example = (read: string): string => ' Read the value in a script instead: use the command ' +
    '"node .codebuddy/hooks/my-hook.cjs" and ' + read + ' in this file. See docs/hooks.md.';
  for (const [text, key] of placeholders ? command.matchAll(placeholders.pattern) : []) {
    if (!placeholders!.names.includes(key!) && !Object.hasOwn(placeholders!.values, key!)) continue;
    return 'Unsupported hook command: Code Buddy does not insert the value of ' + text + ' into a command.' +
      (Object.hasOwn(placeholders!.hookInput, key!) ? example('JSON.parse(process.env.HOOK_INPUT).' + key)
        : ' Command hooks do not receive this value. HOOK_INPUT contains: ' + Object.keys(placeholders!.hookInput).join(', ') + '.');
  }
  // cmd.exe puts the value of %NAME% or !NAME! into the text which it reads. A caret, "call" or a
  // second cmd.exe can hide the name, so these characters are refused, not a list of names.
  return process.platform === 'win32' && /[%!]/.test(command)
    ? 'Unsupported hook command: cmd.exe replaces text written with % or !, so a value could become part of the command.' +
      example('process.env')
    : undefined;
}

/** Shared by all seven command hook dialects, even for trusted projects. */
export async function hookCommandRefusal(
  cwd = process.cwd(), command = '', placeholders?: HookPlaceholders,
): Promise<string | undefined> {
  return importedHostRefusal()?.error ?? hookValueRefusal(command, placeholders) ?? await trackedSecretShellRefusal(cwd);
}

/** Recheck after asynchronous admission, immediately before the bounded child.
 * Preserve Node's stdio overloads for the different hook protocols. */
export const spawnHook = ((file: string, args: string[] | SpawnOptions = [], options: SpawnOptions = {}) => {
  assertHostLaunch();
  return Array.isArray(args) ? spawnTimed(file, args, options) : spawnTimed(file, args);
}) as typeof spawn;
