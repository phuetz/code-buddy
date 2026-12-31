import { analyzeShellCommand, type CommandAnalysis } from '../../security/command-analysis.js';
import { validateCommand as checkSafety } from '../../utils/input-validator.js';
import { joinCommandLines } from '../../security/normalized-command-paths.js';
import { getShellConfiguration, shellWorkingDirectoryCommand } from '../../utils/shell-configuration.js';
import { ConfirmationService } from '../../utils/confirmation-service.js';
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

/**
 * Ask a person about a command nobody can fully read: `undefined` when approved, else the refusal the model reads.
 * Only a missing screen earns the native Git advice: after a person said no, it would teach a way around the answer.
 */
export async function reviewUnknown(command: string, cwd: string, motives: string[], reason?: string,
  remote?: boolean): Promise<string | undefined> {
  const blocked = `Command blocked: ${reason}`;
  if (remote) return blocked;
  const review = await ConfirmationService.getInstance().requestConfirmation({
    operation: [`Je ne comprends pas toute cette commande.${reviewWarning(command)}`, ...motives, 'Autoriser cette exécution ?'].join(' '),
    filename: command, content: command, detail: { cwd }, riskLevel: 'high',
    forcePrompt: true, localTerminalOnly: true,
  }, 'bash');
  if (review.confirmed) return undefined;
  const source = review.actionDecision?.source;
  const advice = source === 'no-interactive-terminal' ? gitCommandHint(command)
    : source === 'interactive-terminal'
      ? `The user refused this command${review.feedback ? `: ${review.feedback}` : '.'}\nDo not reach the same result another way; ask the user how to proceed.`
      : undefined;
  return [blocked, advice].filter(Boolean).join('\n');
}
