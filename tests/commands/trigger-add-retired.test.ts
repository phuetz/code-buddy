/**
 * `buddy trigger add` created event triggers that no process evaluates.
 * It is refused; what was saved before can still be listed and removed.
 */
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEventTriggerManager } from '../../src/agent/observer/index.js';
import { TriggerRegistry } from '../../src/agent/observer/trigger-registry.js';
import { registerTriggerCommands } from '../../src/commands/cli/daemon-commands.js';

describe('buddy trigger add (event triggers)', () => {
  let lines: string[];

  const run = async (...args: string[]) => {
    const program = new Command().exitOverride();
    registerTriggerCommands(program);
    await program.parseAsync(['trigger', ...args], { from: 'user' });
  };

  beforeEach(() => {
    lines = [];
    const collect = (...parts: unknown[]) => void lines.push(parts.join(' '));
    vi.spyOn(console, 'log').mockImplementation(collect);
    vi.spyOn(console, 'error').mockImplementation(collect);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });

  afterEach(() => vi.restoreAllMocks());

  it('refuses, creates nothing and points to add-webhook', async () => {
    await expect(run('add', 'file_change:qa.txt notify:cli')).rejects.toThrow('exit 1');

    expect(lines.join('\n')).toContain('buddy trigger add-webhook');
    expect(lines.join('\n')).not.toContain('Trigger created');
    expect(getEventTriggerManager().listTriggers()).toEqual([]);
  });

  it('still lists, as not run, and removes a trigger saved by an earlier version', async () => {
    const registry = new TriggerRegistry(getEventTriggerManager());
    const saved = await registry.create({
      name: 'file_change trigger',
      type: 'file_change',
      condition: 'qa.txt',
      action: { type: 'notify', target: 'cli' },
    });

    await run('list');
    expect(lines.join('\n')).toContain(saved.id.slice(0, 8));
    expect(lines.join('\n')).toContain('not run');

    await run('remove', saved.id.slice(0, 8));
    expect(getEventTriggerManager().listTriggers()).toEqual([]);
  });
});
