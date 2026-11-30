/**
 * Phase d.22 — verify that `ToolSelectionStrategy.selectToolsForQuery()`
 * honors `maxTools` + `alwaysInclude` overrides passed via the options
 * argument. The agent-executor now passes a tighter set when the active
 * model has `promptProfile: 'lite'` (Ollama qwen / llama / deepseek).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodeBuddyTool } from '../../../src/codebuddy/client.js';

function makeTool(name: string): CodeBuddyTool {
  return {
    type: 'function',
    function: {
      name,
      description: `${name} tool`,
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  };
}

function makeSelection(toolNames: string[]) {
  return {
    selectedTools: toolNames.map(makeTool),
    classification: { categories: [], confidence: 0 },
    scores: new Map<string, number>(),
    originalTokens: 0,
    reducedTokens: 0,
  };
}

const ragMock = vi.hoisted(() => ({
  getRelevantToolsMock: vi.fn(async (_query: string, _opts: { maxTools?: number; useRAG?: boolean; alwaysInclude?: string[]; modelName?: string }) => ({
    selectedTools: [],
    classification: { categories: [], confidence: 0 },
    scores: new Map<string, number>(),
    originalTokens: 0,
    reducedTokens: 0,
  })),
  getAllCodeBuddyToolsMock: vi.fn(async () => []),
  getSkillAugmentedToolsMock: vi.fn((tools: unknown) => tools),
  classifyQueryMock: vi.fn(() => ({ categories: ['general'], confidence: 0.5 })),
}));

vi.mock('../../../src/codebuddy/tools.js', () => ({
  getRelevantTools: ragMock.getRelevantToolsMock,
  getAllCodeBuddyTools: ragMock.getAllCodeBuddyToolsMock,
  getSkillAugmentedTools: ragMock.getSkillAugmentedToolsMock,
  classifyQuery: ragMock.classifyQueryMock,
}));

vi.mock('../../../src/optimization/prompt-cache.js', () => ({
  getPromptCacheManager: () => ({ cacheTools: vi.fn() }),
}));

vi.mock('../../../src/tools/tool-selector.js', () => ({
  getToolSelector: () => ({
    getMetrics: () => ({}),
    getMostMissedTools: () => [],
    getCacheStats: () => ({ classificationCache: { size: 0 }, selectionCache: { size: 0 } }),
    resetMetrics: () => {},
    clearAllCaches: () => {},
  }),
  recordToolRequest: vi.fn(),
  formatToolSelectionMetrics: () => '',
}));

import { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import { HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE } from '../../../src/config/headless-local-prompt.js';

describe('ToolSelectionStrategy lite-profile overrides', () => {
  beforeEach(() => {
    ragMock.getRelevantToolsMock.mockReset();
    ragMock.getRelevantToolsMock.mockImplementation(async () => makeSelection([]));
    ragMock.getAllCodeBuddyToolsMock.mockReset();
    ragMock.getAllCodeBuddyToolsMock.mockResolvedValue([]);
  });

  it.each([
    'Crée preuve.txt contenant ok puis committe preuve.txt',
    'Commit the requested file',
    'Fais un commit des modifications',
    'git status puis git add -- preuve.txt',
  ])('exposes native git for a commit request even on a small tool budget: %s', async query => {
    ragMock.getRelevantToolsMock.mockImplementation(async (_query, options) =>
      makeSelection(options.alwaysInclude ?? []));
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    const result = await strategy.selectToolsForQuery(query, {
      maxTools: 5, alwaysInclude: ['view_file', 'create_file', 'bash', 'tool_search'],
    });
    expect(result.tools.map(tool => tool.function.name)).toContain('git');
    const restricted = await strategy.selectToolsForQuery(query, {
      allowedToolNames: ['view_file'],
    });
    expect(restricted.tools.map(tool => tool.function.name)).toEqual(['view_file']);
  });

  it('regression Haiku: native sessions use bounded query selection and retain file tools', async () => {
    const strategy = new ToolSelectionStrategy();
    const options = { stableSession: {}, modelName: 'claude-haiku-5-5', maxTools: 8 };
    ragMock.getAllCodeBuddyToolsMock.mockResolvedValue(
      Array.from({ length: 227 }, (_, index) => makeTool(`catalogue_${index}`)),
    );
    ragMock.getRelevantToolsMock.mockResolvedValue(makeSelection(['tool_search', 'view_file']));
    const result = await strategy.selectToolsForQuery('3 boîtes de 4 vis et 2 boîtes de 6', options);
    expect(ragMock.getRelevantToolsMock).toHaveBeenCalled();
    expect(result.tools.length).toBeLessThanOrEqual(8);
    strategy.clearCache();
    const file = await strategy.selectToolsForQuery('Lis stock.csv avec view_file', options);
    expect(file.tools.map(t => t.function.name)).toContain('view_file');
  });

  it('native selection is stable within a turn and changes for the next query', async () => {
    const strategy = new ToolSelectionStrategy();
    const options = { stableSession: {}, modelName: 'claude-sonnet-5-5' };
    ragMock.getRelevantToolsMock.mockResolvedValue(makeSelection(['view_file', 'tool_search']));
    const first = await strategy.selectToolsForQuery('lis README', options);
    strategy.cacheTools(first.tools, options.modelName);
    ragMock.getRelevantToolsMock.mockResolvedValue(makeSelection(['search', 'late_mcp']));
    expect((await strategy.selectToolsForQuery('lis README', options)).tools).toEqual(first.tools);
    strategy.clearCache();
    const next = await strategy.selectToolsForQuery('cherche autre chose', options);
    expect(next.tools.map(t => t.function.name)).toEqual(['late_mcp', 'search']);
  });

  it('a hard allowlist restricts native query selection', async () => {
    const strategy = new ToolSelectionStrategy();
    ragMock.getRelevantToolsMock.mockResolvedValue(makeSelection(['bash', 'view_file']));
    const result = await strategy.selectToolsForQuery('lecture seule', {
      stableSession: {}, modelName: 'claude-sonnet-5-5', allowedToolNames: ['view_file'],
    });
    expect(result.tools.map(t => t.function.name)).toEqual(['view_file']);
  });

  it.each([
    'Use code_exec and tools.call to read two files',
    'Use programmatic tool calling to combine results',
    'Teste le programatic tool calling',
    'Utilise le programmatic tool calling pour lire deux fichiers',
    'Utilise la programmation des outils pour calculer un total',
  ])('keeps explicit programmatic orchestration callable: %s', async query => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery(query, { maxTools: 5, alwaysInclude: ['view_file', 'bash', 'search'] });
    expect(ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude).toContain('code_exec');
  });

  it('keeps skill inventory and reading available on lite profiles', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('Utilise le skill qa-developer', {
      maxTools: 5, alwaysInclude: ['view_file', 'bash', 'search'],
    });
    expect(ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude).toEqual(
      expect.arrayContaining(['skills_list', 'skill_view']),
    );
  });

  it('passes the caller-supplied maxTools=5 and compact coding core to RAG when promptProfile=lite', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('hello world', {
      maxTools: 5,
      alwaysInclude: [...HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE],
    });

    expect(ragMock.getRelevantToolsMock).toHaveBeenCalledTimes(1);
    const callArgs = ragMock.getRelevantToolsMock.mock.calls[0]!;
    expect(callArgs[1]).toMatchObject({
      maxTools: 5,
      alwaysInclude: [
        'view_file',
        'bash',
        'search',
        'tool_search',
        'create_file',
        'str_replace_editor',
        'restore_context',
      ],
    });
  });

  it('always includes exact context recovery even when the caller overrides the core set', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('continue from the compact result', {
      maxTools: 3,
      alwaysInclude: ['view_file'],
    });

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toEqual(['view_file', 'restore_context']);
  });

  it('force-includes local-first video understanding for a bare shared YouTube URL', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery(
      'https://youtu.be/pmQKXepA0-c?si=oElRE50jo6Ymd31c',
      { alwaysInclude: ['web_search'] },
    );

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toEqual([
      'web_search',
      'restore_context',
      'understand_video',
    ]);
  });

  it('force-includes design_system only for the marked App Studio build prompt', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    const result = await strategy.selectToolsForQuery(
      'COMMENCE ta réponse par un plan de développement dans un bloc ```plan\n' +
        'Applique le style avec l’outil `design_system`.',
      { alwaysInclude: ['view_file'] },
    );

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toEqual(['view_file', 'restore_context', 'design_system']);
    expect(result.tools.map(tool => tool.function.name)).toContain('design_system');
  });

  it('keeps the non-Studio selection requirements unchanged when design_system is mentioned', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('Explique le tool `design_system`.', {
      alwaysInclude: ['view_file'],
    });

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toEqual(['view_file', 'restore_context']);
  });

  it('keeps web verification available for YouTube links on lite overrides', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery(
      'https://youtube.com/shorts/pmQKXepA0-c',
      { maxTools: 5, alwaysInclude: ['view_file', 'bash', 'search'] },
    );

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toEqual([
      'view_file',
      'bash',
      'search',
      'restore_context',
      'understand_video',
      'web_search',
    ]);
  });

  it('does not add video understanding to unrelated web links', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('https://example.com/article', {
      alwaysInclude: ['web_search'],
    });

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toEqual(['web_search', 'restore_context']);
  });

  it.each([
    ['Quelle est la météo à Paris ?', 'weather'],
    ['Donne-moi les actualités', 'web_search'],
    ['Où en est la bourse et le CAC 40 ?', 'stock_quote'],
  ])('force-includes the live-data tool for a short voice intent: %s', async (query, tool) => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery(query, {
      maxTools: 5,
      alwaysInclude: ['view_file', 'bash', 'search'],
    });

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toContain(tool);
  });

  it('keeps the default 15-tool budget when no override is passed', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('hello world');

    const callArgs = ragMock.getRelevantToolsMock.mock.calls[0]!;
    expect(callArgs[1]?.maxTools).toBe(15);
  });

  it('fails open with the complete tool set when RAG selection throws', async () => {
    ragMock.getRelevantToolsMock.mockRejectedValueOnce(new Error('selector unavailable'));
    ragMock.getAllCodeBuddyToolsMock.mockResolvedValueOnce([
      makeTool('view_file'),
      makeTool('design_system'),
    ]);

    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    const result = await strategy.selectToolsForQuery('build an app');

    expect(result.selection).toBeNull();
    expect(result.tools.map(tool => tool.function.name)).toEqual(['view_file', 'design_system']);
  });

  it('continues without tools when RAG and its complete fallback both throw', async () => {
    ragMock.getRelevantToolsMock.mockRejectedValueOnce(new Error('selector unavailable'));
    ragMock.getAllCodeBuddyToolsMock.mockRejectedValueOnce(new Error('registry unavailable'));

    const strategy = new ToolSelectionStrategy({ enableCaching: false });

    await expect(strategy.selectToolsForQuery('build an app')).resolves.toMatchObject({
      tools: [],
      selection: null,
    });
  });

  it('drops memory-tool inclusions from alwaysInclude on lite override', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('hi', {
      maxTools: 5,
      alwaysInclude: ['view_file', 'bash', 'search'],
    });

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    // No memory/lessons tools — the LLM on a lite model can't call them
    // and would hallucinate JSON instead.
    expect(alwaysInclude).not.toContain('remember');
    expect(alwaysInclude).not.toContain('memory_propose');
    expect(alwaysInclude).not.toContain('lessons_add');
    expect(alwaysInclude).not.toContain('lessons_search');
  });

  it('default config STILL force-includes memory tools (rich/standard profiles)', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('hello');

    const alwaysInclude = ragMock.getRelevantToolsMock.mock.calls[0]![1]?.alwaysInclude;
    expect(alwaysInclude).toContain('remember');
    expect(alwaysInclude).toContain('memory_propose');
    expect(alwaysInclude).toContain('lessons_add');
    expect(alwaysInclude).toContain('lessons_search');
    expect(alwaysInclude).toContain('restore_context');
  });

  it('options object can override maxTools without overriding alwaysInclude', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    await strategy.selectToolsForQuery('hi', { maxTools: 7 });

    const callArgs = ragMock.getRelevantToolsMock.mock.calls[0]!;
    expect(callArgs[1]?.maxTools).toBe(7);
    // alwaysInclude falls back to the strategy's default (with memory tools)
    expect(callArgs[1]?.alwaysInclude).toContain('remember');
    expect(callArgs[1]?.alwaysInclude).toContain('memory_propose');
  });

  it('filters model-facing schemas using the active model tool config', async () => {
    ragMock.getRelevantToolsMock.mockResolvedValueOnce(
      makeSelection(['view_file', 'browser', 'screenshot', 'computer_control']),
    );

    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    const result = await strategy.selectToolsForQuery('inspect the browser screenshot', {
      modelName: 'qwen3:8b',
      alwaysInclude: ['view_file', 'browser', 'screenshot', 'computer_control'],
    });

    expect(result.tools.map(tool => tool.function.name)).toEqual(['view_file']);
    expect(result.selection?.selectedTools.map(tool => tool.function.name)).toEqual(['view_file']);
  });

  it('applies a hard allowlist after relevance selection', async () => {
    ragMock.getRelevantToolsMock.mockResolvedValueOnce(
      makeSelection(['self_describe', 'view_file', 'bash', 'web_search', 'code_explorer_ask']),
    );
    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    const result = await strategy.selectToolsForQuery('inspect your own code', {
      allowedToolNames: ['self_describe', 'view_file'],
    });

    expect(result.tools.map(tool => tool.function.name)).toEqual(['self_describe', 'view_file']);
    expect(result.selection?.selectedTools.map(tool => tool.function.name)).toEqual([
      'self_describe',
      'view_file',
    ]);
  });

  it('drops all model-facing schemas for chat-only model configs', async () => {
    ragMock.getRelevantToolsMock.mockResolvedValueOnce(
      makeSelection(['view_file', 'bash']),
    );

    const strategy = new ToolSelectionStrategy({ enableCaching: false });
    const result = await strategy.selectToolsForQuery('run a command', {
      modelName: 'qwen2.5-coder:7b',
    });

    expect(result.tools).toEqual([]);
    expect(result.selection?.selectedTools).toEqual([]);
  });

  it('keeps forced chat-only schemas for lab probes while still applying capability filters', async () => {
    const previous = process.env.GROK_FORCE_TOOLS;
    process.env.GROK_FORCE_TOOLS = 'true';
    try {
      ragMock.getRelevantToolsMock.mockResolvedValueOnce(
        makeSelection(['view_file', 'bash', 'browser', 'screenshot']),
      );

      const strategy = new ToolSelectionStrategy({ enableCaching: false });
      const result = await strategy.selectToolsForQuery('force a local probe', {
        modelName: 'qwen2.5-coder:7b',
      });

      expect(result.tools.map(tool => tool.function.name)).toEqual(['view_file', 'bash']);
    } finally {
      if (previous === undefined) delete process.env.GROK_FORCE_TOOLS;
      else process.env.GROK_FORCE_TOOLS = previous;
    }
  });

  it('does not reuse cached model-facing schemas across model configs', async () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: true });
    strategy.cacheTools([makeTool('view_file'), makeTool('browser')], 'gpt-4o');
    ragMock.getRelevantToolsMock.mockResolvedValueOnce(
      makeSelection(['view_file', 'browser']),
    );

    const result = await strategy.selectToolsForQuery('browse locally', {
      modelName: 'qwen3:8b',
    });

    expect(result.fromCache).toBe(false);
    expect(ragMock.getRelevantToolsMock).toHaveBeenCalledTimes(1);
    expect(result.tools.map(tool => tool.function.name)).toEqual(['view_file']);
  });

  it('enables web search for internet automation and current docs queries', () => {
    const strategy = new ToolSelectionStrategy({ enableCaching: false });

    expect(strategy.shouldUseSearchFor('automatiser tout ce qui est acces internet')).toBe(true);
    expect(strategy.shouldUseSearchFor('etudie Stagehand Browserbase')).toBe(true);
    expect(strategy.shouldUseSearchFor('lire la documentation Mem0 node')).toBe(true);
    expect(strategy.shouldUseSearchFor('https://github.com/browserbase/stagehand')).toBe(true);
  });
});

describe('tool selection cache scoping (multi-round, not cross-turn)', () => {
  it('serves the cache for the SAME query but re-selects for a new query', async () => {
    const { ToolSelectionStrategy } = await import('../../../src/agent/execution/tool-selection-strategy.js');
    const strategy = new ToolSelectionStrategy({ useRAG: false, enableCaching: true });

    const first = await strategy.selectToolsForQuery('lance pwd en bash');
    expect(first.fromCache).toBe(false);
    strategy.cacheTools([makeTool('bash'), makeTool('view_file')], 'gpt-5.5');

    // Rounds 2..N of the SAME turn (same query) → cache hit.
    const sameTurn = await strategy.selectToolsForQuery('lance pwd en bash', { modelName: 'gpt-5.5' });
    expect(sameTurn.fromCache).toBe(true);

    // A NEW user query must never inherit the previous turn's selection.
    const newTurn = await strategy.selectToolsForQuery('synthétise un épisode avec text_to_speech', { modelName: 'gpt-5.5' });
    expect(newTurn.fromCache).toBe(false);
  });
});
