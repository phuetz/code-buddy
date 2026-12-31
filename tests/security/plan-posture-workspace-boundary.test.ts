/**
 * Jonction plan-posture × barrière d'espace de travail (intégration du 19/11).
 *
 * La liste de posture rend git_summary utilisable en mode plan sans le rendre
 * lecture seule. Le mode plan reste borné à l'espace de travail : une racine
 * hors de l'espace ou un chemin classé secret est refusé, comme pour tout
 * outil non lecture seule.
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { PermissionModeManager, pathsOfToolCall } from '../../src/security/permission-modes.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('plan posture tools stay inside the workspace in plan mode', () => {
  it('refuses git_summary on a root outside the workspace and allows it inside', () => {
    const workspace = makeTmpDir('plan-posture-boundary-');
    const outside = makeTmpDir('plan-posture-outside-');
    try {
      const plan = new PermissionModeManager({ mode: 'plan' });
      const outsidePaths = pathsOfToolCall({ root: outside }, 'git_summary');
      expect(outsidePaths).toEqual([outside]);

      expect(
        plan.checkPermission('execute', 'git_summary', { paths: outsidePaths, workspaceRoot: workspace }),
      ).toMatchObject({ allowed: false, pathBoundary: 'outside' });

      const insidePaths = pathsOfToolCall({ root: path.join(workspace, 'sub') }, 'git_summary');
      expect(
        plan.checkPermission('execute', 'git_summary', { paths: insidePaths, workspaceRoot: workspace }),
      ).toMatchObject({ allowed: true, prompted: false });
    } finally {
      removeTestDir(workspace);
      removeTestDir(outside);
    }
  });
});
