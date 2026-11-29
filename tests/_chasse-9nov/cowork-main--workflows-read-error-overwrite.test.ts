/**
 * Chasse aux bogues 2026-11-09 — cowork-main.
 *
 * Défaut affirmé : `WorkflowBridge.list()` attrape toute erreur de lecture de
 * `workflows.json` (pas seulement ENOENT), met le cache à `[]` sans mettre le
 * fichier en quarantaine, puis `create()` persiste `[...[], nouveau]` par
 * renommage atomique par-dessus le fichier : les workflows enregistrés sont
 * perdus.
 *
 * Ce test affirme le comportement CORRECT : après une erreur de lecture
 * (EACCES via chmod 000), les workflows existants restent récupérables —
 * dans `workflows.json` (échec fermé) ou dans une copie mise de côté.
 */
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestDir } from '../helpers/tmp.js';

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getAppPath: () => tmpdir(), isPackaged: false },
}));

vi.mock('../../cowork/src/main/utils/logger.js', () => ({
  log: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

import { WorkflowBridge } from '../../cowork/src/main/workflows/workflow-bridge.js';

const canDenyRead =
  process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

describe.skipIf(!canDenyRead)(
  'WorkflowBridge — erreur de lecture de workflows.json (EACCES)',
  () => {
    let userDataPath: string;
    let workflowDir: string;
    let workflowPath: string;

    beforeEach(() => {
      userDataPath = mkdtempSync(path.join(tmpdir(), 'chasse-cowork-wf-'));
      workflowDir = path.join(userDataPath, 'workflows');
      mkdirSync(workflowDir, { recursive: true });
      workflowPath = path.join(workflowDir, 'workflows.json');
    });

    afterEach(() => {
      for (const name of readdirSync(workflowDir)) {
        try {
          chmodSync(path.join(workflowDir, name), 0o600);
        } catch {
          // best effort before teardown
        }
      }
      removeTestDir(userDataPath);
    });

    it('ne fait pas disparaître les workflows enregistrés quand la lecture échoue puis qu’on crée un workflow', () => {
      const existing = [
        { id: 'wf_a', name: 'Alpha', nodes: [], edges: [], createdAt: 1, updatedAt: 1 },
        { id: 'wf_b', name: 'Beta', nodes: [], edges: [], createdAt: 2, updatedAt: 2 },
      ];
      writeFileSync(workflowPath, JSON.stringify(existing, null, 2), 'utf8');
      chmodSync(workflowPath, 0o000);
      // Précondition : le déclencheur est bien une erreur de lecture autre que ENOENT.
      expect(() => readFileSync(workflowPath, 'utf8')).toThrow(/EACCES/);

      const bridge = new WorkflowBridge(userDataPath);
      try {
        bridge.list();
      } catch {
        // Échouer fermé en levant est un comportement acceptable.
      }
      try {
        bridge.create({ name: 'Nouveau', nodes: [], edges: [] });
      } catch {
        // Refuser d'écrire est un comportement acceptable.
      }

      // Rassemble tout ce qui reste récupérable sous workflows/ : le fichier
      // principal et toute copie mise de côté (quarantaine), hors .tmp.
      const recoverableIds = new Set<string>();
      for (const name of readdirSync(workflowDir)) {
        if (!name.startsWith('workflows.json') || name.endsWith('.tmp')) continue;
        const file = path.join(workflowDir, name);
        chmodSync(file, 0o600);
        try {
          const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
          if (Array.isArray(parsed)) {
            for (const wf of parsed as Array<{ id?: unknown }>) {
              if (typeof wf.id === 'string') recoverableIds.add(wf.id);
            }
          }
        } catch {
          // fichier illisible : ne compte pas
        }
      }

      expect([...recoverableIds].sort(), 'workflows encore récupérables sur disque').toEqual(
        expect.arrayContaining(['wf_a', 'wf_b'])
      );
    });
  }
);
