/** Reprise 2 — les modes plan et ask citent une commande de sortie qui existe.
 * Relecture du 28/10/2026 : « /code » répondait « Unknown command » ; la sortie réelle est « /mode code ».
 */
import { afterEach, describe, expect, it } from 'vitest';
import { getOperatingModeManager, resetOperatingModeManager } from '../../src/agent/operating-modes.js';
import { builtinCommands } from '../../src/commands/slash/builtin-commands.js';
import { handleChangeMode } from '../../src/commands/handlers/missing-handlers.js';

afterEach(() => resetOperatingModeManager());

describe.each(['plan', 'ask'] as const)('mode %s', mode => {
  it('ne cite que des commandes intégrées existantes, dont /mode code', () => {
    const manager = getOperatingModeManager();
    manager.setMode(mode);
    const prompt = manager.getSystemPromptAddition();
    const cited = [...prompt.matchAll(/(?<![\w/])\/([a-z][a-z-]*)/g)].map(match => match[1]!);
    const known = new Set(builtinCommands.map(command => command.name));
    expect(prompt).toContain('/mode code');
    expect(cited.filter(name => !known.has(name))).toEqual([]);
  });

  it('/mode code quitte réellement le mode', async () => {
    const manager = getOperatingModeManager();
    manager.setMode(mode);
    await handleChangeMode(['code']);
    expect(getOperatingModeManager().getMode()).toBe('balanced');
  });
});

// « todo_read » n'est qu'une clé de groupe de politique (tool-groups.ts) : l'outil réel est get_todo_list.
it('/plan peut lire la liste des tâches sans pouvoir la modifier', () => {
  const manager = getOperatingModeManager();
  manager.setMode('plan');
  expect(manager.isToolAllowed('get_todo_list')).toBe(true);
  for (const tool of ['create_todo_list', 'update_todo_list', 'todo_update']) expect(manager.isToolAllowed(tool)).toBe(false);
});
