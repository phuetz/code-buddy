/**
 * Headless mode processing for Code Buddy CLI
 *
 * Handles non-interactive command processing including:
 * - Single prompt processing
 * - Git commit-and-push automation
 * - Piped input handling
 */

import { execFileSync } from 'node:child_process';
import type { CodeBuddyAgent } from '../agent/codebuddy-agent.js';
import { gitNullDevice, safeGitCommand, withGitSafety } from '../utils/git-safety.js';
import { logger } from '../utils/logger.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat';

// Lazy imports for heavy modules
const lazyImport = {
  CodeBuddyAgent: () => import('../agent/codebuddy-agent.js').then(m => m.CodeBuddyAgent),
  ConfirmationService: () => import('../utils/confirmation-service.js').then(m => m.ConfirmationService),
};

export interface HeadlessOptions {
  apiKey: string;
  baseURL?: string;
  model?: string;
  explicitModel?: boolean;
  maxToolRounds?: number;
  selfHealEnabled?: boolean;
  outputFormat?: 'json' | 'text' | 'markdown' | 'stream-json';
}

/**
 * Process a single prompt in headless mode and exit
 */
export async function processPromptHeadless(
  prompt: string,
  options: HeadlessOptions
): Promise<void> {
  const {
    apiKey,
    baseURL,
    model,
    explicitModel,
    maxToolRounds,
    selfHealEnabled = true,
  } = options;

  try {
    const CodeBuddyAgent = await lazyImport.CodeBuddyAgent();
    // Without an explicit model the call keeps its four arguments, so the
    // constructor defaults (RAG tool selection on) apply exactly as before.
    const agent = explicitModel
      ? new CodeBuddyAgent(apiKey, baseURL, model, maxToolRounds, true, undefined, undefined, undefined, undefined, { explicitModel: true })
      : new CodeBuddyAgent(apiKey, baseURL, model, maxToolRounds);

    // Configure self-healing
    if (!selfHealEnabled) {
      agent.setSelfHealing(false);
    }

    // Configure confirmation service for headless mode (file grants remain scoped to the workspace)
    const { ConfirmationService } = await import('../utils/confirmation-service.js');
    const confirmationService = ConfirmationService.getInstance();
    confirmationService.setSessionFlag('allOperations', true);

    // Process the user message
    const chatEntries = await agent.processUserMessage(prompt, { surface: 'cli' });

    // Convert chat entries to OpenAI compatible message objects
    const messages: ChatCompletionMessageParam[] = [];

    for (const entry of chatEntries) {
      switch (entry.type) {
        case 'user':
          messages.push({
            role: 'user',
            content: entry.content,
          });
          break;

        case 'assistant': {
          const assistantMessage: ChatCompletionMessageParam = {
            role: 'assistant',
            content: entry.content,
          };

          // Add tool calls if present
          if (entry.toolCalls && entry.toolCalls.length > 0) {
            assistantMessage.tool_calls = entry.toolCalls.map((toolCall) => ({
              id: toolCall.id,
              type: 'function' as const,
              function: {
                name: toolCall.function.name,
                arguments: toolCall.function.arguments,
              },
            }));
          }

          messages.push(assistantMessage);
          break;
        }

        case 'tool_result':
          if (entry.toolCall) {
            messages.push({
              role: 'tool',
              tool_call_id: entry.toolCall.id,
              content: entry.content,
            });
          }
          break;
      }
    }

    // Output each message as a separate JSON object
    for (const message of messages) {
      console.log(JSON.stringify(message));
    }
  } catch (error: unknown) {
    // Output error in OpenAI compatible format
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.log(
      JSON.stringify({
        role: 'assistant',
        content: `Error: ${errorMessage}`,
      })
    );
    process.exit(1);
  }
}

// The model's BashTool keeps .git read-only. Run the requested local Git
// operations with argument vectors and keep pushes on the agent's guarded path.
function runLocalGit(args: string[], diffMayDiffer = false): { success: boolean; output?: string; error?: string } {
  try {
    const output = execFileSync('git', withGitSafety(args), {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    });
    return { success: true, output };
  } catch (error) {
    if (diffMayDiffer && (error as { status?: number }).status === 1) {
      return { success: true, output: (error as { stdout?: string }).stdout };
    }
    const stderr = (error as { stderr?: unknown }).stderr;
    const detail = typeof stderr === 'string' && stderr.trim() ? stderr.trim() : undefined;
    return { success: false, error: detail ?? (error instanceof Error ? error.message : String(error)) };
  }
}

/** Preview the commit without staging anything, including in an unborn repository. */
function previewCommitDiff(): string {
  const diffArgs = ['diff'];
  const read = (args: string[], diffMayDiffer = false): string => {
    const result = runLocalGit(['--no-optional-locks', ...args], diffMayDiffer);
    if (!result.success) throw new Error(result.error || 'Failed to read the changes');
    return result.output ?? '';
  };
  const tracked = [read([...diffArgs, '--cached']), read(diffArgs)];
  const untracked = read(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return [...tracked, ...untracked.map(file => read([...diffArgs, '--no-index', '--', gitNullDevice(), file], true))]
    .filter(Boolean).join('\n');
}

export async function handleCommitAndPushHeadless({
  apiKey, baseURL, model, maxToolRounds, configureAgent, info = console.log,
}: HeadlessOptions & {
  configureAgent?: (agent: CodeBuddyAgent) => Promise<void>;
  info?: (message: string) => void;
}): Promise<void> {
  try {
    const CodeBuddyAgent = await lazyImport.CodeBuddyAgent();
    const agent = new CodeBuddyAgent(apiKey, baseURL, model, maxToolRounds);
    await configureAgent?.(agent);

    // Configure confirmation service for headless mode (file grants remain scoped to the workspace)
    const ConfirmationService = await lazyImport.ConfirmationService();
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    info('🤖 Processing commit and push...\n');
    info('> /commit-and-push\n');

    const status = runLocalGit(['--no-optional-locks', 'status', '--porcelain']);
    if (!status.success) {
      info(`❌ git status: ${status.error || 'Failed to read the working tree status'}`);
      process.exit(1);
    }
    if (!status.output?.trim()) {
      info('❌ No changes to commit. Working directory is clean.');
      process.exit(1);
    }
    info('✅ git status: Changes detected');

    const diff = previewCommitDiff();
    const commitPrompt = `Generate a concise, professional git commit message for these changes:

Git Status:
${status.output}

Git Diff (staged and working tree changes):
${diff || 'No changes shown'}

Follow conventional commit format (feat:, fix:, docs:, etc.) and keep it under 72 characters.
Respond with ONLY the commit message, no additional text.`;

    info('🤖 Generating commit message...');
    const entries = await agent.processUserMessage(commitPrompt, { surface: 'cli' });
    const failedTurn = entries.find(entry => entry.turnError !== undefined);
    const message = entries.findLast(entry => entry.type === 'assistant' && !entry.toolCalls?.length && entry.content.trim())?.content.trim();
    const subject = message?.replace(/^["']|["']$/g, '').trim();
    if (failedTurn || !subject) {
      info(`❌ Failed to generate commit message${failedTurn?.turnError ? `: ${failedTurn.turnError}` : ''}`);
      process.exit(1);
    }

    info(`✅ Generated commit message: "${subject}"`);
    const staged = runLocalGit(['add', '.']);
    if (!staged.success) {
      info(`❌ git add: ${staged.error || 'Failed to stage changes'}`);
      process.exit(1);
    }
    info('✅ git add: Changes staged');
    const commit = runLocalGit(['commit', '-m', subject]);
    if (!commit.success) {
      info(`❌ git commit: ${commit.error || 'Commit failed'}`);
      process.exit(1);
    }
    info(`✅ git commit: ${commit.output?.split('\n')[0] || 'Commit successful'}`);

    let push = await agent.executeBashCommand(safeGitCommand('git push'));
    if (!push.success && push.error?.includes('no upstream branch')) {
      info('🔄 Setting upstream and pushing...');
      push = await agent.executeBashCommand(safeGitCommand('git push -u origin HEAD'));
    }
    if (!push.success) {
      info(`❌ git push: ${push.error || 'Push failed'}`);
      process.exit(1);
    }
    info(`✅ git push: ${push.output?.split('\n')[0] || 'Push successful'}`);
  } catch (error: unknown) {
    logger.error('Error during commit and push:', error as Error);
    process.exit(1);
  }
}

/**
 * Read piped input from stdin
 */
export async function readPipedInput(): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}
