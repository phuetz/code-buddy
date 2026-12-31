import { checkAutomaticNetwork } from '../../providers/model-egress.js';
/**
 * Antigravity (`agy`) CLI subprocess provider.
 *
 * The provider is deliberately text-only: Code Buddy owns tool execution,
 * permissions, memory, and the agent loop. `agy` is constrained to plan mode
 * and its sandbox, and receives no undocumented flags.
 */

import { spawnTimed } from '../../utils/child-timeout.js';
import { StringDecoder } from 'node:string_decoder';
import { CLIENT_RUNTIME } from '../../config/client-runtime.js';
import { advisorEnvironment, childStopper } from './advisor-process.js';
import type { ChatCompletionChunk } from 'openai/resources/chat';
import type {
  ChatOptions,
  CodeBuddyMessage,
  CodeBuddyResponse,
  CodeBuddyTool,
} from '../client.js';
import type { Provider } from './provider-interface.js';

export interface AgyCliProviderOptions {
  binaryPath: string;
  model: string;
  defaultMaxTokens: number;
  requestTimeoutMs?: number;
  /** Explicit, caller-supplied additions to the filtered launch environment. */
  extraEnv?: Record<string, string>;
}

const STDOUT_BYTES_CAP = 10 * 1024 * 1024;
const STDERR_BYTES_CAP = 1024 * 1024;
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(27)}(?:[@-Z\\-_]|\\[[0-?]*[ -/]*[@-~])`,
  'g',
);

const ADVISOR_BOUNDARY = [
  '# External advisor boundary',
  'Return analysis as plain text only.',
  'Do not edit files, run commands, invoke tools, or ask for permissions.',
  'Code Buddy is the sole tool executor and will independently verify your answer.',
].join('\n');

export class AgyCliProvider implements Provider {
  private readonly binaryPath: string;
  private model: string;
  private readonly requestTimeoutMs: number;
  private readonly extraEnv: Record<string, string>;

  constructor(options: AgyCliProviderOptions) {
    if (!options.binaryPath?.trim()) {
      throw new Error('AgyCliProvider: binaryPath is required');
    }
    if (!options.model?.trim()) {
      throw new Error('AgyCliProvider: model is required');
    }
    this.binaryPath = options.binaryPath;
    this.model = options.model;
    this.requestTimeoutMs = options.requestTimeoutMs ?? CLIENT_RUNTIME.advisorProcess.timeoutMs;
    this.extraEnv = options.extraEnv ?? {};
  }

  setModel(model: string): void {
    this.model = model;
  }

  getProviderName(): string {
    return 'agy-cli';
  }

  async chat(
    messages: CodeBuddyMessage[],
    _tools?: CodeBuddyTool[],
    options?: ChatOptions,
  ): Promise<CodeBuddyResponse> {
    let stdout = '';
    for await (const text of this.run(messages, options, true)) stdout += text;
    const content = stripAnsi(stdout).trim();
    if (!content) {
      throw new Error('agy-cli: subprocess returned an empty response');
    }
    return {
      choices: [{
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      }],
    };
  }

  async *chatStream(
    messages: CodeBuddyMessage[],
    _tools?: CodeBuddyTool[],
    options?: ChatOptions,
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const model = options?.model ?? this.model;
    for await (const text of this.run(messages, options)) {
      const content = stripAnsi(text);
      if (content) yield makeChunk(model, content, null);
    }
    yield makeChunk(model, '', 'stop');
  }

  private async *run(
    messages: CodeBuddyMessage[], options?: ChatOptions, captureErrorPreview = false,
  ): AsyncGenerator<string> {
    if (options?.signal?.aborted) throw new Error('agy-cli: request aborted');
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
      throw new Error('agy-cli: invalid request timeout');
    }
    checkAutomaticNetwork('agy CLI');
    const child = spawnTimed(this.binaryPath, [
      '--print', formatMessagesForAgy(messages),
      '--mode', 'plan', '--sandbox',
      '--model', options?.model ?? this.model,
      '--print-timeout', `${timeoutMs}ms`,
    ], {
      shell: false,
      env: { ...advisorEnvironment(process.env), ...this.extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = childStopper(child, CLIENT_RUNTIME.advisorProcess.agyGraceMs);
    let closed = false;
    let release!: (code: number | null) => void;
    const exit = new Promise<number | null>(resolve => { release = resolve; });
    child.once('close', code => {
      if (closed) return;
      closed = true;
      release(code);
    });
    let failure: Error | undefined;
    const fail = (error: Error) => {
      failure ??= error;
      void stop();
      if (!closed) {
        closed = true;
        release(null);
      }
    };
    const timeout = setTimeout(() => fail(new Error(`agy-cli: timeout after ${timeoutMs}ms`)), timeoutMs);
    const abort = () => fail(new Error('agy-cli: request aborted'));
    options?.signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => {
      failure ??= new Error(`agy-cli: failed to spawn ${this.binaryPath} — ${error.message}`);
    });
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= STDERR_BYTES_CAP) stderrChunks.push(chunk);
    });
    let stdoutBytes = 0;
    let preview = '';
    const decoder = new StringDecoder('utf8');
    try {
      for await (const chunk of child.stdout) {
        stdoutBytes += chunk.length;
        if (stdoutBytes > STDOUT_BYTES_CAP) {
          fail(new Error(`agy-cli: stdout exceeded ${STDOUT_BYTES_CAP} bytes`));
          break;
        }
        const text = decoder.write(chunk);
        if (captureErrorPreview && preview.length < 500) preview += text.slice(0, 500 - preview.length);
        if (text && !failure) yield text;
      }
      const tail = decoder.end();
      if (tail && !failure) yield tail;
      const code = await exit;
      if (failure) throw failure;
      if (code !== 0) throw mapAgyError(code, Buffer.concat(stderrChunks).toString('utf8') || preview);
    } catch (error) {
      // An abort or a timeout closes stdout: report its cause, not the closed pipe.
      throw failure ?? error;
    } finally {
      clearTimeout(timeout);
      options?.signal?.removeEventListener('abort', abort);
      if (failure || !closed) await stop();
    }
  }
}

export function formatMessagesForAgy(messages: CodeBuddyMessage[]): string {
  const blocks = [ADVISOR_BOUNDARY];
  for (const message of messages) {
    if (!message) continue;
    const content = extractMessageText(message);
    if (!content) continue;
    const role = message.role === 'system'
      ? 'System'
      : message.role === 'assistant'
        ? 'Assistant'
        : message.role === 'tool'
          ? 'Tool result supplied by Code Buddy'
          : 'User';
    blocks.push(`# ${role}\n${content}`);
  }
  return blocks.join('\n\n');
}

function extractMessageText(message: CodeBuddyMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && 'text' in part) {
        return (part as { text?: string }).text ?? '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function makeChunk(
  model: string,
  content: string,
  finishReason: 'stop' | null,
): ChatCompletionChunk {
  return {
    id: 'agy-cli-stream',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      delta: content ? { role: 'assistant', content } : {},
      finish_reason: finishReason,
    }],
  } as ChatCompletionChunk;
}

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, '');
}

function mapAgyError(exitCode: number | null, details: string): Error {
  const summary = stripAnsi(details).trim().slice(0, 500);
  return new Error(`agy-cli: subprocess exited with code ${exitCode} — ${summary || 'no details'}`);
}
