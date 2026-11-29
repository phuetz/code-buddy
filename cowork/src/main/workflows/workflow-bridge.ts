/**
 * WorkflowBridge — Cowork visual workflow CRUD + execution.
 *
 * Persists `WorkflowDefinition` records to `<userData>/workflows/workflows.json`
 * and runs them by compiling the visual DAG into the core
 * `WorkflowDefinition` shape, then delegating to the core
 * `Orchestrator` (`src/orchestration/orchestrator.ts`).
 *
 * The compile + execution pipeline is:
 *   visual DAG  →  dag-compiler.compileVisualToCore()  →  Orchestrator
 *
 * A custom agent (`CoworkToolAgent`) is registered at boot to fulfil the
 * two task types emitted by the compiler: `tool_invoke` (delegated to
 * `FormalToolRegistry`) and `approval_wait` (suspended until the renderer
 * answers via the `workflow.approve` IPC channel).
 *
 * @module main/workflows/workflow-bridge
 */

import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import type { ServerEvent } from '../../renderer/types';
import type {
  WorkflowVisualDefinition,
  WorkflowVisualNode,
  WorkflowVisualEdge,
  WorkflowEventPayload,
  WorkflowRunResult,
  PendingApproval,
  WorkflowApprovalAnswer,
} from '../../shared/workflow-types';
import type {
  WorkflowDryRunResult,
  WorkflowRunComparison,
  WorkflowRunRecord,
  WorkflowRunSource,
} from '../../shared/workflow-supervision';
import { log, logError, logWarn } from '../utils/logger';
import { loadCoreModule } from '../utils/core-loader';
import { compileVisualToCore } from './dag-compiler';
import {
  containsRedactedWorkflowValue,
  previewWorkflow,
  workflowToolArgumentPreview,
  WorkflowRunStore,
} from './workflow-supervisor';
import {
  CoworkToolAgent,
  COWORK_TOOL_AGENT_ID,
  type FormalToolRegistryLike,
} from './cowork-tool-agent';

// ──────────────────────────────────────────────────────────────────────────
// Persistence shapes — same as previous version, kept to avoid breaking
// existing workflows.json files in user data dirs.
// ──────────────────────────────────────────────────────────────────────────

export interface WorkflowNode extends WorkflowVisualNode {}
export interface WorkflowEdge extends WorkflowVisualEdge {}

export interface WorkflowDefinition {
  id: string;
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  createdAt: number;
  updatedAt: number;
}

// ──────────────────────────────────────────────────────────────────────────
// Core module shapes (loaded dynamically via core-loader)
// ──────────────────────────────────────────────────────────────────────────

interface CoreOrchestratorModule {
  Orchestrator: new (config?: Record<string, unknown>) => CoreOrchestrator;
}

interface CoreOrchestrator {
  registerAgent(definition: Record<string, unknown>): unknown;
  unregisterAgent(agentId: string): boolean;
  getTask(
    taskId: string
  ):
    | { status?: string; definition: { id: string; type: string; input: Record<string, unknown> } }
    | undefined;
  completeTask(taskId: string, output: Record<string, unknown>): void;
  failTask(taskId: string, error: string): void;
  start(): void;
  stop(): void;
  startWorkflow(
    definition: Record<string, unknown>,
    input: Record<string, unknown>
  ): Promise<{
    instanceId: string;
    status: string;
    output?: Record<string, unknown>;
    error?: string;
    completedSteps: string[];
    startedAt: Date;
    completedAt?: Date;
  }>;
  on(event: string, handler: (...args: unknown[]) => void): void;
  prependListener(event: string, handler: (...args: unknown[]) => void): void;
  removeListener(event: string, handler: (...args: unknown[]) => void): void;
  processQueue(): void;
}

interface CoreToolRegistryModule {
  getFormalToolRegistry(): FormalToolRegistryLike;
  registerBuiltinTools?(registry: FormalToolRegistryLike): number;
}

// ──────────────────────────────────────────────────────────────────────────
// Bridge
// ──────────────────────────────────────────────────────────────────────────

function isWorkflowApprovalAnswer(value: unknown): value is WorkflowApprovalAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const answer = value as Record<string, unknown>;
  return (
    [answer.approvalId, answer.workflowInstanceId, answer.stepId].every(
      (field) => typeof field === 'string' && field.length > 0
    ) && typeof answer.approved === 'boolean'
  );
}

const BRIDGE_SHUT_DOWN_ERROR =
  'Workflow bridge is shut down (Cowork is quitting): no workflow run can start';

export class WorkflowBridge {
  private filePath: string;
  private runStore: WorkflowRunStore;
  private cache: WorkflowDefinition[] | null = null;

  private orchestrator: CoreOrchestrator | null = null;
  private toolAgent: CoworkToolAgent | null = null;
  private orchestratorBootPromise: Promise<void> | null = null;
  private orchestratorBootError: string | null = null;
  private sendToRenderer: ((event: ServerEvent) => void) | null = null;
  /** Set by `shutdown()`: no workflow task may start any action afterwards. */
  private stopped = false;

  /** Maps task.id → visual node.id, populated when a workflow is compiled. */
  private taskToVisualNode = new Map<string, string>();
  private loopBodyNodes = new Map<string, string[]>();
  /** Maps Orchestrator instanceId → persistent workflow.id. */
  private instanceToWorkflowId = new Map<string, string>();
  /** Active workflow run, used to tag lifecycle events. V1 = 1 at a time. */
  private currentRun: { workflowId: string; instanceId: string } | null = null;
  private activeRunEvents: WorkflowEventPayload[] | null = null;
  private trackedRunActive = false;

  constructor(userDataPath = app.getPath('userData')) {
    const dir = path.join(userDataPath, 'workflows');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.filePath = path.join(dir, 'workflows.json');
    this.runStore = new WorkflowRunStore(path.join(dir, 'runs.json'));
  }

  setSendToRenderer(fn: (event: ServerEvent) => void): void {
    this.sendToRenderer = fn;
  }

  // ────── CRUD ──────

  list(): WorkflowDefinition[] {
    if (this.cache) return this.cache;
    if (!fs.existsSync(this.filePath)) {
      this.cache = [];
      return this.cache;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf-8');
    } catch (err) {
      logWarn('[WorkflowBridge] failed to read workflows:', err);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.cache = [];
      return this.cache;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error('workflows.json must contain an array');
      }
      this.cache = parsed as WorkflowDefinition[];
      return this.cache;
    } catch (err) {
      const corruptPath = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, corruptPath);
        logWarn('[WorkflowBridge] quarantined corrupt workflows file:', corruptPath);
      } catch (quarantineError) {
        logWarn('[WorkflowBridge] failed to quarantine corrupt workflows file:', quarantineError);
      }
      logWarn('[WorkflowBridge] failed to parse workflows:', err);
      this.cache = [];
      return this.cache;
    }
  }

  get(id: string): WorkflowDefinition | null {
    return this.list().find((w) => w.id === id) ?? null;
  }

  create(input: Omit<WorkflowDefinition, 'id' | 'createdAt' | 'updatedAt'>): WorkflowDefinition {
    const now = Date.now();
    const definition: WorkflowDefinition = {
      ...input,
      id: `wf_${now}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      updatedAt: now,
    };
    this.persist([...this.list(), definition]);
    return definition;
  }

  update(id: string, patch: Partial<WorkflowDefinition>): WorkflowDefinition | null {
    const all = this.list();
    const index = all.findIndex((w) => w.id === id);
    if (index === -1) return null;
    const updated = { ...all[index], ...patch, id, updatedAt: Date.now() };
    const next = [...all];
    next[index] = updated;
    this.persist(next);
    return updated;
  }

  delete(id: string): boolean {
    const all = this.list();
    const next = all.filter((w) => w.id !== id);
    if (next.length === all.length) return false;
    this.persist(next);
    return true;
  }

  // ────── Approval bridge ──────

  /**
   * Called by the `workflow.approve` IPC handler with the renderer's answer, as
   * received. Only a well-formed `WorkflowApprovalAnswer` matching the pending
   * request (approval id, run and step) resolves it; anything else — including
   * the former `(stepId, approved)` call — is refused.
   */
  approveStep(answer: unknown): boolean {
    if (!isWorkflowApprovalAnswer(answer)) {
      logWarn('[WorkflowBridge] refused a malformed approval answer');
      return false;
    }
    return this.toolAgent?.resolveApproval(answer) ?? false;
  }

  // ────── Execution ──────

  async run(
    id: string,
    initialContext: Record<string, unknown> = {}
  ): Promise<WorkflowRunResult> {
    const definition = this.get(id);
    if (!definition) {
      return {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: 0,
        error: `Workflow not found: ${id}`,
      };
    }

    return this.runTracked(this.toVisualDefinition(definition), initialContext, 'manual');
  }

  preview(id: string): WorkflowDryRunResult {
    const definition = this.get(id);
    if (!definition) {
      return {
        valid: false,
        workflowId: id,
        generatedAt: Date.now(),
        totalExecutableSteps: 0,
        approvalSteps: 0,
        externalToolSteps: 0,
        steps: [],
        warnings: [],
        error: `Workflow not found: ${id}`,
      };
    }
    return previewWorkflow(this.toVisualDefinition(definition));
  }

  history(workflowId?: string, limit = 50): WorkflowRunRecord[] {
    return this.runStore.list(workflowId, limit);
  }

  compareRuns(leftRunId: string, rightRunId: string): WorkflowRunComparison | null {
    return this.runStore.compare(leftRunId, rightRunId);
  }

  async replay(runId: string): Promise<WorkflowRunResult> {
    if (this.stopped) {
      return {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: 0,
        error: BRIDGE_SHUT_DOWN_ERROR,
      };
    }
    const prior = this.runStore.get(runId);
    if (!prior) {
      return {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: 0,
        error: `Workflow run not found: ${runId}`,
      };
    }
    if (
      containsRedactedWorkflowValue(prior.definition) ||
      containsRedactedWorkflowValue(prior.initialContext)
    ) {
      const record = this.runStore.create(
        prior.definition,
        prior.initialContext,
        'replay',
        runId
      );
      const result: WorkflowRunResult = {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: prior.definition.nodes.filter(
          (node) => node.type !== 'start' && node.type !== 'end'
        ).length,
        error:
          'Secret input required: the stored replay snapshot contains redacted values. '
          + 'Provide fresh credentials in a new reviewed run; placeholder values were not executed.',
      };
      this.runStore.finish(record, result, []);
      return { ...result, runId: record.id };
    }
    return this.runTracked(prior.definition, prior.initialContext, 'replay', runId);
  }

  private toVisualDefinition(definition: WorkflowDefinition): WorkflowVisualDefinition {
    return {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      nodes: definition.nodes,
      edges: definition.edges,
    };
  }

  private async runTracked(
    definition: WorkflowVisualDefinition,
    initialContext: Record<string, unknown>,
    source: WorkflowRunSource,
    replayOf?: string
  ): Promise<WorkflowRunResult> {
    if (this.stopped || this.trackedRunActive) {
      return {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: definition.nodes.filter((node) => node.type !== 'start' && node.type !== 'end').length,
        error: this.stopped ? BRIDGE_SHUT_DOWN_ERROR : 'Another visual workflow is already running',
      };
    }
    this.trackedRunActive = true;
    try {
      const record = this.runStore.create(definition, initialContext, source, replayOf);
      this.activeRunEvents = [];
      let result: WorkflowRunResult;
      try {
        result = await this.executeDefinition(definition, initialContext);
      } catch (error) {
        result = {
          success: false,
          status: 'failed',
          duration: Date.now() - record.startedAt,
          completedSteps: 0,
          totalSteps: definition.nodes.filter((node) => node.type !== 'start' && node.type !== 'end').length,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const events = this.activeRunEvents ?? [];
      this.runStore.finish(record, result, events);
      return { ...result, runId: record.id };
    } finally {
      this.activeRunEvents = null;
      this.trackedRunActive = false;
    }
  }

  private async executeDefinition(
    definition: WorkflowVisualDefinition,
    initialContext: Record<string, unknown>
  ): Promise<WorkflowRunResult> {

    const totalNodes = definition.nodes.filter(
      (n) => n.type !== 'start' && n.type !== 'end'
    ).length;

    // Compile first — fail-fast on configuration errors before booting the
    // orchestrator, so users get a clear message at design time.
    let coreDef;
    try {
      coreDef = compileVisualToCore(definition);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logWarn('[WorkflowBridge] compile failed:', message);
      return {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: totalNodes,
        error: `Compilation error: ${message}`,
      };
    }

    // Lazy-boot orchestrator on first run.
    await this.ensureOrchestrator();
    if (this.stopped || !this.orchestrator || !this.toolAgent) {
      return {
        success: false,
        status: 'failed',
        duration: 0,
        completedSteps: 0,
        totalSteps: totalNodes,
        error: this.stopped
          ? BRIDGE_SHUT_DOWN_ERROR
          : (this.orchestratorBootError ?? 'Orchestrator unavailable'),
      };
    }

    // Index tasks → visual node ids, used in lifecycle event handlers.
    this.indexTasksByVisualNode(coreDef);

    // Capture the orchestrator-generated instanceId synchronously so
    // lifecycle events fired during startWorkflow can be tagged with the
    // persistent workflow.id (V1 = one workflow at a time, the first
    // workflow_started event after our call is ours).
    let captured = false;
    const captureHandler = (...args: unknown[]): void => {
      if (captured) return;
      captured = true;
      const evt = args[0] as { instanceId: string };
      this.instanceToWorkflowId.set(evt.instanceId, definition.id ?? '');
      this.currentRun = { workflowId: definition.id ?? '', instanceId: evt.instanceId };
    };
    // prependListener so we run BEFORE the global lifecycle emitter installed
    // in ensureOrchestrator — otherwise the first emit would carry an empty
    // workflowId because instanceToWorkflowId hasn't been populated yet.
    this.orchestrator.prependListener('workflow_started', captureHandler);

    const startedAt = Date.now();
    try {
      const instance = await this.orchestrator.startWorkflow(
        coreDef as unknown as Record<string, unknown>,
        initialContext
      );
      // Final safety: ensure the mapping is set even if our handler
      // missed the event (defensive).
      this.instanceToWorkflowId.set(instance.instanceId, definition.id ?? '');
      const duration = Date.now() - startedAt;
      const success = instance.status === 'completed';

      // Final emit so the renderer can mark the workflow complete.
      this.emitWorkflowEvent({
        type: success ? 'completed' : 'failed',
        workflowId: definition.id ?? '',
        instanceId: instance.instanceId,
        ...(success
          ? { output: instance.output ?? {} }
          : { error: instance.error ?? 'Workflow failed' }),
      } as WorkflowEventPayload);

      this.taskToVisualNode.clear();
      this.instanceToWorkflowId.delete(instance.instanceId);
      // Approvals of an ended run can no longer be answered; cancelling them
      // also releases the workers their abandoned tasks kept busy.
      this.toolAgent?.cancelPending(instance.instanceId, 'Workflow run ended');
      this.currentRun = null;

      log('[WorkflowBridge] run finished:', definition.id ?? '', instance.status);
      return {
        success,
        status: success ? 'completed' : 'failed',
        duration,
        completedSteps: instance.completedSteps.length,
        totalSteps: totalNodes,
        instanceId: instance.instanceId,
        output: instance.output,
        error: instance.error,
      };
    } catch (err) {
      const duration = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      logWarn('[WorkflowBridge] run failed:', message);
      this.taskToVisualNode.clear();
      this.loopBodyNodes.clear();
      if (this.currentRun) {
        this.instanceToWorkflowId.delete(this.currentRun.instanceId);
        this.toolAgent?.cancelPending(this.currentRun.instanceId, 'Workflow run ended');
      }
      this.currentRun = null;
      return {
        success: false,
        status: 'failed',
        duration,
        completedSteps: 0,
        totalSteps: totalNodes,
        error: message,
      };
    } finally {
      this.orchestrator?.removeListener('workflow_started', captureHandler);
    }
  }

  /**
   * Stop starting workflow actions (e.g. on app shutdown): queued tasks are no
   * longer dispatched, a confirmation answered afterwards runs no tool, and
   * pending approvals are cancelled. A run requested afterwards is refused at
   * once, and an orchestrator still booting never starts dispatching. Final and
   * idempotent. A tool that already started is not undone.
   */
  shutdown(): void {
    this.stopped = true;
    this.orchestrator?.stop();
    this.toolAgent?.cancelPending(undefined, 'shutdown');
  }

  // ──────── Internals ────────

  private async ensureOrchestrator(): Promise<void> {
    if (this.orchestrator && this.toolAgent) return;
    if (this.orchestratorBootPromise) return this.orchestratorBootPromise;

    this.orchestratorBootPromise = (async () => {
      try {
        const orchestratorModule = await loadCoreModule<CoreOrchestratorModule>(
          'orchestration/orchestrator.js'
        );
        const registryModule = await loadCoreModule<CoreToolRegistryModule>(
          'tools/registry/index.js'
        );
        if (!orchestratorModule || !registryModule) {
          throw new Error('Orchestrator or tool registry core module unavailable');
        }
        const orchestrator = new orchestratorModule.Orchestrator({
          maxAgents: 4,
          logLevel: 'warn',
        });
        const registry = registryModule.getFormalToolRegistry();

        // Populate the registry with built-in tools — without this the
        // FormalToolRegistry singleton stays empty (the core only fills
        // it lazily when a CodeBuddyAgent boots a session, and the
        // Cowork bridge is independent of that path).
        try {
          if (typeof registryModule.registerBuiltinTools === 'function') {
            const n = registryModule.registerBuiltinTools(registry);
            log(`[WorkflowBridge] registered ${n} built-in tools`);
          } else {
            logWarn(
              '[WorkflowBridge] core registerBuiltinTools() not available — '
                + 'tool nodes will fail with "not found" until a session boots'
            );
          }
        } catch (err) {
          logWarn('[WorkflowBridge] registerBuiltinTools failed:', err);
        }

        const toolAgent = new CoworkToolAgent({
          registry,
          confirmToolInvocation: async ({ toolName, toolInput }) => {
            const confirmationModule = await loadCoreModule<{
              ConfirmationService: {
                getInstance(): {
                  requestConfirmation(
                    options: {
                      operation: string;
                      filename: string;
                      content?: string;
                      forcePrompt?: boolean;
                    },
                    operationType?: 'file' | 'bash'
                  ): Promise<{ confirmed: boolean; feedback?: string }>;
                };
              };
            }>('utils/confirmation-service.js');
            if (!confirmationModule) {
              return {
                confirmed: false,
                feedback: 'Confirmation service unavailable',
              };
            }
            return confirmationModule.ConfirmationService.getInstance().requestConfirmation(
              {
                operation: `Workflow external tool: ${toolName}`,
                filename: `workflow://${this.currentRun?.workflowId ?? 'unknown'}/${encodeURIComponent(toolName)}`,
                content: `Reviewed arguments:\n${workflowToolArgumentPreview(toolInput)}`,
                forcePrompt: true,
              },
              'file'
            );
          },
          onApprovalRequired: (payload) => {
            const approval: PendingApproval = {
              approvalId: payload.approvalId,
              workflowInstanceId: payload.workflowInstanceId,
              stepId: payload.stepId,
              message: payload.message,
              expiresAt: payload.expiresAt,
              payload: payload.payload,
            };
            this.sendToRenderer?.({
              type: 'workflow.approval_required',
              payload: approval,
            });
          },
        });

        // Register N agents in the orchestrator. The core's
        // findAvailableAgent allocates one task per agent (status ===
        // 'idle' check), so to support parallel branches we need several
        // worker slots. They all share the same `CoworkToolAgent` logic.
        const WORKER_POOL_SIZE = 4;
        for (let i = 0; i < WORKER_POOL_SIZE; i++) {
          orchestrator.registerAgent({
            id: i === 0 ? COWORK_TOOL_AGENT_ID : `${COWORK_TOOL_AGENT_ID}-${i}`,
            name: `Cowork Tool Runner ${i}`,
            role: 'executor',
            description: 'Executes tool_invoke and approval_wait tasks for visual workflows',
            capabilities: {
              tools: [],
              maxConcurrency: 1,
              taskTypes: ['tool_invoke', 'approval_wait', 'set_variable'],
            },
          });
        }

        // Listen for task assignments and execute them in the agent.
        // This is the substitute for a "task processor" hook that the
        // core Orchestrator does not expose directly.
        orchestrator.on('task_assigned', async (...args: unknown[]) => {
          const evt = args[0] as { taskId: string; agentId: string };
          if (!evt.agentId.startsWith(COWORK_TOOL_AGENT_ID)) return;
          const task = orchestrator.getTask(evt.taskId);
          if (!task) {
            logWarn('[WorkflowBridge] task_assigned for unknown task:', evt.taskId);
            return;
          }
          const visualNodeId = (task.definition.input.cowork_visual_node_id as
            | string
            | undefined) ?? null;

          // V1 = single concurrent workflow, so the active run holds the
          // mapping. If no run is active we fall back to empty strings —
          // shouldn't happen but defensive.
          const workflowInstanceId = this.currentRun?.instanceId ?? '';
          const workflowId = this.currentRun?.workflowId ?? '';

          if (visualNodeId) {
            this.emitWorkflowEvent({
              type: 'node_started',
              workflowId,
              instanceId: workflowInstanceId,
              nodeId: visualNodeId,
            });
          }

          // Activity must be proven: the bridge is running and the core reports the task
          // as assigned or in progress. The core abandons a task when its workflow ends
          // (e.g. timeout); from then on its tool must not start, and a late answer is
          // still reported — so the core releases the worker — but not published.
          const isTaskActive = () => {
            if (this.stopped) return false;
            const status = orchestrator.getTask(evt.taskId)?.status;
            return status === 'assigned' || status === 'in_progress';
          };
          if (!isTaskActive()) {
            orchestrator.failTask(
              evt.taskId,
              'Workflow task not started: the bridge is stopped or the task is not running'
            );
            return;
          }

          try {
            let output: Record<string, unknown>;
            if (task.definition.type === 'tool_invoke') {
              output = await toolAgent.runToolInvoke(task.definition.input, {
                isActive: isTaskActive,
              });
            } else if (task.definition.type === 'approval_wait') {
              output = await toolAgent.runApprovalWait(
                task.definition.input,
                workflowInstanceId
              );
            } else if (task.definition.type === 'set_variable') {
              output = await toolAgent.runSetVariable(task.definition.input);
            } else {
              throw new Error(`Unsupported task type '${task.definition.type}'`);
            }
            const publish = Boolean(visualNodeId) && isTaskActive();
            orchestrator.completeTask(evt.taskId, output);
            if (publish && visualNodeId) {
              this.emitWorkflowEvent({
                type: 'node_completed',
                workflowId,
                instanceId: workflowInstanceId,
                nodeId: visualNodeId,
                output,
              });
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const publish = Boolean(visualNodeId) && isTaskActive();
            orchestrator.failTask(evt.taskId, message);
            if (publish && visualNodeId) {
              this.emitWorkflowEvent({
                type: 'node_failed',
                workflowId,
                instanceId: workflowInstanceId,
                nodeId: visualNodeId,
                error: message,
              });
            }
          }
        });

        orchestrator.on('workflow_started', (...args: unknown[]) => {
          const evt = args[0] as { instanceId: string };
          const wfId = this.workflowIdForInstance(evt.instanceId) ?? '';
          this.emitWorkflowEvent({
            type: 'started',
            workflowId: wfId,
            instanceId: evt.instanceId,
          });
        });

        orchestrator.on('loop_iteration_started', (...args: unknown[]) => {
          const evt = args[0] as { instanceId: string; stepId: string; iteration: number };
          const wfId = this.workflowIdForInstance(evt.instanceId) ?? '';
          const bodyNodes = this.loopBodyNodes.get(evt.stepId) ?? [];
          for (const nodeId of bodyNodes) {
            this.emitWorkflowEvent({
              type: 'node_reset' as never,
              workflowId: wfId,
              instanceId: evt.instanceId,
              nodeId,
            });
          }
        });

        // The core Orchestrator only triggers `processQueue()` from
        // start(), completeTask(), and failTask(). Without this hook the
        // very first task of a workflow would sit in the queue forever
        // (waitForTask polls but never sees it assigned). The microtask
        // defer ensures we run AFTER `queueTask()` has pushed into the
        // queue — `task_created` fires synchronously *before* `queueTask`
        // in the executeTaskStep code path.
        orchestrator.on('task_created', () => {
          queueMicrotask(() => orchestrator.processQueue());
        });

        // Shut down while the core was loading: this orchestrator never dispatches.
        if (this.stopped) return;
        orchestrator.start();
        this.orchestrator = orchestrator;
        this.toolAgent = toolAgent;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logError('[WorkflowBridge] orchestrator boot failed:', message);
        this.orchestratorBootError = message;
      } finally {
        this.orchestratorBootPromise = null;
      }
    })();

    return this.orchestratorBootPromise;
  }

  /**
   * Walks the compiled core definition to populate per-task input fields
   * (`cowork_workflow_instance_id` is added at run-time via mutation, so we
   * keep `cowork_visual_node_id` only here — the instance id is set by the
   * orchestrator before the task is queued, and we read it from the task
   * input in the assignment handler).
   *
   * We also build a small map task.id → visual node.id used to emit
   * lifecycle events, even though we currently read the node id directly
   * from `task.definition.input.cowork_visual_node_id`.
   */
  private indexTasksByVisualNode(coreDef: { steps: unknown[] }): void {
    this.taskToVisualNode.clear();
    this.loopBodyNodes.clear();
    const walk = (steps: unknown[], parentLoopStepId?: string) => {
      for (const stepUnknown of steps) {
        const step = stepUnknown as {
          id: string;
          type: string;
          tasks?: Array<{ id: string; input: Record<string, unknown> }>;
          branches?: unknown[][];
          trueBranch?: unknown[];
          falseBranch?: unknown[];
          loopBody?: unknown[];
          batchBody?: unknown[];
        };

        if (parentLoopStepId) {
          if (step.tasks) {
            for (const t of step.tasks) {
              const nodeId = t.input.cowork_visual_node_id;
              if (typeof nodeId === 'string') {
                const list = this.loopBodyNodes.get(parentLoopStepId) || [];
                if (!list.includes(nodeId)) {
                  list.push(nodeId);
                }
                this.loopBodyNodes.set(parentLoopStepId, list);
              }
            }
          }
        }

        if (step.tasks) {
          for (const t of step.tasks) {
            const nodeId = t.input.cowork_visual_node_id;
            if (typeof nodeId === 'string') {
              this.taskToVisualNode.set(t.id, nodeId);
            }
          }
        }

        if (step.type === 'loop' && step.loopBody) {
          walk(step.loopBody, step.id);
        } else if (step.type === 'batch' && step.batchBody) {
          walk(step.batchBody, step.id);
        } else {
          if (step.branches) {
            for (const branch of step.branches) walk(branch, parentLoopStepId);
          }
          if (step.trueBranch) walk(step.trueBranch, parentLoopStepId);
          if (step.falseBranch) walk(step.falseBranch, parentLoopStepId);
        }
      }
    };
    walk(coreDef.steps);
  }

  /**
   * The orchestrator's instance id is opaque (`wf_<ts>_<rnd>`); we don't
   * keep a workflow.id ↔ instance.id map (one workflow can have many
   * instances). For now we just return null — the renderer reads the
   * `workflowId` field, which we set from the most recent run via the
   * compiled definition.id (which equals the persisted workflow id).
   */
  private workflowIdForInstance(instanceId: string): string | null {
    return this.instanceToWorkflowId.get(instanceId) ?? null;
  }

  private emitWorkflowEvent(payload: WorkflowEventPayload): void {
    // A task can outlive its run (the core times it out while the tool is still
    // busy). Its late node events are not published at all (see `task_assigned`);
    // this guard keeps anything not tagged with the active run's instance out of
    // that run's persisted history.
    if (payload.instanceId === this.currentRun?.instanceId) {
      this.activeRunEvents?.push(payload);
    }
    if (!this.sendToRenderer) return;
    this.sendToRenderer({ type: 'workflow.event', payload });
  }

  private persist(workflows: WorkflowDefinition[]): void {
    const tempPath = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(workflows, null, 2), 'utf-8');
      fs.renameSync(tempPath, this.filePath);
      this.cache = [...workflows];
    } catch (err) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Preserve the original persistence error.
      }
      logWarn('[WorkflowBridge] persist failed:', err);
      throw err;
    }
  }
}
