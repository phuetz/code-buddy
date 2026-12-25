import type { Command } from 'commander';
import { attachUnknownOptionHint } from './unknown-option-hint.js';

export interface NonInteractiveCommandContext {
  positionalArgs: readonly string[] | undefined;
  hasExplicitPrompt: boolean;
  stdinIsTTY: boolean | undefined;
  stdoutIsTTY: boolean | undefined;
}

/**
 * Identify a command-like positional argument which would otherwise fall
 * through to the interactive chat action in a non-interactive process.
 */
export function getNonInteractiveUnknownCommand(
  context: NonInteractiveCommandContext,
): string | undefined {
  if (context.stdinIsTTY && context.stdoutIsTTY) return undefined;
  if (context.hasExplicitPrompt) return undefined;

  const firstPositional = context.positionalArgs?.[0];
  if (!firstPositional || /\s/.test(firstPositional)) return undefined;
  return firstPositional;
}

/**
 * Remove commands matching either a primary name or an alias.
 * Commander exposes commands as readonly, so mutate the backing array in-place.
 */
export function removeCommands(parent: Command, names: string | readonly string[]): void {
  const nameSet = new Set(typeof names === 'string' ? [names] : names);
  const commands = parent.commands as Command[];

  for (let index = commands.length - 1; index >= 0; index--) {
    const command = commands[index];
    if (
      command !== undefined
      && [command.name(), ...command.aliases()].some((name) => nameSet.has(name))
    ) {
      commands.splice(index, 1);
    }
  }
}

/**
 * Register a pass-through command group which loads its real implementation
 * only after Commander matches the primary name or one of its aliases.
 */
export function addLazyCommandGroup(
  parent: Command,
  name: string,
  description: string,
  loader: () => Promise<void>,
  aliases?: string[],
): void {
  const stub = parent
    .command(name)
    .description(description)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false);

  if (aliases !== undefined && aliases.length > 0) {
    stub.aliases(aliases);
  }

  stub.action(async () => {
    removeCommands(parent, [name, ...(aliases ?? [])]);
    await loader();
    const real = parent.commands.find((command) => command.name() === name);
    if (real) attachUnknownOptionHint(real, parent);
    await parent.parseAsync(process.argv);
  });
}

/** A small edit-distance suggestion; never execute a corrected command. */
export function suggestCommand(input: string, commands: readonly string[]): string | undefined {
  const distance = (target: string): number => {
    let previous = Array.from({ length: target.length + 1 }, (_, i) => i);
    for (let row = 1; row <= input.length; row++) {
      const next = [row];
      for (let column = 1; column <= target.length; column++) {
        next[column] = Math.min(next[column - 1]! + 1, previous[column]! + 1,
          previous[column - 1]! + (input[row - 1] === target[column - 1] ? 0 : 1));
      }
      previous = next;
    }
    return previous[target.length]!;
  };
  const ranked = [...new Set(commands)].map(name => ({ name, distance: distance(name) }))
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  const best = ranked[0];
  return best && best.distance > 0 && best.distance <= (input.length >= 5 ? 2 : 1)
    && best.distance < (ranked[1]?.distance ?? Infinity) ? best.name : undefined;
}
