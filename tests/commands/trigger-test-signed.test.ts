import { afterEach, describe, expect, it } from 'vitest';
import { handleTrigger } from '../../src/commands/handlers/trigger-handlers.js';
import { getWebhookTriggerManager } from '../../src/triggers/webhook-trigger.js';

describe('/trigger test on a trigger protected by a secret', () => {
  afterEach(async () => {
    const manager = getWebhookTriggerManager();
    await manager.load();
    for (const trigger of manager.listTriggers()) manager.removeTrigger(trigger.id);
    await manager.save();
  });

  it.each([
    ['github', 'issues.opened'],
    ['gitlab', '*'],
    ['slack', '*'],
    ['linear', '*'],
    ['pagerduty', '*'],
    ['generic', '*'],
  ] as const)('signs the %s sample with the trigger secret', async (source, event) => {
    const manager = getWebhookTriggerManager();
    await manager.load();
    manager.addTrigger({
      id: `signed-${source}`,
      name: source,
      source,
      events: [event],
      action: 'run',
      secret: 'fixture-secret',
      enabled: true,
      createdAt: '',
      fireCount: 0,
    });
    await manager.save();

    const { entry } = await handleTrigger(['test', `signed-${source}`]);

    expect(entry?.content).not.toContain('Signature verification failed');
    expect(entry?.content).toContain('Fired: true');
  });
});
