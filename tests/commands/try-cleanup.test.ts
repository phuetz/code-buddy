import { access, rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { runTryDemo } from '../../src/commands/try.js';

describe('demo workspace lifecycle', () => {
  it('keeps its owned workspace only when requested explicitly', async () => {
    let directory = '';
    try {
      await runTryDemo({
        keepWorkspace: true,
        resolveProvider: async () => ({ kind: 'ollama', label: 'test', apiKey: 'local', baseURL: 'http://127.0.0.1:1/v1', model: 'qwen3:4b-instruct' }),
        createAgent: async (_provider, workspace) => {
          directory = workspace;
          return { processUserMessage: async () => [] };
        },
        verify: async () => ({ success: false, output: '' }),
        stdout() {}, stderr() {},
      });
      expect(await access(directory).then(() => true, () => false)).toBe(true);
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['success', 'failure', 'exception'])('removes its owned workspace after %s', async outcome => {
    let directory = '';
    try {
      await runTryDemo({
        resolveProvider: async () => ({ kind: 'ollama', label: 'test', apiKey: 'local', baseURL: 'http://127.0.0.1:1/v1', model: 'qwen3:4b-instruct' }),
        createAgent: async (_provider, workspace) => {
          directory = workspace;
          if (outcome === 'exception') throw new Error('construction failed');
          return { processUserMessage: async () => [] };
        },
        verify: async () => ({ success: outcome === 'success', output: '' }),
        stdout() {}, stderr() {},
      });
      expect(directory).not.toBe('');
      expect(await access(directory).then(() => true, () => false)).toBe(false);
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  });
});
