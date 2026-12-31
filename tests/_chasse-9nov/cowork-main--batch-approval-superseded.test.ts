/**
 * Chasse aux bogues 2026-11-09 — cowork-main.
 *
 * Défaut affirmé : `CoworkToolAgent.runApprovalWait` range les approbations
 * en attente par `stepId` seulement. Le compilateur pose `stepId: node.id`
 * (même valeur à chaque itération), le cœur exécute le corps d'un « batch »
 * en parallèle et les 4 travailleurs Cowork partagent UN seul
 * `CoworkToolAgent` : la 2e demande d'approbation rejette la 1re
 * (« Approval superseded by a new request ») et le workflow échoue.
 *
 * Ce test passe par le VRAI `WorkflowBridge` (câblage `task_assigned`, pool de
 * 4 travailleurs, agent partagé) et le VRAI `Orchestrator` du cœur ; seuls
 * electron, le journal et le chargeur de modules du cœur sont remplacés.
 * Il affirme le comportement CORRECT : une demande par itération, chacune
 * résoluble à part, et le workflow se termine « completed » quand
 * l'utilisateur approuve les deux.
 */
import { mkdtempSync } from 'fs';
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

// Le pont charge le cœur dynamiquement : on lui sert le vrai Orchestrator et
// un registre d'outils factice (aucun nœud outil dans ce graphe).
vi.mock('../../cowork/src/main/utils/core-loader.js', () => ({
  loadCoreModule: async (relativePath: string) => {
    if (relativePath === 'orchestration/orchestrator.js') {
      return await import('../../src/orchestration/orchestrator.js');
    }
    if (relativePath === 'tools/registry/index.js') {
      return {
        getFormalToolRegistry: () => ({
          execute: async (name: string) => ({
            success: true,
            output: {},
            toolName: name,
            duration: 0,
          }),
        }),
        registerBuiltinTools: () => 0,
      };
    }
    return null;
  },
}));

import { WorkflowBridge } from '../../cowork/src/main/workflows/workflow-bridge.js';

interface ApprovalRequired {
  approvalId: string;
  workflowInstanceId: string;
  stepId: string;
}

describe('cowork-main — approbation dans le corps d’un batch', () => {
  let userData: string;
  let bridge: WorkflowBridge;

  beforeEach(() => {
    userData = mkdtempSync(path.join(tmpdir(), 'cb-chasse-batch-approval-'));
    bridge = new WorkflowBridge(userData);
  });

  afterEach(async () => {
    bridge.shutdown();
    await removeTestDir(userData);
  });

  it('donne une approbation par itération et termine le workflow quand les deux sont approuvées', async () => {
    const approvals: ApprovalRequired[] = [];
    let onApproval: (() => void) | null = null;
    bridge.setSendToRenderer((event) => {
      const evt = event as { type: string; payload?: unknown };
      if (evt.type === 'workflow.approval_required') {
        approvals.push(evt.payload as ApprovalRequired);
        onApproval?.();
      }
    });

    const node = (id: string, type: string, config?: Record<string, unknown>) => ({
      id,
      type,
      name: id,
      position: { x: 0, y: 0 },
      config,
    });
    const definition = bridge.create({
      name: 'batch-approval',
      nodes: [
        node('start', 'start'),
        node('b', 'batch', { itemsExpression: '[1, 2]', variableName: 'item', concurrencyLimit: 2 }),
        node('apv', 'approval', { message: 'Valider cet élément ?' }),
        node('end', 'end'),
      ],
      edges: [
        { id: 'start-b', source: 'start', target: 'b' },
        { id: 'b-apv', source: 'b', target: 'apv', label: 'body' },
        { id: 'b-end', source: 'b', target: 'end', label: 'exit' },
        { id: 'apv-end', source: 'apv', target: 'end' },
      ],
    } as never);

    // Attendre que les deux itérations aient demandé leur approbation, ou que
    // le run se termine avant — sans délai fixe.
    const twoApprovals = new Promise<void>((resolve) => {
      onApproval = () => {
        if (approvals.length >= 2) resolve();
      };
    });
    const runPromise = bridge.run(definition.id);
    let settledEarly = false;
    await Promise.race([
      twoApprovals,
      runPromise.then(() => {
        settledEarly = true;
      }),
    ]);

    const runEndedBeforeAnyAnswer = settledEarly;

    // L'utilisateur répond « oui » à chaque demande reçue, en citant son identité.
    const answers = approvals.map((request) =>
      bridge.approveStep({
        approvalId: request.approvalId,
        workflowInstanceId: request.workflowInstanceId,
        stepId: request.stepId,
        approved: true,
      })
    );
    const result = await runPromise;

    expect({
      approvalRequests: approvals.length,
      distinctApprovalIds: new Set(approvals.map((a) => a.approvalId)).size,
      runEndedBeforeAnyAnswer,
      answersAccepted: answers,
      status: result.status,
      error: result.error,
    }).toEqual({
      approvalRequests: 2,
      distinctApprovalIds: 2,
      runEndedBeforeAnyAnswer: false,
      answersAccepted: [true, true],
      status: 'completed',
      error: undefined,
    });
  }, 15000);
});
