import { modelFetch } from '../providers/model-egress.js';
/**
 * User-Configurable Hooks System
 *
 * Reads `.codebuddy/hooks.json` (event-keyed format) and executes
 * user-defined hooks with 4 handler types: command, http, prompt, agent.
 *
 * Configuration format:
 * ```json
 * {
 *   "hooks": {
 *     "PreToolUse": [{ "type": "command", "command": "eslint --fix $FILE", "if": "str_replace_editor" }],
 *     "PostToolUse": [{ "type": "http", "url": "https://example.com/hook" }]
 *   }
 * }
 * ```
 *
 * Exit code semantics (command handlers):
 * - 0  → interpret JSON decisions (block/deny/ask); allow otherwise
 * - 2  → BLOCK; send stderr as feedback to the LLM
 * - other → warning; blocks only in strict mode
 *
 * @module hooks/user-hooks
 */

import { trackedSecretShellRefusal } from '../security/tracked-secret-shell.js';
import { spawn, spawnSync } from 'child_process';
import * as path from 'path';
import { canExecuteHooksAt, loadHookConfig, buildHookEnv } from './project-hook-config.js';
import { logger } from '../utils/logger.js';
import { allowProjectConfig } from '../security/project-trust.js';
import type { ContextCompactionPayload } from '../events/types.js';

// ─── Event Types ──────────────────────────────────────────────────────────────

export type UserHookEvent =
  | 'SessionStart'
  | 'SessionEnd'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PermissionRequest'
  | 'PermissionDenied'
  | 'Stop'
  | 'StopFailure'
  | 'FileChanged'
  | 'PreCompact'
  | 'PostCompact'
  | 'BeforeMemoryWrite'
  | 'AfterRunComplete'
  | 'BeforeScheduledDelivery'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'TaskCreated'
  | 'TaskCompleted'
  | 'pre_compact';

// ─── Handler Types ────────────────────────────────────────────────────────────

export type UserHookHandlerType = 'command' | 'http' | 'prompt' | 'agent';

export interface UserHookHandler {
  type: UserHookHandlerType;
  /** Shell command string (for 'command' type). Context variables TOOL_NAME, FILE, SESSION_ID, CWD, TOOL_INPUT are available in env and stdin. */
  command?: string;
  /** URL to POST context JSON to (for 'http' type). */
  url?: string;
  /** Additional HTTP headers; ${ENV_VAR} placeholders resolved from process.env. */
  headers?: Record<string, string>;
  /** LLM prompt text to evaluate (for 'prompt' type). Returns yes/no decision. */
  prompt?: string;
  /** Sub-agent configuration (for 'agent' type). */
  agent?: { role?: string; prompt: string };
  /**
   * Conditional execution filter: only run this handler when the tool name
   * matches this string (exact or substring).
   */
  if?: string;
  /** Timeout in milliseconds (default: 10000). */
  timeout?: number;
  /** Fail closed on transport/output failures; global strict mode also enables this. */
  failClosed?: boolean;
}

// ─── Context & Result ─────────────────────────────────────────────────────────

export interface HookContext {
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: { success: boolean; output?: string };
  filePath?: string;
  sessionId?: string;
  [key: string]: unknown;
}

/** JSON output from command stdout (exit 0) or a successful HTTP response. */
export interface UserHookOutput {
  hookEventName?: string;
  permissionDecision?: 'allow' | 'deny' | 'ask' | 'defer';
  permissionDecisionReason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
  decision?: 'block' | 'allow' | 'approve';
  reason?: string;
  hookSpecificOutput?: Pick<UserHookOutput,
    'hookEventName' | 'permissionDecision' | 'permissionDecisionReason' |
    'updatedInput' | 'additionalContext' | 'decision' | 'reason'>;
}

export interface HookResult {
  /** false for explicit refusals or failures in strict mode. */
  allowed: boolean;
  /** Hook reason or transport feedback to inject into LLM context. */
  feedback?: string;
  /** Modified tool input to pass through. */
  updatedInput?: Record<string, unknown>;
  /** Additional context string from hook output. */
  additionalContext?: string;
}

// ─── Config Shape ─────────────────────────────────────────────────────────────

type HooksConfigFile = {
  hooks?: Partial<Record<UserHookEvent, UserHookHandler[]>>;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Global strictness cannot be disabled by a permissive handler. */
function isStrictHook(handler: UserHookHandler): boolean {
  return process.env.CODEBUDDY_HOOKS_STRICT === 'true' || handler.failClosed === true;
}

/** Keep historical fail-open behavior unless strictness is explicitly enabled. */
function hookFailure(strict: boolean, reason: string): HookResult {
  logger.warn(`[user-hooks] ${reason}`);
  return strict
    ? { allowed: false, feedback: `Hook strict mode refused action: ${reason}` }
    : { allowed: true };
}

/** Interpret successful transport output; explicit refusals win over any allow. */
function interpretHookOutput(body: string, includeAllowFeedback = false, strict = false): HookResult {
  // Replacement characters and raw NUL indicate unreadable transport output.
  if (strict && (body.includes('\uFFFD') || body.includes('\0'))) {
    return hookFailure(true, 'sortie de hook illisible');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.trim());
  } catch {
    const looksLikeJson = strict ? /^\s*\{|\{\s*"/.test(body) : body.includes('{') || body.includes('[');
    if (looksLikeJson && (strict || /\b(block|deny)\b/i.test(body))) {
      return hookFailure(strict, 'JSON de hook non analysable'
        + (/\b(block|deny)\b/i.test(body) ? ' mentionnant block ou deny' : '')
        + (strict ? '' : ' ; décision ignorée'));
    }
    return { allowed: true };
  }

  const unknownDecision = (value: unknown): HookResult => ({
    allowed: false,
    feedback: `décision de hook inconnue : ${JSON.stringify(value)}`,
  });
  const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  if (!isObject(parsed)) {
    return hookFailure(strict, 'racine JSON non objet ; sortie traitée comme du texte');
  }
  if ('hookSpecificOutput' in parsed && !isObject(parsed.hookSpecificOutput)) {
    return unknownDecision(parsed.hookSpecificOutput);
  }

  // Runtime JSON cannot be trusted to obey UserHookOutput's TypeScript unions.
  const candidates = [parsed.hookSpecificOutput, parsed].filter(isObject);
  for (const candidate of candidates) {
    for (const field of ['decision', 'permissionDecision'] as const) {
      if (!(field in candidate)) continue;
      const value = candidate[field];
      if (typeof value !== 'string') return unknownDecision(value);
      const normalized = String(value).trim().toLowerCase();
      const recognized = field === 'decision'
        ? ['block', 'allow', 'approve']
        : ['allow', 'deny', 'ask', 'defer'];
      if (!recognized.includes(normalized)) return unknownDecision(value);
      candidate[field] = normalized;
    }
  }

  const output = parsed as UserHookOutput;
  const specific = output.hookSpecificOutput;
  const levels = [specific, output];
  const blocked = levels.find((candidate) => candidate?.decision === 'block');
  if (blocked) {
    return { allowed: false, feedback: blocked.reason ?? output.reason ?? body };
  }

  // Check both levels: an allow at one level must not hide a refusal at the other.
  const denied = levels.find((candidate) => candidate?.permissionDecision === 'deny');
  if (denied) {
    return {
      allowed: false,
      feedback: denied.permissionDecisionReason ?? denied.reason ?? output.reason ?? 'Blocked by hook',
    };
  }

  const asked = levels.find((candidate) => candidate?.permissionDecision === 'ask');
  if (asked) {
    // HookResult has no pending-approval state or confirmation channel. Fail closed;
    // falling through could auto-confirm via permission modes or session flags.
    const reason = asked.permissionDecisionReason ?? asked.reason ?? output.reason;
    return {
      allowed: false,
      feedback: 'Hook requires explicit approval (permissionDecision: ask)'
        + (reason ? `: ${reason}` : ''),
    };
  }

  return {
    allowed: true,
    updatedInput: specific?.updatedInput ?? output.updatedInput,
    additionalContext: specific?.additionalContext ?? output.additionalContext,
    ...(includeAllowFeedback ? { feedback: output.reason } : {}),
  };
}

/**
 * Resolve `${ENV_VAR}` placeholders from the filtered hook environment.
 * Unknown variables are left as-is.
 */
function resolveEnvPlaceholders(value: string): string {
  const env = buildHookEnv();
  return value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
    return env[name] ?? `\${${name}}`;
  });
}

/**
 * Context values, including TOOL_INPUT, travel only in the child environment
 * (and stdin). Do not interpolate them into shell source: JSON is not shell
 * quoting. POSIX hooks may use "$TOOL_INPUT"; cmd hooks should consume stdin
 * or read TOOL_INPUT from a helper script rather than expand it into commands.
 */

/**
 * Resolve `${ENV_VAR}` placeholders in all header values.
 */
function resolveHeaderEnvVars(headers: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = resolveEnvPlaceholders(value);
  }
  return resolved;
}

/**
 * Check whether a handler's `if` condition matches the current tool name.
 * Returns true when no condition is set.
 */
function matchesCondition(handler: UserHookHandler, context: HookContext): boolean {
  if (!handler.if) return true;
  if (!context.toolName) return false;
  return context.toolName === handler.if || context.toolName.includes(handler.if);
}

/** Merge a child HookResult into the combined accumulator (first block wins). */
function mergeResult(combined: HookResult, child: HookResult): HookResult {
  if (!child.allowed) {
    return {
      allowed: false,
      feedback: child.feedback ?? combined.feedback,
      updatedInput: undefined,
      additionalContext: child.additionalContext ?? combined.additionalContext,
    };
  }
  return {
    allowed: combined.allowed,
    feedback: combined.feedback,
    updatedInput: child.updatedInput
      ? { ...combined.updatedInput, ...child.updatedInput }
      : combined.updatedInput,
    additionalContext: child.additionalContext
      ? [combined.additionalContext, child.additionalContext].filter(Boolean).join('\n')
      : combined.additionalContext,
  };
}

// ─── UserHooksManager ────────────────────────────────────────────────────────

export class UserHooksManager {
  private configDir: string;
  private hooksMap: Partial<Record<UserHookEvent, UserHookHandler[]>> = {};

  constructor(configDir: string) {
    this.configDir = configDir;
    this.loadConfig();
  }

  private canExecuteHooks(): boolean {
    return canExecuteHooksAt(this.configDir, path.join(this.configDir, '.codebuddy', 'hooks.json'));
  }

  /**
   * (Re-)load hooks from `.codebuddy/hooks.json`.
   * Silently skips missing files; logs warnings on parse errors.
   */
  loadConfig(): void {
    const parsed = loadHookConfig<HooksConfigFile>(this.configDir);
    this.hooksMap = parsed?.hooks && !Array.isArray(parsed.hooks) ? parsed.hooks : {};
  }

  /**
   * Execute all handlers registered for `event`, filtered by their `if`
   * condition. Returns an aggregated HookResult. The first blocking handler
   * short-circuits further execution.
   */
  async executeHooks(event: UserHookEvent, context: HookContext): Promise<HookResult> {
    const handlers = this.hooksMap[event];
    if (!handlers || handlers.length === 0) {
      return { allowed: true };
    }

    if (!this.canExecuteHooks()) return { allowed: true };

    let combined: HookResult = { allowed: true };

    for (const handler of handlers) {
      if (!matchesCondition(handler, context)) continue;

      let result: HookResult;
      try {
        switch (handler.type) {
          case 'command':
            result = await this.executeCommand(handler, context, event);
            break;
          case 'http':
            result = await this.executeHttp(handler, context, event);
            break;
          case 'prompt':
            result = await this.executePrompt(handler, context);
            break;
          case 'agent':
            result = await this.executeAgent(handler, context);
            break;
          default:
            logger.warn(`[user-hooks] Unknown handler type: ${(handler as UserHookHandler).type}`);
            result = { allowed: true };
        }
      } catch (err) {
        result = hookFailure(isStrictHook(handler), `Handler threw unexpectedly: ${err}`);
      }

      combined = mergeResult(combined, result);

      // Short-circuit on first block
      if (!combined.allowed) break;
    }

    return combined;
  }

  /**
   * Run command handlers configured for the synchronous compaction boundary.
   * ContextManagerV2 deliberately remains synchronous, so this uses the same
   * hooks.json command format with a bounded synchronous child process.
   * Hook output is advisory: failures are logged and never block compaction.
   */
  runPreCompact(payload: ContextCompactionPayload): string | undefined {
    const handlers = [
      ...(this.hooksMap.pre_compact ?? []),
      ...(this.hooksMap.PreCompact ?? []),
    ];
    if (handlers.length === 0 || !this.canExecuteHooks()) return undefined;
    const hookContext: HookContext = { ...payload };

    const preserved: string[] = [];
    for (const handler of handlers) {
      if (!matchesCondition(handler, hookContext)) continue;
      if (handler.type !== 'command') {
        logger.warn('[user-hooks] pre_compact hooks currently support command handlers only');
        continue;
      }

      const output = this.executePreCompactCommand(handler, payload);
      if (output) preserved.push(output);
      if (preserved.join('\n').length >= 2_000) break;
    }

    const result = preserved.join('\n').trim().slice(0, 2_000);
    return result || undefined;
  }

  private executePreCompactCommand(
    handler: UserHookHandler,
    payload: ContextCompactionPayload,
  ): string | undefined {
    if (!handler.command) {
      logger.warn('[user-hooks] pre_compact command handler missing `command` field');
      return undefined;
    }

    const timeout = Math.min(Math.max(handler.timeout ?? 5_000, 1), 5_000);
    const event: UserHookEvent = 'pre_compact';
    const shellCommand = handler.command;
    const isWindows = process.platform === 'win32';
    const shell = isWindows ? (process.env.ComSpec ?? 'cmd.exe') : 'sh';
    const shellArgs = isWindows ? ['/d', '/s', '/c', `"${shellCommand}"`] : ['-c', shellCommand];
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync(shell, shellArgs, {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout,
        killSignal: 'SIGTERM',
        windowsHide: true,
        ...(isWindows ? { windowsVerbatimArguments: true } : {}),
        env: {
          ...buildHookEnv(),
          CODEBUDDY_HOOK_EVENT: event,
          EVENT: event,
          TOOL_NAME: '',
          TOOL_INPUT: '{}',
          FILE: '',
          SESSION_ID: '',
          CWD: process.cwd(),
        },
      });
    } catch (error: unknown) {
      logger.warn(`[user-hooks] pre_compact hook failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }

    // A hook that does not read stdin can exit before the payload is written:
    // spawnSync then reports EPIPE next to a clean exit and complete stdout.
    // The asynchronous path ignores the same closed-stdin error. Any other
    // error, a signal (timeout) or a non-zero status still rejects the hook.
    const stdinClosedByCleanExit = (result.error as NodeJS.ErrnoException | undefined)?.code === 'EPIPE'
      && result.status === 0 && result.signal === null;
    if (result.error && !stdinClosedByCleanExit) {
      logger.warn(`[user-hooks] pre_compact hook failed: ${result.error.message}`);
      return undefined;
    }
    if (result.status !== 0) {
      logger.warn(
        `[user-hooks] pre_compact hook exited ${result.status ?? 'without a status'} (output omitted)`,
      );
      return undefined;
    }

    return String(result.stdout ?? '').trim() || undefined;
  }

  // ─── Command Handler ──────────────────────────────────────────────────────

  private async executeCommand(
    handler: UserHookHandler,
    context: HookContext,
    event: UserHookEvent
  ): Promise<HookResult> {
    if (!handler.command) {
      logger.warn('[user-hooks] command handler missing `command` field');
      return { allowed: true };
    }

    const refusal = await trackedSecretShellRefusal(this.configDir);
    if (refusal) return { allowed: false, feedback: refusal };

    const timeout = handler.timeout ?? 10_000;
    const shellCommand = handler.command;

    return new Promise<HookResult>((resolve) => {
      const isWindows = process.platform === 'win32';
      const shell = isWindows ? (process.env.ComSpec ?? 'cmd.exe') : 'sh';
      const shellArgs = isWindows ? ['/d', '/s', '/c', `"${shellCommand}"`] : ['-c', shellCommand];

      const child = spawn(shell, shellArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !isWindows,
        windowsHide: true,
        ...(isWindows ? { windowsVerbatimArguments: true } : {}),
        env: {
          ...buildHookEnv(),
          EVENT: event,
          CODEBUDDY_HOOK_EVENT: event,
          TOOL_NAME: context.toolName ?? '',
          TOOL_INPUT: context.toolInput ? JSON.stringify(context.toolInput) : '{}',
          FILE: context.filePath ?? '',
          SESSION_ID: context.sessionId ?? '',
          CWD: process.cwd(),
        },
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        if (!isWindows && child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
      }, timeout);

      // Write context JSON to stdin
      child.stdin.on('error', (err: Error) => {
        logger.debug(`[user-hooks] command stdin closed: ${err.message}`);
      });
      try {
        child.stdin.end(JSON.stringify({ event, ...context }));
      } catch {
        // stdin may already be closed
      }

      // Decode complete UTF-8 characters even when a child splits their bytes.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });

      child.on('error', (err: Error) => {
        clearTimeout(timer);
        resolve(hookFailure(isStrictHook(handler), `command spawn error: ${err.message}`));
      });

      child.on('close', (code: number | null) => {
        clearTimeout(timer);

        if (timedOut) {
          resolve(hookFailure(isStrictHook(handler), `command handler timed out after ${timeout}ms`));
          return;
        }

        if (code === 0) {
          resolve(interpretHookOutput(stdout, true, isStrictHook(handler)));
        } else if (code === 2) {
          // Exit 2 = BLOCK (Standard convention)
          const feedback = stderr.trim() || stdout.trim() || 'Blocked by hook';
          logger.debug('[user-hooks] command handler blocked action (output omitted)');
          resolve({ allowed: false, feedback });
        } else {
          resolve(hookFailure(isStrictHook(handler), `command handler exited ${code} (output omitted)`));
        }
      });
    });
  }

  // ─── HTTP Handler ─────────────────────────────────────────────────────────

  private async executeHttp(
    handler: UserHookHandler,
    context: HookContext,
    event: UserHookEvent
  ): Promise<HookResult> {
    if (!handler.url) {
      logger.warn('[user-hooks] http handler missing `url` field');
      return { allowed: true };
    }

    const timeout = handler.timeout ?? 10_000;
    const resolvedHeaders = handler.headers ? resolveHeaderEnvVars(handler.headers) : {};

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await modelFetch(handler.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...resolvedHeaders,
        },
        body: JSON.stringify({ event, ...context }),
        signal: controller.signal,
      });

      // Preserve the historical unbounded body read unless strictness is enabled.
      if (!isStrictHook(handler)) clearTimeout(timer);
      const body = await response.text();

      if (response.ok) {
        return interpretHookOutput(body, false, isStrictHook(handler));
      } else if (response.status === 403) {
        // 403 = block (Standard convention for HTTP hooks)
        return { allowed: false, feedback: body || 'Blocked by HTTP hook' };
      } else {
        return hookFailure(isStrictHook(handler), `HTTP hook ${handler.url} returned ${response.status}`);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const reason = controller.signal.aborted
        ? `HTTP hook timed out after ${timeout}ms`
        : `HTTP hook request failed: ${message}`;
      return hookFailure(isStrictHook(handler), reason);
    } finally {
      clearTimeout(timer);
    }
  }

  // ─── Prompt Handler ───────────────────────────────────────────────────────

  private async executePrompt(
    handler: UserHookHandler,
    _context: HookContext
  ): Promise<HookResult> {
    if (!handler.prompt) {
      logger.warn('[user-hooks] prompt handler missing `prompt` field');
      return { allowed: true };
    }

    // Prompt handlers require a live model integration. Deferred until a
    // model provider is wired via setPromptEvaluator().
    if (!_promptEvaluator) {
      logger.debug('[user-hooks] prompt handler skipped: no evaluator registered');
      return { allowed: true };
    }

    try {
      const decision = await _promptEvaluator(handler.prompt, _context);
      if (decision === 'deny') {
        return { allowed: false, feedback: 'Blocked by prompt hook' };
      }
      return { allowed: true };
    } catch (err) {
      logger.warn(`[user-hooks] prompt handler error: ${err}`);
      return { allowed: true };
    }
  }

  // ─── Agent Handler ────────────────────────────────────────────────────────

  private async executeAgent(
    handler: UserHookHandler,
    _context: HookContext
  ): Promise<HookResult> {
    if (!handler.agent?.prompt) {
      logger.warn('[user-hooks] agent handler missing `agent.prompt` field');
      return { allowed: true };
    }

    // Agent handlers spawn a read-only sub-agent. Deferred until an agent
    // spawner is wired via setAgentSpawner().
    if (!_agentSpawner) {
      logger.debug('[user-hooks] agent handler skipped: no spawner registered');
      return { allowed: true };
    }

    try {
      const result = await _agentSpawner(handler.agent, _context);
      return result;
    } catch (err) {
      logger.warn(`[user-hooks] agent handler error: ${err}`);
      return { allowed: true };
    }
  }

  /** Return the raw handler array for a given event (for introspection/tests). */
  getHandlers(event: UserHookEvent): UserHookHandler[] {
    return this.hooksMap[event] ?? [];
  }

  /** Return all configured events that have at least one handler. */
  getActiveEvents(): UserHookEvent[] {
    return (Object.keys(this.hooksMap) as UserHookEvent[]).filter(
      (e) => (this.hooksMap[e]?.length ?? 0) > 0
    );
  }
}

// ─── Optional integration hooks ──────────────────────────────────────────────

/**
 * Optional prompt evaluator for 'prompt' handler type.
 * Register via `setPromptEvaluator()` from a model-aware module.
 * Signature: (prompt, context) => Promise<'allow' | 'deny'>
 */
let _promptEvaluator:
  | ((prompt: string, context: HookContext) => Promise<'allow' | 'deny'>)
  | null = null;

export function setPromptEvaluator(
  fn: (prompt: string, context: HookContext) => Promise<'allow' | 'deny'>
): void {
  _promptEvaluator = fn;
}

/**
 * Optional agent spawner for 'agent' handler type.
 * Register via `setAgentSpawner()` from the agent registry.
 */
let _agentSpawner:
  | ((agentConfig: { role?: string; prompt: string }, context: HookContext) => Promise<HookResult>)
  | null = null;

export function setAgentSpawner(
  fn: (agentConfig: { role?: string; prompt: string }, context: HookContext) => Promise<HookResult>
): void {
  _agentSpawner = fn;
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let _instance: UserHooksManager | null = null;

/**
 * Get (or create) the singleton UserHooksManager for the given working
 * directory. Passing a new `cwd` replaces the existing instance.
 */
export function getUserHooksManager(cwd: string = process.cwd()): UserHooksManager {
  if (!_instance || _instance['configDir'] !== cwd) {
    _instance = new UserHooksManager(cwd);
  }
  return _instance;
}

/**
 * Reset the singleton (useful in tests).
 */
export function resetUserHooksManager(): void {
  _instance = null;
}
