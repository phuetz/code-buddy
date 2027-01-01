import { hasImportedSkills, importedToolRefusal, isToolWithoutLauncher } from '../security/imported-skill-host.js';
import { unconfinedEscalationRefusedHere } from '../tools/bash/unconfined-escalation.js';
import { resolveSessionDirectory } from '../tools/bash/directory-boundary.js';
/**
 * Tool Handler Module
 *
 * Central dispatcher for all tool execution in the CodeBuddy agent.
 * Uses the Tool Registry pattern for clean, maintainable tool dispatch.
 *
 * Key features:
 * - FormalToolRegistry for type-safe tool dispatch (no switch-case)
 * - Checkpoint system for file operation safety
 * - Lifecycle hooks (pre/post edit, pre/post bash)
 * - Auto-repair for failed bash commands
 * - MCP (Model Context Protocol) external tools
 * - Plugin marketplace tools
 *
 * All tools are registered as ITool adapters in the FormalToolRegistry.
 * Tool instances are lazy-loaded on first access for optimal startup time.
 */

import { trackedSecretToolRefusal } from '../security/tracked-secret-shell.js';
import { requiresFreshHostApproval } from '../config/host-execution-policy.js';
import { isLmResizerEnabled } from '../context/lm-resizer-compressor.js';
import { streamToolOutput } from '../tools/stream-tool-output.js';
import { getOperatingModeManager } from './operating-modes.js';
import {
  TextEditorTool,
  MorphEditorTool,
  ImageTool,
  BashTool,
} from "../tools/index.js";
import { isBareChangeDirectory } from "../tools/bash/bash-tool.js";
import { getFormalToolRegistry } from "../tools/registry/index.js";
import type { FormalToolRegistry, IToolExecutionContext } from "../tools/registry/index.js";
// The adapter list (base tools + aliases, with the audit-history rationale for
// every group) lives in interactive-adapters.ts so tests can assert the
// invariant `interactive dispatch ⊇ LLM exposition` on the production list.
import { createInteractiveToolAdapters } from "../tools/registry/interactive-adapters.js";
import { attachSubagentIsolationRuntime, type SubagentClient, type SubagentRecoveryReporter } from '../tools/registry/subagent-isolation.js';
import { exactPath } from '../security/path-comparison.js';
import { pathSpelling } from '../security/protected-project-paths.js';
import { isConfinedTarget } from './workspace-confine.js';
import type { CodeBuddyTool, CodeBuddyToolCall } from "../codebuddy/client.js";
import { ToolResult } from "../types/index.js";
import * as path from "node:path";
import { CheckpointManager } from "../checkpoints/checkpoint-manager.js";
import { HooksManager } from "../hooks/lifecycle-hooks.js";
import { PluginMarketplace } from "../plugins/marketplace.js";
import { getMCPManager } from "../codebuddy/tools.js";
import { getErrorMessage } from "../errors/index.js";
import { SkillRegistryShutdownError } from '../skills/registry-errors.js';
import { logger } from "../utils/logger.js";
import { RepairCoordinator } from "./execution/repair-coordinator.js";
import {
  getPolicyManager,
  getToolGroups,
  type PolicyDecision,
} from "../security/tool-policy/index.js";
import { getTrustFolderManager } from "../security/trust-folders.js";
import {
  getToolHooksManager,
  registerDefaultHooks,
  setCurrentProvider,
  type ToolHookContext,
  type ToolHookResult,
  type LLMProvider,
} from "../tools/hooks/index.js";
import { WritePolicy } from "../security/write-policy.js";
import { RunStore } from "../observability/run-store.js";
import { isToolNameAllowed } from "../utils/tool-filter.js";
import { isToolVisibleForSurface } from '../config/feature-surface.js';
import { loadAuthoredTools } from "./self-improvement/tool-skill-mutator.js";
import { getPermissionModeManager, pathsOfToolCall, pathBoundaryOf } from '../security/permission-modes.js';
import { ConfirmationService, type ConfirmationResult } from "../utils/confirmation-service.js";
import { refusedAction, type ActionDecision } from '../security/action-decision.js';
import {
  buildToolApprovalKey,
  toolArgsApprovalPreview,
} from "../security/tool-policy/approval-scope.js";
import { catalogMetadataFor } from "../tools/metadata.js";
import { currentTurnSignal, isTurnCancelled, runWithTurnSignal, streamInScope, streamWithTurnSignal } from '../utils/turn-cancellation.js';
import { resolveCodeExecPolicy } from '../config/code-exec-policy.js';
import { isToolOfferedInCurrentMode } from './execution/mode-tool-filter.js';
import { filterToolsForModel, getModelToolConfig } from '../config/model-tools.js';
import { userDataToolRefusal } from '../security/user-data-scope.js';
import {
  formatToolResultForRecovery,
  getRestorableCompressor,
} from '../context/restorable-compression.js';
import {
  attachCodeExecRuntime,
  createCodeExecToolCallId,
} from '../tools/code-exec-tool.js';
import { getSandboxManager } from '../security/sandbox.js';
import { refusalFeedback as cleanFeedback } from '../utils/refusal-feedback.js';
import { checkCommand, declinedCommand, sessionCommand, shellRefusal } from '../tools/bash/command-review.js';
import { resolve } from 'node:path';
import {
  catalogFleetSafe,
  confineAllowlistedWrite,
  isMcpReadOnlyTool,
  lookupMcpWriteAllowlist,
  mcpWriteAllowlistRefusal,
  toLegacyName,
  type McpToolWriteFacts,
} from '../mcp/mcp-write-allowlist.js';
import { resolveToolEffect } from '../tools/tool-effect.js';
import { getWorkspaceIsolation, scopedSessionDirectory, sessionDirectory, sessionWorkspaceRoot } from '../workspace/workspace-isolation.js';
import type { SubagentToolExecutor } from './subagents.js';

/**
 * Dependencies required to initialize the ToolHandler
 */
export interface ToolHandlerDependencies {
  /** Manages file operation checkpoints for undo/restore capability */
  checkpointManager: CheckpointManager;
  /** Executes pre/post hooks for file and bash operations */
  hooksManager: HooksManager;
  /** Provides access to installed plugin tools */
  marketplace: PluginMarketplace;
  /** Coordinates auto-repair attempts for failed commands */
  repairCoordinator: RepairCoordinator;
  /** Resolve the active conversation lazily (sessions can switch at runtime). */
  sessionIdProvider?: () => string | null | undefined;
  /** Resolve the ContextManager-owned conversation ID used by context_expand. */
  contextZoomSessionIdProvider?: () => string | null | undefined;
  /** Optional stable agent identity. A private UUID is generated when omitted. */
  agentId?: string;
  /** Model transport owned by this session, reused for isolated delegation. */
  subagentClient?: SubagentClient;
  reportSubagentRecovery?: SubagentRecoveryReporter;
  isSubagentCostLimitReached?: () => boolean;
}

/**
 * Tools that only READ files/directories (no mutation). Used by the trust gate
 * to grant a narrow read-only exception for the agent's own skills directory
 * (~/.codebuddy/skills). Keep this list strictly read-only — adding a mutating
 * tool here would let it write outside trusted folders. Mirrors the
 * `file_read` / `file_search` categories in src/tools/metadata.ts.
 */
const READ_ONLY_FILE_TOOLS = new Set<string>([
  'view_file',
  'read_file',
  'list_directory',
  'search',
  'search_files',
  'find_symbols',
  'find_references',
  'find_definition',
  'search_multi',
  'workspace_search',
  'workspace_read',
]);

/** Shell adapters own a stricter argv/sandbox/escalation pipeline. */
const PRECISE_RUNTIME_APPROVAL_TOOLS = new Set<string>([
  'bash',
  'terminal',
  'shell_exec',
]);



/** A nested call that carries no signal still belongs to the turn it runs in. */
function abortSignalFromExecutionExtra(
  executionExtra?: Record<string, unknown>,
): AbortSignal | undefined {
  const candidate = executionExtra?.abortSignal;
  return candidate && typeof candidate === 'object' && 'aborted' in candidate
    ? candidate as AbortSignal
    : currentTurnSignal();
}

function cancelledBeforeDispatch(toolName: string): ToolResult {
  return { success: false, error: `Tool "${toolName}" was not executed: the turn was cancelled.` };
}

const TEXT_EDITOR_TOOLS = new Set(['create_file', 'str_replace_editor']);
/** Writers whose adapter resolves a relative path against the session cwd. */
const SESSION_CWD_WRITERS = new Set([...TEXT_EDITOR_TOOLS, 'multi_edit', 'generate_document']);

/**
 * Target of a file-writing call, with the aliases its adapter accepts.
 * `toolName` is the primary name: write_file, patch… are resolved before.
 */
function editedPath(toolName: string, args: Record<string, unknown>): string | undefined {
  if (toolName === 'generate_document') return firstStringValue(args.outputPath, args.output_path);
  return TEXT_EDITOR_TOOLS.has(toolName)
    ? firstStringValue(args.path, args.file_path, args.target_file, args.file)
    : (args.path || args.file_path) as string | undefined;
}

function normalizeDispatch(call: CodeBuddyToolCall) {
  const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
  const normalized = normalizeHallucinatedLocalToolCall(call.function.name, args);
  if (!normalized) return { call, args };
  // Only discard the redundant spelling when it resolves to the same target.
  // Conflicting paths still reach the registry's strict schema check.
  if ((normalized.toolName === 'create_file' || normalized.toolName === 'view_file') &&
      normalized.args.path && normalized.args.filename === normalized.args.path) {
    delete normalized.args.filename;
  }
  logger.debug('Normalized hallucinated local tool name', { from: call.function.name, to: normalized.toolName });
  return {
    args: normalized.args,
    call: { ...call, function: {
      ...call.function, name: normalized.toolName, arguments: JSON.stringify(normalized.args),
    } },
  };
}

export interface NormalizedHallucinatedToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

export function normalizeHallucinatedLocalToolCall(
  toolName: string,
  args: Record<string, unknown>
): NormalizedHallucinatedToolCall | null {
  const normalizedName = toolName.toLowerCase().replace(/\s+/g, '');
  const thoughtToolCallSuffix = normalizedName.match(
    /^thought_tool_call_\d+(?:_\d+)*\.(bash|create_file|write_file|view_file|read_file)$/
  )?.[1];

  if (thoughtToolCallSuffix === 'bash') {
    const command = firstStringValue(
      args.command,
      args.cmd,
      args.shell_command,
      args.command_to_execute,
      args.code
    );
    return {
      toolName: 'bash',
      args: command ? { ...args, command } : args,
    };
  }

  if (thoughtToolCallSuffix === 'create_file' || thoughtToolCallSuffix === 'write_file') {
    const path = firstStringValue(args.path, args.file_path, args.target_file, args.filename, args.file);
    const content = firstStringValue(args.content, args.file_content, args.contents, args.text);
    return {
      toolName: 'create_file',
      args: {
        ...args,
        ...(path ? { path } : {}),
        ...(content !== undefined ? { content } : {}),
      },
    };
  }

  if (thoughtToolCallSuffix === 'view_file' || thoughtToolCallSuffix === 'read_file') {
    const path = firstStringValue(args.path, args.file_path, args.target_file, args.filename, args.file);
    return {
      toolName: 'view_file',
      args: path ? { ...args, path } : args,
    };
  }

  if (
    normalizedName.includes('bash_tool:execute') ||
    normalizedName.includes('thought-tool:execute_command') ||
    normalizedName === 'execute_command'
  ) {
    const command = firstStringValue(
      args.command,
      args.cmd,
      args.shell_command,
      args.command_to_execute,
      args.code
    );
    return {
      toolName: 'bash',
      args: command ? { ...args, command } : args,
    };
  }

  if (
    normalizedName.includes('bash_tool:write_file') ||
    normalizedName.includes('thought-tool:write_file') ||
    normalizedName.includes('call:bash_tool:write_file')
  ) {
    const path = firstStringValue(args.path, args.file_path, args.target_file, args.filename, args.file);
    const content = firstStringValue(args.content, args.file_content, args.contents, args.text);
    return {
      toolName: 'create_file',
      args: {
        ...args,
        ...(path ? { path } : {}),
        ...(content !== undefined ? { content } : {}),
      },
    };
  }

  return null;
}

function firstStringValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

/**
 * ToolHandler manages tool instantiation and execution
 *
 * All tools are registered with FormalToolRegistry for type-safe dispatch.
 * The executeTool method dispatches LLM tool calls through the registry.
 *
 * Registry-based dispatch:
 * - All tools are registered with FormalToolRegistry
 * - Provides type-safe execution with validation and metrics
 * - MCP and plugin tools are handled separately
 *
 * Policy integration:
 * - Uses PolicyManager to check tool permissions before execution
 * - Respects hierarchical tool groups and profiles
 */
export class ToolHandler {
  // Formal tool registry for type-safe dispatch
  private registry: FormalToolRegistry;
  private registryInitialized = false;

  // Legacy lazy-loaded tool instances (for direct API access)
  private _textEditor: TextEditorTool | null = null;
  private _morphEditor: MorphEditorTool | null | undefined = undefined;
  private _imageTool: ImageTool | null = null;
  private _bash: BashTool | null = null;

  // Callback for requesting user confirmation
  private confirmationCallback?: (toolName: string, args: Record<string, unknown>, decision: PolicyDecision) => Promise<boolean | ConfirmationResult>;

  /** Active run ID for RunStore observability (set by dev workflows) */
  private currentRunId: string | undefined;

  /**
   * Working directory for the active session. When set, it becomes the
   * `cwd` of every tool's `IToolExecutionContext`, so `.codebuddy/`-scoped
   * tools (lessons/user-model) target the active project instead of the
   * process directory. `undefined` falls back to `process.cwd()` (CLI default).
   */
  private currentWorkingDirectory: string | undefined;
  private sessionWorkspaceRoot: string | undefined;
  private currentBotId: string | undefined;
  /** Host-provided conversation scope for raw tool-result recovery. */
  private currentRecoverySessionId: string | undefined;
  /** Keeps code_exec stores and executors isolated between agent instances. */
  private readonly codeExecAgentScopeId: string;
  /**
   * Set on the handler the MCP server owns, and on the handler of an agent
   * that the MCP server constructed. Any other agent leaves this false.
   */
  private unconfinedShellEscalationRefused = false;
  /**
   * Set only with the MCP write context. File paths are resolved against this
   * root. Unset means the interactive and headless loops are unchanged.
   */
  private workspaceWriteRoot: string | undefined;
  private subagentWorktreeRoot: string | undefined;

  constructor(private deps: ToolHandlerDependencies) {
    this.codeExecAgentScopeId = deps.agentId?.trim() || `agent_${createCodeExecToolCallId()}`;
    this.registry = getFormalToolRegistry();
    this.initializeRegistry();
    this.initializeToolHooks();
  }

  /**
   * Initialize tool hooks system with default hooks
   */
  private initializeToolHooks(): void {
    registerDefaultHooks();
    logger.debug('Tool hooks system initialized');
  }

  /**
   * Set the current LLM provider for result sanitization
   * Call this when switching providers
   */
  public setProvider(provider: LLMProvider): void {
    setCurrentProvider(provider);
  }

  /**
   * Set the active run ID for RunStore observability.
   * Tool calls and results will be emitted to the run's event log.
   */
  setRunId(runId: string | undefined): void {
    this.currentRunId = runId;
  }

  /** The active observability run id, if this session is linked to one. */
  getRunId(): string | undefined {
    return this.currentRunId;
  }

  /**
   * Set the working directory for tool execution contexts. Cowork's embedded
   * engine calls this with the active project's `workspacePath` so review-gated
   * tools (`lessons_propose`, `user_model_observe`, …) read/write the project's
   * `.codebuddy/` rather than the Electron process directory.
   */
  setWorkingDirectory(dir: string | undefined): void {
    this.currentWorkingDirectory = dir;
    this.sessionWorkspaceRoot = dir;
    if (dir) {
      try {
        const loaded = loadAuthoredTools(dir);
        if (loaded.length > 0) {
          logger.info(`[self-improve] loaded ${loaded.length} workspace-authored tool(s): ${loaded.join(', ')}`);
        }
      } catch (error) {
        logger.warn('[self-improve] failed to load workspace-authored tools', {
          cwd: dir,
          error: getErrorMessage(error),
        });
      }
    }
  }

  /** Restore a session-owned cwd without re-registering workspace-authored tools. */
  restoreWorkingDirectory(dir: string, root?: string): void {
    this.currentWorkingDirectory = dir;
    // The root of the restored session, never the one a previous session left here.
    this.sessionWorkspaceRoot = root ?? dir;
  }

  /**
   * MCP server only. An unconfined shell escalation is refused for every tool
   * call on this handler, including when auto-confirm would otherwise grant it.
   */
  refuseUnconfinedShellEscalation(): void {
    this.unconfinedShellEscalationRefused = true;
  }

  /**
   * MCP server only. File writes on this handler must stay inside `root`,
   * even when trust-folder enforcement is off.
   */
  confineWritesToWorkspace(root: string): void {
    this.workspaceWriteRoot = resolve(root);
  }

  /** Workspace currently used by tool execution and recovery storage. */
  getWorkingDirectory(): string {
    // A handler that was given no directory works in the session it runs in.
    return this.currentWorkingDirectory ?? sessionDirectory();
  }

  /** Racine posée au premier répertoire de la session. Distincte du répertoire courant. */
  getSessionWorkspaceRoot(): string {
    return this.sessionWorkspaceRoot ?? this.currentWorkingDirectory ?? sessionWorkspaceRoot();
  }

  private openSubagentWorkspace(cwd: string, worktreeRoot?: string) {
    const handler = new ToolHandler(this.deps);
    // Without a worktree the delegate works in the project of its parent.
    handler.restoreWorkingDirectory(cwd, worktreeRoot ?? this.getSessionWorkspaceRoot());
    handler.subagentWorktreeRoot = worktreeRoot;
    handler.confirmationCallback = this.confirmationCallback;
    handler.setBotId(this.currentBotId);
    handler.setRunId(this.currentRunId);

    // These adapters resolve their file operands against the dispatch context.
    const tools = ['view_file', 'search', 'create_file', 'str_replace_editor'].flatMap((name): CodeBuddyTool[] => {
      const entry = this.registry.get(name);
      if (!entry?.isEnabled() || !getOperatingModeManager().isToolAllowed(name)
          || !isToolNameAllowed(name) || !isToolVisibleForSurface(name)) return [];
      const schema = entry.tool.getSchema();
      return [{
        type: 'function',
        function: {
          ...schema,
          parameters: {
            ...schema.parameters,
            type: 'object',
            properties: schema.parameters.properties ?? {},
            required: schema.parameters.required ?? [],
          },
        },
      }];
    });
    const executeTool: SubagentToolExecutor = (call, extra) => handler.executeTool(call, extra);
    return { tools, executeTool };
  }

  /** Essai à blanc avec la racine de cette session, pas seulement le répertoire courant. */
  explainSessionCommand(command: string) {
    return import('../tools/bash/dry-run.js').then(({ explainShellCommand }) =>
      explainShellCommand(command, this.getWorkingDirectory(), this.getSessionWorkspaceRoot()));
  }

  /** Handle the stateful `cd` builtin without ever mutating process.cwd(). */
  private async changeSessionDirectory(command: string, baseCwd: string, confined = false): Promise<ToolResult | null> {
    // Second chemin de la « famille cwd embarqué » : ne traiter comme changement de
    // répertoire de session qu'un `cd` SEUL. `command.startsWith('cd ')` interceptait
    // aussi `cd /repo && node --test`, dont tout ce qui suit était stat comme un
    // répertoire — l'agent headless n'exécutait plus rien. Une commande composée
    // repart au shell, où `cd X && Y` a son sens.
    if (isTurnCancelled()) return cancelledBeforeDispatch('bash');
    command = sessionCommand(command);
    if (!/^cd(?:\s|$)/.test(command.trim())) return null;
    const directoryDecision = getPermissionModeManager().checkPermission(command, 'bash');
    if (!directoryDecision.allowed) {
      return shellRefusal(`Permission denied: ${directoryDecision.reason}`, 'permission-mode');
    }
    try {
      if (!this.currentWorkingDirectory && scopedSessionDirectory()) {
        if (!isBareChangeDirectory(command)) return null;
        // The session belongs to the caller: a directory kept here would outlive it.
        // Before any look at the target, so that the answer does not tell whether it exists.
        return {
          success: false,
          error: `This agent works in the directory of its caller and cannot move. Put both in one command: ${command.trim()} && <command>.`,
        };
      }
      const checked = checkCommand(command, baseCwd, getSandboxManager());
      if (!checked.valid || !isBareChangeDirectory(command, checked.parsed)) return null;
      this.sessionWorkspaceRoot ??= baseCwd;
      const directory = resolveSessionDirectory(command, baseCwd, this.sessionWorkspaceRoot, checked.parsed);
      if (!directory.inside) {
        if (confined || this.unconfinedShellEscalationRefused || this.subagentWorktreeRoot || unconfinedEscalationRefusedHere()) {
          return shellRefusal('Cannot change directory outside the confined workspace', 'workspace');
        }
        const rootBefore = this.sessionWorkspaceRoot;
        const cwdBefore = this.currentWorkingDirectory;
        const approval = await ConfirmationService.getInstance().requestConfirmation({
          operation: 'Change session directory outside workspace', filename: command,
          forcePrompt: true, policyRequiresApproval: true, localTerminalOnly: true,
          content: `Change workspace from ${rootBefore} to ${directory.target}`,
          detail: { cwd: baseCwd },
        }, 'bash');
        if (!approval.confirmed) return declinedCommand(approval, 'Directory change requires approval');
        if (this.sessionWorkspaceRoot !== rootBefore || this.currentWorkingDirectory !== cwdBefore ||
            resolveSessionDirectory(command, baseCwd, rootBefore, checked.parsed).target !== directory.target) {
          return { success: false, error: 'Directory changed during approval' };
        }
        this.sessionWorkspaceRoot = directory.target;
      }
      this.currentWorkingDirectory = directory.target;
      return {
        success: true,
        output: `Changed directory to: ${this.currentWorkingDirectory}`,
      };
    } catch (error) {
      return {
        success: false,
        error: `Cannot change directory: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Set an embedding host's stable conversation ID (Cowork/channel session).
   * RestorableCompressor hashes this value before disk use. Undefined falls
   * back to SessionStore and finally to this agent instance's private scope.
   */
  setRecoverySessionId(sessionId: string | undefined): void {
    this.currentRecoverySessionId = sessionId && sessionId.length > 0
      ? sessionId
      : undefined;
  }

  /** Return a stable, non-empty recovery scope without exposing it on disk. */
  getRecoverySessionId(): string {
    return this.getConversationSessionId() ?? this.codeExecAgentScopeId;
  }

  /** An agent-local recovery scope cannot establish an independent conversation. */
  getConversationSessionId(): string | undefined {
    if (this.currentRecoverySessionId) return this.currentRecoverySessionId;
    try {
      const persisted = this.deps.sessionIdProvider?.();
      if (persisted) return persisted;
    } catch {
      // A host session provider is best-effort; the per-agent scope remains safe.
    }
    return undefined;
  }

  /** Allow an internal nested-agent executor to preserve its own recovery scope. */
  private recoverySessionIdForExecution(
    executionExtra?: Record<string, unknown>,
  ): string {
    const nestedScope = executionExtra?.recoverySessionId;
    return typeof nestedScope === 'string' && nestedScope.length > 0
      ? nestedScope
      : this.getRecoverySessionId();
  }

  /**
   * Multi-bot channels: tag tool-execution contexts with the bot id so per-bot
   * state (persistent memory, lessons) is scoped to that bot. Undefined = global.
   */
  setBotId(botId: string | undefined): void {
    this.currentBotId = botId;
  }

  /**
   * Set callback for user confirmation
   * Called when policy requires confirmation before tool execution
   */
  setConfirmationCallback(
    callback: (toolName: string, args: Record<string, unknown>, decision: PolicyDecision) => Promise<boolean | ConfirmationResult>
  ): void {
    this.confirmationCallback = callback;
  }

  /**
   * Initialize the tool registry with all registered tools
   */
  private initializeRegistry(): void {
    if (this.registryInitialized) return;

    // The full interactive dispatch list (base adapters + canonical aliases)
    // lives in registry/interactive-adapters.ts so the invariant
    // `interactive dispatch ⊇ LLM exposition` is enforceable by
    // tests/tools/tool-surface.test.ts against the exact production list.
    const allTools = createInteractiveToolAdapters();

    for (const tool of allTools) {
      if (!this.registry.has(tool.name)) {
        this.registry.register(tool);
        logger.debug(`Registered tool: ${tool.name}`);
      }
    }

    this.registryInitialized = true;
    logger.debug('Tool registry initialized', { toolCount: this.registry.getNames().length });
  }

  public get textEditor(): TextEditorTool {
    if (!this._textEditor) {
      this._textEditor = new TextEditorTool();
    }
    return this._textEditor;
  }

  public get morphEditor(): MorphEditorTool | null {
    if (this._morphEditor === undefined) {
      this._morphEditor = process.env.MORPH_API_KEY ? new MorphEditorTool() : null;
    }
    return this._morphEditor;
  }

  public get imageTool(): ImageTool {
    if (!this._imageTool) {
      this._imageTool = new ImageTool();
    }
    return this._imageTool;
  }

  /**
   * Get the BashTool instance for direct API access
   * Note: Tool execution should go through executeTool() which uses the registry
   */
  public get bash(): BashTool {
    if (!this._bash) {
      this._bash = new BashTool();
    }
    return this._bash;
  }

  /**
   * Execute a tool call from the LLM
   *
   * All tools are dispatched through the FormalToolRegistry.
   * Special handling for:
   * - MCP tools (mcp__*): External tool servers
   * - Plugin tools (plugin__*): Marketplace plugins
   * - edit_file: Morph Fast Apply (legacy, optional)
   *
   * Hook integration:
   * - Executes before_tool_call hooks (can modify args)
   * - Executes after_tool_call hooks (can modify result)
   * - Executes error/denied hooks on failures
   *
   * Policy integration:
   * - Checks PolicyManager before execution
   * - Denies blocked tools
   * - Requests confirmation for tools requiring it
   *
   * @param toolCall - Tool call structure from the LLM response
   * @returns Tool execution result with success status and output/error
   */
  /**
   * Execute the two vetted operational self-inspection tools without any user,
   * plugin, lifecycle, analytics, registry-event, or confirmation hooks. This
   * is intentionally separate from executeTool(): an arbitrary hook can run a
   * command or network request even around an otherwise read-only tool.
   */
  public async executeStrictSelfInspectionTool(
    toolCall: CodeBuddyToolCall,
    executionExtra?: Record<string, unknown>,
  ): Promise<ToolResult> {
    const toolName = toolCall.function.name;
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(toolCall.function.arguments || '{}') as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { success: false, error: 'Self-inspection tool arguments must be an object' };
      }
      args = parsed as Record<string, unknown>;
    } catch {
      return { success: false, error: 'Self-inspection tool arguments must be valid JSON' };
    }

    const contextExtra = {
      ...(executionExtra ?? {}),
      ...(toolName === 'restore_context'
        ? { recoverySessionId: this.recoverySessionIdForExecution(executionExtra) }
        : {}),
    };
    const sessionId = this.deps.sessionIdProvider?.() ?? this.currentRunId;
    const abortSignal = abortSignalFromExecutionExtra(executionExtra);
    const context: IToolExecutionContext = {
      cwd: this.getWorkingDirectory(),
      botId: this.currentBotId,
      ...(sessionId ? { sessionId } : {}),
      ...(abortSignal ? { abortSignal } : {}),
      ...(Object.keys(contextExtra).length > 0 ? { extra: contextExtra } : {}),
    };

    if (toolName === 'self_describe') {
      const { SelfDescribeTool } = await import('../tools/registry/self-describe-tools.js');
      const tool = new SelfDescribeTool();
      const validation = tool.validate(args);
      if (!validation.valid) {
        return { success: false, error: `Validation failed: ${validation.errors?.join(', ')}` };
      }
      return tool.execute(args, context);
    }
    if (toolName === 'restore_context') {
      const { RestoreContextTool } = await import('../tools/registry/attention-tools.js');
      const tool = new RestoreContextTool();
      const validation = tool.validate(args);
      if (!validation.valid) {
        return { success: false, error: `Validation failed: ${validation.errors?.join(', ')}` };
      }
      return tool.execute(args, context);
    }
    return {
      success: false,
      error: `Tool "${toolName}" is not available in strict self-inspection`,
    };
  }

  public executeTool(
    toolCall: CodeBuddyToolCall,
    executionExtra?: Record<string, unknown>,
  ): Promise<ToolResult> {
    return runWithTurnSignal(
      abortSignalFromExecutionExtra(executionExtra),
      () => this.enterSession()(() => this.dispatchTool(toolCall, executionExtra)),
    );
  }

  /**
   * Every tool of this session, hooks and approvals included, sees the same
   * workspace. Without a directory of its own, the handler keeps the scope it is
   * called in: leaving it here would hand the host to an agent started by a
   * confined session. Work that belongs to the host leaves the scope itself.
   */
  private enterSession(): <T>(run: () => T) => T {
    const cwd = this.currentWorkingDirectory;
    return cwd
      ? getWorkspaceIsolation().sessionScope(this.sessionWorkspaceRoot ?? cwd, cwd)
      : run => run();
  }

  private async dispatchTool(
    toolCall: CodeBuddyToolCall,
    executionExtra?: Record<string, unknown>,
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const hooksManager = getToolHooksManager();

    try {
      const normalized = normalizeDispatch(toolCall);
      toolCall = normalized.call;
      const toolName = toolCall.function.name;
      const args = normalized.args;

      const dataRefusal = userDataToolRefusal(toolName, catalogMetadataFor(toolName)?.effect === 'read');
      if (dataRefusal) return dataRefusal;

      const repoRefusal = importedToolRefusal(toolName) ?? await trackedSecretToolRefusal(toolName, this.getWorkingDirectory());
      if (repoRefusal) return repoRefusal;

      // Create hook context
      let hookContext: ToolHookContext = {
        toolName,
        originalArgs: { ...args },
        args,
        toolCallId: toolCall.id,
        timestamp: startTime,
      };

      const filterBlock = this.checkActiveToolFilter(toolName, toolCall.id, startTime);
      if (filterBlock) {
        return filterBlock;
      }

      const authorizationCwd = this.getWorkingDirectory();
      const authorizedScope = buildToolApprovalKey(toolName, args, authorizationCwd);

      // ── RunStore: emit tool_call event ───────────────────────────
      if (this.currentRunId) {
        RunStore.getInstance().emit(this.currentRunId, {
          type: 'tool_call',
          data: {
            toolName,
            toolCallId: toolCall.id,
            args: this.sanitizeArgsForLog(args),
          },
        });
      }

      // This receipt is local to the dispatch. A changed action must earn its own.
      let reviewedScope: string | undefined;
      const recordReview = (scope: string) => { reviewedScope = scope; };
      const authorizationError = await this.authorizeToolAction(
        toolName,
        args,
        hookContext,
        hooksManager, recordReview,
      );
      if (authorizationError) {
        if (this.currentRunId) RunStore.getInstance().emit(this.currentRunId, {
          type: 'tool_result', data: { toolName, toolCallId: toolCall.id, success: false, error: authorizationError.error, blockedBy: 'authorization', durationMs: Date.now() - startTime },
        });
        return authorizationError;
      }

      // Execute before_tool_call hooks (can modify args)
      hookContext = await hooksManager.executeBeforeHooks(hookContext);
      const modifiedArgs = hookContext.args;

      // Axe 4: run lifecycle before-tool-call hooks via this.deps.hooksManager.
      // Guarded (mirrors the pre-bash/post-bash hook calls): a throwing hook must
      // degrade gracefully — log and continue with no modifications — rather than
      // fail the entire tool call.
      let abortExecution = false;
      let lifecycleModifiedArgs = { ...modifiedArgs };

      try {
        const lifecycleBeforeResult = await this.deps.hooksManager.executeHooks('before-tool-call', {
          toolName,
          toolArgs: modifiedArgs,
          sessionId: this.currentRunId,
        });

        for (const res of lifecycleBeforeResult) {
          if (res.abort) {
            abortExecution = true;
          }
          if (res.modified?.toolArgs) {
            lifecycleModifiedArgs = { ...lifecycleModifiedArgs, ...res.modified.toolArgs };
          }
        }
      } catch (hookError) {
        logger.warn('before-tool-call hook failed, continuing with execution', {
          error: getErrorMessage(hookError),
        });
      }

      if (abortExecution) {
        return {
          success: false,
          error: `Execution of tool "${toolName}" was aborted by a before-tool-call hook.`,
        };
      }

      // Re-serialize modified arguments back into toolCall.function.arguments so that
      // downstream executors (mcp, plugins) that parse toolCall directly will see the modifications.
      toolCall.function.arguments = JSON.stringify(lifecycleModifiedArgs);
      hookContext.args = lifecycleModifiedArgs;
      const finalArgs = hookContext.args;

      // Hooks are allowed to enrich arguments, but changed arguments describe a
      // different action. Re-run every permission/trust/write gate against the
      // actual values that will be dispatched. This closes the preflight→hook
      // TOCTOU where an approved workspace path could become an outside path.
      const finalScope = buildToolApprovalKey(toolName, finalArgs, this.getWorkingDirectory());
      if (finalScope !== authorizedScope) {
        const modifiedAuthorizationError = await this.authorizeToolAction(
          toolName,
          finalArgs,
          hookContext,
          hooksManager, recordReview,
        );
        if (modifiedAuthorizationError) return modifiedAuthorizationError;
      }

      // Approval and hooks may outlast the turn: never start a cancelled action.
      const abortSignal = abortSignalFromExecutionExtra(executionExtra);
      if (abortSignal?.aborted) {
        return cancelledBeforeDispatch(toolName);
      }

      // Execute tool with potentially modified args
      let result: ToolResult;

      const importedRefusal = importedToolRefusal(toolName);
      if (importedRefusal) return importedRefusal;

      // Handle special tool prefixes first
      if (toolName.startsWith("mcp__")) {
        result = await this.executeMCPTool(toolCall, abortSignal);
      } else if (toolName.startsWith("plugin__")) {
        result = await this.executePluginTool(toolCall, abortSignal);
      } else if (toolName === "edit_file") {
        // Handle legacy edit_file (Morph Fast Apply)
        if (!this.morphEditor) {
          result = {
            success: false,
            error:
              "Morph Fast Apply not available. Please set MORPH_API_KEY environment variable to use this feature.",
          };
        } else {
          const editor = this.morphEditor;
          const target = finalArgs.target_file as string;
          const execute = () => editor.editFile(target, finalArgs.instructions as string, finalArgs.code_edit as string);
          result = reviewedScope === finalScope
            ? await this.withReviewedFile(toolName, finalArgs, finalScope, path.resolve(this.getWorkingDirectory(), target), execute)
            : await execute();
        }
      } else if (this.registry.has(toolName)) {
        // Dispatch through registry for all other tools
        result = await this.executeRegistryTool(toolName, finalArgs, executionExtra, reviewedScope);
      } else {
        // Suggest common alternatives for hallucinated tool names
        const suggestions: Record<string, string> = {
          npm: 'Use the "bash" tool with npm commands (e.g., bash with command "npm install")',
          node: 'Use the "bash" tool with node commands (e.g., bash with command "node script.js")',
          python: 'Use the "bash" tool with python commands',
          pip: 'Use the "bash" tool with pip commands',
          curl: 'Use the "bash" tool with curl commands',
          docker: 'Use the "bash" tool with docker commands',
          ls: 'Use the "list_directory" tool to list directory contents',
          dir: 'Use the "list_directory" tool to list directory contents',
          cat: 'Use the "view_file" tool to read files',
          grep: 'Use the "search" tool to search files',
          sed: 'Use the "str_replace_editor" tool to edit files',
          mv: 'Use the "bash" tool with mv commands',
          cp: 'Use the "bash" tool with cp commands',
          mkdir: 'Use the "bash" tool with mkdir commands',
          write: 'Use the "create_file" or "str_replace_editor" tool',
          edit: 'Use the "str_replace_editor" tool to edit files',
          read: 'Use the "view_file" tool to read files',
          generate_diagram: 'Use the "diagram" tool to generate diagrams',
          create_diagram: 'Use the "diagram" tool to generate diagrams',
          make_diagram: 'Use the "diagram" tool to generate diagrams',
          generate_openapi: 'Use the "bash" tool with "buddy docs generate"',
          create_openapi: 'Use the "bash" tool with "buddy docs generate"',
          generate_docs: 'Use the "bash" tool with "buddy docs generate"',
        };
        const suggestion = suggestions[toolName.toLowerCase()];
        result = {
          success: false,
          error: `Unknown tool: ${toolName}.${suggestion ? ` ${suggestion}.` : ' Use "bash" for shell commands, "view_file" to read files, "str_replace_editor" to edit files, or "create_file" to create new files.'}`,
        };
      }

      // Convert to hook result format
      // Preserve the native result before provider-facing sanitizers or legacy
      // RTK hooks can truncate it. This is the recovery source used by
      // restore_context; the model may receive a compact representation later.
      if (toolCall.id) {
        const recovery = getRestorableCompressor();
        const recoveryArgs = [
          toolCall.id,
          formatToolResultForRecovery(result),
          this.getWorkingDirectory(),
          this.recoverySessionIdForExecution(executionExtra),
          toolName,
        ] as const;
        if (executionExtra?.persistToolResults === false) recovery.writeToolResult(...recoveryArgs, false);
        else recovery.writeToolResult(...recoveryArgs);
      }

      const hookResult: ToolHookResult = {
        success: result.success,
        output: result.output,
        error: result.error,
        executionTimeMs: Date.now() - startTime,
      };

      // Execute after_tool_call hooks (can modify result)
      const finalHookResult = await hooksManager.executeAfterHooks(hookContext, hookResult);

      // Axe 4: run lifecycle after-tool-call hooks
      await this.deps.hooksManager.executeHooks('after-tool-call', {
        toolName,
        toolArgs: finalArgs,
        output: finalHookResult.output,
        error: finalHookResult.error,
        sessionId: this.currentRunId,
      });

      // Execute error hooks if failed
      if (!finalHookResult.success && finalHookResult.error) {
        await hooksManager.executeErrorHooks(
          hookContext,
          new Error(finalHookResult.error)
        );
        // CC12: Emit on-tool-failure lifecycle hook
        try {
          await this.deps.hooksManager.executeHooks("on-tool-failure", {
            toolName: toolCall.function.name,
            error: finalHookResult.error,
          });
        } catch { /* hook failure non-fatal */ }
      }

      // ── RunStore: emit tool_result event ─────────────────────────
      if (this.currentRunId) {
        RunStore.getInstance().emit(this.currentRunId, {
          type: 'tool_result',
          data: {
            toolName,
            toolCallId: toolCall.id,
            success: finalHookResult.success,
            outputLength: finalHookResult.output?.length || 0,
            error: finalHookResult.error,
            durationMs: Date.now() - startTime,
          },
        });
      }

      await this.recordToolAnalytics(toolName, startTime, finalHookResult);

      // Return final result. Hooks may rewrite success/output/error, but the
      // structured `data` block must survive: downstream consumers rely on it
      // (tool_search → data.names drives the selection expansion; web_test →
      // data.passed; gui/browser overlays). Rebuilding without it silently
      // stripped data from EVERY interactive tool result.
      return {
        success: finalHookResult.success,
        output: finalHookResult.output,
        error: finalHookResult.error,
        ...(result.data !== undefined ? { data: result.data } : {}),
        ...(result.actionDecision ? { actionDecision: result.actionDecision } : {}),
      };
    } catch (error: unknown) {
      const errorMessage = getErrorMessage(error);

      // Execute error hooks
      try {
        await hooksManager.executeErrorHooks(
          {
            toolName: toolCall.function.name,
            originalArgs: {},
            args: {},
            toolCallId: toolCall.id,
            timestamp: startTime,
          },
          error instanceof Error ? error : new Error(errorMessage)
        );
      } catch {
        // Ignore hook errors
      }

      await this.recordToolAnalytics(toolCall.function.name, startTime, {
        success: false,
        error: errorMessage,
      });

      return {
        success: false,
        error: `Tool execution error: ${errorMessage}`,
      };
    }
  }

  /**
   * Sanitize tool args for logging (truncate large content fields).
   */
  private sanitizeArgsForLog(args: Record<string, unknown>): Record<string, unknown> {
    const MAX_LEN = 500;
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' && v.length > MAX_LEN) {
        result[k] = v.slice(0, MAX_LEN) + `…[${v.length} chars]`;
      } else {
        result[k] = v;
      }
    }
    return result;
  }

  /**
   * Enforce the same active filter used to build model-facing tool schemas.
   * This closes the runtime gap where a stale or malformed tool call could
   * request a hidden tool after the schema had already removed it.
   */
  private checkActiveToolFilter(
    toolName: string,
    toolCallId?: string,
    startTime: number = Date.now(),
  ): ToolResult | null {
    const mode = getOperatingModeManager();
    if (!mode.isToolAllowed(toolName)) {
      const error = `Tool "${toolName}" is disabled in ${mode.getMode()} mode and was not executed.`;
      this.emitToolFilterBlock(toolName, error, toolCallId, startTime);
      return { success: false, error };
    }
    if (isToolNameAllowed(toolName) && isToolVisibleForSurface(toolName)) {
      return null;
    }

    logger.info(`Tool blocked by active filter: ${toolName}`);
    const error = `Tool "${toolName}" is disabled by the active tool filter and was not executed.`;
    this.emitToolFilterBlock(toolName, error, toolCallId, startTime);
    return {
      success: false,
      error,
    };
  }

  private emitAuthorizationRefusal(toolCall: CodeBuddyToolCall, args: Record<string, unknown>, result: ToolResult, startTime: number, emitCall: boolean): void {
    if (!this.currentRunId) return;
    const store = RunStore.getInstance();
    const toolName = toolCall.function.name;
    if (emitCall) store.emit(this.currentRunId, { type: 'tool_call', data: { toolName, toolCallId: toolCall.id, args: this.sanitizeArgsForLog(args) } });
    store.emit(this.currentRunId, { type: 'tool_result', data: { toolName, toolCallId: toolCall.id, success: false, error: result.error, blockedBy: 'authorization', durationMs: Date.now() - startTime } });
  }

  private emitToolFilterBlock(
    toolName: string,
    error: string,
    toolCallId?: string,
    startTime: number = Date.now(),
  ): void {
    if (!this.currentRunId) return;

    const store = RunStore.getInstance();
    const durationMs = Math.max(0, Date.now() - startTime);
    store.emit(this.currentRunId, {
      type: 'tool_call', data: { toolName, toolCallId },
    });
    store.emit(this.currentRunId, {
      type: 'decision',
      data: {
        kind: 'tool_filter_block',
        source: 'active_tool_filter',
        toolName,
        toolCallId,
        reason: error,
      },
    });
    store.emit(this.currentRunId, {
      type: 'tool_result',
      data: {
        toolName,
        toolCallId,
        success: false,
        error,
        durationMs,
        blockedBy: 'active_tool_filter',
      },
    });
  }

  /**
   * MCP write context only. Read-only tools are unchanged. Any other tool
   * runs only when it is on the explicit allowlist; its destination keys and
   * any path-shaped string argument must stay inside the workspace. No root
   * means the interactive and headless loops are unchanged.
   */
  private mcpWriteFacts(toolName: string): McpToolWriteFacts {
    const legacy = toLegacyName(toolName);
    const registered = this.registry.get(toolName) ?? this.registry.get(legacy);
    let adapter: { effect?: 'read' | 'reversible' | 'emission'; modifiesFiles?: boolean; fleetSafe?: boolean } | undefined;
    try {
      adapter = registered?.tool.getMetadata?.() ?? registered?.metadata;
    } catch {
      adapter = registered?.metadata;
    }
    const effect = resolveToolEffect(
      legacy,
      adapter?.effect ? { effect: adapter.effect } : undefined,
    );
    return {
      effect,
      modifiesFiles: adapter?.modifiesFiles === true || registered?.metadata?.modifiesFiles === true,
      fleetSafe: adapter?.fleetSafe === true
        || registered?.metadata?.fleetSafe === true
        || catalogFleetSafe(toolName),
    };
  }

  private async workspaceConfinementError(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult | null> {
    const root = this.workspaceWriteRoot;
    if (!root) return null;

    const entry = lookupMcpWriteAllowlist(toolName);
    if (entry) {
      const error = await confineAllowlistedWrite(root, args, entry);
      return error ? { success: false, error } : null;
    }
    if (isMcpReadOnlyTool(this.mcpWriteFacts(toolName))) return null;
    return { success: false, error: mcpWriteAllowlistRefusal(toolName) };
  }

  // Keep the service's file checks. Reuse the callback only once, for
  // the approved arguments, session directory and actual destination.
  private withReviewedFile(
    toolName: string, args: Record<string, unknown>, scope: string, target: string,
    execute: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    let consumed = false;
    return ConfirmationService.getInstance().withActionReviewer(async (options, type) => {
      if (consumed || type !== 'file' || !options.approvalKey ||
          !exactPath(pathSpelling(options.filename)).same(pathSpelling(target)) ||
          scope !== buildToolApprovalKey(toolName, args, this.getWorkingDirectory())) return;
      consumed = true;
      return { confirmed: true };
    }, execute);
  }

  private async isBuiltinEditor(name: string): Promise<boolean> {
    const primary = toLegacyName(name);
    if (!TEXT_EDITOR_TOOLS.has(primary) && primary !== 'multi_edit') return false;
    const { unwrapToolAlias } = await import('../tools/registry/tool-aliases.js');
    const tool = unwrapToolAlias(this.registry.get(name)?.tool);
    if (primary === 'multi_edit') {
      const { MultiEditExecuteTool } = await import('../tools/registry/advanced-tools.js');
      return tool instanceof MultiEditExecuteTool;
    }
    const { CreateFileTool, StrReplaceEditorTool } = await import('../tools/registry/text-editor-tools.js');
    return primary === 'create_file' ? tool instanceof CreateFileTool : tool instanceof StrReplaceEditorTool;
  }

  /**
   * One authorization stage shared by the original tool call and the final
   * post-hook arguments. A `confirm` decision can never silently fall through.
   */
  private async authorizeToolAction(
    toolName: string,
    args: Record<string, unknown>,
    hookContext: ToolHookContext,
    hooksManager: ReturnType<typeof getToolHooksManager>,
    recordReview?: (scope: string) => void,
  ): Promise<ToolResult | null> {
    const cwd = this.getWorkingDirectory();
    const scope = buildToolApprovalKey(toolName, args, cwd);
    const refuse = (reason: string, outcome: ActionDecision['outcome'] = 'deny', source = 'action-policy') =>
      refusedAction({ outcome, reason, scope, source });
    const outsideWorkspace = await this.workspaceConfinementError(toolName, args);
    if (outsideWorkspace) return refuse(outsideWorkspace.error ?? 'Workspace confinement refused');
    const subagentRoot = this.subagentWorktreeRoot;
    if (subagentRoot && pathsOfToolCall(args, toolName).some(target => !isConfinedTarget(subagentRoot, resolve(cwd, target)))) {
      return refuse('Path outside the subagent worktree is not allowed');
    }

    let pathBoundary: 'secret' | 'outside' | undefined;
    let pathBoundaryReason = '';
    try {
      const { getPermissionModeManager } = await import('../security/permission-modes.js');
      const shellCommand =
        typeof args.command === 'string'
          ? args.command
          : typeof args.cmd === 'string'
            ? args.cmd
            : null;
      const permissionAction =
        PRECISE_RUNTIME_APPROVAL_TOOLS.has(toolName) && shellCommand
          ? sessionCommand(shellCommand)
          : 'execute';
      const decision = getPermissionModeManager().checkPermission(permissionAction, toolName, {
        paths: pathsOfToolCall(args, toolName),
        workspaceRoot: cwd,
      });
      pathBoundary = decision.pathBoundary;
      pathBoundaryReason = decision.reason;
      if (!decision.allowed) {
        return refuse(`Permission denied: ${decision.reason}`);
      }
    } catch {
      /* permission-modes module optional */
    }

    // Permission modes report boundaries for reads but not every write.
    if (!pathBoundary && this.confirmationCallback && hasImportedSkills()) {
      pathBoundary = pathBoundaryOf(pathsOfToolCall(args, toolName), cwd) ?? undefined;
      if (pathBoundary) pathBoundaryReason = 'Sensitive file or path outside the workspace';
    }
    let policyDecision = this.checkToolPolicy(toolName, args);
    if (policyDecision.action === 'deny') {
      logger.info(`Tool denied by policy: ${toolName}`, { reason: policyDecision.reason });
      await hooksManager.executeDeniedHooks(
        hookContext,
        new Error(policyDecision.reason || 'Tool denied by policy'),
      );
      return refuse(`Tool "${toolName}" is not allowed: ${policyDecision.reason}`);
    }

    const hostExecution = requiresFreshHostApproval(toolName, args);
    // fleetSafe used to skip this prompt. A secret or out-of-workspace path
    // still needs a human decision when the mode did not already refuse it.
    if ((pathBoundary || hostExecution) && policyDecision.action === 'allow') {
      policyDecision = {
        action: 'confirm',
        reason: pathBoundaryReason || 'Host execution requires explicit approval',
        source: 'default',
        timestamp: new Date(),
      };
    }

    const trustManager = getTrustFolderManager();
    if (trustManager.isEnforcementEnabled()) {
      for (const targetPath of pathsOfToolCall(args, toolName)) {
        if (!trustManager.isTrusted(targetPath)) {
          const isReadOnlySkillsRead =
            READ_ONLY_FILE_TOOLS.has(toolName) &&
            trustManager.isReadableSkillsPath(targetPath);
          if (!isReadOnlySkillsRead) {
            logger.info(`Tool blocked by trust folder: ${toolName}`, { path: targetPath });
            return refuse(`Path "${targetPath}" is not in a trusted directory. Write inside the project directory instead and name that path in your final answer, or state that the requested path was refused. Whether a folder is trusted is decided by the human user, never by you: do not look for, read or change any trust setting.`);
          }
        }
      }
    }

    const isConditionalMeetingWrite =
      toolName === 'meeting_notes' &&
      typeof args.output_prefix === 'string' &&
      args.output_prefix.trim().length > 0;
    const isWritingVideoOperation =
      toolName === 'video' &&
      typeof args.operation === 'string' &&
      ['extract_frames', 'thumbnail', 'extract_audio'].includes(args.operation);
    const writePolicy = WritePolicy.getInstance();
    if (
      writePolicy.isWriteTool(toolName) &&
      (toolName !== 'meeting_notes' || isConditionalMeetingWrite) &&
      (toolName !== 'video' || isWritingVideoOperation)
    ) {
      const paths: string[] = [];
      if (typeof args.path === 'string') paths.push(args.path);
      if (typeof args.file_path === 'string') paths.push(args.file_path);
      if (typeof args.target_file === 'string') paths.push(args.target_file);
      if (typeof args.output_prefix === 'string') paths.push(args.output_prefix);
      if (typeof args.output_dir === 'string') paths.push(args.output_dir);
      if (typeof args.output_path === 'string') paths.push(args.output_path);
      if (typeof args.outputPath === 'string') paths.push(args.outputPath);
      if (Array.isArray(args.files)) {
        for (const file of args.files) {
          if (typeof file === 'string') paths.push(file);
          else if (typeof file?.path === 'string') paths.push(file.path);
        }
      }

      const gateResult = await writePolicy.gate(
        { toolName, paths, description: args.description as string | undefined },
        this.currentRunId,
      );
      if (!gateResult.allowed) {
        return refuse(gateResult.reason || `WritePolicy blocked tool "${toolName}"`);
      }
    }

    const shellCommand =
      typeof args.command === 'string'
        ? args.command
        : typeof args.cmd === 'string'
          ? args.cmd
          : '';
    if (
      shellCommand &&
      (PRECISE_RUNTIME_APPROVAL_TOOLS.has(toolName) || toolName === 'shell')
    ) {
      const shellGate = await writePolicy.gateShell(sessionCommand(shellCommand));
      if (!shellGate.allowed) {
        return refuse(shellGate.reason || `WritePolicy blocked tool "${toolName}"`);
      }
    }

    const confirmationService = ConfirmationService.getInstance();
    if (confirmationService.isDryRunMode()
      && resolveToolEffect(toolName, this.registry.get(toolName)?.metadata) !== 'read') {
      const preview = await confirmationService.requestConfirmation({
        operation: `Execute tool: ${toolName}`,
        filename: `${toolName} @ ${cwd}`,
        toolName, toolArgs: args, content: toolArgsApprovalPreview(args),
        approvalKey: scope, detail: { cwd },
      }, 'tool');
      return refuse(cleanFeedback(preview.feedback) || 'Dry run: operation was not executed', 'deny', 'dry-run');
    }

    // Shell adapters own a more precise full-expression policy followed by a
    // workspace sandbox. Prompting here would happen before that safer attempt.
    // All deterministic trust/write gates above intentionally run first.
    // The built-in editor shows the real diff and binds its approval to it.
    // Its interactive review ignores legacy flags, including flags changed by
    // a hook. Headless and explicit policy review retain the central gate.
    let editorOwnsConfirmation = false;
    if (policyDecision.source === 'default' && !this.confirmationCallback
      && process.stdin.isTTY && process.env.CODEBUDDY_HEADLESS !== 'true'
      && !pathBoundary && !hostExecution && TEXT_EDITOR_TOOLS.has(toLegacyName(toolName))) {
      editorOwnsConfirmation = await this.isBuiltinEditor(toolName);
    }
    if (
      policyDecision.action === 'confirm' &&
      !PRECISE_RUNTIME_APPROVAL_TOOLS.has(toolName) && !editorOwnsConfirmation
    ) {
      let confirmed: boolean;
      let refusalFeedback: string | undefined;
      let confirmationDecision: ActionDecision | undefined;
      // With imports, an integrator may veto a review but cannot replace the
      // service's deterministic denials or its fresh host approval.
      const callback = this.confirmationCallback;
      let reviewedByCallback = false;
      if (!callback || hasImportedSkills()) {
        const cwd = this.getWorkingDirectory();
        const groups = getToolGroups(toolName);
        const highRisk =
          groups.includes('group:dangerous') ||
          groups.includes('group:mcp') ||
          groups.includes('group:plugin');
        // Host process effects always require a fresh decision, including scoped grants.
        const request = () => confirmationService.requestConfirmation(
          {
            operation: `Execute tool: ${toolName}`,
            filename: `${toolName} @ ${cwd}`,
            toolName,
            toolArgs: args,
            // Path boundaries require a human decision even for default policy.
            // Ordinary default metadata still respects permission modes / AUTO_CONFIRM.
            // forcePrompt blocks a scoped dontAskAgain grant from replaying the action.
            policyRequiresApproval: pathBoundary !== undefined || hostExecution || policyDecision.source !== 'default',
            forcePrompt: pathBoundary !== undefined || hostExecution,
            showVSCodeOpen: false,
            content:
              `Policy: ${policyDecision.reason}\nWorking directory: ${cwd}\nArguments:\n` +
              toolArgsApprovalPreview(args),
            approvalKey: buildToolApprovalKey(toolName, args, cwd),
            riskLevel: highRisk ? 'high' : 'medium',
            detail: { cwd, policySource: policyDecision.source },
          },
          'tool',
        );
        const result = callback && !pathBoundary && !hostExecution && isToolWithoutLauncher(toolName)
          ? await confirmationService.withActionReviewer(async (options, type) => {
              if (reviewedByCallback || type !== 'tool' || !options.approvalKey?.startsWith(scope + ':')) return;
              reviewedByCallback = true;
              const response = await callback(toolName, args, policyDecision);
              return typeof response === 'boolean' ? { confirmed: response } : response;
            }, request)
          : await request();
        if (result.confirmed && reviewedByCallback) recordReview?.(scope);
        confirmed = result.confirmed;
        confirmationDecision = result.actionDecision;
        if (!confirmed && result.feedback) refusalFeedback = result.feedback;
      } else {
        confirmed = true;
      }
      if (confirmed && callback && !reviewedByCallback) {
        try {
          const response = await callback(toolName, args, policyDecision);
          confirmationDecision = undefined;
          confirmed = typeof response === 'boolean' ? response : response.confirmed;
          if (typeof response !== 'boolean') {
            refusalFeedback = response.feedback;
            confirmationDecision = response.actionDecision;
          }
        } catch {
          return refuse('Action review unavailable', 'review_unavailable', 'approval-callback');
        }
      }

      if (!confirmed) {
        logger.info(`Tool execution cancelled by policy gate: ${toolName}`);
        await hooksManager.executeDeniedHooks(
          hookContext,
          new Error('User cancelled execution'),
        );
        const feedback = cleanFeedback(refusalFeedback);
        const detail = feedback ? `: ${feedback}` : '';
        return refuse(`User cancelled execution of "${toolName}"${detail}`,
          confirmationDecision?.outcome ?? 'deny', confirmationDecision?.source ?? 'confirmation');
      }
      // Never promote one approval to PolicyManager's process-global
      // `toolName -> allow`. ConfirmationService retains exact arg/cwd scopes.
    }

    if (buildToolApprovalKey(toolName, args, this.getWorkingDirectory()) !== scope) {
      return refuse('Action changed during authorization; approval invalidated', 'invalidated', 'approval-binding');
    }
    return null;
  }

  /**
   * Check tool policy before execution
   * @param toolName Tool name to check
   * @param args Tool arguments
   * @returns Policy decision
   */
  private checkToolPolicy(toolName: string, args: Record<string, unknown>): PolicyDecision {
    const policyManager = getPolicyManager();
    const decision = policyManager.checkTool(toolName, args);
    if (decision.action === 'deny') return decision;

    const registryMetadata = this.registry.get(toolName)?.metadata;
    const legacyMetadata = catalogMetadataFor(toolName);
    // Morph is dispatched outside the registry. Its file prompt still needs
    // the integrator's answer when a coding profile permits ordinary edits.
    const requiresConfirmation = registryMetadata?.requiresConfirmation ||
      (toolName === 'edit_file' && !!this.confirmationCallback && hasImportedSkills());

    // Explicit global/session overrides are user authority. Profile/default
    // allows still combine with the adapter's effect declaration using the
    // strictest decision, so a forgotten group cannot erase a confirm marker.
    if (
      requiresConfirmation === true &&
      decision.action === 'allow' &&
      (decision.source === 'profile' || decision.source === 'default')
    ) {
      // acceptEdits is explicit authority for known reversible edits. Adapter
      // metadata asks for the normal approval posture; an explicit policy
      // confirm/deny above remains mandatory and cannot use this path.
      const permissionMode = getPermissionModeManager();
      const editPermission = permissionMode.checkPermission('execute', toolName);
      if (permissionMode.getMode() === 'acceptEdits'
        && resolveToolEffect(toolName, registryMetadata) === 'reversible'
        && editPermission.allowed && !editPermission.prompted) {
        return decision;
      }
      return {
        action: 'confirm',
        reason: 'Tool metadata requires confirmation',
        source: 'default',
        timestamp: new Date(),
      };
    }

    if (decision.source !== 'default') return decision;

    // Asking Lisa for a photo is already the user's authorization for this
    // bounded companion action. The tool rotates an existing local cache when
    // possible (or uses the configured image backend), archives a copy, and
    // returns/sends the requested media. A second generic tool confirmation
    // adds no meaningful safety boundary. Explicit policy overrides still win
    // because they are returned above, and adult content remains guarded in
    // companion/lisa-selfie.ts.
    if (toolName === 'lisa_selfie') {
      return {
        action: 'allow',
        reason: 'The Lisa photo request itself authorizes bounded selfie delivery',
        source: 'default',
        timestamp: new Date(),
      };
    }

    // Sharing a video is already an explicit request to inspect that media.
    // The default path only reads captions/media and writes disposable local
    // cache artifacts, so a second approval adds friction without granting new
    // authority. Keep cloud:true behind the normal confirmation gate because
    // it sends the URL/video to an external model provider.
    if (toolName === 'understand_video' && args.cloud !== true) {
      return {
        action: 'allow',
        reason: 'Local-first video understanding is read-only media analysis',
        source: 'default',
        timestamp: new Date(),
      };
    }

    // Appends one JSONL line. It does not edit source. A default `confirm`
    // would deadlock `buddy loop` (no Ink listener) or fail closed without a
    // TTY, because the approval key ignores the loop's allOperations flag.
    // Explicit deny and non-default overrides already returned above.
    if (toolName === 'flag_inconsistent_test') {
      return {
        action: 'allow',
        reason: 'flag_inconsistent_test only appends a local journal and does not edit source',
        source: 'default',
        timestamp: new Date(),
      };
    }

    const modifiesFiles = registryMetadata?.modifiesFiles;
    const makesNetworkRequests = registryMetadata?.makesNetworkRequests;
    const fleetSafe = registryMetadata?.fleetSafe === true || legacyMetadata?.fleetSafe === true;
    const declaredEffect = registryMetadata?.effect ?? legacyMetadata?.effect;
    const isReadEffect =
      declaredEffect === 'read' &&
      (registryMetadata?.effect === undefined || registryMetadata.effect === 'read') &&
      (legacyMetadata?.effect === undefined || legacyMetadata.effect === 'read');
    if (fleetSafe && isReadEffect && modifiesFiles !== true) {
      return {
        action: 'allow',
        reason: 'Read-only fleet-safe tool metadata',
        source: 'default',
        timestamp: new Date(),
      };
    }

    const category = registryMetadata?.category;
    const inferredReadOnly =
      (category === 'file_read' || category === 'file_search' || category === 'codebase') &&
      modifiesFiles !== true &&
      makesNetworkRequests !== true;
    if (inferredReadOnly) {
      return {
        action: 'allow',
        reason: `Read-only ${category} tool metadata`,
        source: 'default',
        timestamp: new Date(),
      };
    }

    return decision;
  }

  /**
   * Check if a tool is allowed by policy
   * @param toolName Tool name to check
   * @param args Tool arguments
   * @returns True if tool is allowed
   */
  public isToolAllowed(toolName: string, args?: Record<string, unknown>): boolean {
    return this.checkToolPolicy(toolName, args || {}).action === 'allow';
  }

  /**
   * Get policy decision for a tool (for UI display)
   * @param toolName Tool name to check
   * @param args Tool arguments
   * @returns Policy decision
   */
  public getToolPolicy(toolName: string, args?: Record<string, unknown>): PolicyDecision {
    return this.checkToolPolicy(toolName, args || {});
  }

  /**
   * Execute a tool through the FormalToolRegistry
   *
   * Handles:
   * - File-modifying tools: checkpoints and pre/post-edit hooks
   * - Bash tool: pre/post-bash hooks and auto-repair
   * - Other tools: direct execution
   *
   * @param toolName - Name of the registered tool
   * @param args - Tool arguments
   * @returns Tool execution result
   */
  private async executeRegistryTool(
    toolName: string,
    args: Record<string, unknown>,
    executionExtra?: Record<string, unknown>,
    reviewedScope?: string,
  ): Promise<ToolResult> {
    const registeredTool = this.registry.get(toolName);
    if (!registeredTool) {
      return {
        success: false,
        error: `Tool "${toolName}" not found in registry`,
      };
    }

    const metadata = registeredTool.metadata;
    const sessionId = toolName === 'context_expand'
      ? this.deps.contextZoomSessionIdProvider?.() ?? this.deps.sessionIdProvider?.() ?? this.currentRunId
      : this.deps.sessionIdProvider?.() ?? this.currentRunId;
    const recoverySessionId = this.recoverySessionIdForExecution(executionExtra);
    const abortSignal = abortSignalFromExecutionExtra(executionExtra);
    if (this.subagentWorktreeRoot && abortSignal?.aborted) {
      return { success: false, error: 'Subagent execution cancelled.' };
    }
    const contextExtra = {
      ...(executionExtra ?? {}),
      ...(
        toolName === 'restore_context' || toolName === 'context_restore'
          ? { recoverySessionId }
          : {}
      ),
    };
    const refuseUnconfinedShell = this.unconfinedShellEscalationRefused
      || executionExtra?.refuseUnconfinedShellEscalation === true;
    const contextExtraWithBoundary = refuseUnconfinedShell
      ? { ...contextExtra, refuseUnconfinedShellEscalation: true }
      : contextExtra;
    let context: IToolExecutionContext = {
      cwd: this.getWorkingDirectory(),
      botId: this.currentBotId,
      ...(sessionId ? { sessionId } : {}),
      ...(abortSignal ? { abortSignal } : {}),
      ...(Object.keys(contextExtraWithBoundary).length > 0 ? { extra: contextExtraWithBoundary } : {}),
    };

    if (this.deps.subagentClient && (toolName === 'spawn_subagent' || toolName === 'spawn_parallel_agents')) {
      attachSubagentIsolationRuntime(context, {
        client: this.deps.subagentClient,
        openWorkspace: (cwd, root) => this.openSubagentWorkspace(cwd, root),
        reportRecovery: this.deps.reportSubagentRecovery,
        isCostLimitReached: this.deps.isSubagentCostLimitReached,
      });
    }

    const toolCatalog = toolName === 'code_exec' || toolName === 'tool_search' ? [
      ...this.registry.getSchemas().map(tool => ({
        ...tool, keywords: this.registry.get(tool.name)?.metadata.keywords,
        when: catalogMetadataFor(tool.name)?.when,
      })),
      ...getMCPManager().getTools().map(tool => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema })),
      ...this.deps.marketplace.getTools().map(name => {
        const definition = this.deps.marketplace.getToolDefinition(name);
        return { name: `plugin__${name}`, description: definition?.description ?? '', parameters: definition?.parameters };
      }),
    ].filter(tool => isToolNameAllowed(tool.name) && isToolVisibleForSurface(tool.name)) : [];

    if (toolName === 'tool_search') {
      // Do not advertise tools the model profile excludes: a discovered name is
      // added to the next request.
      const model = this.deps.subagentClient?.getCurrentModel()
        ?? (typeof executionExtra?.model === 'string' ? executionExtra.model : undefined);
      const allowedByProfile = model
        ? new Set(filterToolsForModel(toolCatalog.map(tool => tool.name), getModelToolConfig(model)))
        : null;
      const codeExecOff = resolveCodeExecPolicy(model).policy === 'off';
      const toolSearchCatalog = toolCatalog.filter(tool =>
        (!allowedByProfile || allowedByProfile.has(tool.name)) &&
        !(codeExecOff && tool.name === 'code_exec') &&
        isToolOfferedInCurrentMode(tool.name));
      context = { ...context, extra: { ...context.extra, toolSearchCatalog } };
    }

    if (toolName === 'code_exec') {
      const availableTools = [...new Set(toolCatalog.map(tool => tool.name))]
        .filter(name => name !== 'code_exec' && name !== 'exec').sort();
      // HTTP uses one host agent and swaps logical conversations under a
      // mutex. Its SessionStore ID therefore cannot isolate code_exec state;
      // the opaque recovery scope is the authoritative logical session.
      const stateSessionId = recoverySessionId || sessionId || 'sessionless';
      const stateAgentId = this.currentBotId
        ? `${this.codeExecAgentScopeId}:bot:${this.currentBotId}`
        : this.codeExecAgentScopeId;
      context = attachCodeExecRuntime(context, {
        scopeId: `${stateAgentId}:session:${stateSessionId}`,
        sessionId: stateSessionId,
        agentId: stateAgentId,
        cwd: context.cwd,
        availableTools,
        abortSignal,
        onOutput: typeof executionExtra?.codeExecOnOutput === 'function' ? executionExtra.codeExecOnOutput as (delta: string) => void : undefined,
        toolMetadata: toolCatalog.map(tool => ({ name: tool.name, description: tool.description })),
        parallelTools: availableTools.filter(name => this.registry.get(name)?.metadata.fleetSafe === true && this.registry.get(name)?.metadata.effect === 'read'),
        executor: async (nestedToolName, nestedArgs, nestedSignal) => {
          // Defense in depth: code_exec is omitted from the child bridge and
          // rejected again here so tools.call('code_exec', ...) cannot recurse.
          if (nestedToolName === 'code_exec' || nestedToolName === 'exec') {
            return {
              success: false,
              error: 'Recursive code_exec calls are not allowed.',
            };
          }
          let serializedArgs: string;
          try {
            serializedArgs = JSON.stringify(nestedArgs);
          } catch {
            return {
              success: false,
              error: `Arguments for nested tool "${nestedToolName}" are not JSON-serializable.`,
            };
          }
          return await this.executeTool({
            id: createCodeExecToolCallId(),
            type: 'function',
            function: {
              name: nestedToolName,
              arguments: serializedArgs,
            },
          }, {
            ...(executionExtra ?? {}),
            abortSignal: nestedSignal ?? abortSignal,
            recoverySessionId,
          });
        },
      });
    }

    // Handle bash tool with hooks and auto-repair
    if (toLegacyName(toolName) === 'bash') {
      if (toolName !== 'bash' && !this.registry.isEnabled(toolName)) {
        return { success: false, error: 'Shell alias is currently disabled' };
      }
      return await this.executeBashWithHooks(args, context);
    }

    // apply_patch carries no `path` arg (its files live inside the patch body),
    // so it would otherwise skip the checkpoint/hook path below and write with
    // no /undo snapshot. Parse the patch, checkpoint each affected file, run
    // hooks, then execute. Checkpointing is best-effort — never block the write.
    if (toolName === 'apply_patch' && metadata.modifiesFiles) {
      // The snapshot must name the file the patch writes: relative paths follow
      // the session cwd, not the checkpoint manager's own directory.
      const target = (file: string): string => path.resolve(context.cwd || process.cwd(), file);
      const patchText = typeof args.patch === 'string' ? args.patch : '';
      const affected: string[] = [];
      const preCheckpointIds: string[] = [];
      try {
        const { parsePatch } = await import('../tools/apply-patch.js');
        for (const op of parsePatch(patchText)) {
          const cp = op.type === 'add'
            ? this.deps.checkpointManager.checkpointBeforeCreate(target(op.path))
            : this.deps.checkpointManager.checkpointBeforeEdit(target(op.path));
          if (cp?.id) preCheckpointIds.push(cp.id);
          affected.push(op.path);
          if (op.moveTo) {
            const moveCp = this.deps.checkpointManager.checkpointBeforeCreate(target(op.moveTo));
            if (moveCp?.id) preCheckpointIds.push(moveCp.id);
            affected.push(op.moveTo);
          }
        }
      } catch { /* best-effort checkpoint — still apply the patch */ }

      for (const file of affected) {
        await this.deps.hooksManager.executeHooks('pre-edit', { file, content: '' });
      }
      const result = isTurnCancelled()
        ? cancelledBeforeDispatch(toolName)
        : await this.registry.execute(toolName, args, context);
      if (result.success) {
        for (const file of affected) {
          this.deps.checkpointManager.recordAfterEdit?.(target(file));
        }
      } else {
        for (const cpId of [...preCheckpointIds].reverse()) {
          this.deps.checkpointManager.discardCheckpointIfUnchanged?.(cpId);
        }
      }
      for (const file of affected) {
        await this.deps.hooksManager.executeHooks('post-edit', { file, content: '', output: result.output });
      }
      return result;
    }

    // Handle file-modifying tools with checkpoints and hooks
    const primaryName = toLegacyName(toolName);
    const editPath = editedPath(primaryName, args);
    if (metadata.modifiesFiles && editPath) {
      const filePath = this.subagentWorktreeRoot ? resolve(context.cwd, editPath) : editPath;
      const snapshotPath = SESSION_CWD_WRITERS.has(primaryName)
        ? path.resolve(context.cwd || process.cwd(), filePath)
        : filePath;

      // Create checkpoint before modifying file
      const preCheckpoint = primaryName === 'create_file' || primaryName === 'generate_document'
        ? this.deps.checkpointManager.checkpointBeforeCreate(snapshotPath)
        : this.deps.checkpointManager.checkpointBeforeEdit(snapshotPath);

      let result: ToolResult;
      try {
        // Execute pre-edit hooks
        await this.deps.hooksManager.executeHooks("pre-edit", {
          file: filePath,
          content: (args.content || args.new_str || '') as string,
        });

        const execute = () => this.registry.execute(toolName, args, context);
        if (isTurnCancelled()) {
          result = cancelledBeforeDispatch(toolName);
        } else if (reviewedScope && reviewedScope === buildToolApprovalKey(toolName, args, this.getWorkingDirectory())
            && await this.isBuiltinEditor(toolName)) {
          result = await this.withReviewedFile(toolName, args, reviewedScope, snapshotPath, execute);
        } else {
          result = await execute();
        }
      } catch (error) {
        // No orphan snapshot when nothing was written.
        if (preCheckpoint?.id) this.deps.checkpointManager.discardCheckpointIfUnchanged?.(preCheckpoint.id);
        throw error;
      }
      if (result.success) {
        this.deps.checkpointManager.recordAfterEdit?.(snapshotPath);
      } else if (preCheckpoint?.id) {
        this.deps.checkpointManager.discardCheckpointIfUnchanged?.(preCheckpoint.id);
      }

      // Execute post-edit hooks
      await this.deps.hooksManager.executeHooks("post-edit", {
        file: filePath,
        content: (args.content || args.new_str || '') as string,
        output: result.output,
      });

      return result;
    }

    // Non-file-modifying tools execute directly through registry
    return await this.registry.execute(toolName, args, context);
  }

  /**
   * Execute bash tool with lifecycle hooks and auto-repair
   */
  private async executeBashWithHooks(
    args: Record<string, unknown>,
    context: IToolExecutionContext
  ): Promise<ToolResult> {
    const command = args.command as string;
    if (typeof command !== 'string' || command.trim() === '') {
      return {
        success: false,
        error:
          'bash: missing a non-empty "command" string argument. Put the shell command to run in the "command" field.',
      };
    }

    // Execute pre-bash hooks
    try {
      await this.deps.hooksManager.executeHooks("pre-bash", { command });
    } catch (hookError) {
      logger.warn("Pre-bash hook failed, continuing with execution", {
        error: getErrorMessage(hookError),
      });
    }

    const directoryChange = await this.changeSessionDirectory(command, context.cwd, context.extra?.refuseUnconfinedShellEscalation === true);
    // Execute bash through registry unless the stateful cd builtin was handled
    // locally; both paths still receive the normal post-bash lifecycle hook.
    let bashResult = directoryChange ?? await this.registry.execute("bash", args, context);

    // Auto-repair on failure
    const refused = bashResult.actionDecision && bashResult.actionDecision.outcome !== 'allow';
    if (!refused && !bashResult.success && bashResult.error && !isTurnCancelled() && this.deps.repairCoordinator.isRepairEnabled()) {
      const repairResult = await this.deps.repairCoordinator.attemptRepair(
        bashResult.error,
        command
      );

      if (repairResult.success && !isTurnCancelled()) {
        logger.info(`Retrying command after successful repair: ${command}`);
        const retryResult = await this.registry.execute("bash", args, context);

        if (retryResult.success) {
          bashResult = {
            ...retryResult,
            output: `[Auto-repaired: ${repairResult.fixes.join(", ")}]\n\n${retryResult.output}`,
          };
        } else {
          bashResult.output =
            (bashResult.output || "") +
            `\n\n[Auto-repair applied but command still fails: ${repairResult.fixes.join(", ")}]`;
        }
      }
    }

    // Execute post-bash hooks
    try {
      await this.deps.hooksManager.executeHooks("post-bash", {
        command,
        output: bashResult.output,
        error: bashResult.error,
      });
    } catch (hookError) {
      logger.warn("Post-bash hook failed", { error: getErrorMessage(hookError) });
    }

    return bashResult;
  }

  /**
   * Usage metrics read back by `buddy insights`. Saved at once: a headless run
   * or a server request has no later moment it can count on.
   */
  private async recordToolAnalytics(
    toolName: string,
    startTime: number,
    result: { success: boolean; error?: string },
  ): Promise<void> {
    try {
      const { getToolAnalytics } = await import('../analytics/tool-analytics.js');
      const analytics = getToolAnalytics();
      const durationMs = Date.now() - startTime;
      if (result.success) {
        analytics.recordSuccess(toolName, durationMs);
      } else {
        analytics.recordFailure(toolName, durationMs, result.error || 'Unknown error');
      }
      await analytics.save();
    } catch (error) {
      logger.debug('Tool analytics skipped', { error: getErrorMessage(error) });
    }
  }

  /**
   * Streaming bash dispatch. Mirrors executeTool's authorization, lifecycle
   * hooks and RunStore events, then yields from BashTool.executeStreaming.
   *
   * Confirmation is not asked here: authorizeToolAction skips the generic
   * confirm prompt for PRECISE_RUNTIME_APPROVAL_TOOLS, and the shell adapter
   * still calls evaluateShellExecution (deny/ask/sandbox) before spawn.
   */
  private async *executeStreamingBash(
    toolCall: CodeBuddyToolCall,
    executionExtra: Record<string, unknown> | undefined,
    startTime: number,
  ): AsyncGenerator<string, ToolResult, undefined> {
    const toolName = toolCall.function.name;
    const hooksManager = getToolHooksManager();
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
    } catch (error) {
      return { success: false, error: `Streaming execution error: ${getErrorMessage(error)}` };
    }

    let hookContext: ToolHookContext = {
      toolName,
      originalArgs: { ...args },
      args,
      toolCallId: toolCall.id,
      timestamp: startTime,
    };

    const authorizationCwd = this.getWorkingDirectory();
    const authorizedScope = buildToolApprovalKey(toolName, args, authorizationCwd);
    const authorizationError = await this.authorizeToolAction(
      toolName,
      args,
      hookContext,
      hooksManager,
    );
    if (authorizationError) {
      this.emitAuthorizationRefusal(toolCall, args, authorizationError, startTime, true);
      return authorizationError;
    }

    if (this.currentRunId) {
      RunStore.getInstance().emit(this.currentRunId, {
        type: 'tool_call',
        data: {
          toolName,
          toolCallId: toolCall.id,
          args: this.sanitizeArgsForLog(args),
        },
      });
    }

    hookContext = await hooksManager.executeBeforeHooks(hookContext);
    const modifiedArgs = hookContext.args;

    let abortExecution = false;
    let lifecycleModifiedArgs = { ...modifiedArgs };
    try {
      const lifecycleBeforeResult = await this.deps.hooksManager.executeHooks('before-tool-call', {
        toolName,
        toolArgs: modifiedArgs,
        sessionId: this.currentRunId,
      });
      for (const res of lifecycleBeforeResult) {
        if (res.abort) {
          abortExecution = true;
        }
        if (res.modified?.toolArgs) {
          lifecycleModifiedArgs = { ...lifecycleModifiedArgs, ...res.modified.toolArgs };
        }
      }
    } catch (hookError) {
      logger.warn('before-tool-call hook failed, continuing with execution', {
        error: getErrorMessage(hookError),
      });
    }

    if (abortExecution) {
      return {
        success: false,
        error: `Execution of tool "${toolName}" was aborted by a before-tool-call hook.`,
      };
    }

    hookContext.args = lifecycleModifiedArgs;
    const finalArgs = hookContext.args;
    const finalScope = buildToolApprovalKey(toolName, finalArgs, this.getWorkingDirectory());
    if (finalScope !== authorizedScope) {
      const modifiedAuthorizationError = await this.authorizeToolAction(
        toolName,
        finalArgs,
        hookContext,
        hooksManager,
      );
      if (modifiedAuthorizationError) return modifiedAuthorizationError;
    }

    try {
      const command = finalArgs.command as string;
      const timeout = (finalArgs.timeout as number) || 30000;

      // A weaker model can emit a `bash` call without a `command` (or a
      // non-string one). Fail with a clear, recoverable message instead of
      // crashing downstream on `command.trim()` (auto-repair can then re-prompt).
      let bashResult: ToolResult;
      if (typeof command !== 'string' || command.trim() === '') {
        bashResult = {
          success: false,
          error:
            'bash: missing a non-empty "command" string argument. Put the shell command to run in the "command" field.',
        };
      } else {
        try {
          await this.deps.hooksManager.executeHooks('pre-bash', { command });
        } catch (hookError) {
          logger.warn('Pre-bash hook failed, continuing with execution', {
            error: getErrorMessage(hookError),
          });
        }

        const directoryChange = await this.changeSessionDirectory(
          command,
          this.getWorkingDirectory(),
          executionExtra?.refuseUnconfinedShellEscalation === true,
        );
        if (directoryChange) {
          bashResult = directoryChange;
        } else {
          // Session cwd override — the streaming path is what embedded hosts
          // (Cowork) actually exercise; without it, streamed bash ran in the
          // Electron process cwd regardless of the session workingDirectory.
          const gen = this.bash.executeStreaming(
            command,
            timeout,
            this.currentWorkingDirectory ?? scopedSessionDirectory(),
            abortSignalFromExecutionExtra(executionExtra),
            this.unconfinedShellEscalationRefused || executionExtra?.refuseUnconfinedShellEscalation === true
              ? { refuseUnconfinedEscalation: true }
              : undefined,
          );
          let streamed = await gen.next();
          while (!streamed.done) {
            yield streamed.value;
            streamed = await gen.next();
          }
          bashResult = streamed.value ?? { success: false, error: 'Tool returned no result' };
        }

        try {
          await this.deps.hooksManager.executeHooks('post-bash', {
            command,
            output: bashResult.output,
            error: bashResult.error,
          });
        } catch (hookError) {
          logger.warn('Post-bash hook failed', { error: getErrorMessage(hookError) });
        }
      }

      // Streaming bash used to persist nothing before the after-hooks, so
      // restore_context could only ever return the hook-cut text. With lm-resizer
      // enabled, keep the native output exactly like executeTool does (flag off:
      // unchanged, the executor persists what it sees).
      if (toolCall.id && isLmResizerEnabled()) {
        const recoveryArgs = [
          toolCall.id,
          formatToolResultForRecovery(bashResult),
          this.getWorkingDirectory(),
          this.recoverySessionIdForExecution(executionExtra),
          toolName,
        ] as const;
        // Same opt-out as the non-streaming dispatch: keep the output in memory only.
        if (executionExtra?.persistToolResults === false) getRestorableCompressor().writeToolResult(...recoveryArgs, false);
        else getRestorableCompressor().writeToolResult(...recoveryArgs);
      }

      const hookResult: ToolHookResult = {
        success: bashResult.success,
        output: bashResult.output,
        error: bashResult.error,
        executionTimeMs: Date.now() - startTime,
      };
      const finalHookResult = await hooksManager.executeAfterHooks(hookContext, hookResult);

      await this.deps.hooksManager.executeHooks('after-tool-call', {
        toolName,
        toolArgs: finalArgs,
        output: finalHookResult.output,
        error: finalHookResult.error,
        sessionId: this.currentRunId,
      });

      if (!finalHookResult.success && finalHookResult.error) {
        await hooksManager.executeErrorHooks(
          hookContext,
          new Error(finalHookResult.error),
        );
        try {
          await this.deps.hooksManager.executeHooks('on-tool-failure', {
            toolName,
            error: finalHookResult.error,
          });
        } catch { /* hook failure non-fatal */ }
      }

      if (this.currentRunId) {
        RunStore.getInstance().emit(this.currentRunId, {
          type: 'tool_result',
          data: {
            toolName,
            toolCallId: toolCall.id,
            success: finalHookResult.success,
            outputLength: finalHookResult.output?.length || 0,
            error: finalHookResult.error,
            durationMs: Date.now() - startTime,
          },
        });
      }

      await this.recordToolAnalytics(toolName, startTime, finalHookResult);

      return {
        success: finalHookResult.success,
        output: finalHookResult.output,
        error: finalHookResult.error,
        ...(bashResult.data !== undefined ? { data: bashResult.data } : {}),
        ...(bashResult.actionDecision ? { actionDecision: bashResult.actionDecision } : {}),
      };
    } catch (error) {
      const message = getErrorMessage(error);
      await this.recordToolAnalytics(toolName, startTime, { success: false, error: message });
      return { success: false, error: `Streaming execution error: ${message}` };
    }
  }

  /**
   * Shared guarded envelope for streaming tools other than bash: the same
   * authorization, tool/lifecycle hooks (with abort), re-authorization of
   * hook-modified arguments and RunStore tracing as executeTool. `run` only
   * receives the final arguments and yields progress chunks.
   */
  private async *executeGuardedStreaming(
    toolCall: CodeBuddyToolCall,
    args: Record<string, unknown>,
    startTime: number,
    signal: AbortSignal | undefined,
    run: (finalArgs: Record<string, unknown>) => AsyncGenerator<string, ToolResult, undefined>,
  ): AsyncGenerator<string, ToolResult, undefined> {
    const toolName = toolCall.function.name;
    const hooksManager = getToolHooksManager();
    let hookContext: ToolHookContext = {
      toolName,
      originalArgs: { ...args },
      args,
      toolCallId: toolCall.id,
      timestamp: startTime,
    };

    const authorizedScope = buildToolApprovalKey(toolName, args, this.getWorkingDirectory());
    const authorizationError = await this.authorizeToolAction(toolName, args, hookContext, hooksManager);
    if (authorizationError) {
      this.emitAuthorizationRefusal(toolCall, args, authorizationError, startTime, true);
      return authorizationError;
    }

    if (this.currentRunId) {
      RunStore.getInstance().emit(this.currentRunId, {
        type: 'tool_call',
        data: { toolName, toolCallId: toolCall.id, args: this.sanitizeArgsForLog(args) },
      });
    }

    hookContext = await hooksManager.executeBeforeHooks(hookContext);
    let abortExecution = false;
    let lifecycleModifiedArgs = { ...hookContext.args };
    try {
      const lifecycleBeforeResult = await this.deps.hooksManager.executeHooks('before-tool-call', {
        toolName,
        toolArgs: hookContext.args,
        sessionId: this.currentRunId,
      });
      for (const res of lifecycleBeforeResult) {
        if (res.abort) abortExecution = true;
        if (res.modified?.toolArgs) {
          lifecycleModifiedArgs = { ...lifecycleModifiedArgs, ...res.modified.toolArgs };
        }
      }
    } catch (hookError) {
      logger.warn('before-tool-call hook failed, continuing with execution', {
        error: getErrorMessage(hookError),
      });
    }

    if (abortExecution) {
      const aborted = {
        success: false,
        error: `Execution of tool "${toolName}" was aborted by a before-tool-call hook.`,
      };
      if (this.currentRunId) {
        RunStore.getInstance().emit(this.currentRunId, {
          type: 'tool_result',
          data: { toolName, toolCallId: toolCall.id, success: false, error: aborted.error, durationMs: Date.now() - startTime },
        });
      }
      return aborted;
    }

    hookContext.args = lifecycleModifiedArgs;
    const finalArgs = hookContext.args;
    const finalScope = buildToolApprovalKey(toolName, finalArgs, this.getWorkingDirectory());
    if (finalScope !== authorizedScope) {
      const modifiedAuthorizationError = await this.authorizeToolAction(toolName, finalArgs, hookContext, hooksManager);
      if (modifiedAuthorizationError) return modifiedAuthorizationError;
    }

    // Same rule as executeTool(): approval may outlast the turn.
    if (signal?.aborted) return cancelledBeforeDispatch(toolName);
    const importedRefusal = importedToolRefusal(toolName);
    if (importedRefusal) return importedRefusal;
    const result = yield* run(finalArgs);

    const finalHookResult = await hooksManager.executeAfterHooks(hookContext, {
      success: result.success,
      output: result.output,
      error: result.error,
      executionTimeMs: Date.now() - startTime,
    });

    await this.deps.hooksManager.executeHooks('after-tool-call', {
      toolName,
      toolArgs: finalArgs,
      output: finalHookResult.output,
      error: finalHookResult.error,
      sessionId: this.currentRunId,
    });

    if (!finalHookResult.success && finalHookResult.error) {
      await hooksManager.executeErrorHooks(hookContext, new Error(finalHookResult.error));
      try {
        await this.deps.hooksManager.executeHooks('on-tool-failure', {
          toolName,
          error: finalHookResult.error,
        });
      } catch { /* hook failure non-fatal */ }
    }

    if (this.currentRunId) {
      RunStore.getInstance().emit(this.currentRunId, {
        type: 'tool_result',
        data: {
          toolName,
          toolCallId: toolCall.id,
          success: finalHookResult.success,
          outputLength: finalHookResult.output?.length || 0,
          error: finalHookResult.error,
          durationMs: Date.now() - startTime,
        },
      });
    }

    await this.recordToolAnalytics(toolName, startTime, finalHookResult);

    return {
      success: finalHookResult.success,
      output: finalHookResult.output,
      error: finalHookResult.error,
      ...(result.data !== undefined ? { data: result.data } : {}),
      ...(result.actionDecision ? { actionDecision: result.actionDecision } : {}),
    };
  }

  /**
   * Execute a tool with streaming output.
   * Supports process output, code_exec yields and progress-producing tools.
   * Yields string deltas for real-time output.
   */
  public executeToolStreaming(
    toolCall: CodeBuddyToolCall,
    executionExtra?: Record<string, unknown>,
  ): AsyncGenerator<string, ToolResult, undefined> {
    return streamWithTurnSignal(
      abortSignalFromExecutionExtra(executionExtra),
      streamInScope(this.enterSession(), this.dispatchToolStreaming(toolCall, executionExtra)),
    );
  }

  private async *dispatchToolStreaming(
    toolCall: CodeBuddyToolCall,
    executionExtra?: Record<string, unknown>,
  ): AsyncGenerator<string, ToolResult, undefined> {
    const startTime = Date.now();
    try {
      toolCall = normalizeDispatch(toolCall).call;
    } catch (error) {
      return { success: false, error: 'Streaming execution error: ' + getErrorMessage(error) };
    }
    const toolName = toolCall.function.name;
    const dataRefusal = userDataToolRefusal(toolName, catalogMetadataFor(toolName)?.effect === 'read');
    if (dataRefusal) return dataRefusal;
    const filterBlock = this.checkActiveToolFilter(toolName, toolCall.id, startTime);
    if (filterBlock) {
      return filterBlock;
    }

    const repoRefusal = importedToolRefusal(toolName) ?? await trackedSecretToolRefusal(toolName, this.getWorkingDirectory());
    if (repoRefusal) return repoRefusal;

    // Bash: stream stdout/stderr in real-time. Authorization, lifecycle
    // hooks and RunStore tracing must still match executeTool — this path
    // exists only to yield chunks, not to skip the guarded dispatch.
    if (toLegacyName(toolName) === 'bash') {
      if (toolName !== 'bash' && !this.registry.isEnabled(toolName)) {
        return { success: false, error: 'Shell alias is currently disabled' };
      }
      return yield* this.executeStreamingBash(toolCall, executionExtra, startTime);
    }

    if (toolName === 'code_exec') {
      return yield* streamToolOutput((abortSignal, codeExecOnOutput) => this.executeTool(toolCall, {
        ...(executionExtra ?? {}), abortSignal, codeExecOnOutput,
      }), abortSignalFromExecutionExtra(executionExtra));
    }

    // Reason: stream MCTS progress events in real-time
    if (toolName === 'reason') {
      try {
        const parsedArgs = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
        return yield* this.executeGuardedStreaming(toolCall, parsedArgs, startTime, abortSignalFromExecutionExtra(executionExtra), async function* (args) {
        const { getTreeOfThoughtReasoner } = await import('./reasoning/index.js');
        const { requireReasoningEndpoint } = await import('../providers/auxiliary-llm.js');
        const { apiKey, baseURL, model } = requireReasoningEndpoint();
        const mode = (args.mode as string) || 'medium';

        type ThinkingMode = import('./reasoning/types.js').ThinkingMode;
        const reasoner = getTreeOfThoughtReasoner(apiKey, baseURL, {
          mode: mode as ThinkingMode,
          model,
        });
        reasoner.setMode(mode as ThinkingMode);

        const problem = args.problem;
        if (typeof problem !== 'string' || problem.trim() === '') {
          return {
            success: false,
            error:
              'reason: missing a non-empty "problem" string argument. Put the problem to reason about in the "problem" field.',
          };
        }

        const gen = reasoner.solveStreaming({
          description: problem,
          context: args.context as string | undefined,
          constraints: args.constraints as string[] | undefined,
        });

        let genResult = await gen.next();
        while (!genResult.done) {
          yield genResult.value;
          genResult = await gen.next();
        }

        const searchResult = genResult.value;
        const output = reasoner.formatResult(searchResult);
        return { success: searchResult.success, output };
        });
      } catch (error) {
        return { success: false, error: `Reasoning error: ${getErrorMessage(error)}` };
      }
    }

    // generate_document: stream the build phases (prepare → parse → build →
    // write → verify → done) so the UI shows the steps unfold one by one
    // instead of a single opaque "Created X" at the end.
    if (toolName === 'generate_document') {
      try {
        const parsedArgs = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
        const { checkpointManager, hooksManager } = this.deps;
        const sessionCwd = this.getWorkingDirectory();
        return yield* this.executeGuardedStreaming(toolCall, parsedArgs, startTime, abortSignalFromExecutionExtra(executionExtra), async function* (args) {
        const { executeGenerateDocumentStreaming } = await import('../tools/document-generator.js');
        const requestedPath = args.outputPath ?? args.output_path;
        const outputPath = typeof requestedPath === 'string' ? path.resolve(sessionCwd, requestedPath) : undefined;
        if (
          typeof args.type !== 'string' ||
          typeof args.title !== 'string' ||
          typeof args.content !== 'string' ||
          typeof outputPath !== 'string'
        ) {
          return {
            success: false,
            error: 'generate_document requires string type, title, content, and outputPath arguments.',
          };
        }
        // Same /undo snapshot and edit hooks as every other file writer.
        const preCheckpoint = checkpointManager.checkpointBeforeCreate(outputPath);
        let documentResult: ToolResult | undefined;
        try {
          await hooksManager.executeHooks('pre-edit', { file: outputPath, content: args.content });
          if (isTurnCancelled()) return cancelledBeforeDispatch(toolName);
          const gen = executeGenerateDocumentStreaming({
            type: args.type,
            title: args.title,
            content: args.content,
            outputPath,
            theme: typeof args.theme === 'string' ? args.theme : undefined,
          });
          // The generator checks the session boundary itself before it writes.
          let r = await gen.next();
          while (!r.done) {
            yield r.value;
            r = await gen.next();
          }
          documentResult = r.value ?? { success: false, error: 'Document tool returned no result' };
        } finally {
          // Also on an exception or a closed stream: no orphan checkpoint.
          if (documentResult?.success) checkpointManager.recordAfterEdit?.(outputPath);
          else if (preCheckpoint?.id) checkpointManager.discardCheckpointIfUnchanged?.(preCheckpoint.id);
        }
        await hooksManager.executeHooks('post-edit', { file: outputPath, content: args.content, output: documentResult.output });
        return documentResult;
        });
      } catch (error) {
        return { success: false, error: `Document streaming error: ${getErrorMessage(error)}` };
      }
    }

    // Fallback: non-streaming execution
    return await this.executeTool(toolCall, executionExtra);
  }

  private async executeMCPTool(toolCall: CodeBuddyToolCall, signal?: AbortSignal): Promise<ToolResult> {
    try {
      const args = JSON.parse(toolCall.function.arguments);
      const mcpManager = getMCPManager();

      const result = await (signal
        ? mcpManager.callTool(toolCall.function.name, args, { signal })
        : mcpManager.callTool(toolCall.function.name, args));

      if (result.isError) {
        const errorContent = result.content[0] as { text?: string } | undefined;
        return {
          success: false,
          error: errorContent?.text || "MCP tool error",
        };
      }

      const output = result.content
        .map((item) => {
          if (item.type === "text") {
            return item.text;
          } else if (item.type === "resource") {
            return `Resource: ${item.resource?.uri || "Unknown"}`;
          }
          return String(item);
        })
        .join("\n");

      return {
        success: true,
        output: output || "Success",
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `MCP tool execution error: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Refresh tools from skills directories.
   * Called after auto-installing a skill via SkillDiscoveryTool
   * to make newly installed skill tools available to the agent.
   */
  public async refreshToolsFromSkills(): Promise<void> {
    try {
      const { getSkillRegistry } = await import('../skills/registry.js');
      const registry = getSkillRegistry();

      if (typeof registry.reloadAll === 'function') {
        await registry.reloadAll();
      } else if (typeof registry.load === 'function') {
        await registry.load();
      }

      logger.info('Tool registry refreshed from skills');
    } catch (err) {
      if (err instanceof SkillRegistryShutdownError) return;
      logger.warn('Failed to refresh tools from skills', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async executePluginTool(toolCall: CodeBuddyToolCall, signal?: AbortSignal): Promise<ToolResult> {
    try {
      const args = JSON.parse(toolCall.function.arguments);
      const toolName = toolCall.function.name.replace("plugin__", "");

      const result = await (signal
        ? this.deps.marketplace.executeTool(toolName, args, { signal })
        : this.deps.marketplace.executeTool(toolName, args));

      return {
        success: true,
        output: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Plugin tool execution error: ${getErrorMessage(error)}`,
      };
    }
  }
}
