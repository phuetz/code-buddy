import { spawnTimed } from '../../utils/child-timeout.js';
import { checkAutomaticNetwork } from '../../providers/model-egress.js';
/** Claude subscription conversation bridge. No native, MCP or Code Buddy tools. */
import type { spawn } from 'node:child_process';
import { advisorEnvironment, childStopper } from './advisor-process.js';
import { CLIENT_RUNTIME } from '../../config/client-runtime.js';
import { StringDecoder } from 'node:string_decoder';
import type { ChatCompletionChunk } from 'openai/resources/chat';
import type { ChatOptions, CodeBuddyMessage, CodeBuddyResponse, CodeBuddyTool } from '../client.js';
import type { Provider } from './provider-interface.js';
import { formatMessagesForCli } from './provider-gemini-cli.js';

export const CLAUDE_CLI_DEFAULT_MODEL = 'claude-cli/default';
const OUTPUT_CAP = 10 * 1024 * 1024;

export interface ClaudeCliProviderOptions {
  binaryPath?: string;
  /** `claude-cli/default` leaves model selection to the user's Claude CLI. */
  model?: string;
  requestTimeoutMs?: number;
  /** Dependency injection for deterministic subprocess tests. */
  spawn?: typeof spawn;
  extraEnv?: NodeJS.ProcessEnv;
}

export function buildClaudeCliEnvironment(
  parent: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return advisorEnvironment({ ...parent, ...overrides }, ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']);
}

type JsonRecord = Record<string, unknown>;
function record(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('claude-cli: malformed JSON event');
  }
  return value as JsonRecord;
}
function parseJson(text: string): JsonRecord {
  try {
    return record(JSON.parse(text));
  } catch {
    // Do not echo output: it may contain confidential prompt material.
    throw new Error('claude-cli: malformed JSON output');
  }
}

function cliError(details: string, status?: number): Error {
  const error = Object.assign(new Error(`claude-cli: ${details.slice(0, 500)}`), {
    status,
    code: undefined as string | undefined,
  });
  if (/not logged in|please (?:run )?\/?login|authentication|unauthorized|invalid.*token/i.test(details)) {
    error.status = 401;
  } else if (/usage.limit|(?:hit|reached|exceeded).*limit|limit.*(?:reached|exceeded)|quota|out.of.credits|credit balance/i.test(details)) {
    error.status = 429;
    error.code = 'usage_limit_reached';
  } else if (/overloaded/i.test(details)) {
    error.status = 529;
  } else if (/connection|network|fetch failed/i.test(details)) {
    error.code = 'ECONNREFUSED';
  }
  return error;
}

function checkResult(event: JsonRecord): void {
  if (event.type !== 'result') throw new Error('claude-cli: missing terminal result');
  if (event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')) {
    const details = typeof event.result === 'string' ? event.result
      : Array.isArray(event.errors) ? event.errors.join('; ') : String(event.subtype ?? 'CLI error');
    throw cliError(details, typeof event.api_error_status === 'number' ? event.api_error_status : undefined);
  }
  if (typeof event.result !== 'string') throw new Error('claude-cli: result text missing');
}

function usage(event: JsonRecord): CodeBuddyResponse['usage'] {
  if (!event.usage) return undefined;
  const u = record(event.usage);
  const count = (key: string): number => typeof u[key] === 'number' && Number.isFinite(u[key])
    ? Math.max(0, u[key] as number) : 0;
  const cached = count('cache_read_input_tokens');
  const input = count('input_tokens') + count('cache_creation_input_tokens') + cached;
  const output = count('output_tokens');
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, cached_tokens: cached };
}

function abortError(signal: AbortSignal): Error {
  const error = new Error('claude-cli: request aborted', { cause: signal.reason });
  error.name = 'AbortError';
  return error;
}

export class ClaudeCliProvider implements Provider {
  private model: string;
  constructor(private readonly config: ClaudeCliProviderOptions = {}) {
    this.model = config.model || process.env.CODEBUDDY_CLAUDE_CLI_MODEL || CLAUDE_CLI_DEFAULT_MODEL;
  }
  setModel(model: string): void { this.model = model; }
  getProviderName(): string { return 'claude-cli'; }

  private args(stream: boolean, opts?: ChatOptions): string[] {
    const args = [
      '-p', '--output-format', stream ? 'stream-json' : 'json',
      '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--disable-slash-commands', '--no-session-persistence',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
      '--system-prompt', 'You are a conversational assistant. You have no tools. Never claim to execute actions.',
    ];
    if (stream) args.push('--verbose', '--include-partial-messages');
    const model = opts?.model || this.model;
    if (model !== CLAUDE_CLI_DEFAULT_MODEL) {
      args.push('--model', model.replace(/^claude-cli\//, ''));
    }
    return args;
  }

  /** One lifecycle for both output formats; timeout also covers stdout EOF → close. */
  private async *run(messages: CodeBuddyMessage[], stream: boolean, opts?: ChatOptions): AsyncGenerator<string> {
    if (opts?.signal?.aborted) throw abortError(opts.signal);
    checkAutomaticNetwork('claude CLI');
    const env = buildClaudeCliEnvironment(process.env, this.config.extraEnv);
    const child = (this.config.spawn ?? spawnTimed)(
      this.config.binaryPath || process.env.CODEBUDDY_CLAUDE_CLI_PATH || 'claude', this.args(stream, opts),
      { shell: false, stdio: ['pipe', 'pipe', 'pipe'], env },
    );
    const stopChild = childStopper(child, CLIENT_RUNTIME.advisorProcess.claudeGraceMs);
    const queue: string[] = [];
    const decoder = new StringDecoder('utf8');
    let wake: (() => void) | undefined;
    const notify = (): void => { wake?.(); wake = undefined; };
    let closed = false;
    let terminalError: Error | undefined;
    let stdoutBytes = 0;
    let stderr = '';
    let diagnostics = '';
    let pending = '';
    const fail = (error: Error): void => {
      terminalError ??= error;
      void stopChild();
      notify();
    };
    const timeoutMs = opts?.timeoutMs ?? this.config.requestTimeoutMs ?? CLIENT_RUNTIME.advisorProcess.timeoutMs;
    const timer = setTimeout(() => fail(Object.assign(
      new Error(`claude-cli: timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' },
    )), timeoutMs);
    timer.unref();
    const onAbort = (): void => { if (opts?.signal) fail(abortError(opts.signal)); };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error: NodeJS.ErrnoException) => {
      fail(Object.assign(new Error(error.code === 'ENOENT'
        ? 'claude-cli: binary not found; install Claude Code or set CODEBUDDY_CLAUDE_CLI_PATH'
        : 'claude-cli: subprocess could not start', { cause: error }), { code: 'ECONNREFUSED' }));
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // The CLI can close stdin early when reporting auth/argument errors.
      if (error.code !== 'EPIPE') fail(error);
    });
    child.stdout.on('data', (data: Buffer) => {
      stdoutBytes += data.length;
      if (stdoutBytes > OUTPUT_CAP) { fail(new Error('claude-cli: stdout exceeded 10 MiB')); return; }
      const text = decoder.write(data);
      diagnostics = (diagnostics + text).slice(-8192);
      if (!stream) queue.push(text);
      else {
        pending += text;
        let index: number;
        while ((index = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, index);
          pending = pending.slice(index + 1);
          if (line.trim()) queue.push(line);
        }
      }
      notify();
    });
    child.stderr.on('data', (data: Buffer) => {
      // Bounded independently of stdout, including for a noisy stalled CLI.
      stderr = (stderr + data.toString('utf8')).slice(-4096);
    });
    child.on('close', (code: number | null) => {
      closed = true;
      const tail = decoder.end();
      if (stream) { if ((pending + tail).trim()) queue.push(pending + tail); }
      else if (tail) queue.push(tail);
      if (code !== 0 && !terminalError) {
        let details = stderr || diagnostics || `exited with code ${code}`;
        let status: number | undefined;
        try {
          const event = parseJson(diagnostics.trim().split('\n').at(-1) ?? '');
          if (typeof event.result === 'string') details = event.result;
          if (Array.isArray(event.errors)) details = event.errors.join('; ');
          if (typeof event.api_error_status === 'number') status = event.api_error_status;
        } catch { /* Plain stderr remains a valid CLI diagnostic. */ }
        terminalError = cliError(details, status);
      }
      notify();
    });
    if (opts?.signal?.aborted) onAbort();
    // All prompt/history content travels through the pipe, never argv. Close stdin.
    child.stdin.end(formatMessagesForCli(messages));
    try {
      while (true) {
        if (terminalError) throw terminalError;
        const line = queue.shift();
        if (line !== undefined) yield line;
        else if (closed) break;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      if (!closed || terminalError) await stopChild();
    }
  }

  async chat(messages: CodeBuddyMessage[], _tools?: CodeBuddyTool[], opts?: ChatOptions): Promise<CodeBuddyResponse> {
    let text = '';
    for await (const part of this.run(messages, false, opts)) text += part;
    const result = parseJson(text);
    checkResult(result);
    return {
      choices: [{ message: { role: 'assistant', content: result.result as string }, finish_reason: 'stop' }],
      usage: usage(result),
    };
  }

  async *chatStream(messages: CodeBuddyMessage[], _tools?: CodeBuddyTool[], opts?: ChatOptions): AsyncGenerator<ChatCompletionChunk> {
    const chunk = (content: string, finish: boolean, u?: CodeBuddyResponse['usage']): ChatCompletionChunk => ({
      id: 'claude-cli-stream', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
      model: opts?.model || this.model,
      choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish ? 'stop' : null }],
      ...(u ? { usage: { ...u, prompt_tokens_details: { cached_tokens: u.cached_tokens ?? 0 } } } : {}),
    });
    let result: JsonRecord | undefined;
    let partial = false;
    let assistantText = '';
    for await (const line of this.run(messages, true, opts)) {
      const event = parseJson(line);
      if (result) throw new Error('claude-cli: event after terminal result');
      if (event.type === 'stream_event') {
        const e = record(event.event);
        if (e.type === 'content_block_start' && record(e.content_block).type === 'tool_use') {
          throw new Error('claude-cli: unexpected native tool call (conversation only)');
        }
        if (e.type === 'content_block_delta') {
          const delta = record(e.delta);
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            partial = true;
            yield chunk(delta.text, false);
          }
        }
      } else if (event.type === 'assistant') {
        const message = record(event.message);
        if (Array.isArray(message.content)) {
          for (const value of message.content) {
            const block = record(value);
            if (block.type === 'tool_use') throw new Error('claude-cli: unexpected native tool call (conversation only)');
            if (block.type === 'text' && typeof block.text === 'string') assistantText += block.text;
          }
        }
        if (event.error) throw cliError(assistantText || String(event.error));
      } else if (event.type === 'result') {
        checkResult(event);
        result = event;
      } else if (event.type === 'error') {
        throw cliError(typeof event.message === 'string' ? event.message : JSON.stringify(event.error));
      } else if (event.type !== 'system' && event.type !== 'rate_limit_event') {
        throw new Error('claude-cli: unsupported stream event');
      }
    }
    if (!result) throw new Error('claude-cli: missing terminal result');
    if (!partial) yield chunk((result.result as string) || assistantText, false);
    // Wait for successful process close before announcing completion.
    yield chunk('', true, usage(result));
  }
}
