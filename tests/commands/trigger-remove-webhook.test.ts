import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerTriggerCommands } from '../../src/commands/cli/daemon-commands.js';
import { getWebhookTriggerManager } from '../../src/triggers/webhook-trigger.js';

describe('buddy trigger remove', () => {
  afterEach(() => vi.restoreAllMocks());

  it('removes a webhook trigger by the short id shown by list-webhooks', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => void lines.push(args.join(' '));
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const program = new Command();
    registerTriggerCommands(program);

    await program.parseAsync(
      ['trigger', 'add-webhook', '--source', 'github', '--events', 'push', '--action', 'x'],
      { from: 'user' },
    );
    const id = /Webhook trigger created: (\w+)/.exec(lines.join('\n'))?.[1];
    expect(id).toBeDefined();

    await program.parseAsync(['trigger', 'remove', id!], { from: 'user' });

    const manager = getWebhookTriggerManager();
    await manager.load();
    expect(manager.listTriggers().filter((t) => t.id.startsWith(id!))).toEqual([]);
  });
});
