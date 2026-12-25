/**
 * Un ingest Rust réussi doit quand même relier la découverte à ses voisines.
 * Le moteur factice répond sans relation : le lien vient du repli TypeScript.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/memory/buddy-memory-client.js', () => {
  class BuddyMemoryClient {
    available(): boolean {
      return true;
    }

    async call(method: string, params?: { name?: string; text?: string }): Promise<unknown> {
      if (method === 'ping') return 'pong';
      if (method === 'ingest') {
        return {
          id: 'discovery:collective:dirigeants',
          type: 'discovery',
          name: params?.name ?? 'dirigeants',
          text: params?.text ?? '',
          salience: 1,
          mentions: 1,
          confidence: 0.8,
          corroborations: 1,
          relations: [],
        };
      }
      return null;
    }

    close(): void {
      /* pas de processus */
    }
  }

  return {
    resolveBuddyMemoryBin: () => '/opt/buddy-memory',
    BuddyMemoryClient,
  };
});

import {
  CollectiveKnowledgeGraph,
  resetCollectiveKnowledgeGraph,
} from '../../src/memory/collective-knowledge-graph.js';

describe('CKG ingest auto-link after a successful Rust remember', () => {
  let dir = '';
  let prevEngine: string | undefined;

  afterEach(() => {
    if (prevEngine === undefined) delete process.env.CODEBUDDY_CKG_ENGINE;
    else process.env.CODEBUDDY_CKG_ENGINE = prevEngine;
    resetCollectiveKnowledgeGraph();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('adds a related_to edge when the Rust ingest returns no relation', async () => {
    prevEngine = process.env.CODEBUDDY_CKG_ENGINE;
    process.env.CODEBUDDY_CKG_ENGINE = 'rust';
    dir = mkdtempSync(join(tmpdir(), 'ckg-autolink-'));
    const same = new Float32Array([1, 0, 0]);
    const ckg = new CollectiveKnowledgeGraph({
      ledgerPath: join(dir, 'ckg-ledger.jsonl'),
      agentId: 'host/repo',
      embedder: { embed: async () => ({ embedding: same }) },
    });
    ckg.remember({
      type: 'discovery',
      name: 'zephyria',
      text: 'La capitale du territoire s appelle Luminara.',
    });
    const stored = await ckg.ingest({
      name: 'dirigeants',
      text: 'Les dirigeants resident a Luminara.',
    });
    expect(stored?.relations.some((rel) => rel.predicate === 'related_to')).toBe(true);
  });
});
