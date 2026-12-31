import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';

const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;
const HELD = '[{"id":"s","sessionId":"old","summary":"held","topics":[],"messageCount":1}]';
const idOf = (projectPath: string) => crypto.createHash('sha256').update(projectPath).digest('hex').slice(0, 16);

describe.runIf(posixUser)('long term memory checking its files again', () => {
  let dir: string;
  let summaries: string;
  let index: string;
  const opened: EnhancedMemory[] = [];
  const open = async (dataDir = dir) => {
    const memory = new EnhancedMemory({ dataDir, useSQLite: false, embeddingEnabled: false });
    opened.push(memory);
    await memory.whenReady();
    return memory;
  };
  const projectFile = (projectPath: string) => path.join(dir, 'projects', `${idOf(projectPath)}.json`);
  const otherProject = () => {
    const file = projectFile('/other');
    fs.writeFileSync(file, JSON.stringify({ projectId: idOf('/other'), projectPath: '/other', name: 'other',
      languages: [], frameworks: [], conventions: [], memories: [] }));
    fs.chmodSync(file, 0o000);
  };
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'em-recheck-'));
    summaries = path.join(dir, 'summaries.json');
    index = path.join(dir, 'memory-index.json');
    const first = await open();
    await first.store({ type: 'fact', content: 'kept fact', importance: 0.9 });
    first.dispose();
    await first.flush();
    opened.pop();
    fs.writeFileSync(summaries, HELD);
  });
  afterEach(async () => {
    fs.chmodSync(dir, 0o700);
    for (const memory of opened.splice(0)) {
      memory.dispose();
      await memory.flush();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('loads a file that became readable while another one is still closed', async () => {
    otherProject();
    fs.chmodSync(summaries, 0o000);
    const memory = await open();
    fs.chmodSync(summaries, 0o600);
    await memory.store({ type: 'fact', content: 'new fact' });
    expect(fs.readFileSync(summaries, 'utf8')).toContain('held');
    expect(fs.readFileSync(index, 'utf8')).toContain('new fact');
  });

  it('protects unread root files even with a trailing separator', async () => {
    fs.chmodSync(summaries, 0o000);
    const memory = await open(dir + path.sep);
    await expect(memory.store({ type: 'fact', content: 'new fact' })).rejects.toThrow(/could not be read/);
    fs.chmodSync(summaries, 0o600);
    expect(fs.readFileSync(summaries, 'utf8')).toBe(HELD);
  });

  it('refuses every concurrent write while a file is closed', async () => {
    fs.chmodSync(summaries, 0o000);
    const memory = await open();
    const before = fs.readFileSync(index, 'utf8');
    const results = await Promise.allSettled(
      ['one', 'two', 'three'].map((content) => memory.store({ type: 'fact', content })),
    );
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(fs.readFileSync(index, 'utf8')).toBe(before);
    expect((await memory.recall({})).map((entry) => entry.content)).toEqual(['kept fact']);
  });

  it('writes no summary when the current project cannot be read', async () => {
    otherProject();
    const memory = await open();
    await memory.setProjectContext('/current');
    fs.chmodSync(projectFile('/current'), 0o000);
    await expect(memory.storeSummary({ sessionId: 'new', summary: 'later', topics: [], messageCount: 1 }))
      .rejects.toThrow(/could not be read/);
    expect(fs.readFileSync(summaries, 'utf8')).toBe(HELD);
  });

  it('keeps one copy of one damaged content', async () => {
    const profile = path.join(dir, 'user-profile.json');
    fs.writeFileSync(profile, '{}');
    fs.chmodSync(profile, 0o000);
    fs.writeFileSync(summaries, '[{"summary":"cut');
    const memory = await open();
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await memory.recall({ query: 'kept' });
      expect(fs.readFileSync(summaries, 'utf8')).toBe('[{"summary":"cut');
    }
    const copies = fs.readdirSync(dir).filter((name) => name.startsWith('summaries.json.corrupt-'));
    expect(copies).toHaveLength(1);
  });

  it('still reads when the folder cannot take a copy, and writes once it can', async () => {
    fs.writeFileSync(summaries, '[{"summary":"cut');
    fs.chmodSync(dir, 0o500);
    const memory = await open();
    expect((await memory.recall({ query: 'kept' })).map((entry) => entry.content)).toEqual(['kept fact']);
    await expect(memory.store({ type: 'fact', content: 'new fact' })).rejects.toThrow(/could not be read/);
    expect(fs.readFileSync(summaries, 'utf8')).toBe('[{"summary":"cut');
    fs.chmodSync(dir, 0o700);
    await memory.store({ type: 'fact', content: 'new fact' });
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('summaries.json.corrupt-'))).toHaveLength(1);
  });

  it('keeps global writes separate when the projects folder cannot be listed', async () => {
    fs.chmodSync(path.join(dir, 'projects'), 0o000);
    try {
      const memory = await open();
      expect((await memory.recall({ query: 'kept' })).map((entry) => entry.content)).toEqual(['kept fact']);
      await memory.store({ type: 'fact', content: 'global' });
      expect(fs.readFileSync(index, 'utf8')).toContain('global');
      await expect(memory.store({ type: 'fact', content: 'local', projectId: 'local' }))
        .rejects.toThrow(/could not be read/);
    } finally {
      fs.chmodSync(path.join(dir, 'projects'), 0o700);
    }
  });
});
