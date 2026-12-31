import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureAndSaveTimelineSnapshot, restoreTimelineSnapshot } from '../../src/sessions/timeline-snapshot.js';

describe('timeline snapshot file contents', () => {
  let directory: string;
  let cwd: string;
  let file: string;
  const capture = () => captureAndSaveTimelineSnapshot({ sessionId: 'snapshot', turn: 1, cwd, directory });

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-bytes-'));
    cwd = path.join(directory, 'tree');
    file = path.join(cwd, 'nested', 'file.bin');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'original');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  it.each(['instant', 'files', undefined] as const)('restores exact bytes in mode %s', (mode) => {
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
    fs.writeFileSync(file, bytes);
    const snapshot = capture();
    expect(snapshot.files[0]?.path).toBe('nested/file.bin');
    fs.writeFileSync(file, 'changed');
    expect(restoreTimelineSnapshot(snapshot.id, directory, { mode }).success).toBe(true);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('does not publish a deletion when a file is locked', () => {
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((target, options) => {
      if (target === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return read(target, options);
    });
    expect(capture).toThrow('locked');
    expect(fs.readdirSync(directory)).toEqual(['tree']);
  });

  it('does not silently skip an unreadable directory', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('directory unavailable'), { code: 'EACCES' });
    });
    expect(capture).toThrow('directory unavailable');
  });

  it.each(['instant', undefined] as const)('reports an unreadable tree before any change in mode %s', (mode) => {
    const snapshot = capture();
    fs.writeFileSync(file, 'changed');
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('directory unavailable'), { code: 'EACCES' });
    });
    const result = restoreTimelineSnapshot(snapshot.id, directory, { mode });
    expect(result).toMatchObject({ found: true, success: false, restored: [] });
    expect(result.errors.join()).toContain('directory unavailable');
    expect(fs.readFileSync(file, 'utf8')).toBe('changed');
  });

  it('does not treat a missing child as an empty root', () => {
    const snapshot = capture();
    fs.writeFileSync(file, 'changed');
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('child missing'), { code: 'ENOENT' });
    });
    const result = restoreTimelineSnapshot(snapshot.id, directory, { mode: 'instant' });
    expect(result).toMatchObject({ found: true, success: false, restored: [] });
    expect(fs.readFileSync(file, 'utf8')).toBe('changed');
  });

  it('rolls back only newly created folders when mkdir returns a namespaced path', () => {
    const snapshot = capture();
    fs.renameSync(cwd, path.join(directory, 'old'));
    const mkdir = fs.mkdirSync;
    const dirname = path.dirname;
    const namespaced = process.platform === 'win32' ? path.toNamespacedPath
      : (p: string) => path.win32.toNamespacedPath(p.startsWith('/') ? 'C:' + p : p);
    if (process.platform !== 'win32') vi.spyOn(path, 'toNamespacedPath').mockImplementation(namespaced);
    vi.spyOn(fs, 'mkdirSync').mockImplementationOnce((target) => {
      mkdir(target, { recursive: true });
      return namespaced(cwd);
    });
    // Bound a regression even if the synchronous walk gets stuck at the root.
    let steps = 0;
    vi.spyOn(path, 'dirname').mockImplementation(p => {
      if (++steps > 100) throw new Error('unbounded parent walk');
      return dirname(p);
    });
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('stage failed'); });
    const removed = vi.spyOn(fs, 'rmdirSync');
    const result = restoreTimelineSnapshot(snapshot.id, directory, { mode: 'files' });
    expect(result.errors.join()).toContain('stage failed');
    expect(removed.mock.calls.map(([dir]) => dir)).toEqual([dirname(file), cwd]);
    expect(fs.existsSync(cwd)).toBe(false);
  });

  it.each(['instant', 'files', undefined] as const)('recreates a missing tree in mode %s', (mode) => {
    const snapshot = capture();
    fs.renameSync(cwd, path.join(directory, 'old'));
    expect(restoreTimelineSnapshot(snapshot.id, directory, { mode }).success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });

  it.each(['instant', undefined] as const)('preserves ambiguous legacy null entries in mode %s', (mode) => {
    const snapshot = capture();
    const target = path.join(directory, snapshot.id + '.json');
    const other = path.join(cwd, 'other.txt');
    fs.writeFileSync(other, 'changed');
    const files = [{ path: 'nested/file.bin', content: null }, { path: 'other.txt', content: 'saved' }];
    fs.writeFileSync(target, JSON.stringify({ ...snapshot, files }));
    const result = restoreTimelineSnapshot(snapshot.id, directory, { mode });
    expect(result).toMatchObject({ success: true, restored: ['other.txt'] });
    expect(fs.readFileSync(other, 'utf8')).toBe('saved');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });

  it('reads legacy text without interpreting it as encoded bytes', () => {
    const snapshot = capture();
    const text = 'YWJj';
    const target = path.join(directory, snapshot.id + '.json');
    const files = [
      { path: 'nested/file.bin', content: text },
      { path: 'encoded.bin', content: text, encoding: 'base64' },
    ];
    fs.writeFileSync(target, JSON.stringify({ ...snapshot, files }));
    expect(restoreTimelineSnapshot(snapshot.id, directory, { mode: 'instant' }).success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.readFileSync(path.join(cwd, 'encoded.bin'), 'utf8')).toBe('abc');
  });

  it('refuses a malformed file list instead of treating it as an empty tree', () => {
    const snapshot = capture();
    const target = path.join(directory, snapshot.id + '.json');
    fs.writeFileSync(target, JSON.stringify({ ...snapshot, files: '' }));
    expect(restoreTimelineSnapshot(snapshot.id, directory, { mode: 'instant' }).success).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });

  it('refuses invalid encoded data before removing any later files', () => {
    const snapshot = capture();
    const target = path.join(directory, snapshot.id + '.json');
    const files = [{ path: 'nested/file.bin', content: '!', encoding: 'base64' }];
    fs.writeFileSync(target, JSON.stringify({ ...snapshot, files }));
    const later = path.join(cwd, 'later');
    fs.writeFileSync(later, 'keep');
    expect(restoreTimelineSnapshot(snapshot.id, directory, { mode: 'instant' }).success).toBe(false);
    expect(fs.readFileSync(later, 'utf8')).toBe('keep');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });
});
