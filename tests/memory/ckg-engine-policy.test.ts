import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buddyMemorySemanticReady,
  chooseCkgEngine,
  engineHybridResponseIsSemantic,
  engineHybridResults,
  isCkgSnapshotLoadable,
  snapshotPathFor,
} from '../../src/memory/ckg-engine-policy.js';

const work = join(process.cwd(), '.gk6-work', 'ckg-engine-policy');

describe('CKG engine default policy (Phase 4)', () => {
  mkdirSync(work, { recursive: true });

  it('maps ledger path to the rust snapshot filename', () => {
    expect(snapshotPathFor('/x/ckg-ledger.jsonl')).toBe('/x/ckg-ledger.jsonl.snap');
  });

  it('treats a missing snapshot as loadable', () => {
    expect(isCkgSnapshotLoadable(join(work, 'no-such.snap'))).toBe(true);
  });

  it('accepts v1 and v2 snapshots and rejects corrupt or unknown versions', () => {
    const v2 = join(work, 'v2.snap');
    const v1 = join(work, 'v1.snap');
    const bad = join(work, 'bad.snap');
    const v9 = join(work, 'v9.snap');
    writeFileSync(v2, JSON.stringify({ version: 2, offset: 12, current: {} }));
    writeFileSync(v1, JSON.stringify({ version: 1, offset: 0 }));
    writeFileSync(bad, '{not-json');
    writeFileSync(v9, JSON.stringify({ version: 9, offset: 0 }));
    expect(isCkgSnapshotLoadable(v2)).toBe(true);
    expect(isCkgSnapshotLoadable(v1)).toBe(true);
    expect(isCkgSnapshotLoadable(bad)).toBe(false);
    expect(isCkgSnapshotLoadable(v9)).toBe(false);
  });

  it('defaults to rust only when the binary exists, the snapshot is loadable, and embeddings are ready', () => {
    const ready = { semanticReady: true as const };
    expect(chooseCkgEngine({ env: undefined, binaryPath: '/bin/buddy-memory', snapshotLoadable: true, ...ready })).toBe('rust');
    expect(chooseCkgEngine({ env: 'auto', binaryPath: '/bin/buddy-memory', snapshotLoadable: true, ...ready })).toBe('rust');
    expect(chooseCkgEngine({ env: '', binaryPath: '/bin/buddy-memory', snapshotLoadable: true, ...ready })).toBe('rust');
    expect(chooseCkgEngine({ env: undefined, binaryPath: null, snapshotLoadable: true, ...ready })).toBe('ts');
    expect(chooseCkgEngine({ env: 'auto', binaryPath: '/bin/buddy-memory', snapshotLoadable: false, ...ready })).toBe('ts');
    expect(chooseCkgEngine({ env: 'auto', binaryPath: '/bin/buddy-memory', snapshotLoadable: true })).toBe('ts');
  });

  it('treats a binary as semantically ready only with the embeddings marker and a model file', () => {
    const bin = join(work, 'marked-buddy-memory');
    const model = join(work, 'model.onnx');
    writeFileSync(bin, `prefix ${'buddy-memory-embeddings-onnx'} suffix`);
    writeFileSync(model, 'fixture-onnx');
    expect(buddyMemorySemanticReady(bin, { BUDDY_MEMORY_EMBED_MODEL: model })).toBe(true);
    expect(buddyMemorySemanticReady(bin, { BUDDY_MEMORY_EMBED_MODEL: join(work, 'missing.onnx') })).toBe(false);
    writeFileSync(bin, '#!/bin/sh\necho no-marker\n');
    expect(buddyMemorySemanticReady(bin, { BUDDY_MEMORY_EMBED_MODEL: model })).toBe(false);
    expect(engineHybridResponseIsSemantic([{ id: 'a' }])).toBe(false);
    expect(engineHybridResponseIsSemantic({ semantic: false, results: [] })).toBe(false);
    expect(engineHybridResponseIsSemantic({ semantic: true, results: [{ id: 'a' }] })).toBe(true);
    expect(engineHybridResults<{ id: string }>({ semantic: true, results: [{ id: 'a' }] })).toEqual([{ id: 'a' }]);
  });

  it('honours explicit rust/ts and still lets the caller fall back on error', () => {
    expect(chooseCkgEngine({ env: 'rust', binaryPath: null, snapshotLoadable: false })).toBe('rust');
    expect(chooseCkgEngine({ env: 'TS', binaryPath: '/bin/buddy-memory', snapshotLoadable: true })).toBe('ts');
    expect(chooseCkgEngine({ env: 'off', binaryPath: '/bin/buddy-memory', snapshotLoadable: true })).toBe('ts');
    expect(chooseCkgEngine({ env: 'false', binaryPath: '/bin/buddy-memory', snapshotLoadable: true })).toBe('ts');
  });
});
