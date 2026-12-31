import { describe, expect, it } from 'vitest';
import { createIsolatedPluginRunner } from '../../src/plugins/isolated-plugin-runner.js';

describe('isolated plugin registrations', () => {
  function receive(type: string, payload: Record<string, unknown>): unknown[] {
    const runner = createIsolatedPluginRunner({ pluginId: 'demo', pluginPath: '.', dataDir: '.' } as never);
    const registered: unknown[] = [];
    runner.on(type, (value) => registered.push(value));
    (runner as unknown as { handleWorkerMessage(m: unknown): void }).handleWorkerMessage({ type, payload });
    return registered;
  }

  it.each(['register-tool', 'register-command'])('%s accepts the namespaced name the worker sends', (type) => {
    expect(receive(type, { name: 'demo:hello', description: 'd' })).toHaveLength(1);
  });

  it.each(['register-tool', 'register-command'])('%s refuses another namespace or a malformed name', (type) => {
    for (const name of ['hello', 'other:hello', 'demo:a:b', 'demo:../x', 'demo:']) {
      expect(receive(type, { name, description: 'd' }), name).toHaveLength(0);
    }
  });
});
