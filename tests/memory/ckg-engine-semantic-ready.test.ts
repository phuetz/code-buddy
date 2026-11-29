/**
 * Le mode auto ne doit pas basculer vers un binaire buddy-memory sans
 * embeddings : le rappel sans mot commun reviendrait vide.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chooseCkgEngine } from '../../src/memory/ckg-engine-policy.js';
import {
  CollectiveKnowledgeGraph,
  resetCollectiveKnowledgeGraph,
} from '../../src/memory/collective-knowledge-graph.js';

const workRoot = join(process.cwd(), '.gk6-work', 'ckg-engine-semantic-ready');

describe('CKG auto engine refuses a binary without embeddings', () => {
  let dir = '';
  let marker = '';
  let prevEngine: string | undefined;
  let prevBin: string | undefined;
  let prevModel: string | undefined;

  afterEach(() => {
    if (marker && existsSync(marker)) {
      const pid = Number(readFileSync(marker, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* le faux binaire est déjà sorti */
        }
      }
    }
    if (prevEngine === undefined) delete process.env.CODEBUDDY_CKG_ENGINE;
    else process.env.CODEBUDDY_CKG_ENGINE = prevEngine;
    if (prevBin === undefined) delete process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    else process.env.CODEBUDDY_BUDDY_MEMORY_BIN = prevBin;
    if (prevModel === undefined) delete process.env.BUDDY_MEMORY_EMBED_MODEL;
    else process.env.BUDDY_MEMORY_EMBED_MODEL = prevModel;
    resetCollectiveKnowledgeGraph();
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      } catch {
        /* best effort */
      }
    }
  });

  it('keeps TypeScript when the caller says the binary is not semantically ready', () => {
    expect(chooseCkgEngine({
      env: 'auto',
      binaryPath: '/opt/buddy-memory',
      snapshotLoadable: true,
      semanticReady: false,
    })).toBe('ts');
    expect(chooseCkgEngine({
      env: undefined,
      binaryPath: '/opt/buddy-memory',
      snapshotLoadable: true,
      semanticReady: false,
    })).toBe('ts');
  });

  it('does not spawn a release binary that has no embeddings marker and no model', async () => {
    mkdirSync(workRoot, { recursive: true });
    dir = join(workRoot, `run-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    marker = join(dir, 'spawned-pid');
    const fakeBin = join(dir, 'buddy-memory');
    writeFileSync(
      fakeBin,
      `#!/bin/sh\necho $$ > "${marker}"\nexec sleep 30\n`,
      { encoding: 'utf8' },
    );
    chmodSync(fakeBin, 0o755);
    prevEngine = process.env.CODEBUDDY_CKG_ENGINE;
    prevBin = process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
    prevModel = process.env.BUDDY_MEMORY_EMBED_MODEL;
    process.env.CODEBUDDY_CKG_ENGINE = 'auto';
    process.env.CODEBUDDY_BUDDY_MEMORY_BIN = fakeBin;
    process.env.BUDDY_MEMORY_EMBED_MODEL = join(dir, 'missing-model.onnx');

    const ckg = new CollectiveKnowledgeGraph({
      ledgerPath: join(dir, 'ckg-ledger.jsonl'),
      agentId: 'host/repo',
      embedder: {
        embed: async () => ({ embedding: new Float32Array([1, 0, 0]) }),
      },
    });
    ckg.remember({ name: 'zephyria', text: 'La capitale s appelle Luminara.' });
    const hits = await ckg.recallHybrid('ou resident les dirigeants de ce territoire imagine', { limit: 3 });
    expect(existsSync(marker)).toBe(false);
    expect(hits.some((hit) => hit.semantic === false)).toBe(false);
    expect(hits.length === 0 || hits.every((hit) => hit.semantic !== false)).toBe(true);
  });
});
