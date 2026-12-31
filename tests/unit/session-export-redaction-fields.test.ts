import { describe, expect, it } from 'vitest';
import { SessionExporter, type ExportedSession } from '../../src/persistence/session-export.js';

// Built at runtime so the fixture is not itself a secret-looking literal.
const key = ['sk', 'ant', 'api03', 'Zq7'.repeat(13)].join('-');

function session(): ExportedSession {
  return {
    version: '1.0.0',
    exportedAt: 1,
    metadata: {
      id: 'session-1', name: `run ${key}`, summary: `used ${key}`, createdAt: 1, updatedAt: 2,
      totalTokens: 1234, totalCost: 0.5, messageCount: 1, toolCallCount: 1, tags: [key],
    },
    messages: [{
      id: 'm1', role: 'assistant', content: 'ok', timestamp: 1,
      toolCalls: [{ id: 'c1', name: 'bash', timestamp: 1, arguments: {
        command: `curl -H ${key} https://example.test`, path: 'src/index.ts', max_tokens: 20,
        nested: { list: [{ value: key }], password: 'hunter2-fixture' },
      } }],
      metadata: { deep: { list: [key] }, when: new Date(0) },
    }],
    checkpoints: [{ id: 'k1', messageIndex: 0, label: `before ${key}`, createdAt: 1 }],
  };
}

describe('session export redaction of every text field', () => {
  for (const format of ['json', 'markdown', 'html'] as const) {
    it(`leaves no secret in ${format}`, () => {
      const out = new SessionExporter().export(session(), { format });
      expect(out).not.toContain(key);
      expect(out).not.toContain('hunter2-fixture');
      expect(out).toContain('src/index.ts');
    });
  }

  it('keeps counters and does not modify the original session', () => {
    const original = session();
    const out = JSON.parse(new SessionExporter().export(original)) as ExportedSession;
    expect(out.metadata.totalTokens).toBe(1234);
    expect(out.metadata.id).toBe('session-1');
    expect(out.messages[0]!.toolCalls![0]!.arguments.max_tokens).toBe(20);
    expect(out.messages[0]!.metadata!.when).toBe('1970-01-01T00:00:00.000Z');
    expect(original).toEqual(session());
  });
});
