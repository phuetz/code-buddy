import { describe, expect, it } from 'vitest';
import { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import { capCompactToolList, HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE } from '../../../src/config/headless-local-prompt.js';

const query = 'Ajoute dans liste.mjs une commande : node liste.mjs ajouter lait doit ajouter la ligne lait a la fin de courses.txt. Ajoute test/liste.test.mjs (node:test) qui utilise un fichier temporaire et verifie cet ajout. Ne casse pas l affichage sans argument. Quand tu as fini, lance npm test et corrige jusqu a ce que ce soit vert.';

describe('compact coding task with the real tool selector', () => {
  it.each([false, true])('keeps both file editors within 8 schemas (test lock: %s)', async (locked) => {
    const loopTools = locked ? ['flag_inconsistent_test', 'str_replace_editor'] : [];
    const selection = await new ToolSelectionStrategy().selectToolsForQuery(query, {
      modelName: 'qwen3.8-ctx32k:latest',
      maxTools: 8,
      alwaysInclude: [...HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE, ...loopTools],
    });
    const sent = capCompactToolList(selection.tools, 8, loopTools);
    const names = sent.map(tool => tool.function.name);
    expect(names).toContain('create_file');
    expect(names).toContain('str_replace_editor');
    expect(names).toContain('restore_context');
    if (locked) expect(names).toContain('flag_inconsistent_test');
    expect(sent.length).toBeLessThanOrEqual(8);
  });

  it('still honors an explicit tool allowlist that excludes editors', async () => {
    const allowed = ['view_file', 'bash', 'search', 'tool_search', 'restore_context'];
    const selection = await new ToolSelectionStrategy().selectToolsForQuery(query, {
      maxTools: 8,
      alwaysInclude: [...HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE],
      allowedToolNames: allowed,
    });
    const names = capCompactToolList(selection.tools).map(tool => tool.function.name);
    expect(names).not.toContain('create_file');
    expect(names).not.toContain('str_replace_editor');
    expect(names.every(name => allowed.includes(name))).toBe(true);
  });
});
