import { describe, expect, it, vi } from 'vitest';
import { TOOL_METADATA } from '../../src/tools/metadata.js';
import { ToolSelector } from '../../src/tools/tool-selector.js';
import { BM25Index, getToolSearchIndex } from '../../src/tools/tool-search.js';
import type { CodeBuddyTool } from '../../src/codebuddy/client.js';

const tools: CodeBuddyTool[] = TOOL_METADATA.map(({ name, description }) => ({
  type: 'function', function: { name, description, parameters: { type: 'object', properties: {} } },
}));

describe('local retrieval hints', () => {
  it('covers the built-in catalog in both languages', () => {
    for (const tool of TOOL_METADATA) {
      expect(tool.when?.fr, tool.name).toBeTruthy();
      expect(tool.when?.en, tool.name).toBeTruthy();
    }
  });

  it('ignores filler, short substrings in either direction and excessive priority', () => {
    const selector = new ToolSelector();
    selector.registerTool('noise', 'system', ['catalogue', 'cat', 'la', 'de', 'the'], '', 500);
    selector.registerTool('match', 'system', ['catalog'], '', 1);
    const candidates = ['noise', 'match'].map(name => ({
      ...tools[0]!, function: { ...tools[0]!.function, name },
    }));
    const score = (q: string) => selector.selectTools(q, candidates).scores;
    for (const q of ['la de the', 'log', 'bobcat']) expect(score(q).get('noise')).toBe(0);
    expect(score('catalog').get('noise')).toBeLessThan(score('catalog').get('match')!);
  });

  it('indexes situations during real assembly without adding them to schemas', async () => {
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
    try {
      const { getAllCodeBuddyTools } = await import('../../src/codebuddy/tools.js');
      const assembled = await getAllCodeBuddyTools();
      expect(assembled.some(tool => tool.function.name === 'remind')).toBe(true);
      expect(JSON.stringify(assembled)).not.toContain('"when":');
      expect(getToolSearchIndex().search('échéance')[0]?.name).toBe('remind');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([['échéance', 'remind'], ['out loud', 'text_to_speech'], ['licences', 'license_check']])(
    'uses %s in selection and discovery without exporting it to function schemas', (query, expected) => {
      const index = new BM25Index();
      index.index(TOOL_METADATA);
      const selected = new ToolSelector().selectTools(query, tools, { alwaysInclude: [], maxTools: 5 });
      expect(selected.selectedTools.map(t => t.function.name)).toContain(expected);
      expect(index.search(query, 5).map(t => t.name)).toContain(expected);
      expect(JSON.stringify(selected.selectedTools)).not.toContain('"when":');
    });
});

describe('bilingual retrieval', () => {
  const selector = new ToolSelector();
  const index = new BM25Index();
  index.index(TOOL_METADATA);

  it.each([
    ['Can you edit this file?', 'self_describe'],
    ['Check out the branch', 'text_to_speech'],
    ['Comment lancer les tests ?', 'kanban_comment'],
  ])('does not score filler in %s', (query, noise) => {
    expect(selector.selectTools(query, tools).scores.get(noise)).toBe(0);
  });

  it.each([
    ['X', 'x_search'], ['bugs', 'find_bugs'], ['pdfs', 'pdf'], ['URLs', 'web_fetch'],
    ['comment', 'kanban_comment'], ['Que sais-tu faire ?', 'self_describe'], ['What can you do?', 'self_describe'],
  ])('matches %s in both indexes', (query, name) => {
    expect(selector.selectTools(query, tools).scores.get(name)).toBeGreaterThan(0);
    expect(index.search(query).map(result => result.name)).toContain(name);
  });

  it('recognizes inflections without arbitrary category prefixes', () => {
    expect(selector.classifyQuery('images et vidéos des documents').categories)
      .toEqual(expect.arrayContaining(['media', 'document']));
    expect(selector.classifyQuery('exporter').categories).toContain('utility');
    expect(selector.classifyQuery('imagery').categories).not.toContain('media');
    expect(selector.classifyQuery('météo').categories).toContain('web');
  });
});

it('ranks document exports ahead of document readers in the assembled catalog', async () => {
  vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
  try {
    const { getRelevantTools } = await import('../../src/codebuddy/tools.js');
    const query = 'Exporter ces documents';
    const { selectedTools } = await getRelevantTools(query);
    expect.soft(selectedTools.slice(0, 4).map(t => t.function.name)).toContain('export');
    expect(getToolSearchIndex().search(query)[0]?.name).toBe('export');
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('intent words and variants', () => {
  const selector = new ToolSelector();
  const score = (query: string, name: string) => selector.selectTools(query, tools).scores.get(name);

  it.each(['add a comment here', 'add a comment header', 'comment before committing',
    'comment parser', 'comment store', 'comment feature', 'comment dir'])('keeps English comment in %s', query => {
    expect(score(query, 'kanban_comment')).toBeGreaterThan(0);
  });

  it.each(['Comment fonctionne cet outil', "comment l'utiliser", "comment s'en servir",
    'Comment les activer', 'Comment connaître la météo ?'])('drops French comment in %s', query => {
    expect(score(query, 'kanban_comment')).toBe(0);
  });

  it.each([
    ['cherchez', 'file_search', 'search'], ['cherchent', 'file_search', 'search'],
    ['modifiez', 'file_write', 'str_replace_editor'], ['supprimez', 'file_write', 'apply_patch'],
    ['creating', 'file_write', 'create_file'], ['created', 'file_write', 'create_file'],
    ['deleting', 'file_write', 'apply_patch'], ['writing', 'file_write', 'write_file'],
    ['replacing', 'file_write', 'str_replace_editor'], ['running', 'system', 'bash'],
    ['committing', 'git', 'git'],
  ])('matches %s by category and keyword', (query, category, name) => {
    expect(selector.classifyQuery(query).categories[0]).toBe(category);
    expect(score(query, name)).toBeGreaterThan(0);
  });

  it.each([['news', 'new'], ['windows', 'window'], ['temps', 'temp']])(
    'does not treat %s as a plural', (word, other) => {
      const index = new BM25Index();
      index.index([{ name: other, description: '' }, { name: word, description: '' }]);
      expect(index.search(word).map(t => t.name)).toEqual([word]);
      const local = new ToolSelector();
      local.registerTool('other', 'utility', [other], '');
      const tool = { ...tools[0]!, function: { ...tools[0]!.function, name: 'other' } };
      expect(local.selectTools(word, [tool]).scores.get('other')).toBe(0);
    });

  it('awards the name bonus once per complete match, allowing alternatives', () => {
    const index = new BM25Index();
    index.index([{ name: 'list_files', description: '' }, { name: 'list_file', description: '' }]);
    for (const query of ['list files', 'list fichiers']) {
      const results = index.search(query);
      expect(results).toHaveLength(2);
      for (const result of results) {
        expect(result.score).toBeGreaterThan(5);
        expect(result.score).toBeLessThan(10);
      }
    }
    expect(index.search('list files remotely')[0]?.score).toBeLessThan(5);
  });

  it.each(['que sais-tu faire', 'que peux-tu faire ?', 'que savez-vous faire ?', 'what can it do?'])(
    'finds an English-only capability tool for %s', query => {
      const index = new BM25Index();
      index.index([{ name: 'about', description: 'Capabilities' }]);
      expect(index.search(query)[0]?.name).toBe('about');
      expect(score(query, 'self_describe')).toBeGreaterThan(0);
    });

  it.each(['step', 'check', 'log'])('distinguishes %s out from other actions', verb => {
    const index = new BM25Index();
    index.index(['in', 'out'].map(direction => ({ name: verb + '_' + direction, description: '' })));
    expect(index.search(verb + ' out')[0]?.name).toBe(verb + '_out');
  });
});

describe('category restrictions', () => {
  it.each([{ alwaysInclude: undefined }, { alwaysInclude: ['bash'] }])(
    'filters defaults, explicit requests and fallback ($alwaysInclude)', ({ alwaysInclude }) => {
      const selector = new ToolSelector();
      const result = selector.selectTools('run command', tools, {
        excludeCategories: ['system'], alwaysInclude, minScore: 100,
      });
      expect(result.selectedTools.map(t => t.function.name)).not.toContain('bash');
      expect(result.selectedTools.every(t => selector.getToolMetadata(t.function.name)?.category !== 'system')).toBe(true);
    });

  it('keeps fallback within the requested categories', () => {
    const result = new ToolSelector().selectTools('run command', tools, {
      includeCategories: ['git'], alwaysInclude: [], minScore: 100,
    });
    expect(result.selectedTools).toEqual([]);
  });

  it.each([true, false])('honors filters during real assembly with useRAG=%s', async useRAG => {
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
    try {
      const { getRelevantTools } = await import('../../src/codebuddy/tools.js');
      const result = await getRelevantTools('run command', {
        includeCategories: ['system', 'file_read'], excludeCategories: ['system'], useRAG,
      });
      const names = result.selectedTools.map(t => t.function.name);
      expect(names).toContain('view_file');
      expect(names).not.toContain('bash');
      expect(result.scores.has('bash')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
