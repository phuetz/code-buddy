import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const terminate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('tesseract.js', () => ({
  createWorker: async () => ({
    recognize: async () => { throw new Error('unreadable picture'); },
    terminate,
  }),
}));

import { LOCK_STALE_MS, tryAcquireExtractionLock } from '../../src/memory/background-extractor.js';
import { HybridMemorySearch } from '../../src/memory/hybrid-search.js';
import { OCRMemoryPipeline } from '../../src/memory/ocr-memory-pipeline.js';

describe('small memory faults', () => {
  let root = '';
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-faults-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('takes over an old unreadable extraction lock, not a fresh one', async () => {
    const lockPath = path.join(root, '.extraction.lock');
    fs.writeFileSync(lockPath, '');
    expect(await tryAcquireExtractionLock(lockPath)).toBeNull();
    const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(await tryAcquireExtractionLock(lockPath)).not.toBeNull();
  });

  it('does not remove a new lock taken after the one it saw was released', async () => {
    const lockPath = path.join(root, '.extraction.lock');
    fs.writeFileSync(lockPath, '');
    const stat = vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async () => {
      // Released, then taken by another worker, between our two looks.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, startedAt: new Date().toISOString() }));
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });
    expect(await tryAcquireExtractionLock(lockPath)).toBeNull();
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(1);
    stat.mockRestore();
  });

  it.each(['{}', '{"pid":1}', '{"pid":1,"startedAt":"never"}'])('ages a lock without a date by its file: %s', async (content) => {
    const lockPath = path.join(root, '.extraction.lock');
    fs.writeFileSync(lockPath, content);
    expect(await tryAcquireExtractionLock(lockPath)).toBeNull();
    const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(await tryAcquireExtractionLock(lockPath)).not.toBeNull();
  });

  it('gives the text of a result found only by meaning', () => {
    const search = new HybridMemorySearch();
    search.index([{ key: 'editor', value: 'prefers two spaces' }]);
    Object.assign(search, {
      embeddingProvider: {},
      documentEmbeddings: new Map([['editor', new Float32Array([1, 0])]]),
      queryEmbeddingCache: new Map([['indentation', new Float32Array([1, 0])]]),
    });
    expect(search.search('indentation')).toMatchObject([{ key: 'editor', value: 'prefers two spaces' }]);
  });

  it('stops the OCR worker when recognition fails', async () => {
    const image = path.join(root, 'shot.png');
    fs.writeFileSync(image, 'not a picture');
    const pipeline = new OCRMemoryPipeline(path.join(root, 'index.json'));
    Object.assign(pipeline, { generateEmbedding: async () => undefined });
    await pipeline.processImage(image);
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});
