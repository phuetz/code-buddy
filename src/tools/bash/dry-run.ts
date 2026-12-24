/**
 * Essai à blanc d'une commande shell.
 *
 * Rejoue, sans lancer la commande demandée, les portes que `BashTool.executeInternal` franchit
 * avant de créer un processus, dans le même ordre, et nomme celle qui décide :
 * schéma d'entrée → sûreté de la commande → validateur statique (règles
 * `deny` de exec-approvals.json comprises) → gestionnaire de bac à sable →
 * politique d'exécution (mode de permission, règle déclarative, PolicyEngine,
 * règles execpolicy). Quand la politique demande une approbation, les portes
 * déterministes de `ConfirmationService.requestConfirmation` sont rejouées pour
 * une session neuve. Utilisé par `buddy approvals test`.
 *
 * Limites, signalées dans `notes` : la réécriture RTK n'est pas appliquée,
 * seules les sondes de disponibilité des bacs peuvent être lancées ; les autorisations « ne plus demander »
 * d'une session déjà ouverte ne sont pas visibles depuis un autre processus.
 */

import {
  bashToolSchemas,
  validateWithSchema,
  validateCommand as validateCommandSafety,
} from '../../utils/input-validator.js';
import { validateCommand as validateStaticCommand } from './command-validator.js';
import { getSandboxManager } from '../../security/sandbox.js';
import { evaluateShellExecution, workspaceSandboxUnavailableReason } from './execution-policy.js';
import { findImportedScriptHits } from './imported-skill-guard.js';
import { explainDeclarativePermission } from '../../security/declarative-rules.js';
import { getPermissionModeManager } from '../../security/permission-modes.js';
import { PolicyEngine, SECRET_OR_DEPLOYMENT_APPROVAL_REASON } from '../../security/policy-engine.js';
import { isBareChangeDirectory } from './bare-cd.js';
import { resolveSessionDirectory } from './directory-boundary.js';

export type ShellDryRunOutcome =
  | 'blocked'
  | 'sandboxed'
  | 'needs-approval'
  | 'auto-approved'
  | 'directory-change';

export interface ShellDryRunStep {
  gate: string;
  verdict: 'pass' | 'block' | 'ask' | 'sandbox' | 'allow';
  detail?: string;
}

export interface ShellDryRunResult {
  command: string;
  cwd: string;
  outcome: ShellDryRunOutcome;
  /** Porte qui a tranché (même vocabulaire que les entrées `gate:*` du journal d'audit). */
  decidedBy: string;
  reason: string;
  permissionMode: string;
  /** Règle execpolicy retenue (identifiant et nom), si une règle a correspondu. */
  execPolicyRule?: string;
  /** Règle déclarative (settings `permissions.allow|deny`) qui a correspondu. */
  declarativeRule?: string;
  approvalKey?: string;
  steps: ShellDryRunStep[];
  notes: string[];
}

const COMMON_NOTES = [
  'Essai à blanc : la commande demandée n’est pas exécutée. Les sondes de disponibilité des bacs peuvent être lancées.',
  'La réécriture RTK éventuelle n’est pas appliquée ; la commande réelle peut différer si RTK est actif.',
];

export async function explainShellCommand(
  command: string,
  cwd: string,
  workspaceRoot?: string,
): Promise<ShellDryRunResult> {
  const steps: ShellDryRunStep[] = [];
  const permissionMode = getPermissionModeManager().getMode();
  const base = { command, cwd, permissionMode };

  const blocked = (gate: string, reason: string, extra: Partial<ShellDryRunResult> = {}): ShellDryRunResult => {
    steps.push({ gate, verdict: 'block', detail: reason });
    return { ...base, ...extra, outcome: 'blocked', decidedBy: gate, reason, steps, notes: [...COMMON_NOTES] };
  };

  const schema = validateWithSchema(bashToolSchemas.execute, { command, timeout: 30000 }, 'execute');
  if (!schema.valid) return blocked('input-schema', `Invalid input: ${schema.error}`);
  steps.push({ gate: 'input-schema', verdict: 'pass' });

  const safety = validateCommandSafety(command);
  if (!safety.valid) return blocked('command-safety', `Command blocked: ${safety.error}`);
  steps.push({ gate: 'command-safety', verdict: 'pass' });

  const staticValidation = validateStaticCommand(command, undefined, { cwd });
  if (!staticValidation.valid) return blocked('static-validator', `Command blocked: ${staticValidation.reason}`);
  steps.push({ gate: 'static-validator', verdict: 'pass' });

  const sandboxValidation = getSandboxManager().validateCommand(command);
  if (!sandboxValidation.valid) return blocked('sandbox-manager', `Command blocked: ${sandboxValidation.reason}`);
  steps.push({ gate: 'sandbox-manager', verdict: 'pass' });

  const modeDecision = getPermissionModeManager().checkPermission(command, 'bash');
  if (!modeDecision.allowed) return blocked('permission-mode', modeDecision.reason);

  if (isBareChangeDirectory(command)) {
    try {
      const sessionRoot = workspaceRoot && workspaceRoot.trim().length > 0 ? workspaceRoot : cwd;
      const directory = resolveSessionDirectory(command, cwd, sessionRoot);
      if (!directory.inside) {
        steps.push({ gate: 'change-directory', verdict: 'ask' });
        return { ...base, outcome: 'needs-approval', decidedBy: 'change-directory', reason: 'Changing directory outside the initial workspace requires explicit approval', steps, notes: [...COMMON_NOTES] };
      }
    } catch (error) {
      return blocked('change-directory', error instanceof Error ? error.message : 'Cannot change directory');
    }
    steps.push({ gate: 'change-directory', verdict: 'allow' });
    return {
      ...base,
      outcome: 'directory-change',
      decidedBy: 'change-directory',
      reason: 'Bare `cd`: the tool changes its working directory without spawning a process.',
      steps,
      notes: [...COMMON_NOTES, 'The target directory is checked now and must still be accessible when the command runs.'],
    };
  }

  const declarative = explainDeclarativePermission('Bash', { command }, cwd);
  const policy = await evaluateShellExecution(command, cwd);
  const matchedRule = policy.matchedRule
    ?? policy.segmentEvaluations.find((segment) => segment.matchedRule)?.matchedRule
    ?? null;
  const execPolicyRule = matchedRule ? `${matchedRule.id} (${matchedRule.name})` : undefined;
  const detailFields: Partial<ShellDryRunResult> = {
    ...(execPolicyRule ? { execPolicyRule } : {}),
    ...(declarative.matchedRule ? { declarativeRule: declarative.matchedRule } : {}),
    approvalKey: policy.approvalKey,
  };

  if (policy.action === 'deny') {
    const gate = !modeDecision.allowed
      ? 'permission-mode'
      : declarative.decision === 'deny'
        ? 'declarative-rule'
        : matchedRule?.action === 'deny' || policy.segmentEvaluations.some((segment) => segment.action === 'deny')
          ? 'exec-policy'
          : 'policy-engine';
    return blocked(gate, `Command blocked by execution policy: ${policy.reason}`, detailFields);
  }

  if (policy.action === 'sandbox') {
    if (policy.sensitiveCommand) {
      steps.push({ gate: 'execution-policy', verdict: 'ask', detail: policy.reason });
      return {
        ...base,
        ...detailFields,
        outcome: 'needs-approval',
        decidedBy: 'execution-policy',
        reason: SECRET_OR_DEPLOYMENT_APPROVAL_REASON,
        steps,
        notes: [
          ...COMMON_NOTES,
          'The command names a secret or a deployment setting. Approval is required, then it still runs inside the workspace sandbox.',
        ],
      };
    }
    const unavailable = await workspaceSandboxUnavailableReason();
    if (unavailable) {
      steps.push({ gate: 'sandbox-availability', verdict: 'ask', detail: unavailable });
      return {
        ...base,
        ...detailFields,
        outcome: 'needs-approval',
        decidedBy: 'sandbox-availability',
        reason: unavailable,
        steps,
        notes: [
          ...COMMON_NOTES,
          'No workspace sandbox is available, so execution asks before running on the host.',
        ],
      };
    }
    let importedNeedsApproval = false;
    try {
      importedNeedsApproval = findImportedScriptHits(command, cwd).some((hit) => !hit.allowed);
    } catch {
      // Analysis failure cannot promise silent execution.
      importedNeedsApproval = true;
    }
    if (importedNeedsApproval) {
      steps.push({ gate: 'imported-skill', verdict: 'ask', detail: 'Imported skill script requires approval' });
      return {
        ...base,
        ...detailFields,
        outcome: 'needs-approval',
        decidedBy: 'imported-skill',
        reason: 'Imported skill script requires approval',
        steps,
        notes: [...COMMON_NOTES, 'An imported skill script is not auto-approved.'],
      };
    }
    steps.push({ gate: 'execution-policy', verdict: 'sandbox', detail: policy.reason });
    return {
      ...base,
      ...detailFields,
      outcome: 'sandboxed',
      decidedBy: declarative.decision === 'allow' ? 'declarative-rule' : 'execution-policy',
      reason: policy.reason,
      steps,
      notes: [
        ...COMMON_NOTES,
        'Runs inside the workspace sandbox without a prompt. If no sandbox backend is available, or its boundary refuses the command, an exact approval is requested instead.',
      ],
    };
  }

  // `ask` : la commande sortirait du bac à sable. Portes déterministes de
  // ConfirmationService.requestConfirmation pour une session neuve.
  steps.push({ gate: 'execution-policy', verdict: 'ask', detail: policy.reason });
  const engine = PolicyEngine.getInstance().evaluate({
    capability: 'shell:safe',
    risk: 'high',
    detail: { command, cwd },
  });
  if (engine.decision === 'deny') {
    return blocked('policy-engine', engine.reason, detailFields);
  }
  // Both execution paths force a fresh decision for unconfined escalation.
  return {
    ...base,
    ...detailFields,
    outcome: 'needs-approval',
    decidedBy: 'execution-policy',
    reason: policy.reason,
    steps,
    notes: [
      ...COMMON_NOTES,
      'Interactive session: an exact approval prompt is shown. Headless (-p) without an approval channel: refused.',
      'Unconfined escalation requires fresh approval, including after an earlier scoped session grant.',
    ],
  };
}

const OUTCOME_LABELS: Record<ShellDryRunOutcome, string> = {
  'blocked': 'BLOCKED',
  'sandboxed': 'ALLOWED, SANDBOXED (no prompt)',
  'needs-approval': 'NEEDS APPROVAL',
  'auto-approved': 'ALLOWED OUTSIDE THE SANDBOX (no prompt)',
  'directory-change': 'ALLOWED (working-directory change)',
};

export function formatShellDryRun(result: ShellDryRunResult): string {
  const lines = [
    `Command: ${result.command}`,
    `Working directory: ${result.cwd}`,
    `Permission mode: ${result.permissionMode}`,
    `Verdict: ${OUTCOME_LABELS[result.outcome]}`,
    `Decided by: ${result.decidedBy}`,
    `Reason: ${result.reason}`,
  ];
  if (result.execPolicyRule) lines.push(`Exec-policy rule: ${result.execPolicyRule}`);
  if (result.declarativeRule) lines.push(`Declarative rule: ${result.declarativeRule}`);
  lines.push('Gates:');
  for (const step of result.steps) {
    lines.push(`  ${step.verdict.padEnd(7)} ${step.gate}${step.detail ? ` — ${step.detail}` : ''}`);
  }
  for (const note of result.notes) lines.push(`Note: ${note}`);
  return lines.join('\n');
}
