/**
 * Chasse 9/11 — App Studio : les éditions faites avec les outils d'édition
 * exposés par le moteur (CORE_TOOLS : str_replace_editor, patch, apply_patch —
 * src/codebuddy/tool-definitions/core-tools.ts) doivent compter comme fichiers
 * changés et valider l'étape du plan qui leur correspond.
 *
 * Le moteur recopie le nom d'appel du modèle tel quel (`tc.function.name` dans
 * src/desktop/codebuddy-engine-adapter.ts → `toolName` dans
 * cowork/src/main/engine/codebuddy-engine-runner.ts) et `toolInput` est le JSON
 * des arguments ; apply_patch n'a qu'un argument `patch`.
 *
 * Témoin : la même entrée avec `str_replace` (déjà reconnu) est comptée, donc
 * un échec sur les autres cas vient du nom d'outil ou de la lecture du chemin.
 */
import { describe, expect, it } from 'vitest';
import { changedFilesFromTrace } from '../../cowork/src/renderer/components/studio/trace-changes.js';
import { advancePlan, type DevPlan } from '../../cowork/src/renderer/components/studio/dev-plan.js';

const editInput = { path: 'style.css', old_str: 'a', new_str: 'b' };

describe('changedFilesFromTrace — outils d’édition exposés par le moteur', () => {
  it('témoin : str_replace avec la même entrée est compté', () => {
    expect(
      changedFilesFromTrace([{ toolName: 'str_replace', status: 'completed', toolInput: editInput }]),
    ).toEqual([{ path: 'style.css', kind: 'modified' }]);
  });

  it('compte une édition str_replace_editor comme fichier modifié', () => {
    expect(
      changedFilesFromTrace([{ toolName: 'str_replace_editor', status: 'completed', toolInput: editInput }]),
    ).toEqual([{ path: 'style.css', kind: 'modified' }]);
  });

  it('compte une édition patch (alias Hermes de str_replace_editor) comme fichier modifié', () => {
    expect(
      changedFilesFromTrace([{ toolName: 'patch', status: 'completed', toolInput: editInput }]),
    ).toEqual([{ path: 'style.css', kind: 'modified' }]);
  });

  it('lit le chemin dans le bloc { patch } d’apply_patch', () => {
    expect(
      changedFilesFromTrace([
        {
          toolName: 'apply_patch',
          status: 'completed',
          toolInput: {
            patch: '*** Begin Patch\n*** Update File: src/app.js\n@@\n-a\n+b\n*** End Patch',
          },
        },
      ]),
    ).toEqual([{ path: 'src/app.js', kind: 'modified' }]);
  });

  it('valide l’étape du plan dont le mot-clé correspond au fichier édité par str_replace_editor', () => {
    const plan: DevPlan = {
      title: 'App',
      stack: 'html',
      steps: [{ id: 'theme', title: 'Thème', status: 'pending', match: ['style'] }],
    };
    const changes = changedFilesFromTrace([
      { toolName: 'str_replace_editor', status: 'completed', toolInput: editInput },
    ]);
    const next = advancePlan(plan, {
      hasFiles: true,
      previewRunning: false,
      busy: false,
      changedPaths: changes.map((c) => c.path),
    });
    expect(next.steps.find((s) => s.id === 'theme')?.status).toBe('done');
  });
});
