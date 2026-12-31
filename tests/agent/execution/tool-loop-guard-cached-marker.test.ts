import { describe, expect, it } from 'vitest';
import { ToolLoopGuard } from '../../../src/agent/execution/tool-loop-guard.js';

/**
 * Banc Hermes 20/10, lot 6 (v18-12-buddy-1) : 13 appels search identiques
 * jusqu'au plafond de 20 tours. Les sorties ne différaient que par le suffixe
 * `[Cached result]` ajouté à certaines, si bien qu'aucune n'était « identique ».
 */
describe('ToolLoopGuard ignores the search cache marker', () => {
  it('counts a search repeated with and without [Cached result] as the same call', () => {
    const guard = new ToolLoopGuard({ isRepeatSafe: () => false });
    const body = 'Search results for "values":\n  /p/artifact.json (1 matches)';
    const args = '{"query":"values","search_type":"text","file_types":["json"]}';
    const outputs = [body, `${body}\n\n[Cached result]`, `${body}\n\n[Cached result]`, body, `${body}\n\n[Cached result]`];
    const actions = outputs.map(output => guard.observe({ name: 'search', argumentsJson: args, result: { success: true, output } }).action);
    expect(actions).toEqual(['none', 'none', 'none', 'none', 'warn']);
  });
});
