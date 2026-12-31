/** Replay admission and policy for a fresh session without launching the requested command. */
import { trackedSecretShellRefusal } from '../../security/tracked-secret-shell.js';
import {
  bashToolSchemas,
  validateWithSchema,
} from '../../utils/input-validator.js';
import { checkCommand, reviewMotives } from './command-review.js';
import { getSandboxManager } from '../../security/sandbox.js';
import { evaluateShellExecution, workspaceSandboxIssue } from './execution-policy.js';
import { refusalBeforeQuestion } from './unconfined-escalation.js';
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

  const refusal = await trackedSecretShellRefusal(cwd);
  if (refusal) return blocked('git-admission', refusal);
  const schema = validateWithSchema(bashToolSchemas.execute, { command, timeout: 30000 }, 'execute');
  if (!schema.valid) return blocked('input-schema', `Invalid input: ${schema.error}`);
  steps.push({ gate: 'input-schema', verdict: 'pass' });

  const checked = checkCommand(command, cwd, getSandboxManager());
  base.command = command = checked.command;
  for (const gate of ['command-safety', 'static-validator', 'sandbox-manager']) {
    if (!checked.valid && !checked.unknown && checked.gate === gate) return blocked(gate, `Command blocked: ${checked.reason}`);
    if (checked.unknown && gate === checked.gate) continue;
    steps.push({ gate, verdict: 'pass' });
  }

  const modeDecision = getPermissionModeManager().checkPermission(command, 'bash');
  if (!modeDecision.allowed) return blocked('permission-mode', modeDecision.reason);

  if (checked.valid && isBareChangeDirectory(command, checked.parsed)) {
    try {
      const sessionRoot = workspaceRoot && workspaceRoot.trim().length > 0 ? workspaceRoot : cwd;
      const directory = resolveSessionDirectory(command, cwd, sessionRoot, checked.parsed);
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

  const declarative = explainDeclarativePermission('Bash', { command }, cwd, checked.parsed);
  const policy = await evaluateShellExecution(command, cwd, checked.parsed);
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
    const gate = declarative.decision === 'deny'
      ? 'declarative-rule'
      : matchedRule?.action === 'deny' || policy.segmentEvaluations.some((segment) => segment.action === 'deny')
        ? 'exec-policy'
        : 'policy-engine';
    return blocked(gate, `Command blocked by execution policy: ${policy.reason}`, detailFields);
  }

  const issue = policy.action === 'sandbox' || policy.reviewOnly
    ? await workspaceSandboxIssue(command, cwd) : undefined;
  const final = await refusalBeforeQuestion(policy, checked.unknown, command, cwd, issue);
  if (final) {
    const result = blocked(final.gate, final.reason, detailFields);
    if (policy.sensitiveCommand) result.notes.push(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    return result;
  }

  if (checked.unknown || policy.reviewOnly) {
    const gate = 'static-validator';
    const form = checked.reason ?? policy.reason;
    const cause = policy.sensitiveCommand ? SECRET_OR_DEPLOYMENT_APPROVAL_REASON : form;
    steps.push({ gate, verdict: 'ask', detail: form });
    return { ...base, ...detailFields, outcome: 'needs-approval', decidedBy: gate,
      reason: [cause, ...reviewMotives(form, false)].join(cause.endsWith('.') ? ' ' : '. '), steps,
      notes: [...COMMON_NOTES, 'A local reviewer is required. Without one the command is refused.'] };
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
    if (issue) {
      const unavailable = issue.reason || 'Workspace sandbox refused isolation';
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
        'Runs inside the workspace sandbox without a prompt. A sandbox refusal never offers a host retry. Only an unavailable backend can trigger an exact approval request here.',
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
