/** What a project stores does not appear in the prompt of another one. */
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDatabaseManager, resetDatabaseManager } from '../../src/database/database-manager.js';
import { resetMemoryRepository } from '../../src/database/repositories/memory-repository.js';
import { getDecisionMemory, resetDecisionMemory } from '../../src/memory/decision-memory.js';
import { getEnhancedMemory, resetEnhancedMemory, type EnhancedMemory } from '../../src/memory/enhanced-memory.js';
import { makeTmpDir, removeTestDirAsync } from '../helpers/tmp.js';

describe.each([['JSON store', false], ['SQLite store', true]])('project boundary (%s)', (_name, useSQLite) => {
  let dir: string;
  let memory: EnhancedMemory;
  const projectA = path.resolve('/work/project-a');
  const projectB = path.resolve('/work/project-b');
  const context = () => memory.buildContext({ includeProject: true, includePreferences: true, includeRecentSummaries: true });

  const open = () => getEnhancedMemory({ dataDir: path.join(dir, 'memory'), embeddingEnabled: false, useSQLite });

  beforeEach(async () => {
    dir = makeTmpDir('project-boundary-');
    resetEnhancedMemory();
    resetDecisionMemory();
    if (useSQLite) await getDatabaseManager({ dbPath: path.join(dir, 'qa.db') }).initialize();
    memory = open();
    await memory.setProjectContext(projectA);
    await memory.store({ type: 'fact', content: 'alpha-fact about the client', importance: 0.9 });
    await memory.store({ type: 'preference', content: 'pref-everywhere short answers', importance: 0.9 });
    await memory.store({ type: 'fact', content: 'nick: user-note', tags: ['nick', 'user'], metadata: { commandMemoryOwner: 'x' }, importance: 0.9 });
    await memory.storeSummary({ sessionId: 's', summary: 'alpha-summary', topics: [], messageCount: 2 });
    await getDecisionMemory().persistDecisions([{
      id: 'd', choice: 'alpha-decision', alternatives: [], rationale: 'r', context: 'c', confidence: 0.9, tags: [], timestamp: new Date(),
    }]);
  });
  afterEach(async () => {
    await memory.flush();
    resetEnhancedMemory();
    resetDecisionMemory();
    if (useSQLite) {
      resetMemoryRepository();
      resetDatabaseManager();
    }
    await removeTestDirAsync(dir);
  });

  it('hides the facts, summaries and decisions of another project', async () => {
    await memory.setProjectContext(projectB);
    expect(await context()).not.toContain('alpha-');
    expect(await memory.buildContext({ query: 'alpha client', rankByQuery: true })).not.toContain('alpha-');
    expect(await memory.recall({ query: 'alpha' })).toEqual([]);
    expect(await getDecisionMemory().findRelevantDecisions('alpha')).toEqual([]);
  });

  it('keeps them in their own project, and preferences and user notes everywhere', async () => {
    for (const project of [projectB, projectA]) {
      await memory.setProjectContext(project);
      expect(await context()).toContain('pref-everywhere');
      expect(await context()).toContain('user-note');
    }
    const own = await context();
    expect(own).toContain('alpha-fact');
    expect(own).toContain('alpha-summary');
    expect(await getDecisionMemory().findRelevantDecisions('alpha')).toHaveLength(1);
    await memory.setProjectContext(projectB);
    expect((await memory.recall({ query: 'alpha', allProjects: true })).length).toBeGreaterThan(0);
  });
});
