import { refusalFeedback } from '../../utils/refusal-feedback.js';
import { SandboxManager } from '../../security/sandbox.js';
import { refusedAction } from '../../security/action-decision.js';
import type { ToolResult } from '../../types/index.js';
import { analyzeShellCommand, type CommandAnalysis } from '../../security/command-analysis.js';
import { validateCommand as checkSafety } from '../../utils/input-validator.js';
import { joinCommandLines } from '../../security/normalized-command-paths.js';
import { getShellConfiguration, shellWorkingDirectoryCommand } from '../../utils/shell-configuration.js';
import { ConfirmationService, type ConfirmationResult } from '../../utils/confirmation-service.js';
import { gitCommandHint } from '../../utils/git-tool-guidance.js';
import { reviewWarning, validateCommand, type CommandValidation } from './command-validator.js';
import { rewriteCommandWithRtk } from './rtk-rewrite.js';

type Restrictions = {
  validateCommand(command: string, cwd?: string): CommandValidation;
  checkRestrictions?(command: string, cwd?: string, parsed?: CommandAnalysis): CommandValidation;
};

export function sessionCommand(command: string): string {
  const host = getShellConfiguration();
  return shellWorkingDirectoryCommand(joinCommandLines(command, host.executable), host);
}

export function checkCommand(input: string, cwd: string, sandbox: Restrictions): CommandValidation & {
  command: string; parsed?: CommandAnalysis; gate: 'command-safety' | 'static-validator' | 'sandbox-manager';
} {
  const command = sessionCommand(input);
  const safety = checkSafety(command);
  if (!safety.valid) return { command, gate: 'command-safety', valid: false, reason: safety.error };
  const shell = getShellConfiguration().executable;
  let parsed: CommandAnalysis;
  try { parsed = analyzeShellCommand(command, cwd, shell); }
  catch { return { command, gate: 'static-validator', valid: false, reason: 'Shell analysis failed or exceeded its limits' }; }
  const verdict = validateCommand(command, shell, { cwd, parsed });
  if (!verdict.valid && !verdict.unknown) return { command, gate: 'static-validator', ...verdict };
  // An override can add a refusal, but cannot waive the configured policy.
  if (sandbox.checkRestrictions && sandbox instanceof SandboxManager &&
      sandbox.checkRestrictions !== SandboxManager.prototype.checkRestrictions) {
    const base = SandboxManager.prototype.checkRestrictions.call(sandbox, command, cwd, parsed);
    if (!base.valid) return { command, gate: 'sandbox-manager', ...base };
  }
  const restrictions = sandbox.checkRestrictions?.(command, cwd, parsed) ?? sandbox.validateCommand(command, cwd);
  return restrictions.valid ? { command, parsed, gate: 'static-validator', ...verdict }
    : { command, gate: 'sandbox-manager', ...restrictions };
}

export async function checkedRewrite(original: ReturnType<typeof checkCommand>, cwd: string, sandbox: Restrictions) {
  const { command } = original;
  const rewrite = await rewriteCommandWithRtk(command, cwd);
  if (!rewrite.rewritten) return original;
  const checked = checkCommand(rewrite.command, cwd, sandbox);
  return checked.valid ? checked : original;
}

/** What a person should know before the answer: the same words in the preview and in both executions. */
export function reviewMotives(form: string | undefined, sensitive: boolean | undefined): string[] {
  return [
    ...(form?.includes('PowerShell parser timed out')
      ? ['L’analyse a dépassé 4 secondes. Vous pouvez refuser et réessayer.'] : []),
    ...(sensitive ? ['Elle nomme un secret ou un déploiement.'] : []),
  ];
}

export function shellRefusal(reason: string, source: string, scope = ''): ToolResult {
  return refusedAction({ outcome: 'deny', source, scope, reason: refusalFeedback(reason) || 'Command refused' });
}

export function declinedCommand(review: ConfirmationResult, fallback: string, prefix = ''): ToolResult {
  const reason = refusalFeedback(review.feedback) || fallback;
  const decision = review.actionDecision;
  return {
    success: false, error: prefix + reason,
    actionDecision: decision && decision.outcome !== 'allow'
      ? { ...decision, reason: refusalFeedback(decision.reason) || reason }
      : { outcome: 'deny', source: 'confirmation', scope: '', reason },
  };
}

/**
 * Ask a person about a command nobody can fully read: `undefined` when approved, else the refusal the model reads.
 * Only a missing screen earns the native Git advice: after a person said no, it would teach a way around the answer.
 */
export async function reviewUnknown(command: string, cwd: string, motives: string[], reason?: string,
  remote?: boolean): Promise<ToolResult | undefined> {
  const blocked = `Command blocked: ${refusalFeedback(reason) || 'Local review required'}`;
  if (remote) return refusedAction({ outcome: 'deny', source: 'remote-review', scope: '', reason: blocked });
  const review = await ConfirmationService.getInstance().requestConfirmation({
    operation: [`Je ne comprends pas toute cette commande.${reviewWarning(command)}`, ...motives, 'Autoriser cette exécution ?'].join(' '),
    filename: command, content: command, detail: { cwd }, riskLevel: 'high',
    forcePrompt: true, localTerminalOnly: true,
  }, 'bash');
  if (review.confirmed) return undefined;
  const source = review.actionDecision?.source;
  const feedback = source === 'interactive-terminal' ? refusalFeedback(review.feedback ?? '') : '';
  const advice = source === 'no-interactive-terminal' ? gitCommandHint(command)
    : source === 'interactive-terminal'
      ? `The user refused this command${feedback ? `: ${feedback}` : '.'}\nDo not reach the same result another way; ask the user how to proceed.`
      : undefined;
  return { ...declinedCommand(review, blocked), error: [blocked, advice].filter(Boolean).join('\n') };
}
