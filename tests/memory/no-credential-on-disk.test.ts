/** No memory store may keep a credential in clear on disk. All values are fake. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LessonsTracker } from '../../src/agent/lessons-tracker.js';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';
import { KnowledgeGraph } from '../../src/memory/knowledge-graph.js';
import { MemoryCandidateQueue } from '../../src/memory/memory-candidate-queue.js';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';
import { makeTmpDir, removeTestDirAsync } from '../helpers/tmp.js';

const FAKE = {
  github: 'ghp_' + 'a'.repeat(36),
  githubFine: 'github_pat_' + 'B1'.repeat(20),
  openai: 'sk-proj-' + 'a1'.repeat(15),
  xai: 'xai-' + 'b2'.repeat(15),
  aws: 'AKIA' + 'ABCD'.repeat(4),
};

const allText = (dir: string): string => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'latin1')).join('\n');

describe('credentials never reach a memory file', () => {
  let dir: string;
  let memory: PersistentMemoryManager;

  beforeEach(async () => {
    dir = makeTmpDir('no-credential-');
    memory = new PersistentMemoryManager({
      projectMemoryPath: path.join(dir, 'project.md'), userMemoryPath: path.join(dir, 'user.md'),
    });
    await memory.initialize();
  });
  afterEach(() => removeTestDirAsync(dir));

  it.each(Object.entries(FAKE))('remember refuses a %s credential', async (_name, value) => {
    await expect(memory.remember('ci access', `use ${value} for CI`, { scope: 'project' })).rejects.toThrow(/credential/);
    expect(allText(dir)).not.toContain(value);
  });

  it('remember keeps ordinary facts, including look-alikes', async () => {
    const facts = {
      commit: 'fixed in 3fb4381f5e9c25cb5728864fc519a217b8ab4859',
      place: 'sources live in /home/someone/project',
      slug: 'branch task-management-system-for-the-office',
      rule: 'the API key comes from OPENAI_API_KEY',
    };
    for (const [key, value] of Object.entries(facts)) await memory.remember(key, value, { scope: 'project' });
    for (const [key, value] of Object.entries(facts)) expect(memory.recall(key)).toContain(value);
  });

  it('a value edited while accepting a candidate is checked again', async () => {
    const queue = new MemoryCandidateQueue(dir, memory);
    const { candidate } = queue.propose({ key: 'ci access', value: 'the token is in the vault' });
    await expect(queue.accept(candidate.id, { reviewedBy: 'someone', value: FAKE.github })).rejects.toThrow(/credential/);
    expect(allText(dir)).not.toContain(FAKE.github);
    await queue.accept(candidate.id, { reviewedBy: 'someone' });
    expect(allText(dir)).toContain('the token is in the vault');
  });

  it('EnhancedMemory masks a credential and keeps the rest', async () => {
    const store = new EnhancedMemory({ dataDir: path.join(dir, 'enhanced'), embeddingEnabled: false, useSQLite: false });
    await store.store({
      type: 'fact', content: `CI uses ${FAKE.aws} on Mondays`, summary: FAKE.github, metadata: { note: FAKE.openai },
    });
    await store.storeSummary({ sessionId: 's', summary: `used ${FAKE.xai}`, topics: [], messageCount: 1 });
    const written = allText(dir);
    for (const value of Object.values(FAKE)) expect(written).not.toContain(value);
    expect(written).toContain('on Mondays');
    store.dispose();
  });

  it('masks tags, topics and every metadata field, and keeps their shape', async () => {
    const store = new EnhancedMemory({ dataDir: path.join(dir, 'fields'), embeddingEnabled: false, useSQLite: false });
    const when = new Date();
    const saved = await store.store({
      type: 'fact', content: 'plain', tags: ['ci', FAKE.github],
      metadata: { nested: { list: [FAKE.aws, 3], when }, other: 'kept', bare: Object.assign(Object.create(null), { note: FAKE.openai }) },
    });
    expect(saved.metadata).toEqual({
      nested: { list: [expect.stringContaining('REDACTED'), 3], when }, other: 'kept', bare: { note: expect.stringContaining('REDACTED') },
    });
    expect(saved.tags[0]).toBe('ci');
    await store.storeSummary({ sessionId: 's', summary: 'plain', topics: ['ci', FAKE.xai], messageCount: 1 });
    for (const value of Object.values(FAKE)) expect(allText(dir)).not.toContain(value);
    store.dispose();
  });

  it('a lesson holding a credential is refused, by add and by update', async () => {
    const lessons = new LessonsTracker(dir, { projectPath: path.join(dir, 'lessons.md'), globalPath: path.join(dir, 'global.md') });
    expect(() => lessons.add('RULE', `use ${FAKE.github} for CI`)).toThrow(/credential/);
    expect(() => lessons.add('RULE', 'use the CI token', 'manual', FAKE.openai)).toThrow(/credential/);
    const kept = lessons.add('RULE', 'the CI token comes from CI_TOKEN');
    await expect(lessons.update(kept.id, { content: `use ${FAKE.github}` })).rejects.toThrow(/credential/);
    await expect(lessons.update(kept.id, { context: FAKE.openai })).rejects.toThrow(/credential/);
    await lessons.whenWritesComplete();
    expect(allText(dir)).toContain('comes from CI_TOKEN');
    for (const value of Object.values(FAKE)) expect(allText(dir)).not.toContain(value);
  });

  it('the knowledge graph does not learn a credential from a message', async () => {
    const graph = new KnowledgeGraph(dir);
    graph.extractFromMessageDeduped(`I use ${FAKE.github} for CI.`);
    graph.extractFromMessage(`I use ${FAKE.openai} for tests.`);
    graph.extractFromMessageDeduped('I use TypeScript for CI.');
    await graph.save();
    expect(allText(dir)).not.toMatch(/ghp_|sk-proj|redacted/i);
    expect(allText(dir)).toContain('typescript');
  });
});
