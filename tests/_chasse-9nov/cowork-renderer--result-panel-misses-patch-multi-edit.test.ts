/**
 * Chasse 9/11 — Panneau Résultat (Fils, E8) et activité fichiers : une édition
 * faite avec `multi_edit` (ADVANCED_TOOLS, enregistré par défaut) ou `patch`
 * (alias Hermes de str_replace_editor, CORE_TOOLS) doit compter comme une
 * production et apparaître dans l'activité fichiers.
 *
 * Le moteur recopie `event.tool.name` tel quel dans `toolName`
 * (cowork/src/main/engine/codebuddy-engine-runner.ts, case 'tool_start'), et
 * aucun producteur de `diff_preview` n'existe dans src/ : productionCount ne
 * repose donc que sur ces étapes.
 */
import { describe, expect, it } from 'vitest';
import { deriveFileActivity } from '../../cowork/src/renderer/utils/file-activity.js';
import { productionCount } from '../../cowork/src/renderer/components/result/result-model.js';
import type { TraceStep } from '../../cowork/src/renderer/types/index.js';

const steps: TraceStep[] = [
  {
    id: 'tc-1',
    type: 'tool_call',
    status: 'completed',
    title: 'multi_edit',
    toolName: 'multi_edit',
    toolInput: { file_path: 'style.css', edits: [] },
    timestamp: 1,
  },
  {
    id: 'tc-2',
    type: 'tool_call',
    status: 'completed',
    title: 'patch',
    toolName: 'patch',
    toolInput: { path: 'app.js', old_str: 'a', new_str: 'b' },
    timestamp: 2,
  },
];

describe('Panneau Résultat — éditions multi_edit et patch', () => {
  it('compte deux productions pour deux éditions réussies', () => {
    expect(productionCount(steps, [])).toBe(2);
  });

  it('liste les deux fichiers édités dans l’activité fichiers', () => {
    const entries = deriveFileActivity(steps).map(({ path, op, tool }) => ({ path, op, tool }));
    expect(entries).toEqual([
      { path: 'app.js', op: 'edit', tool: 'patch' },
      { path: 'style.css', op: 'edit', tool: 'multi_edit' },
    ]);
  });
});
