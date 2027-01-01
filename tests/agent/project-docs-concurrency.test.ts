import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import * as executor from '../../src/agent/execution/agent-executor.js';
import { getDocsContextProvider, resetDocsContextProvider } from '../../src/docs/docs-context-provider.js';
import { PromptBuilder } from '../../src/services/prompt-builder.js';
import { PromptCacheManager } from '../../src/optimization/prompt-cache.js';

function project(title?: string) {
  const root = mkdtempSync(join(homedir(), 'docs-project-'));
  if (title) {
    const dir = join(root, '.codebuddy', 'docs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'architecture.md'), `# Architecture\n\n${title}`);
    writeFileSync(join(dir, 'guide.md'), '# Testing\n\nVitest guide');
  }
  return root;
}

function builder() {
  return new PromptBuilder({
    cwd: process.cwd(), yoloMode: false, memoryEnabled: false, morphEditorEnabled: false,
  }, new PromptCacheManager());
}

beforeEach(() => {
  resetDocsContextProvider();
  vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetDocsContextProvider();
});

it('keeps project_docs in both simultaneous agent prompts and reuses the loaded index', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(project('Alpine'));
  const load = vi.spyOn(getDocsContextProvider(), 'loadDocsIndex');
  const agents = [1, 2].map(() => new CodeBuddyAgent('simulation', undefined, 'gpt-5.5', undefined, false));
  try {
    await Promise.all(agents.map(agent => agent.systemPromptReady));
    for (const agent of agents) {
      expect.soft(agent.getSystemPrompt()).toContain('<project_docs>');
      expect.soft(agent.getSystemPrompt()).toContain('Alpine');
    }
    load.mockClear();
    await builder().getProjectDocs();
    expect(load).not.toHaveBeenCalled();
  } finally {
    for (const agent of agents) agent.releaseInstanceResources();
  }
}, 60_000);

it('publishes the whole refreshed index at once and makes concurrent readers wait', async () => {
  const root = project('Alpine');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const prompts = builder();
  const docs = await prompts.getProjectDocs();
  writeFileSync(join(root, '.codebuddy', 'docs', 'architecture.md'), '# Architecture\n\nBoreal');
  const refresh = docs.loadDocsIndex(root);
  expect.soft(docs.getArchitectureSummary()).toContain('Alpine');
  const snapshots = await Promise.all([prompts, builder()].map(async p => {
    const current = await p.getProjectDocs();
    return [current.isLoaded, current.getArchitectureSummary(), current.getRelevantContext('Testing')];
  }));
  await refresh;
  for (const snapshot of snapshots) {
    expect(snapshot).toEqual([true, expect.stringContaining('Boreal'), expect.stringContaining('Vitest')]);
  }
});

it.each([true, false])('rejects a superseded load when the new root has pages = %s', async hasDocs => {
  const docs = getDocsContextProvider();
  const first = project('Alpine');
  const second = project(hasDocs ? 'Boreal' : undefined);
  const obsolete = docs.loadDocsIndex(first);
  const latest = docs.loadDocsIndex(second);
  await expect.soft(obsolete).rejects.toThrow(/project changed/i);
  await latest;
  expect(docs.projectRoot).toBe(second);
  expect(docs.isLoaded).toBe(hasDocs);
  expect(docs.getArchitectureSummary()).toEqual(hasDocs ? expect.stringContaining('Boreal') : '');
  expect(docs.getArchitectureSummary()).not.toContain('Alpine');
});

// Exercise the turn entry point without running a model or dispatching tools.
function firstTurn(prompts: PromptBuilder) {
  const agent = Object.create(CodeBuddyAgent.prototype) as {
    promptBuilder: PromptBuilder;
    _dmProviderWired: boolean;
    wireDocsProvider(): Promise<void>;
    ensureDecisionMemoryProvider(): void;
  };
  agent.promptBuilder = prompts;
  agent._dmProviderWired = true;
  const wire = vi.spyOn(agent, 'wireDocsProvider');
  return () => {
    const previous = process.env.NODE_ENV;
    vi.stubEnv('NODE_ENV', 'production');
    try { agent.ensureDecisionMemoryProvider(); } finally { vi.stubEnv('NODE_ENV', previous); }
    return wire.mock.results.at(-1)?.value;
  };
}

it('wires the executor when the first turn and the query prompt request docs together', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(project('Alpine'));
  const wire = vi.spyOn(executor, 'setDocsContextProvider');
  const prompts = builder();
  const wiring = firstTurn(prompts)();
  expect(process.env.CODEBUDDY_DISABLE_MCP).toBe('true');
  const docs = await prompts.getProjectDocs();
  expect(docs.getArchitectureSummary()).toContain('Alpine');
  await wiring;
  expect(wire).toHaveBeenCalledTimes(1);
  expect(wire.mock.calls[0]?.[0]('Testing')).toContain('Vitest');
});

it('retries docs wiring after a transient failure without repeating other providers', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(project('Alpine'));
  const wire = vi.spyOn(executor, 'setDocsContextProvider');
  const prompts = builder();
  const get = vi.spyOn(prompts, 'getProjectDocs').mockRejectedValueOnce(new Error('transient'));
  const other = vi.spyOn(executor, 'setDecisionContextProvider');
  const turn = firstTurn(prompts);
  await turn();
  expect(other).not.toHaveBeenCalled();
  expect(wire).not.toHaveBeenCalled();
  await turn();
  expect(wire).toHaveBeenCalledTimes(1);
  await turn();
  expect(other).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(2);
  expect(wire.mock.calls[0]?.[0]('Testing')).toContain('Vitest');
  vi.mocked(process.cwd).mockReturnValue(project());
  expect(wire.mock.calls[0]?.[0]('Testing')).toBeNull();
});

it('refreshes an empty index after generation and reuses the regenerated pages', async () => {
  const root = project();
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const prompts = builder();
  const docs = await prompts.getProjectDocs();
  expect(docs.isLoaded).toBe(false);
  const { runDocsPipeline } = await import('../../src/docs/docs-pipeline.js');
  const { KnowledgeGraph } = await import('../../src/knowledge/knowledge-graph.js');
  const generate = () => runDocsPipeline(new KnowledgeGraph(), { cwd: root, incremental: true });
  await generate();
  expect(docs.getArchitectureSummary()).not.toBe('');
  const load = vi.spyOn(docs, 'loadDocsIndex');
  await generate();
  await builder().getProjectDocs();
  expect(load).toHaveBeenCalledTimes(1);
});

it('waits for a competing refresh after generation overtakes an empty scan', async () => {
  const root = project();
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const { runDocsPipeline } = await import('../../src/docs/docs-pipeline.js');
  const { KnowledgeGraph } = await import('../../src/knowledge/knowledge-graph.js');
  const docs = getDocsContextProvider();
  const index = docs as unknown as { buildIndex(root: string, revision: number): Promise<void> };
  const build = index.buildIndex.bind(docs);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(index, 'buildIndex').mockImplementationOnce(async (dir, revision) => {
    await build(dir, revision);
    await hold;
  });
  const first = docs.loadDocsIndex(root);
  // Register this reader before the pipeline joins the first scan.
  const reader = first.then(() => docs.loadDocsIndex(root));
  const load = docs.loadDocsIndex.bind(docs);
  const join = vi.spyOn(docs, 'loadDocsIndex').mockImplementationOnce(dir => {
    const pending = load(dir);
    release();
    return pending;
  });
  try {
    await runDocsPipeline(new KnowledgeGraph(), { cwd: root, incremental: true });
    expect(join).toHaveBeenCalledWith(root);
    expect(docs.loadingRoot).toBeUndefined();
    expect(docs.getArchitectureSummary()).not.toBe('');
  } finally { release(); await reader; }
});
