import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SubmitPlanTool } from '../../src/tools/submit-plan-tool.js';
import { PlanTool } from '../../src/tools/plan-tool.js';
import { TodoAttentionTool } from '../../src/tools/registry/attention-tools.js';
import { getOperatingModeManager } from '../../src/agent/operating-modes.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-readonly-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
it('reprise B3 — submit_plan conserve la demande d’approbation sans écrire en /plan', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  await getOperatingModeManager().withModeAsync('plan', async () => {
    const result = await new SubmitPlanTool().execute({ plan_content: '# Plan synthétique' });
    expect(result).toMatchObject({ success: true, output: '__PLAN_APPROVAL_REQUEST__\n# Plan synthétique' });
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
it('conserve la persistance de submit_plan hors du mode plan', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  await getOperatingModeManager().withModeAsync('balanced', async () => {
    await new SubmitPlanTool().execute({ plan_content: '# Plan persistant' });
    expect(fs.readFileSync(path.join(root, '.codebuddy/plans/current.md'), 'utf8')).toBe('# Plan persistant');
  });
});
it('contre-preuve : plan et todo_update sont bien des outils écrivains', async () => {
  await new PlanTool(root).execute({ action: 'init', goal: 'Preuve synthétique' });
  await new TodoAttentionTool().execute({ action: 'add', text: 'Tâche synthétique' }, { cwd: root });
  expect(fs.readFileSync(path.join(root, 'PLAN.md'), 'utf8')).toContain('Preuve synthétique');
  expect(fs.readFileSync(path.join(root, 'todo.md'), 'utf8')).toContain('Tâche synthétique');
});
