import { safeGitCommand, withGitSafety } from '../../utils/git-safety.js';
import { exec, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  assessAgenticCodingExecutionGate,
  validateAgenticCodingApprovalDecision,
  validateAgenticCodingEditProposal,
  validateAgenticCodingTaskContract,
  validateAgenticCodingWorkflowBuilderProposal,
  type AgenticCodingApprovalDecision,
  type AgenticCodingEditProposal,
  type AgenticCodingExecutionGate,
  type AgenticCodingTaskContract,
  type AgenticCodingWorkflowBuilderProposal,
} from './agentic-coding-contract.js';
import {
  applyNewProposal,
  editedRepositories,
  hasPendingProposal,
  preservedEditReport,
  ProposalRollbackError,
  restoreAppliedProposal,
  resumeProposal,
  runVerificationAndSelfCorrectionLoop,
  type RollbackBaseline,
} from './verification-loop.js';
import {
  countWrittenEdits,
  findUnappliedEdits,
  fingerprintProposal,
  readEditTargets,
  ScopedEditsError,
  type EditFingerprints,
} from './edit-fingerprints.js';
import { buildHermesAgentProfile } from '../hermes-agent-profile.js';
import { HERMES_HOOK_STAGE_DEFINITIONS } from '../../hooks/hermes-lifecycle-hooks.js';
import { shouldDecompose, decomposeTask } from './task-decomposer.js';
import { saveCheckpoint, loadCheckpoint, type AgenticCodingCheckpoint } from './checkpoint-manager.js';
import {
  normalizeGitPath,
  isPathAllowedByContract,
  isSameDirectory,
  resolveRepoPath,
} from './agentic-coding-paths.js';
import { renderCodexAutonomyDirective } from './codex-autonomy-directive.js';
import {
  buildRecursiveImprovementDecision,
  DEFAULT_MAX_RECURSIVE_IMPROVEMENT_DEPTH,
  type AgenticCodingRecursiveImprovementDecision,
} from './recursive-improvement.js';
// Re-export the extracted path helpers for backward compatibility — they used
// to be defined in this module and are imported from here elsewhere.
export { normalizeGitPath, isPathAllowedByContract, resolveRepoPath };
import { CodeExplorerTool, type CodeExplorerContext, type WorldModelInvariants } from '../../tools/code-explorer-tool.js';
import { evaluateScope } from '../scope-awareness.js';
import type { FleetDispatchProfile } from '../../fleet/dispatch-profile.js';
import { getActiveRunStore, RunStore } from '../../observability/run-store.js';

import { ConfirmationService } from '../../utils/confirmation-service.js';
import { auditLogger } from '../../security/audit-logger.js';

// Edit application/preview, verification execution, and the fs.writeFile secret
// -redaction patch were extracted to agentic-coding-edits.ts to break the
// runner ↔ verification-loop cycle. Re-exported here for backward compatibility.
import {
  persistRunArtifact,
  applyDeclaredEdits,
  previewDeclaredEdits,
  runVerificationCommands,
} from './agentic-coding-edits.js';
export { persistRunArtifact, applyDeclaredEdits, previewDeclaredEdits, runVerificationCommands };

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const TRANSIENT_CODEBUDDY_PATH_PREFIXES = [
  '.codebuddy/agent-memory/',
  '.codebuddy/cache/',
  '.codebuddy/lessons-vault/',
  '.codebuddy/replays/',
  '.codebuddy/sync/',
  '.codebuddy/tool-results/',
] as const;
const TRANSIENT_CODEBUDDY_PATHS = new Set([
  '.codebuddy/CODEBUDDY_MEMORY.md',
  '.codebuddy/code-graph.json',
  '.codebuddy/code-graph-snapshot.json',
  '.codebuddy/repoProfile.json',
]);

async function getOriginalBranch(repoPath: string): Promise<string> {
  // The full name: a short one is ambiguous when a tag has the same name.
  const { stdout } = await execAsync(safeGitCommand('git rev-parse HEAD --symbolic-full-name HEAD'), { cwd: repoPath });
  const [commit = '', branch = ''] = stdout.trim().split(/\r?\n/);
  // Detached: the name HEAD would follow the sandbox branch, the commit does not move.
  return branch.startsWith('refs/heads/') ? branch.slice('refs/heads/'.length) : commit;
}

/** Goes back to the original branch, or fails: a folder or a tag may have the same name. */
async function returnToOriginalBranch(repoPath: string, originalBranch: string): Promise<void> {
  await execFileAsync('git', withGitSafety(['checkout', '-f', '--no-guess', originalBranch, '--'], repoPath), { cwd: repoPath });
  if (await getOriginalBranch(repoPath) !== originalBranch) throw new Error(`the original branch ${originalBranch} no longer exists`);
}

/** A sandbox left by an earlier run may hold the only copy of its result: take another name. */
async function pickSandboxBranch(repoPath: string, runId: string): Promise<string> {
  const { stdout } = await execFileAsync('git', withGitSafety(['for-each-ref', '--format=%(refname)', 'refs/heads'], repoPath), { cwd: repoPath });
  const taken = new Set(stdout.split(/\r?\n/));
  const name = `tmp-self-improve-${runId}`;
  let free = name;
  for (let i = 2; taken.has(`refs/heads/${free}`); i++) free = `${name}-${i}`;
  return free;
}

async function getGitDiff(repoPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', withGitSafety(['diff', 'HEAD'], repoPath), { cwd: repoPath });
    return stdout;
  } catch {
    return '';
  }
}

async function stashWorkingTree(repoPath: string, runId: string): Promise<string | undefined> {
  // Git's "nothing to save" diagnostic is localized. An unchanged stash
  // must never become this run's work to apply and drop.
  const latest = async () => (await execFileAsync(
    'git', withGitSafety(['stash', 'list', '-1', '--format=%H%x09%s'], repoPath), { cwd: repoPath },
  )).stdout.trim();
  const before = await latest();
  const name = `codebuddy-self-improve-${runId}`;
  await execFileAsync('git', withGitSafety(['stash', 'push', '--include-untracked', '--message', name], repoPath), { cwd: repoPath });
  const after = await latest();
  if (!after || after === before) return undefined;
  const [oid, subject] = after.split('\t');
  if (!subject?.endsWith(': ' + name)) throw new Error('Stash changed during setup. Inspect git stash list.');
  return oid;
}

async function restoreStashedWorkingTree(repoPath: string, stashOid: string): Promise<void> {
  await execFileAsync('git', withGitSafety(['stash', 'apply', '--index', stashOid], repoPath), { cwd: repoPath });
  const { stdout } = await execFileAsync('git', withGitSafety(['stash', 'list', '--format=%H'], repoPath), { cwd: repoPath });
  const stashIndex = stdout.split('\n').findIndex((oid) => oid.trim() === stashOid);
  if (stashIndex >= 0) {
    await execFileAsync('git', withGitSafety(['stash', 'drop', `stash@{${stashIndex}}`], repoPath), { cwd: repoPath });
  }
}

export type AgenticCodingRunStatus =
  | 'validation_failed'
  | 'blocked'
  | 'ready'
  | 'previewed'
  | 'edited'
  | 'verified'
  | 'verification_failed';

export interface AgenticCodingRunOptions {
  [editedRepositories]?: Set<string>;
  applyEdits?: boolean;
  approvalDecisionFile?: string;
  editProposalFile?: string;
  generatedAt?: string;
  previewEdits?: boolean;
  requireApproval?: boolean;
  requirePreview?: boolean;
  runVerification?: boolean;
  taskFile?: string;
  verificationTimeoutMs?: number;
  workflowBuilderProposalFile?: string;
  runId?: string;
  resume?: string;
  resumeStoryId?: string;
  skipDecomposition?: boolean;
  contract?: AgenticCodingTaskContract;
  maxCostUsd?: number;
  maxIterations?: number;
  recordObservability?: boolean;
  recursiveDepth?: number;
  recursiveMaxDepth?: number;
  recursiveParentRunId?: string;
  /** Checks written by the operator, word for word. Default: those of the task contract. */
  operatorVerification?: string[];
}

export interface AgenticCodingRulesFile {
  path: string;
  present: boolean;
}

export interface AgenticCodingDirtyFile {
  path: string;
  status: string;
  allowed: boolean;
}

export interface AgenticCodingVerificationResult {
  command: string;
  exitCode: number;
  status: 'passed' | 'failed' | 'blocked';
  stdout: string;
  stderr: string;
  reason?: string;
}

export interface AgenticCodingEditResult {
  path: string;
  status: 'applied' | 'blocked' | 'failed';
  occurrences: number;
  reason?: string;
}

export interface AgenticCodingEditPreview {
  after: string;
  before: string;
  occurrences: number;
  path: string;
  reason?: string;
  status: 'previewed' | 'blocked' | 'failed';
}

export type AgenticCodingApprovalState =
  | 'not_required'
  | 'draft'
  | 'needs_approval'
  | 'approved'
  | 'rejected';

export interface AgenticCodingApprovalReport {
  reason: string;
  requiredBeforeApply: boolean;
  state: AgenticCodingApprovalState;
}

export interface AgenticCodingApprovalDecisionReport {
  decidedAt?: string;
  decision: AgenticCodingApprovalDecision['decision'];
  file: string;
  reason: string;
  reviewer: string;
}

export interface AgenticCodingApprovalSnapshot {
  decision?: {
    decidedAt?: string;
    decision: AgenticCodingApprovalDecisionReport['decision'];
    file: string;
    reason: string;
    reviewer: string;
  };
  editSummary: {
    applied: number;
    blocked: number;
    declared: number;
    files: string[];
    previewed: number;
    proposal?: {
      file: string;
      producer?: string;
      risks: string[];
      summary: string;
      verificationNotes: string[];
    };
  };
  gateNodeIds: string[];
  generatedAt: string;
  kind: 'agentic-coding-approval-state';
  nextAction: {
    message: string;
    nodeId?: string;
    type: 'none' | 'preview_required' | 'review_preview' | 'inspect_rejection';
  };
  reason: string;
  requiredBeforeApply: boolean;
  schemaVersion: 1;
  source: {
    activeNodeId?: string;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
  state: AgenticCodingApprovalState;
}

export interface AgenticCodingEditProposalReport {
  editCount: number;
  file: string;
  producer?: string;
  risks: string[];
  summary: string;
  verificationNotes: string[];
}

export type AgenticCodingEditProposalReviewState = 'missing' | 'accepted' | 'rejected';

export interface AgenticCodingEditProposalReviewSnapshot {
  editSummary: {
    declared: number;
    files: string[];
    proposal?: AgenticCodingEditProposalReport;
  };
  generatedAt: string;
  kind: 'agentic-coding-edit-proposal-review';
  nextAction: {
    message: string;
    stepId?: string;
    type: 'produce_edit_proposal' | 'fix_edit_proposal' | 'preview_edits';
  };
  reason: string;
  schemaVersion: 1;
  source: {
    proposalFile?: string;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
  state: AgenticCodingEditProposalReviewState;
  validationErrors: string[];
}

export interface AgenticCodingWorkflowBuilderProposalReport {
  approvalGates: string[];
  coworkVisualizationNotes: string[];
  edgeCount: number;
  edges: AgenticCodingWorkflowBuilderProposal['edges'];
  file: string;
  nodeCount: number;
  nodes: AgenticCodingWorkflowBuilderProposal['nodes'];
  risks: string[];
  summary: string;
}

export type AgenticCodingPlanStepStatus = 'completed' | 'ready' | 'blocked' | 'pending' | 'skipped';

export interface AgenticCodingPlanStep {
  id: string;
  title: string;
  status: AgenticCodingPlanStepStatus;
  detail: string;
}

export type AgenticCodingWorkflowNodeType =
  | 'gate'
  | 'analysis'
  | 'approval'
  | 'edit'
  | 'verification'
  | 'handoff';

export interface AgenticCodingWorkflowNode {
  id: string;
  type: AgenticCodingWorkflowNodeType;
  label: string;
  status: AgenticCodingPlanStepStatus;
  detail: string;
}

export interface AgenticCodingWorkflowEdge {
  animated: boolean;
  id: string;
  source: string;
  target: string;
}

export interface AgenticCodingWorkflowNodeError {
  message: string;
  nodeId: string;
}

export interface AgenticCodingWorkflowReport {
  activeNodeId?: string;
  blockedNodeIds: string[];
  completedNodeIds: string[];
  edges: AgenticCodingWorkflowEdge[];
  nodeErrors: AgenticCodingWorkflowNodeError[];
  nodes: AgenticCodingWorkflowNode[];
}

export interface AgenticCodingWorkflowCanvasNode {
  data: {
    agenticType: AgenticCodingWorkflowNodeType;
    description: string;
    errorMessages: string[];
    iconName: string;
    label: string;
    status: AgenticCodingPlanStepStatus;
    type: 'trigger' | 'action' | 'logic';
  };
  id: string;
  position: { x: number; y: number };
  type: 'customNode';
}

export interface AgenticCodingWorkflowCanvasEdge {
  animated: true;
  id: string;
  source: string;
  style: { stroke: string; strokeWidth: number };
  target: string;
}

export interface AgenticCodingWorkflowCanvas {
  activeNodeId?: string;
  blockedNodeIds: string[];
  completedNodeIds: string[];
  edges: AgenticCodingWorkflowCanvasEdge[];
  generatedAt: string;
  kind: 'agentic-coding-workflow-canvas';
  nodeErrors: AgenticCodingWorkflowNodeError[];
  nodes: AgenticCodingWorkflowCanvasNode[];
  schemaVersion: 1;
  source: {
    approvalState: AgenticCodingApprovalState;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export interface AgenticCodingWorkflowBuilderProposalCanvas {
  edges: AgenticCodingWorkflowCanvasEdge[];
  generatedAt: string;
  kind: 'agentic-coding-workflow-builder-proposal-canvas';
  nodes: AgenticCodingWorkflowCanvasNode[];
  schemaVersion: 1;
  source: {
    proposalFile: string;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
  summary: string;
}

export interface AgenticCodingWorkflowProgressSnapshot {
  activeNodeId?: string;
  approvalState: AgenticCodingApprovalState;
  blockedNodeIds: string[];
  completedNodeIds: string[];
  counts: {
    blocked: number;
    completed: number;
    pending: number;
    ready: number;
    skipped: number;
    total: number;
  };
  fleet: AgenticCodingFleetCollaborationPlan;
  generatedAt: string;
  kind: 'agentic-coding-workflow-progress';
  nextAction: {
    message: string;
    nodeId?: string;
    type: 'inspect_blocker' | 'approve_preview' | 'continue' | 'complete';
  };
  nodeErrors: AgenticCodingWorkflowNodeError[];
  nodes: Array<{
    errorMessages: string[];
    id: string;
    label: string;
    status: AgenticCodingPlanStepStatus;
    type: AgenticCodingWorkflowNodeType;
  }>;
  schemaVersion: 1;
  source: {
    fleetMode: AgenticCodingFleetCollaborationMode;
    fleetPolicy: AgenticCodingTaskContract['fleetPolicy'];
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export type AgenticCodingWorkflowEventSeverity = 'info' | 'success' | 'warning' | 'error';

export interface AgenticCodingWorkflowEvent {
  active: boolean;
  id: string;
  message: string;
  nodeId: string;
  nodeType: AgenticCodingWorkflowNodeType;
  sequence: number;
  severity: AgenticCodingWorkflowEventSeverity;
  status: AgenticCodingPlanStepStatus;
}

export interface AgenticCodingWorkflowEventsSnapshot {
  activeNodeId?: string;
  events: AgenticCodingWorkflowEvent[];
  generatedAt: string;
  kind: 'agentic-coding-workflow-events';
  schemaVersion: 1;
  source: {
    approvalState: AgenticCodingApprovalState;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export type AgenticCodingProposalLoopNextActionType =
  | 'inspect_blocker'
  | 'generate_edit_proposal'
  | 'review_edit_proposal'
  | 'fix_edit_proposal'
  | 'preview_edits'
  | 'review_preview'
  | 'apply_approved_edits'
  | 'run_verification'
  | 'handoff';

export interface AgenticCodingProposalLoopCommand {
  args: string[];
  executable: 'buddy';
}

export interface AgenticCodingProposalLoopStep {
  command?: AgenticCodingProposalLoopCommand;
  id: string;
  inputArtifacts: string[];
  label: string;
  outputArtifacts: string[];
  safety: string[];
  status: AgenticCodingPlanStepStatus;
}

export interface AgenticCodingProposalLoopArtifacts {
  applyReportFile: string;
  approvalDecisionFile: string;
  approvalDecisionPromptFile: string;
  approvalFile: string;
  editProposalFile: string;
  editProposalProducerDispatchFile: string;
  editProposalReviewFile: string;
  previewReportFile: string;
  proposalPromptFile: string;
  workflowEventsFile: string;
  workflowProgressFile: string;
}

export interface AgenticCodingProposalLoopArtifactBundlePaths extends AgenticCodingProposalLoopArtifacts {
  artifactBundleFile: string;
  editProposalRequestFile: string;
  proposalLoopNextActionFile: string;
  proposalLoopCanvasFile: string;
  proposalLoopFile: string;
  seedReportFile: string;
}

export interface AgenticCodingProposalLoopMaterializedArtifact {
  path: string;
  role: string;
  safety: string;
}

export type AgenticCodingProposalLoopCoworkPanelView =
  | 'canvas'
  | 'queue'
  | 'review'
  | 'prompt'
  | 'state'
  | 'timeline'
  | 'evidence'
  | 'manifest';

export interface AgenticCodingProposalLoopCoworkImportPanel {
  artifactPath: string;
  id: string;
  role: string;
  title: string;
  view: AgenticCodingProposalLoopCoworkPanelView;
}

export interface AgenticCodingProposalLoopCoworkImport {
  defaultPanelId: string;
  panels: AgenticCodingProposalLoopCoworkImportPanel[];
  primaryArtifactPath: string;
  queueArtifactPath: string;
  requiredArtifactPaths: string[];
  schemaVersion: 1;
  suggestedFocusPanelId: string;
  summary: string;
}

export type AgenticCodingProposalLoopCoworkImportCheckStatus =
  | 'ready'
  | 'missing_required'
  | 'invalid';

export interface AgenticCodingProposalLoopCoworkImportArtifactCheck {
  exists: boolean;
  path: string;
  resolvedPath: string;
}

export interface AgenticCodingProposalLoopCoworkImportPanelCheck
  extends AgenticCodingProposalLoopCoworkImportPanel {
  exists: boolean;
  required: boolean;
  resolvedArtifactPath: string;
}

export interface AgenticCodingProposalLoopCoworkImportCheck {
  defaultPanelId?: string;
  generatedAt: string;
  kind: 'agentic-coding-proposal-loop-cowork-import-check';
  missingRequiredArtifactPaths: string[];
  panels: AgenticCodingProposalLoopCoworkImportPanelCheck[];
  primaryArtifactPath?: string;
  primaryArtifactExists: boolean;
  queueArtifactExists: boolean;
  requiredArtifacts: AgenticCodingProposalLoopCoworkImportArtifactCheck[];
  resolvedPrimaryArtifactPath?: string;
  schemaVersion: 1;
  source: {
    importFile: string;
    summary?: string;
  };
  status: AgenticCodingProposalLoopCoworkImportCheckStatus;
  suggestedFocusPanelId?: string;
  validationErrors: string[];
}

export type AgenticCodingProposalLoopCoworkWorkspaceStatus =
  | 'ready'
  | 'needs_artifacts'
  | 'invalid';

export type AgenticCodingProposalLoopCoworkWorkspaceActionType =
  | 'open_panel'
  | 'resolve_missing'
  | 'fix_import';

export interface AgenticCodingProposalLoopCoworkWorkspace {
  activity?: {
    activeEventId?: string;
    activeNodeId?: string;
    artifactPath: string;
    counts: {
      error: number;
      info: number;
      success: number;
      total: number;
      warning: number;
    };
    events: Array<{
      active: boolean;
      id: string;
      message: string;
      nodeId: string;
      nodeType: AgenticCodingWorkflowNodeType;
      sequence: number;
      severity: AgenticCodingWorkflowEventSeverity;
      status: AgenticCodingPlanStepStatus;
    }>;
    exists: boolean;
    resolvedArtifactPath: string;
    validationErrors: string[];
  };
  approval?: {
    affectedFiles: string[];
    artifactPath: string;
    editSummary?: {
      applied: number;
      blocked: number;
      declared: number;
      previewed: number;
    };
    exists: boolean;
    gateNodeIds: string[];
    nextAction?: AgenticCodingApprovalSnapshot['nextAction'];
    reason?: string;
    requiredBeforeApply?: boolean;
    resolvedArtifactPath: string;
    sourceActiveNodeId?: string;
    state?: AgenticCodingApprovalState;
    validationErrors: string[];
  };
  commands?: {
    artifactPath: string;
    commandCount: number;
    commands: Array<{
      canRunNow: boolean;
      command: AgenticCodingProposalLoopCommand;
      commandText: string;
      id: string;
      inputArtifacts: string[];
      label: string;
      outputArtifacts: string[];
      safety: string[];
      status: AgenticCodingPlanStepStatus;
    }>;
    exists: boolean;
    readyCommandCount: number;
    resolvedArtifactPath: string;
    validationErrors: string[];
  };
  evidence?: {
    approvalState?: AgenticCodingApprovalState;
    artifactPath: string;
    autoExecutable?: boolean;
    blockedReasons: string[];
    editSummary: {
      applied: number;
      blocked: number;
      declared: number;
      previewed: number;
    };
    exists: boolean;
    resolvedArtifactPath: string;
    runGeneratedAt?: string;
    status?: AgenticCodingRunStatus;
    validationErrors: string[];
    verificationSummary: {
      blocked: number;
      failed: number;
      passed: number;
      total: number;
    };
    workflow?: {
      activeNodeId?: string;
      blocked: number;
      completed: number;
      total: number;
    };
  };
  graph?: {
    activeNodeId?: string;
    approvalNodeIds: string[];
    artifactPath: string;
    blockedNodeIds: string[];
    edgeCount: number;
    edges: Array<{
      animated: boolean;
      id: string;
      source: string;
      target: string;
    }>;
    exists: boolean;
    nodeCount: number;
    nodes: Array<{
      active: boolean;
      canvasType: 'trigger' | 'action' | 'logic';
      id: string;
      iconName: string;
      label: string;
      position: { x: number; y: number };
      status: AgenticCodingPlanStepStatus;
      type: AgenticCodingWorkflowNodeType;
    }>;
    resolvedArtifactPath: string;
    statusCounts: AgenticCodingProposalLoopSnapshot['counts'];
    validationErrors: string[];
  };
  graphLegend?: {
    activeNodeId?: string;
    edgeCount: number;
    mode: 'passive';
    nodeCount: number;
    nodeTypes: Array<{
      canvasTypes: Array<'trigger' | 'action' | 'logic'>;
      count: number;
      iconNames: string[];
      id: AgenticCodingWorkflowNodeType;
      label: string;
    }>;
    safetyNote: string;
    statuses: Array<{
      count: number;
      id: AgenticCodingPlanStepStatus;
      label: string;
      tone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
  };
  graphViewport?: {
    activeNodeId?: string;
    activePosition?: { x: number; y: number };
    activeTrailEdgeIds: string[];
    activeTrailNodeIds: string[];
    activeTrailProgress?: {
      activeIndex: number;
      activeOrdinal: number;
      ratio: number;
      totalEdgeCount: number;
      totalNodeCount: number;
      trailEdgeCount: number;
      trailNodeCount: number;
    };
    activeTrailSegments: Array<{
      edgeId: string;
      source: string;
      sourcePosition: { x: number; y: number };
      target: string;
      targetPosition: { x: number; y: number };
    }>;
    upcomingTrailEdgeIds: string[];
    upcomingTrailNodeIds: string[];
    upcomingTrailSegments: Array<{
      edgeId: string;
      source: string;
      sourcePosition: { x: number; y: number };
      target: string;
      targetPosition: { x: number; y: number };
    }>;
    upcomingTrailBounds?: {
      height: number;
      maxX: number;
      maxY: number;
      minX: number;
      minY: number;
      width: number;
    };
    upcomingTrailProgress?: {
      remainingEdgeCount: number;
      remainingNodeCount: number;
      remainingRatio: number;
      totalEdgeCount: number;
      totalNodeCount: number;
    };
    trailProgressSummary?: {
      activeNodeId: string;
      isAtEnd: boolean;
      reachedEdgeCount: number;
      reachedNodeCount: number;
      reachedRatio: number;
      remainingEdgeCount: number;
      remainingNodeCount: number;
      remainingRatio: number;
      totalEdgeCount: number;
      totalNodeCount: number;
    };
    activeTrailBounds?: {
      height: number;
      maxX: number;
      maxY: number;
      minX: number;
      minY: number;
      width: number;
    };
    bounds: {
      height: number;
      maxX: number;
      maxY: number;
      minX: number;
      minY: number;
      width: number;
    };
    center: { x: number; y: number };
    edgeCount: number;
    activeIndex?: number;
    statusBounds: Array<{
      bounds: {
        height: number;
        maxX: number;
        maxY: number;
        minX: number;
        minY: number;
        width: number;
      };
      count: number;
      id: AgenticCodingPlanStepStatus;
      label: string;
      nodeIds: string[];
      tone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    statusTransitions: Array<{
      count: number;
      edgeIds: string[];
      from: AgenticCodingPlanStepStatus;
      fromNodeIds: string[];
      fromTone: 'neutral' | 'success' | 'warning' | 'danger';
      id: string;
      isCrossStatus: boolean;
      label: string;
      to: AgenticCodingPlanStepStatus;
      toNodeIds: string[];
      toTone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    statusTransitionBridges: Array<{
      count: number;
      edgeIds: string[];
      from: AgenticCodingPlanStepStatus;
      fromBounds: {
        height: number;
        maxX: number;
        maxY: number;
        minX: number;
        minY: number;
        width: number;
      };
      fromCenter: { x: number; y: number };
      fromTone: 'neutral' | 'success' | 'warning' | 'danger';
      id: string;
      isCrossStatus: true;
      label: string;
      to: AgenticCodingPlanStepStatus;
      toBounds: {
        height: number;
        maxX: number;
        maxY: number;
        minX: number;
        minY: number;
        width: number;
      };
      toCenter: { x: number; y: number };
      toTone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    statusTransitionBridgeSummary?: {
      allBridgesCrossStatus: boolean;
      bridgeCount: number;
      bridgeEdgeCount: number;
      bridgeIds: string[];
      fromStatusIds: AgenticCodingPlanStepStatus[];
      toStatusIds: AgenticCodingPlanStepStatus[];
      tonePairs: Array<{
        fromTone: 'neutral' | 'success' | 'warning' | 'danger';
        id: string;
        toTone: 'neutral' | 'success' | 'warning' | 'danger';
      }>;
    };
    statusTransitionBridgeViewport?: {
      bounds: {
        height: number;
        maxX: number;
        maxY: number;
        minX: number;
        minY: number;
        width: number;
      };
      bridgeCount: number;
      bridgeEdgeCount: number;
      bridgeIds: string[];
      center: { x: number; y: number };
      padding: number;
    };
    renderLayers: Array<{
      id: 'status-regions' | 'status-bridges' | 'active-trail' | 'upcoming-trail' | 'focus-window' | 'focus-controls';
      itemCount: number;
      label: string;
      mode: 'passive';
      order: number;
      safetyNote: string;
      visible: boolean;
    }>;
    renderLayerSummary?: {
      layerCount: number;
      layerIds: Array<'status-regions' | 'status-bridges' | 'active-trail' | 'upcoming-trail' | 'focus-window' | 'focus-controls'>;
      mode: 'passive';
      safetyNote: string;
      totalItemCount: number;
      visibleLayerCount: number;
      visibleLayerIds: Array<'status-regions' | 'status-bridges' | 'active-trail' | 'upcoming-trail' | 'focus-window' | 'focus-controls'>;
    };
    renderLayerSafety?: {
      allLayersPassive: boolean;
      canExecuteAny: false;
      executableLayerCount: number;
      layerCount: number;
      mode: 'passive';
      safetyNote: string;
    };
    renderLayerGroups: Array<{
      id: 'regions' | 'paths' | 'focus';
      label: string;
      layerCount: number;
      layerIds: Array<'status-regions' | 'status-bridges' | 'active-trail' | 'upcoming-trail' | 'focus-window' | 'focus-controls'>;
      mode: 'passive';
      order: number;
      safetyNote: string;
      totalItemCount: number;
      visibleLayerCount: number;
      visibleLayerIds: Array<'status-regions' | 'status-bridges' | 'active-trail' | 'upcoming-trail' | 'focus-window' | 'focus-controls'>;
    }>;
    renderLayerGroupSummary?: {
      groupCount: number;
      groupIds: Array<'regions' | 'paths' | 'focus'>;
      mode: 'passive';
      safetyNote: string;
      totalItemCount: number;
      visibleGroupCount: number;
      visibleGroupIds: Array<'regions' | 'paths' | 'focus'>;
    };
    renderLayerGroupSafety?: {
      allGroupsPassive: boolean;
      canExecuteAny: false;
      executableGroupCount: number;
      groupCount: number;
      mode: 'passive';
      safetyNote: string;
    };
    renderLayerGroupBadges: Array<{
      accessibilityLabel: string;
      countLabel: string;
      groupId: 'regions' | 'paths' | 'focus';
      id: string;
      itemCount: number;
      label: string;
      layerCount: number;
      mode: 'passive';
      safetyNote: string;
      visible: boolean;
      tone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    renderLayerGroupBadgeSummary?: {
      badgeCount: number;
      badgeIds: string[];
      countLabels: string[];
      mode: 'passive';
      safetyNote: string;
      totalItemCount: number;
      visibleBadgeCount: number;
      visibleBadgeIds: string[];
    };
    renderLayerGroupBadgeAccessibilitySummary?: {
      accessibilityLabels: string[];
      badgeCount: number;
      badgeIds: string[];
      labelCount: number;
      mode: 'passive';
      safetyNote: string;
    };
    renderLayerGroupBadgeAccessibilityAudit?: {
      allLabelsPresent: boolean;
      badgeCount: number;
      duplicateLabelCount: number;
      duplicateLabels: string[];
      labelCount: number;
      missingLabelCount: number;
      mode: 'passive';
      safetyNote: string;
    };
    renderLayerGroupBadgeAccessibilityHealth?: {
      badgeCount: number;
      duplicateLabelCount: number;
      labelCount: number;
      missingLabelCount: number;
      mode: 'passive';
      safetyNote: string;
      status: 'ready' | 'needs_attention';
      summary: string;
      tone: 'success' | 'warning';
    };
    renderLayerGroupBadgeAccessibilityChecklist?: Array<{
      badgeCount: number;
      id: 'labels-present' | 'labels-unique';
      issueCount: number;
      label: string;
      mode: 'passive';
      safetyNote: string;
      status: 'ready' | 'needs_attention';
      summary: string;
      tone: 'success' | 'warning';
    }>;
    renderLayerGroupBadgeAccessibilityChecklistSummary?: {
      badgeCount: number;
      checkCount: number;
      checkIds: Array<'labels-present' | 'labels-unique'>;
      issueCount: number;
      mode: 'passive';
      needsAttentionCheckCount: number;
      readyCheckCount: number;
      safetyNote: string;
      status: 'ready' | 'needs_attention';
      tone: 'success' | 'warning';
    };
    renderLayerGroupBadgeSafety?: {
      allBadgesPassive: boolean;
      badgeCount: number;
      canExecuteAny: false;
      executableBadgeCount: number;
      mode: 'passive';
      safetyNote: string;
    };
    renderLayerGroupBadgeToneSummary?: {
      badgeCount: number;
      mode: 'passive';
      safetyNote: string;
      toneIds: Array<'neutral' | 'success' | 'warning' | 'danger'>;
      tonePairs: Array<{
        badgeId: string;
        tone: 'neutral' | 'success' | 'warning' | 'danger';
      }>;
      uniqueToneCount: number;
      uniqueToneIds: Array<'neutral' | 'success' | 'warning' | 'danger'>;
    };
    renderLayerGroupBadgeToneLegend?: Array<{
      badgeCount: number;
      badgeIds: string[];
      id: string;
      label: string;
      mode: 'passive';
      safetyNote: string;
      tone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    renderLayerGroupBadgeToneLegendSummary?: {
      badgeCount: number;
      labelIds: string[];
      labels: string[];
      legendCount: number;
      mode: 'passive';
      safetyNote: string;
      toneIds: Array<'neutral' | 'success' | 'warning' | 'danger'>;
    };
    statusTransitionSummary?: {
      crossStatusEdgeCount: number;
      crossStatusTransitionCount: number;
      crossStatusTransitionIds: string[];
      sameStatusEdgeCount: number;
      sameStatusTransitionCount: number;
      sameStatusTransitionIds: string[];
      totalEdgeCount: number;
      trackedEdgeCount: number;
      transitionCount: number;
      untrackedEdgeCount: number;
    };
    focusWindowBounds?: {
      height: number;
      maxX: number;
      maxY: number;
      minX: number;
      minY: number;
      width: number;
    };
    focusWindowRange?: {
      containsEnd: boolean;
      containsStart: boolean;
      endIndex: number;
      nodeIds: string[];
      size: number;
      startIndex: number;
      totalNodeCount: number;
    };
    focusWindowSegments: Array<{
      edgeId: string;
      source: string;
      sourcePosition: { x: number; y: number };
      target: string;
      targetPosition: { x: number; y: number };
    }>;
    focusWindowStatuses: Array<{
      count: number;
      id: AgenticCodingPlanStepStatus;
      label: string;
      tone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    focusWindowSummary?: {
      currentIndex: number;
      currentNodeId: string;
      currentStatus: AgenticCodingPlanStepStatus;
      currentTone: 'neutral' | 'success' | 'warning' | 'danger';
      endIndex: number;
      hasNext: boolean;
      hasPrevious: boolean;
      nodeIds: string[];
      segmentCount: number;
      startIndex: number;
      statusIds: AgenticCodingPlanStepStatus[];
      totalNodeCount: number;
      windowNodeCount: number;
    };
    focusWindowControls: Array<{
      actionType: 'focus_previous' | 'focus_current' | 'focus_next';
      canExecute: false;
      disabledReason?: 'no_previous_focus' | 'no_next_focus';
      enabled: boolean;
      executionMode: 'display_only';
      id: 'previous' | 'current' | 'next';
      isActive: boolean;
      keyHint: 'ArrowUp' | 'Enter' | 'ArrowDown';
      label: string;
      safetyNote: string;
      targetIndex?: number;
      targetNodeId?: string;
      targetPosition?: { x: number; y: number };
      targetStatus?: AgenticCodingPlanStepStatus;
      tone: 'neutral' | 'success' | 'warning' | 'danger';
    }>;
    focusWindowControlSummary?: {
      activeControlId?: 'previous' | 'current' | 'next';
      controlCount: number;
      disabledControlIds: Array<'previous' | 'current' | 'next'>;
      enabledControlIds: Array<'previous' | 'current' | 'next'>;
      keyHints: Array<{
        actionType: 'focus_previous' | 'focus_current' | 'focus_next';
        id: 'previous' | 'current' | 'next';
        keyHint: 'ArrowUp' | 'Enter' | 'ArrowDown';
      }>;
    };
    focusWindowControlSafety?: {
      allControlsDisplayOnly: boolean;
      canExecuteAny: false;
      controlCount: number;
      displayOnlyControlCount: number;
      executableControlCount: number;
      executionMode: 'display_only';
      safetyNote: string;
    };
    focusWindow?: {
      current: {
        id: string;
        index: number;
        position: { x: number; y: number };
      };
      hasNext: boolean;
      hasPrevious: boolean;
      next?: {
        id: string;
        index: number;
        position: { x: number; y: number };
      };
      previous?: {
        id: string;
        index: number;
        position: { x: number; y: number };
      };
    };
    focusNodeIds: string[];
    mode: 'passive';
    nodeCount: number;
    padding: number;
    safetyNote: string;
  };
  guardrails: {
    approvalState?: AgenticCodingApprovalState;
    canRunCommand?: boolean;
    commandCount: number;
    disallowedActions: string[];
    missingRequiredCount: number;
    needsApprovalDecision: boolean;
    needsHumanReview: boolean;
    producerMode?: 'data_only_edit_proposal';
    readOnlyTools: string[];
    readyCommandCount: number;
    requiredBeforeApply?: boolean;
    safetyNotes: string[];
    validationErrors: string[];
  };
  harness: {
    activeState: {
      activePanelId?: string;
      activeStepId?: string;
      approvalState?: AgenticCodingApprovalState;
      canRunCommand?: boolean;
      missingRequiredCount: number;
      readyCommandCount: number;
      recommendedPanelId?: string;
      supervisionState: 'human_review_required' | 'ready_for_command' | 'blocked' | 'idle';
      workspaceStatus: AgenticCodingProposalLoopCoworkWorkspaceStatus;
    };
    canExecute: false;
    contractTerms: Array<{
      authority: string;
      definedBy: string;
      id:
        | 'run'
        | 'evidence'
        | 'sensitive-action'
        | 'workflow'
        | 'human-approval'
        | 'memory-or-lesson'
        | 'agent-boundary';
      label: string;
      safetyNote: string;
    }>;
    executionMode: 'display_only';
    hermes: {
      agentId: 'hermes';
      dispatchProfile: string;
      lifecycleStages: Array<{
        blocksOperation: boolean;
        coreTouchpoint: string;
        label: string;
        purpose: string;
        stage: string;
        userHookEvent: string;
      }>;
      nativeSurfaces: Array<{
        codeBuddySurface: string;
        id: string;
        label: string;
        purpose: string;
      }>;
      operatingRules: string[];
      toolsetId: string;
    };
    kind: 'agentic-coding-harness-contract';
    label: 'Harness / security and orchestration contract';
    mode: 'passive';
    objective: string;
    safetyNotes: string[];
    schemaVersion: 1;
  };
  manifest?: {
    artifactPath: string;
    coworkImport?: {
      defaultPanelId?: string;
      panelCount: number;
      queueArtifactPath?: string;
      requiredArtifactCount: number;
      suggestedFocusPanelId?: string;
    };
    exists: boolean;
    materialized: Array<{
      path: string;
      role: string;
      safety: string;
    }>;
    materializedCount: number;
    resolvedArtifactPath: string;
    roles: string[];
    source?: {
      activeStepId?: string;
      approvalState?: AgenticCodingApprovalState;
      status?: AgenticCodingRunStatus;
    };
    validationErrors: string[];
  };
  producer?: {
    request?: {
      artifactPath: string;
      editProposalFile?: string;
      exists: boolean;
      instructionCount: number;
      instructions: string[];
      proposalPromptFile?: string;
      resolvedArtifactPath: string;
      safety: string[];
      safetyCount: number;
      schemaKeys: string[];
      sourceActiveStepId?: string;
      status?: AgenticCodingRunStatus;
      taskFile?: string;
      validationErrors: string[];
    };
    dispatch?: {
      allowedTools: string[];
      artifactPath: string;
      disallowedActions: string[];
      editProposalFile?: string;
      exists: boolean;
      maxToolRounds?: number;
      mode?: 'data_only_edit_proposal';
      resolvedArtifactPath: string;
      reviewCommand?: AgenticCodingProposalLoopCommand;
      sourceActiveStepId?: string;
      validationErrors: string[];
    };
    review?: {
      affectedFiles: string[];
      artifactPath: string;
      editSummary?: {
        declared: number;
        producer?: string;
        proposed?: number;
        summary?: string;
      };
      exists: boolean;
      nextAction?: AgenticCodingEditProposalReviewSnapshot['nextAction'];
      reason?: string;
      resolvedArtifactPath: string;
      sourceProposalFile?: string;
      state?: AgenticCodingEditProposalReviewState;
      validationErrors: string[];
    };
    validationErrors: string[];
  };
  actionRail: {
    actions: Array<{
      badgeIds: string[];
      disabledReason?: string;
      enabled: boolean;
      id: 'open-active-panel' | 'fill-approval-decision' | 'inspect-guardrails' | 'copy-next-command';
      label: string;
      panelId?: string;
      safetyNote: string;
      type: 'open_panel' | 'fill_form' | 'copy_command';
    }>;
    mode: 'passive';
    primaryActionId?: string;
  };
  artifactShelf: {
    availableArtifactCount: number;
    groups: Array<{
      availableArtifactCount: number;
      id: 'workflow-map' | 'operator-review' | 'producer-handoff' | 'evidence-strip';
      label: string;
      panelIds: string[];
      primaryArtifactPath?: string;
      primaryPanelId?: string;
      requiredArtifactCount: number;
      totalArtifactCount: number;
      unavailableArtifactCount: number;
    }>;
    missingRequiredCount: number;
    mode: 'passive';
    requiredArtifactCount: number;
    totalArtifactCount: number;
  };
  availablePanelIds: string[];
  badges: Array<{
    detail?: string;
    id: string;
    label: string;
    tone: 'neutral' | 'success' | 'warning' | 'danger';
    value: string;
  }>;
  defaultPanelId?: string;
  decisionForm: {
    affectedFiles: string[];
    allowedDecisions: Array<'approved' | 'rejected'>;
    artifactKind: 'agentic-coding-approval-decision';
    defaultDecision: 'rejected';
    panelId: 'approval';
    reason: string;
    required: boolean;
    requiredFields: Array<'kind' | 'reviewer' | 'decision' | 'reason'>;
    safetyNotes: string[];
  };
  focus: {
    activeBadgeIds: string[];
    activePanelId?: string;
    activeRegionId?: 'workflow-map' | 'operator-review' | 'producer-handoff' | 'evidence-strip';
    reason: string;
    recommendedPanelId?: string;
    supervisionState: 'human_review_required' | 'ready_for_command' | 'blocked' | 'idle';
  };
  generatedAt: string;
  kind: 'agentic-coding-proposal-loop-cowork-workspace';
  missingRequiredArtifactPaths: string[];
  navigation: {
    activePanelId?: string;
    availableCount: number;
    defaultPanelId?: string;
    groups: Array<{
      availablePanelIds: string[];
      id: 'workflow' | 'review' | 'producer' | 'evidence';
      label: string;
      panelIds: string[];
      unavailablePanelIds: string[];
    }>;
    missingRequiredCount: number;
    panelCount: number;
    recommendedPanelId?: string;
    requiredCount: number;
    tabs: Array<{
      active: boolean;
      available: boolean;
      disabledReason?: string;
      id: string;
      recommended: boolean;
      required: boolean;
      title: string;
      view: AgenticCodingProposalLoopCoworkPanelView;
    }>;
  };
  layout: {
    badgeStrip: {
      badgeIds: string[];
      placement: 'top';
    };
    density: 'compact';
    regions: Array<{
      active: boolean;
      availablePanelIds: string[];
      id: 'workflow-map' | 'operator-review' | 'producer-handoff' | 'evidence-strip';
      label: string;
      panelIds: string[];
      primaryPanelId?: string;
      required: boolean;
      unavailablePanelIds: string[];
    }>;
  };
  openPanelId?: string;
  operatorBrief: {
    body: string;
    evidence: string[];
    headline: string;
    nextActionId?: AgenticCodingProposalLoopCoworkWorkspace['actionRail']['actions'][number]['id'];
    panelId?: string;
    severity: 'info' | 'success' | 'warning' | 'danger';
    state: AgenticCodingProposalLoopCoworkWorkspace['supervision']['state'];
  };
  operatorHandoff: {
    actionId?: AgenticCodingProposalLoopCoworkWorkspace['actionRail']['actions'][number]['id'];
    artifactPath?: string;
    evidence: string[];
    mode: 'passive';
    panelId?: string;
    regionId?: 'workflow-map' | 'operator-review' | 'producer-handoff' | 'evidence-strip';
    required: boolean;
    safetyNotes: string[];
    state: AgenticCodingProposalLoopCoworkWorkspace['supervision']['state'];
    summary: string;
    title: string;
  };
  panels: Array<{
    artifactPath: string;
    available: boolean;
    id: string;
    required: boolean;
    resolvedArtifactPath: string;
    role: string;
    title: string;
    view: AgenticCodingProposalLoopCoworkPanelView;
  }>;
  panelStates: Array<{
    active: boolean;
    attentionBadgeIds: string[];
    attentionTone: 'neutral' | 'warning' | 'danger';
    available: boolean;
    disabledReason?: string;
    id: string;
    recommended: boolean;
    regionId?: 'workflow-map' | 'operator-review' | 'producer-handoff' | 'evidence-strip';
    required: boolean;
    title: string;
    view: AgenticCodingProposalLoopCoworkPanelView;
  }>;
  queue?: {
    activeStepId?: string;
    artifactPath: string;
    canRunCommand?: boolean;
    exists: boolean;
    nextActionType?: AgenticCodingProposalLoopNextActionType;
    resolvedArtifactPath: string;
    runState?: AgenticCodingProposalLoopRunState;
    uiPrimaryAction?: AgenticCodingProposalLoopNextActionUi['primaryAction'];
    validationErrors: string[];
  };
  reviewChecklist: {
    affectedFiles: string[];
    items: Array<{
      id: string;
      label: string;
      panelId?: string;
      status: 'pending' | 'completed' | 'blocked';
    }>;
    nextItemId?: string;
    required: boolean;
    status: 'pending' | 'completed' | 'blocked';
  };
  reviewRoute: {
    mode: 'passive';
    nextStepId?: string;
    required: boolean;
    steps: Array<{
      actionId?: AgenticCodingProposalLoopCoworkWorkspace['actionRail']['actions'][number]['id'];
      active: boolean;
      artifactPath?: string;
      id: string;
      label: string;
      panelId?: string;
      regionId?: 'workflow-map' | 'operator-review' | 'producer-handoff' | 'evidence-strip';
      safetyNote: string;
      status: 'pending' | 'completed' | 'blocked';
    }>;
  };
  schemaVersion: 1;
  source: {
    checkStatus: AgenticCodingProposalLoopCoworkImportCheckStatus;
    importFile: string;
    summary?: string;
  };
  status: AgenticCodingProposalLoopCoworkWorkspaceStatus;
  supervision: {
    actionType?: string;
    approvalState?: AgenticCodingApprovalState;
    panelId?: string;
    producerReviewState?: AgenticCodingEditProposalReviewState;
    reason: string;
    required: boolean;
    state: 'human_review_required' | 'ready_for_command' | 'blocked' | 'idle';
    stepId?: string;
  };
  stepper?: {
    activeStepId?: string;
    artifactPath: string;
    blockedStepIds: string[];
    completedStepIds: string[];
    counts: AgenticCodingProposalLoopSnapshot['counts'];
    exists: boolean;
    resolvedArtifactPath: string;
    steps: Array<{
      active: boolean;
      id: string;
      label: string;
      status: AgenticCodingPlanStepStatus;
    }>;
    validationErrors: string[];
  };
  suggestedFocusPanelId?: string;
  ui: {
    primaryAction: {
      disabledReason?: string;
      enabled: boolean;
      label: string;
      panelId?: string;
      type: AgenticCodingProposalLoopCoworkWorkspaceActionType;
    };
    statusText: string;
  };
  unavailablePanelIds: string[];
}

type AgenticCodingProposalLoopCoworkWorkspaceQueue = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['queue']
>;

type AgenticCodingProposalLoopCoworkWorkspaceStepper = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['stepper']
>;

type AgenticCodingProposalLoopCoworkWorkspaceActivity = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['activity']
>;

type AgenticCodingProposalLoopCoworkWorkspaceApproval = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['approval']
>;

type AgenticCodingProposalLoopCoworkWorkspaceCommands = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['commands']
>;

type AgenticCodingProposalLoopCoworkWorkspaceEvidence = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['evidence']
>;

type AgenticCodingProposalLoopCoworkWorkspaceGraph = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['graph']
>;

type AgenticCodingProposalLoopCoworkWorkspaceManifest = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['manifest']
>;

type AgenticCodingProposalLoopCoworkWorkspaceProducer = NonNullable<
  AgenticCodingProposalLoopCoworkWorkspace['producer']
>;

export interface AgenticCodingProposalLoopEvent {
  active: boolean;
  id: string;
  message: string;
  sequence: number;
  severity: AgenticCodingWorkflowEventSeverity;
  status: AgenticCodingPlanStepStatus;
  stepId: string;
}

export interface AgenticCodingProposalLoopSnapshot {
  activeStepId?: string;
  artifacts: AgenticCodingProposalLoopArtifacts;
  blockedStepIds: string[];
  completedStepIds: string[];
  counts: {
    blocked: number;
    completed: number;
    pending: number;
    ready: number;
    skipped: number;
    total: number;
  };
  edges: AgenticCodingWorkflowEdge[];
  events: AgenticCodingProposalLoopEvent[];
  generatedAt: string;
  kind: 'agentic-coding-proposal-loop';
  nextAction: {
    message: string;
    stepId?: string;
    type: AgenticCodingProposalLoopNextActionType;
  };
  nodes: AgenticCodingWorkflowNode[];
  prompts: {
    approvalDecision: string;
    editProposal: string;
  };
  schemaVersion: 1;
  source: {
    activeNodeId?: string;
    approvalState: AgenticCodingApprovalState;
    fleetMode: AgenticCodingFleetCollaborationMode;
    fleetPolicy: AgenticCodingTaskContract['fleetPolicy'];
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
  steps: AgenticCodingProposalLoopStep[];
}

export interface AgenticCodingProposalLoopCanvas {
  activeNodeId?: string;
  blockedNodeIds: string[];
  completedNodeIds: string[];
  edges: AgenticCodingWorkflowCanvasEdge[];
  generatedAt: string;
  kind: 'agentic-coding-proposal-loop-canvas';
  nodes: AgenticCodingWorkflowCanvasNode[];
  schemaVersion: 1;
  source: {
    activeStepId?: string;
    approvalState: AgenticCodingApprovalState;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export type AgenticCodingProposalLoopRunState =
  | 'ready_command'
  | 'human_input_required'
  | 'blocked'
  | 'pending';

export type AgenticCodingProposalLoopUiActionType =
  | 'run_command'
  | 'human_review'
  | 'inspect_blocker'
  | 'wait';

export interface AgenticCodingProposalLoopNextActionUi {
  artifactHints: {
    inputArtifacts: string[];
    outputArtifacts: string[];
  };
  primaryAction: {
    commandText?: string;
    disabledReason?: string;
    enabled: boolean;
    label: string;
    type: AgenticCodingProposalLoopUiActionType;
  };
  statusText: string;
}

export interface AgenticCodingProposalLoopNextActionSnapshot {
  activeStep?: {
    command?: AgenticCodingProposalLoopCommand;
    id: string;
    inputArtifacts: string[];
    label: string;
    outputArtifacts: string[];
    safety: string[];
    status: AgenticCodingPlanStepStatus;
  };
  artifacts: AgenticCodingProposalLoopArtifacts;
  canRunCommand: boolean;
  counts: AgenticCodingProposalLoopSnapshot['counts'];
  generatedAt: string;
  kind: 'agentic-coding-proposal-loop-next-action';
  nextAction: AgenticCodingProposalLoopSnapshot['nextAction'];
  runState: AgenticCodingProposalLoopRunState;
  schemaVersion: 1;
  source: {
    activeStepId?: string;
    approvalState: AgenticCodingApprovalState;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
  ui: AgenticCodingProposalLoopNextActionUi;
}

export interface AgenticCodingEditProposalRequest {
  generatedAt: string;
  input: {
    proposalPromptFile: string;
    taskFile: string;
  };
  instructions: string[];
  kind: 'agentic-coding-edit-proposal-request';
  output: {
    editProposalFile: string;
    schema: Record<string, unknown>;
  };
  safety: string[];
  schemaVersion: 1;
  source: {
    activeStepId?: string;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export type AgenticCodingFleetCollaborationMode =
  | 'disabled'
  | 'read_only_help'
  | 'data_only_delegated_slices';

export interface AgenticCodingFleetCollaborationPlan {
  allowedTools: string[];
  chainRoles: FleetDispatchProfile[];
  invocation?: {
    args: {
      chainRoles: FleetDispatchProfile[];
      privacyTag: 'sensitive' | 'public';
      prompt: string;
      stageTimeoutMs: number;
    };
    tool: 'peer_chain';
  };
  mode: AgenticCodingFleetCollaborationMode;
  policy: AgenticCodingTaskContract['fleetPolicy'];
  safety: string[];
}

export interface AgenticCodingEditProposalProducerMessage {
  content: string;
  role: 'assistant' | 'system' | 'user';
}

export interface AgenticCodingEditProposalProducerDispatch {
  allowedTools: string[];
  currentState: {
    activeStepId?: string;
    approvalState: AgenticCodingApprovalState;
    workflow: AgenticCodingWorkflowReport;
  };
  disallowedActions: string[];
  generatedAt: string;
  input: {
    proposalPromptFile: string;
    repo: string;
    taskFile: string;
  };
  fleet?: AgenticCodingFleetCollaborationPlan;
  kind: 'agentic-coding-edit-proposal-producer-dispatch';
  messages: AgenticCodingEditProposalProducerMessage[];
  output: {
    editProposalFile: string;
    reviewCommand: AgenticCodingProposalLoopCommand;
    schema: Record<string, unknown>;
  };
  runPolicy: {
    cwd: string;
    maxToolRounds: number;
    mode: 'data_only_edit_proposal';
  };
  safety: string[];
  schemaVersion: 1;
  source: {
    activeStepId?: string;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export interface AgenticCodingProposalLoopArtifactBundle {
  artifacts: AgenticCodingProposalLoopArtifactBundlePaths;
  coworkImport: AgenticCodingProposalLoopCoworkImport;
  generatedAt: string;
  kind: 'agentic-coding-proposal-loop-artifact-bundle';
  materialized: AgenticCodingProposalLoopMaterializedArtifact[];
  schemaVersion: 1;
  source: {
    activeStepId?: string;
    approvalState: AgenticCodingApprovalState;
    repo: string;
    status: AgenticCodingRunStatus;
    taskFile: string;
  };
}

export interface AgenticCodingRunReport {
  rollback?: 'restored' | 'failed';
  interruptedBranch?: string;
  approval: AgenticCodingApprovalReport;
  approvalDecision?: AgenticCodingApprovalDecisionReport;
  autoExecutable: boolean;
  blockedReasons: string[];
  contract?: AgenticCodingTaskContract;
  dirtyFiles: AgenticCodingDirtyFile[];
  editProposal?: AgenticCodingEditProposalReport;
  editPreviewRequired: boolean;
  editPreviewRequested: boolean;
  editPreviews: AgenticCodingEditPreview[];
  editRequested: boolean;
  editResults: AgenticCodingEditResult[];
  executionGate?: AgenticCodingExecutionGate;
  fleet: AgenticCodingFleetCollaborationPlan;
  generatedAt: string;
  gitStatus?: string;
  repo: string;
  rulesFiles: AgenticCodingRulesFile[];
  plan: AgenticCodingPlanStep[];
  recursiveDepth?: number;
  recursiveImprovement?: AgenticCodingRecursiveImprovementDecision;
  recursiveMaxDepth?: number;
  recursiveParentRunId?: string;
  observability?: AgenticCodingObservabilityReport;
  status: AgenticCodingRunStatus;
  taskFile: string;
  validationErrors: string[];
  verification: AgenticCodingVerificationResult[];
  verificationRequested: boolean;
  workflow: AgenticCodingWorkflowReport;
  workflowBuilderProposal?: AgenticCodingWorkflowBuilderProposalReport;
  codeexplorerEvidence?: CodeExplorerContext;
  worldModelInvariants?: WorldModelInvariants | null;
}

export interface AgenticCodingObservabilityReport {
  artifacts: {
    progress?: string;
    report?: string;
  };
  eventsPath: string;
  runId: string;
  runsDir: string;
}

export interface AgenticCodingEditProposalPromptOptions {
  includeDirtyFiles?: boolean;
}

export interface AgenticCodingWorkflowBuilderPromptOptions {
  includeCurrentCanvas?: boolean;
}

const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'COLAB.md', 'README.md'];
const COWORK_IMPORT_PANEL_VIEWS: readonly AgenticCodingProposalLoopCoworkPanelView[] = [
  'canvas',
  'queue',
  'review',
  'prompt',
  'state',
  'timeline',
  'evidence',
  'manifest',
];

async function readJsonFile(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw) as unknown;
}

interface AgenticCodingObservabilitySession {
  /** Resolves once the run journal this cell owns is closed on disk. */
  end(report: AgenticCodingRunReport): Promise<AgenticCodingRunReport>;
  fail(error: unknown): Promise<void>;
  runId: string;
  stepEnd(stepId: string, data?: Record<string, unknown>): void;
  stepStart(stepId: string, data?: Record<string, unknown>): void;
}

function buildRunStoreEventsPath(store: RunStore, runId: string): string {
  return path.join(store.getRunsDir(), runId, 'events.jsonl');
}

function normalizeRecursiveInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, value));
}

function withRecursiveImprovement(
  report: AgenticCodingRunReport,
  options: Pick<AgenticCodingRunOptions, 'recursiveDepth' | 'recursiveMaxDepth' | 'recursiveParentRunId'> = {},
): AgenticCodingRunReport {
  if (report.recursiveImprovement) {
    return report;
  }

  const recursiveMaxDepth = normalizeRecursiveInteger(
    options.recursiveMaxDepth ?? report.recursiveMaxDepth,
    DEFAULT_MAX_RECURSIVE_IMPROVEMENT_DEPTH,
    0,
    12,
  );
  const recursiveDepth = normalizeRecursiveInteger(
    options.recursiveDepth ?? report.recursiveDepth,
    0,
    0,
    recursiveMaxDepth,
  );
  const enrichedReport: AgenticCodingRunReport = {
    ...report,
    recursiveDepth,
    recursiveMaxDepth,
    ...(options.recursiveParentRunId ?? report.recursiveParentRunId
      ? { recursiveParentRunId: options.recursiveParentRunId ?? report.recursiveParentRunId }
      : {}),
  };

  return {
    ...enrichedReport,
    recursiveImprovement: buildRecursiveImprovementDecision(enrichedReport, {
      currentDepth: recursiveDepth,
      maxDepth: recursiveMaxDepth,
    }),
  };
}

function startAgenticCodingObservability(
  options: AgenticCodingRunOptions,
  taskFile: string,
  contract?: AgenticCodingTaskContract,
): AgenticCodingObservabilitySession {
  if (options.recordObservability === false) {
    return {
      end: async (report) => withRecursiveImprovement(report, options),
      fail: async () => {},
      runId: '',
      stepEnd: () => {},
      stepStart: () => {},
    };
  }

  const activeStore = getActiveRunStore();
  const activeRunId = activeStore?.getCurrentRunId() ?? null;
  const ownsRun = !activeStore || !activeRunId;
  const configuredHome = process.env.CODEBUDDY_HOME?.trim();
  const runsDir = process.env.CODEBUDDY_RUNS_DIR
    ?? (configuredHome ? path.join(configuredHome, 'runs') : undefined);
  const store = ownsRun ? new RunStore(runsDir) : activeStore!;
  const runId = ownsRun
    ? store.startRun(contract?.task ?? `Agentic coding cell${taskFile ? `: ${taskFile}` : ''}`, {
      channel: 'autonomous-code',
      cwd: contract?.repo,
      sessionId: options.runId,
      // Only the contract may change the repository. A learning file there would also
      // count as a change outside allowedPaths and block every later run.
      projectLearning: false,
      // A hook of the project runs any command: like an edit, it needs this call's permission.
      ...(options.applyEdits === true ? {} : { projectHooks: false }),
      tags: ['autonomous-code', 'agentic-coding'],
    })
    : activeRunId;
  const artifacts: AgenticCodingObservabilityReport['artifacts'] = {};

  store.emit(runId, {
    type: 'decision',
    data: {
      kind: 'agentic_coding_started',
      applyEdits: options.applyEdits === true,
      previewEdits: options.previewEdits === true,
      runVerification: options.runVerification === true,
      taskFile,
    },
  });

  return {
    async end(report: AgenticCodingRunReport): Promise<AgenticCodingRunReport> {
      const reportWithRecursiveImprovement = withRecursiveImprovement(report, options);
      const progress = buildAgenticCodingWorkflowProgressSnapshot(reportWithRecursiveImprovement);
      artifacts.report = store.saveArtifact(
        runId,
        'agentic-coding-report.json',
        `${JSON.stringify(reportWithRecursiveImprovement, null, 2)}\n`,
      );
      artifacts.progress = store.saveArtifact(runId, 'workflow-progress.json', `${JSON.stringify(progress, null, 2)}\n`);
      store.emit(runId, {
        type: 'decision',
        data: {
          kind: 'agentic_coding_finished',
          activeNodeId: reportWithRecursiveImprovement.workflow.activeNodeId,
          autoExecutable: reportWithRecursiveImprovement.autoExecutable,
          blockedReasons: reportWithRecursiveImprovement.blockedReasons,
          recursiveImprovementStatus: reportWithRecursiveImprovement.recursiveImprovement?.status,
          status: reportWithRecursiveImprovement.status,
        },
      });
      if (ownsRun) {
        // Reports can replay earlier successes. Only the writer can attest to an edit now.
        const hookRepo = options.applyEdits === true && contract && options[editedRepositories]?.has(contract.repo)
          && !report.rollback && (report.status === 'edited' || report.status === 'verified')
          && report.editResults.some(result => result.status === 'applied') ? contract.repo : undefined;
        store.endRun(runId, reportWithRecursiveImprovement.status === 'verified'
          || reportWithRecursiveImprovement.status === 'edited'
          || reportWithRecursiveImprovement.status === 'previewed'
          || reportWithRecursiveImprovement.status === 'ready'
          ? 'completed'
          : 'failed', undefined, undefined, hookRepo);
        // The cell owns this store: release its SQLite artifact index and event
        // streams now. A leaked handle keeps `runs/artifact-index.sqlite` locked
        // on Windows (EBUSY on cleanup) and leaks a descriptor everywhere else.
        // Then wait for the journal: endRun() returns before its file is released,
        // and a caller removing the runs directory would hit ENOTEMPTY on Windows.
        store.dispose();
        await store.whenStreamsClosed();
      }

      return {
        ...reportWithRecursiveImprovement,
        observability: {
          artifacts,
          eventsPath: buildRunStoreEventsPath(store, runId),
          runId,
          runsDir: store.getRunsDir(),
        },
      };
    },
    async fail(error: unknown): Promise<void> {
      store.emit(runId, {
        type: 'error',
        data: {
          message: error instanceof Error ? error.message : String(error),
          source: 'runAgenticCodingCell',
        },
      });
      if (ownsRun) {
        store.endRun(runId, 'failed');
        store.dispose();
        await store.whenStreamsClosed();
      }
    },
    runId,
    stepEnd(stepId: string, data: Record<string, unknown> = {}): void {
      store.emit(runId, {
        type: 'step_end',
        data: {
          stepId,
          ...data,
        },
      });
    },
    stepStart(stepId: string, data: Record<string, unknown> = {}): void {
      store.emit(runId, {
        type: 'step_start',
        data: {
          stepId,
          ...data,
        },
      });
    },
  };
}

function mergeEditProposal(
  contract: AgenticCodingTaskContract,
  proposal: AgenticCodingEditProposal,
): AgenticCodingTaskContract {
  return {
    ...contract,
    edits: [
      ...contract.edits,
      ...proposal.edits,
    ],
  };
}

function summarizeEditProposal(
  proposal: AgenticCodingEditProposal,
  proposalFile: string,
): AgenticCodingEditProposalReport {
  return {
    editCount: proposal.edits.length,
    file: proposalFile,
    producer: proposal.producer,
    risks: proposal.risks,
    summary: proposal.summary,
    verificationNotes: proposal.verificationNotes,
  };
}

function summarizeApprovalDecision(
  decision: AgenticCodingApprovalDecision,
  decisionFile: string,
): AgenticCodingApprovalDecisionReport {
  return {
    decidedAt: decision.decidedAt,
    decision: decision.decision,
    file: decisionFile,
    reason: decision.reason,
    reviewer: decision.reviewer,
  };
}

function summarizeWorkflowBuilderProposal(
  proposal: AgenticCodingWorkflowBuilderProposal,
  proposalFile: string,
): AgenticCodingWorkflowBuilderProposalReport {
  return {
    approvalGates: proposal.approvalGates,
    coworkVisualizationNotes: proposal.coworkVisualizationNotes,
    edgeCount: proposal.edges.length,
    edges: proposal.edges,
    file: proposalFile,
    nodeCount: proposal.nodes.length,
    nodes: proposal.nodes,
    risks: proposal.risks,
    summary: proposal.summary,
  };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0);
}

function isCoworkImportPanelView(value: unknown): value is AgenticCodingProposalLoopCoworkPanelView {
  return typeof value === 'string'
    && COWORK_IMPORT_PANEL_VIEWS.includes(value as AgenticCodingProposalLoopCoworkPanelView);
}

function isAgenticCodingPlanStepStatus(value: unknown): value is AgenticCodingPlanStepStatus {
  return value === 'completed'
    || value === 'ready'
    || value === 'blocked'
    || value === 'pending'
    || value === 'skipped';
}

function isAgenticCodingWorkflowNodeType(value: unknown): value is AgenticCodingWorkflowNodeType {
  return value === 'gate'
    || value === 'analysis'
    || value === 'approval'
    || value === 'edit'
    || value === 'verification'
    || value === 'handoff';
}

function isAgenticCodingWorkflowEventSeverity(value: unknown): value is AgenticCodingWorkflowEventSeverity {
  return value === 'info'
    || value === 'success'
    || value === 'warning'
    || value === 'error';
}

function isAgenticCodingApprovalState(value: unknown): value is AgenticCodingApprovalState {
  return value === 'not_required'
    || value === 'draft'
    || value === 'needs_approval'
    || value === 'approved'
    || value === 'rejected';
}

function isAgenticCodingRunStatus(value: unknown): value is AgenticCodingRunStatus {
  return value === 'validation_failed'
    || value === 'blocked'
    || value === 'ready'
    || value === 'previewed'
    || value === 'edited'
    || value === 'verified'
    || value === 'verification_failed';
}

function isAgenticCodingApprovalNextActionType(
  value: unknown,
): value is AgenticCodingApprovalSnapshot['nextAction']['type'] {
  return value === 'none'
    || value === 'preview_required'
    || value === 'review_preview'
    || value === 'inspect_rejection';
}

function isAgenticCodingEditProposalReviewState(value: unknown): value is AgenticCodingEditProposalReviewState {
  return value === 'missing'
    || value === 'accepted'
    || value === 'rejected';
}

function isAgenticCodingEditProposalReviewNextActionType(
  value: unknown,
): value is AgenticCodingEditProposalReviewSnapshot['nextAction']['type'] {
  return value === 'produce_edit_proposal'
    || value === 'fix_edit_proposal'
    || value === 'preview_edits';
}

function isProposalLoopRunState(value: unknown): value is AgenticCodingProposalLoopRunState {
  return value === 'ready_command'
    || value === 'human_input_required'
    || value === 'blocked'
    || value === 'pending';
}

function isProposalLoopNextActionType(value: unknown): value is AgenticCodingProposalLoopNextActionType {
  return value === 'inspect_blocker'
    || value === 'generate_edit_proposal'
    || value === 'review_edit_proposal'
    || value === 'fix_edit_proposal'
    || value === 'preview_edits'
    || value === 'review_preview'
    || value === 'apply_approved_edits'
    || value === 'run_verification'
    || value === 'handoff';
}

function isProposalLoopUiActionType(value: unknown): value is AgenticCodingProposalLoopUiActionType {
  return value === 'run_command'
    || value === 'human_review'
    || value === 'inspect_blocker'
    || value === 'wait';
}

function isProposalLoopCommand(value: unknown): value is AgenticCodingProposalLoopCommand {
  return isRecord(value)
    && value.executable === 'buddy'
    && isStringArray(value.args);
}

function resolveCoworkImportArtifactPath(importFile: string, artifactPath: string): string {
  if (path.isAbsolute(artifactPath)) {
    return path.resolve(artifactPath);
  }

  return path.resolve(path.dirname(importFile), artifactPath);
}

function parseAgenticCodingProposalLoopCoworkImport(input: unknown): {
  coworkImport?: AgenticCodingProposalLoopCoworkImport;
  errors: string[];
} {
  const errors: string[] = [];

  if (!isRecord(input)) {
    return { errors: ['import manifest must be an object'] };
  }

  if (input.schemaVersion !== 1) {
    errors.push('schemaVersion must be 1');
  }

  for (const field of ['defaultPanelId', 'primaryArtifactPath', 'queueArtifactPath', 'suggestedFocusPanelId', 'summary']) {
    if (typeof input[field] !== 'string' || input[field].trim().length === 0) {
      errors.push(`${field} must be a non-empty string`);
    }
  }

  if (!isStringArray(input.requiredArtifactPaths)) {
    errors.push('requiredArtifactPaths must be an array of non-empty strings');
  }

  if (!Array.isArray(input.panels) || input.panels.length === 0) {
    errors.push('panels must be a non-empty array');
  }

  const panels: AgenticCodingProposalLoopCoworkImportPanel[] = [];
  if (Array.isArray(input.panels)) {
    input.panels.forEach((panelInput, index) => {
      if (!isRecord(panelInput)) {
        errors.push(`panels[${index}] must be an object`);
        return;
      }

      const panelErrors: string[] = [];
      for (const field of ['artifactPath', 'id', 'role', 'title']) {
        if (typeof panelInput[field] !== 'string' || panelInput[field].trim().length === 0) {
          panelErrors.push(`${field} must be a non-empty string`);
        }
      }
      if (!isCoworkImportPanelView(panelInput.view)) {
        panelErrors.push('view must be a known Cowork panel view');
      }

      if (panelErrors.length > 0) {
        errors.push(...panelErrors.map((error) => `panels[${index}].${error}`));
        return;
      }

      panels.push({
        artifactPath: panelInput.artifactPath as string,
        id: panelInput.id as string,
        role: panelInput.role as string,
        title: panelInput.title as string,
        view: panelInput.view as AgenticCodingProposalLoopCoworkPanelView,
      });
    });
  }

  if (errors.length > 0) {
    return { errors };
  }

  return {
    coworkImport: {
      defaultPanelId: input.defaultPanelId as string,
      panels,
      primaryArtifactPath: input.primaryArtifactPath as string,
      queueArtifactPath: input.queueArtifactPath as string,
      requiredArtifactPaths: input.requiredArtifactPaths as string[],
      schemaVersion: 1,
      suggestedFocusPanelId: input.suggestedFocusPanelId as string,
      summary: input.summary as string,
    },
    errors,
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceQueue(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceQueue | undefined> {
  const queuePanel = check.panels.find((panel) => panel.id === 'next-action');
  if (!queuePanel) {
    return undefined;
  }

  const queue: AgenticCodingProposalLoopCoworkWorkspaceQueue = {
    artifactPath: queuePanel.artifactPath,
    exists: queuePanel.exists,
    resolvedArtifactPath: queuePanel.resolvedArtifactPath,
    validationErrors: [],
  };

  if (!queuePanel.exists) {
    return queue;
  }

  let input: unknown;
  try {
    input = await readJsonFile(queuePanel.resolvedArtifactPath);
  } catch (error) {
    return {
      ...queue,
      validationErrors: [`queueArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...queue,
      validationErrors: ['queueArtifact must be an object'],
    };
  }

  const activeStep = isRecord(input.activeStep) ? input.activeStep : undefined;
  const nextAction = isRecord(input.nextAction) ? input.nextAction : undefined;
  const ui = isRecord(input.ui) ? input.ui : undefined;
  const primaryAction = ui && isRecord(ui.primaryAction) ? ui.primaryAction : undefined;
  const uiPrimaryAction = primaryAction && isProposalLoopUiActionType(primaryAction.type)
    && typeof primaryAction.label === 'string'
    && typeof primaryAction.enabled === 'boolean'
    ? {
      ...(typeof primaryAction.commandText === 'string' ? { commandText: primaryAction.commandText } : {}),
      ...(typeof primaryAction.disabledReason === 'string' ? { disabledReason: primaryAction.disabledReason } : {}),
      enabled: primaryAction.enabled,
      label: primaryAction.label,
      type: primaryAction.type,
    }
    : undefined;

  return {
    ...queue,
    ...(activeStep && typeof activeStep.id === 'string' ? { activeStepId: activeStep.id } : {}),
    ...(typeof input.canRunCommand === 'boolean' ? { canRunCommand: input.canRunCommand } : {}),
    ...(nextAction && isProposalLoopNextActionType(nextAction.type) ? { nextActionType: nextAction.type } : {}),
    ...(isProposalLoopRunState(input.runState) ? { runState: input.runState } : {}),
    ...(uiPrimaryAction ? { uiPrimaryAction } : {}),
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceStepper(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceStepper | undefined> {
  if (!check.primaryArtifactPath || !check.resolvedPrimaryArtifactPath) {
    return undefined;
  }

  const emptyCounts = {
    blocked: 0,
    completed: 0,
    pending: 0,
    ready: 0,
    skipped: 0,
    total: 0,
  } satisfies AgenticCodingProposalLoopSnapshot['counts'];

  const stepperBase = {
    artifactPath: check.primaryArtifactPath,
    blockedStepIds: [],
    completedStepIds: [],
    counts: emptyCounts,
    exists: check.primaryArtifactExists,
    resolvedArtifactPath: check.resolvedPrimaryArtifactPath,
    steps: [],
    validationErrors: [],
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceStepper;

  if (!check.primaryArtifactExists) {
    return stepperBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(check.resolvedPrimaryArtifactPath);
  } catch (error) {
    return {
      ...stepperBase,
      validationErrors: [`stepperArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...stepperBase,
      validationErrors: ['stepperArtifact must be an object'],
    };
  }

  const activeStepId = typeof input.activeStepId === 'string' ? input.activeStepId : undefined;
  const validationErrors: string[] = [];
  const steps = Array.isArray(input.steps)
    ? input.steps.flatMap((stepInput, index) => {
      if (!isRecord(stepInput)) {
        validationErrors.push(`steps[${index}] must be an object`);
        return [];
      }
      if (
        typeof stepInput.id !== 'string'
        || typeof stepInput.label !== 'string'
        || !isAgenticCodingPlanStepStatus(stepInput.status)
      ) {
        validationErrors.push(`steps[${index}] must include id, label, and valid status`);
        return [];
      }

      return [{
        active: stepInput.id === activeStepId,
        id: stepInput.id,
        label: stepInput.label,
        status: stepInput.status,
      }];
    })
    : [];

  if (!Array.isArray(input.steps)) {
    validationErrors.push('steps must be an array');
  }

  const counts = steps.reduce(
    (summary, step) => ({
      ...summary,
      [step.status]: summary[step.status] + 1,
      total: summary.total + 1,
    }),
    emptyCounts,
  );

  return {
    ...(activeStepId ? { activeStepId } : {}),
    ...stepperBase,
    blockedStepIds: steps.filter((step) => step.status === 'blocked').map((step) => step.id),
    completedStepIds: steps.filter((step) => step.status === 'completed').map((step) => step.id),
    counts,
    steps,
    validationErrors,
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceActivity(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceActivity | undefined> {
  const eventsPanel = check.panels.find((panel) => panel.id === 'events');
  if (!eventsPanel) {
    return undefined;
  }

  const emptyCounts = {
    error: 0,
    info: 0,
    success: 0,
    total: 0,
    warning: 0,
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceActivity['counts'];

  const activityBase = {
    artifactPath: eventsPanel.artifactPath,
    counts: emptyCounts,
    events: [],
    exists: eventsPanel.exists,
    resolvedArtifactPath: eventsPanel.resolvedArtifactPath,
    validationErrors: [],
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceActivity;

  if (!eventsPanel.exists) {
    return activityBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(eventsPanel.resolvedArtifactPath);
  } catch (error) {
    return {
      ...activityBase,
      validationErrors: [`activityArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...activityBase,
      validationErrors: ['activityArtifact must be an object'],
    };
  }

  const validationErrors: string[] = [];
  const events = Array.isArray(input.events)
    ? input.events.flatMap((eventInput, index) => {
      if (!isRecord(eventInput)) {
        validationErrors.push(`events[${index}] must be an object`);
        return [];
      }
      if (
        typeof eventInput.id !== 'string'
        || typeof eventInput.message !== 'string'
        || typeof eventInput.nodeId !== 'string'
        || !isAgenticCodingWorkflowNodeType(eventInput.nodeType)
        || typeof eventInput.sequence !== 'number'
        || !isAgenticCodingWorkflowEventSeverity(eventInput.severity)
        || !isAgenticCodingPlanStepStatus(eventInput.status)
        || typeof eventInput.active !== 'boolean'
      ) {
        validationErrors.push(`events[${index}] must include valid event fields`);
        return [];
      }

      return [{
        active: eventInput.active,
        id: eventInput.id,
        message: eventInput.message,
        nodeId: eventInput.nodeId,
        nodeType: eventInput.nodeType,
        sequence: eventInput.sequence,
        severity: eventInput.severity,
        status: eventInput.status,
      }];
    })
    : [];

  if (!Array.isArray(input.events)) {
    validationErrors.push('events must be an array');
  }

  const counts = events.reduce(
    (summary, event) => ({
      ...summary,
      [event.severity]: summary[event.severity] + 1,
      total: summary.total + 1,
    }),
    emptyCounts,
  );
  const activeEvent = events.find((event) => event.active);

  return {
    ...(activeEvent ? { activeEventId: activeEvent.id } : {}),
    ...(typeof input.activeNodeId === 'string' ? { activeNodeId: input.activeNodeId } : {}),
    ...activityBase,
    counts,
    events,
    validationErrors,
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceApproval(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceApproval | undefined> {
  const approvalPanel = check.panels.find((panel) => panel.id === 'approval');
  if (!approvalPanel) {
    return undefined;
  }

  const approvalBase = {
    affectedFiles: [],
    artifactPath: approvalPanel.artifactPath,
    exists: approvalPanel.exists,
    gateNodeIds: [],
    resolvedArtifactPath: approvalPanel.resolvedArtifactPath,
    validationErrors: [],
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceApproval;

  if (!approvalPanel.exists) {
    return approvalBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(approvalPanel.resolvedArtifactPath);
  } catch (error) {
    return {
      ...approvalBase,
      validationErrors: [`approvalArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...approvalBase,
      validationErrors: ['approvalArtifact must be an object'],
    };
  }

  const validationErrors: string[] = [];
  const editSummary = isRecord(input.editSummary) ? input.editSummary : undefined;
  if (!editSummary) {
    validationErrors.push('editSummary must be an object');
  }

  const numericEditSummary = editSummary
    && typeof editSummary.applied === 'number'
    && typeof editSummary.blocked === 'number'
    && typeof editSummary.declared === 'number'
    && typeof editSummary.previewed === 'number'
    ? {
      applied: editSummary.applied,
      blocked: editSummary.blocked,
      declared: editSummary.declared,
      previewed: editSummary.previewed,
    }
    : undefined;

  if (editSummary && !numericEditSummary) {
    validationErrors.push('editSummary must include numeric applied, blocked, declared, and previewed counts');
  }

  const nextActionInput = isRecord(input.nextAction) ? input.nextAction : undefined;
  const nextAction = nextActionInput
    && isAgenticCodingApprovalNextActionType(nextActionInput.type)
    && typeof nextActionInput.message === 'string'
    ? {
      message: nextActionInput.message,
      ...(typeof nextActionInput.nodeId === 'string' ? { nodeId: nextActionInput.nodeId } : {}),
      type: nextActionInput.type,
    }
    : undefined;

  if (nextActionInput && !nextAction) {
    validationErrors.push('nextAction must include valid type and message');
  }

  const source = isRecord(input.source) ? input.source : undefined;
  const affectedFiles = editSummary && isStringArray(editSummary.files) ? editSummary.files : [];
  if (editSummary && !isStringArray(editSummary.files)) {
    validationErrors.push('editSummary.files must be an array of paths');
  }

  return {
    ...approvalBase,
    affectedFiles,
    ...(numericEditSummary ? { editSummary: numericEditSummary } : {}),
    gateNodeIds: isStringArray(input.gateNodeIds) ? input.gateNodeIds : [],
    ...(nextAction ? { nextAction } : {}),
    ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
    ...(typeof input.requiredBeforeApply === 'boolean' ? { requiredBeforeApply: input.requiredBeforeApply } : {}),
    ...(source && typeof source.activeNodeId === 'string' ? { sourceActiveNodeId: source.activeNodeId } : {}),
    ...(isAgenticCodingApprovalState(input.state) ? { state: input.state } : {}),
    validationErrors,
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceCommands(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceCommands | undefined> {
  if (!check.primaryArtifactPath || !check.resolvedPrimaryArtifactPath) {
    return undefined;
  }

  const commandsBase = {
    artifactPath: check.primaryArtifactPath,
    commandCount: 0,
    commands: [],
    exists: check.primaryArtifactExists,
    readyCommandCount: 0,
    resolvedArtifactPath: check.resolvedPrimaryArtifactPath,
    validationErrors: [],
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceCommands;

  if (!check.primaryArtifactExists) {
    return commandsBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(check.resolvedPrimaryArtifactPath);
  } catch (error) {
    return {
      ...commandsBase,
      validationErrors: [`commandsArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...commandsBase,
      validationErrors: ['commandsArtifact must be an object'],
    };
  }

  const validationErrors: string[] = [];
  const commands = Array.isArray(input.steps)
    ? input.steps.flatMap((stepInput, index) => {
      if (!isRecord(stepInput)) {
        validationErrors.push(`steps[${index}] must be an object`);
        return [];
      }

      if (
        typeof stepInput.id !== 'string'
        || typeof stepInput.label !== 'string'
        || !isAgenticCodingPlanStepStatus(stepInput.status)
      ) {
        validationErrors.push(`steps[${index}] must include id, label, and valid status`);
        return [];
      }

      if (stepInput.command === undefined) {
        return [];
      }

      if (!isProposalLoopCommand(stepInput.command)) {
        validationErrors.push(`steps[${index}].command must be a buddy command`);
        return [];
      }

      return [{
        canRunNow: stepInput.status === 'ready',
        command: stepInput.command,
        commandText: proposalLoopCommandText(stepInput.command),
        id: stepInput.id,
        inputArtifacts: isStringArray(stepInput.inputArtifacts) ? stepInput.inputArtifacts : [],
        label: stepInput.label,
        outputArtifacts: isStringArray(stepInput.outputArtifacts) ? stepInput.outputArtifacts : [],
        safety: isStringArray(stepInput.safety) ? stepInput.safety : [],
        status: stepInput.status,
      }];
    })
    : [];

  if (!Array.isArray(input.steps)) {
    validationErrors.push('steps must be an array');
  }

  return {
    ...commandsBase,
    commandCount: commands.length,
    commands,
    readyCommandCount: commands.filter((command) => command.canRunNow).length,
    validationErrors,
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceGraph(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceGraph | undefined> {
  if (!check.primaryArtifactPath || !check.resolvedPrimaryArtifactPath) {
    return undefined;
  }

  const emptyCounts = {
    blocked: 0,
    completed: 0,
    pending: 0,
    ready: 0,
    skipped: 0,
    total: 0,
  } satisfies AgenticCodingProposalLoopSnapshot['counts'];
  const graphBase = {
    approvalNodeIds: [],
    artifactPath: check.primaryArtifactPath,
    blockedNodeIds: [],
    edgeCount: 0,
    edges: [],
    exists: check.primaryArtifactExists,
    nodeCount: 0,
    nodes: [],
    resolvedArtifactPath: check.resolvedPrimaryArtifactPath,
    statusCounts: emptyCounts,
    validationErrors: [],
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceGraph;

  if (!check.primaryArtifactExists) {
    return graphBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(check.resolvedPrimaryArtifactPath);
  } catch (error) {
    return {
      ...graphBase,
      validationErrors: [`graphArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...graphBase,
      validationErrors: ['graphArtifact must be an object'],
    };
  }

  const activeNodeId = typeof input.activeStepId === 'string' ? input.activeStepId : undefined;
  const validationErrors: string[] = [];
  const nodes = Array.isArray(input.nodes)
    ? input.nodes.flatMap((nodeInput, index) => {
      if (!isRecord(nodeInput)) {
        validationErrors.push(`nodes[${index}] must be an object`);
        return [];
      }
      if (
        typeof nodeInput.id !== 'string'
        || typeof nodeInput.label !== 'string'
        || !isAgenticCodingPlanStepStatus(nodeInput.status)
        || !isAgenticCodingWorkflowNodeType(nodeInput.type)
      ) {
        validationErrors.push(`nodes[${index}] must include id, label, valid status, and valid type`);
        return [];
      }

      const canvasType: 'trigger' | 'action' | 'logic' =
        index === 0 ? 'trigger' : nodeInput.type === 'approval' ? 'logic' : 'action';

      return [{
        active: nodeInput.id === activeNodeId,
        canvasType,
        id: nodeInput.id,
        iconName: workflowNodeIcon({ type: nodeInput.type }),
        label: nodeInput.label,
        position: { x: 250, y: 50 + index * 150 },
        status: nodeInput.status,
        type: nodeInput.type,
      }];
    })
    : [];

  if (!Array.isArray(input.nodes)) {
    validationErrors.push('nodes must be an array');
  }

  const edges = Array.isArray(input.edges)
    ? input.edges.flatMap((edgeInput, index) => {
      if (!isRecord(edgeInput)) {
        validationErrors.push(`edges[${index}] must be an object`);
        return [];
      }
      if (
        typeof edgeInput.id !== 'string'
        || typeof edgeInput.source !== 'string'
        || typeof edgeInput.target !== 'string'
        || typeof edgeInput.animated !== 'boolean'
      ) {
        validationErrors.push(`edges[${index}] must include id, source, target, and animated`);
        return [];
      }

      return [{
        animated: edgeInput.animated,
        id: edgeInput.id,
        source: edgeInput.source,
        target: edgeInput.target,
      }];
    })
    : [];

  if (!Array.isArray(input.edges)) {
    validationErrors.push('edges must be an array');
  }

  const statusCounts = nodes.reduce(
    (summary, node) => ({
      ...summary,
      [node.status]: summary[node.status] + 1,
      total: summary.total + 1,
    }),
    emptyCounts,
  );

  return {
    ...(activeNodeId ? { activeNodeId } : {}),
    ...graphBase,
    approvalNodeIds: nodes.filter((node) => node.type === 'approval').map((node) => node.id),
    blockedNodeIds: nodes.filter((node) => node.status === 'blocked').map((node) => node.id),
    edgeCount: edges.length,
    edges,
    nodeCount: nodes.length,
    nodes,
    statusCounts,
    validationErrors,
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceProducer(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceProducer | undefined> {
  const requestPanel = check.panels.find((panel) => panel.id === 'producer-request');
  const dispatchPanel = check.panels.find((panel) => panel.id === 'producer-dispatch');
  const reviewPanel = check.panels.find((panel) => panel.id === 'producer-review');

  if (!requestPanel && !dispatchPanel && !reviewPanel) {
    return undefined;
  }

  const producer: AgenticCodingProposalLoopCoworkWorkspaceProducer = {
    validationErrors: [],
  };

  if (requestPanel) {
    const requestBase = {
      artifactPath: requestPanel.artifactPath,
      exists: requestPanel.exists,
      instructionCount: 0,
      instructions: [],
      resolvedArtifactPath: requestPanel.resolvedArtifactPath,
      safety: [],
      safetyCount: 0,
      schemaKeys: [],
      validationErrors: [],
    } satisfies NonNullable<AgenticCodingProposalLoopCoworkWorkspaceProducer['request']>;

    if (!requestPanel.exists) {
      producer.request = requestBase;
    } else {
      try {
        const input = await readJsonFile(requestPanel.resolvedArtifactPath);
        if (!isRecord(input)) {
          producer.request = {
            ...requestBase,
            validationErrors: ['producerRequestArtifact must be an object'],
          };
        } else {
          const validationErrors: string[] = [];
          const inputSpec = isRecord(input.input) ? input.input : undefined;
          const output = isRecord(input.output) ? input.output : undefined;
          const schema = output && isRecord(output.schema) ? output.schema : undefined;
          const source = isRecord(input.source) ? input.source : undefined;

          if (!inputSpec) {
            validationErrors.push('input must be an object');
          }
          if (!output) {
            validationErrors.push('output must be an object');
          }
          if (!isStringArray(input.instructions)) {
            validationErrors.push('instructions must be an array of messages');
          }
          if (!isStringArray(input.safety)) {
            validationErrors.push('safety must be an array of messages');
          }

          producer.request = {
            ...requestBase,
            ...(output && typeof output.editProposalFile === 'string' ? { editProposalFile: output.editProposalFile } : {}),
            instructionCount: isStringArray(input.instructions) ? input.instructions.length : 0,
            instructions: isStringArray(input.instructions) ? input.instructions : [],
            ...(inputSpec && typeof inputSpec.proposalPromptFile === 'string' ? { proposalPromptFile: inputSpec.proposalPromptFile } : {}),
            safety: isStringArray(input.safety) ? input.safety : [],
            safetyCount: isStringArray(input.safety) ? input.safety.length : 0,
            schemaKeys: schema ? Object.keys(schema).sort() : [],
            ...(source && typeof source.activeStepId === 'string' ? { sourceActiveStepId: source.activeStepId } : {}),
            ...(source && isAgenticCodingRunStatus(source.status) ? { status: source.status } : {}),
            ...(inputSpec && typeof inputSpec.taskFile === 'string' ? { taskFile: inputSpec.taskFile } : {}),
            validationErrors,
          };
        }
      } catch (error) {
        producer.request = {
          ...requestBase,
          validationErrors: [`producerRequestArtifact: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    }
  }

  if (dispatchPanel) {
    const dispatchBase = {
      allowedTools: [],
      artifactPath: dispatchPanel.artifactPath,
      disallowedActions: [],
      exists: dispatchPanel.exists,
      resolvedArtifactPath: dispatchPanel.resolvedArtifactPath,
      validationErrors: [],
    } satisfies NonNullable<AgenticCodingProposalLoopCoworkWorkspaceProducer['dispatch']>;

    if (!dispatchPanel.exists) {
      producer.dispatch = dispatchBase;
    } else {
      try {
        const input = await readJsonFile(dispatchPanel.resolvedArtifactPath);
        if (!isRecord(input)) {
          producer.dispatch = {
            ...dispatchBase,
            validationErrors: ['producerDispatchArtifact must be an object'],
          };
        } else {
          const validationErrors: string[] = [];
          const output = isRecord(input.output) ? input.output : undefined;
          const runPolicy = isRecord(input.runPolicy) ? input.runPolicy : undefined;
          const source = isRecord(input.source) ? input.source : undefined;
          const reviewCommand = output && isProposalLoopCommand(output.reviewCommand)
            ? output.reviewCommand
            : undefined;

          if (!isStringArray(input.allowedTools)) {
            validationErrors.push('allowedTools must be an array of tool names');
          }
          if (!isStringArray(input.disallowedActions)) {
            validationErrors.push('disallowedActions must be an array of action names');
          }
          if (!output) {
            validationErrors.push('output must be an object');
          }
          if (output && !reviewCommand) {
            validationErrors.push('output.reviewCommand must be a buddy command');
          }
          if (!runPolicy) {
            validationErrors.push('runPolicy must be an object');
          }

          producer.dispatch = {
            ...dispatchBase,
            allowedTools: isStringArray(input.allowedTools) ? input.allowedTools : [],
            disallowedActions: isStringArray(input.disallowedActions) ? input.disallowedActions : [],
            ...(output && typeof output.editProposalFile === 'string' ? { editProposalFile: output.editProposalFile } : {}),
            ...(runPolicy && typeof runPolicy.maxToolRounds === 'number' ? { maxToolRounds: runPolicy.maxToolRounds } : {}),
            ...(runPolicy && runPolicy.mode === 'data_only_edit_proposal' ? { mode: runPolicy.mode } : {}),
            ...(reviewCommand ? { reviewCommand } : {}),
            ...(source && typeof source.activeStepId === 'string' ? { sourceActiveStepId: source.activeStepId } : {}),
            validationErrors,
          };
        }
      } catch (error) {
        producer.dispatch = {
          ...dispatchBase,
          validationErrors: [`producerDispatchArtifact: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    }
  }

  if (reviewPanel) {
    const reviewBase = {
      affectedFiles: [],
      artifactPath: reviewPanel.artifactPath,
      exists: reviewPanel.exists,
      resolvedArtifactPath: reviewPanel.resolvedArtifactPath,
      validationErrors: [],
    } satisfies NonNullable<AgenticCodingProposalLoopCoworkWorkspaceProducer['review']>;

    if (!reviewPanel.exists) {
      producer.review = reviewBase;
    } else {
      try {
        const input = await readJsonFile(reviewPanel.resolvedArtifactPath);
        if (!isRecord(input)) {
          producer.review = {
            ...reviewBase,
            validationErrors: ['producerReviewArtifact must be an object'],
          };
        } else {
          const validationErrors: string[] = [];
          const editSummary = isRecord(input.editSummary) ? input.editSummary : undefined;
          const proposal = editSummary && isRecord(editSummary.proposal) ? editSummary.proposal : undefined;
          const nextActionInput = isRecord(input.nextAction) ? input.nextAction : undefined;
          const source = isRecord(input.source) ? input.source : undefined;

          if (!editSummary) {
            validationErrors.push('editSummary must be an object');
          }
          if (editSummary && typeof editSummary.declared !== 'number') {
            validationErrors.push('editSummary.declared must be a number');
          }
          if (editSummary && !isStringArray(editSummary.files)) {
            validationErrors.push('editSummary.files must be an array of paths');
          }

          const nextAction = nextActionInput
            && isAgenticCodingEditProposalReviewNextActionType(nextActionInput.type)
            && typeof nextActionInput.message === 'string'
            ? {
              message: nextActionInput.message,
              ...(typeof nextActionInput.stepId === 'string' ? { stepId: nextActionInput.stepId } : {}),
              type: nextActionInput.type,
            }
            : undefined;

          if (nextActionInput && !nextAction) {
            validationErrors.push('nextAction must include valid type and message');
          }

          const artifactValidationErrors = isStringArray(input.validationErrors) ? input.validationErrors : [];
          if (input.validationErrors !== undefined && !isStringArray(input.validationErrors)) {
            validationErrors.push('validationErrors must be an array of messages');
          }

          producer.review = {
            ...reviewBase,
            affectedFiles: editSummary && isStringArray(editSummary.files) ? editSummary.files : [],
            ...(editSummary && typeof editSummary.declared === 'number'
              ? {
                editSummary: {
                  declared: editSummary.declared,
                  ...(proposal && typeof proposal.producer === 'string' ? { producer: proposal.producer } : {}),
                  ...(proposal && typeof proposal.editCount === 'number' ? { proposed: proposal.editCount } : {}),
                  ...(proposal && typeof proposal.summary === 'string' ? { summary: proposal.summary } : {}),
                },
              }
              : {}),
            ...(nextAction ? { nextAction } : {}),
            ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
            ...(source && typeof source.proposalFile === 'string' ? { sourceProposalFile: source.proposalFile } : {}),
            ...(isAgenticCodingEditProposalReviewState(input.state) ? { state: input.state } : {}),
            validationErrors: [
              ...validationErrors,
              ...artifactValidationErrors,
            ],
          };
        }
      } catch (error) {
        producer.review = {
          ...reviewBase,
          validationErrors: [`producerReviewArtifact: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    }
  }

  producer.validationErrors = [
    ...(producer.request?.validationErrors.map((error) => `request: ${error}`) ?? []),
    ...(producer.dispatch?.validationErrors.map((error) => `dispatch: ${error}`) ?? []),
    ...(producer.review?.validationErrors.map((error) => `review: ${error}`) ?? []),
  ];

  return producer;
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceEvidence(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceEvidence | undefined> {
  const evidencePanel = check.panels.find((panel) => panel.id === 'seed-report');
  if (!evidencePanel) {
    return undefined;
  }

  const emptyEditSummary = {
    applied: 0,
    blocked: 0,
    declared: 0,
    previewed: 0,
  };
  const emptyVerificationSummary = {
    blocked: 0,
    failed: 0,
    passed: 0,
    total: 0,
  };
  const evidenceBase = {
    artifactPath: evidencePanel.artifactPath,
    blockedReasons: [],
    editSummary: emptyEditSummary,
    exists: evidencePanel.exists,
    resolvedArtifactPath: evidencePanel.resolvedArtifactPath,
    validationErrors: [],
    verificationSummary: emptyVerificationSummary,
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceEvidence;

  if (!evidencePanel.exists) {
    return evidenceBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(evidencePanel.resolvedArtifactPath);
  } catch (error) {
    return {
      ...evidenceBase,
      validationErrors: [`evidenceArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...evidenceBase,
      validationErrors: ['evidenceArtifact must be an object'],
    };
  }

  const validationErrors: string[] = [];
  if (input.blockedReasons !== undefined && !isStringArray(input.blockedReasons)) {
    validationErrors.push('blockedReasons must be an array of messages');
  }
  if (input.validationErrors !== undefined && !isStringArray(input.validationErrors)) {
    validationErrors.push('validationErrors must be an array of messages');
  }

  const contract = isRecord(input.contract) ? input.contract : undefined;
  const declaredEdits = contract && Array.isArray(contract.edits) ? contract.edits.length : 0;
  const editPreviews = Array.isArray(input.editPreviews) ? input.editPreviews : [];
  const editResults = Array.isArray(input.editResults) ? input.editResults : [];
  if (input.editPreviews !== undefined && !Array.isArray(input.editPreviews)) {
    validationErrors.push('editPreviews must be an array');
  }
  if (input.editResults !== undefined && !Array.isArray(input.editResults)) {
    validationErrors.push('editResults must be an array');
  }

  const verification = Array.isArray(input.verification) ? input.verification : [];
  if (input.verification !== undefined && !Array.isArray(input.verification)) {
    validationErrors.push('verification must be an array');
  }

  const verificationSummary = verification.reduce(
    (summary, result) => {
      if (!isRecord(result) || (result.status !== 'passed' && result.status !== 'failed' && result.status !== 'blocked')) {
        return summary;
      }

      return {
        ...summary,
        [result.status]: summary[result.status] + 1,
        total: summary.total + 1,
      };
    },
    emptyVerificationSummary,
  );

  const workflow = isRecord(input.workflow) ? input.workflow : undefined;
  const completedNodeIds = workflow && Array.isArray(workflow.completedNodeIds) ? workflow.completedNodeIds : [];
  const blockedNodeIds = workflow && Array.isArray(workflow.blockedNodeIds) ? workflow.blockedNodeIds : [];
  const nodes = workflow && Array.isArray(workflow.nodes) ? workflow.nodes : [];

  return {
    ...evidenceBase,
    ...(isAgenticCodingApprovalState(isRecord(input.approval) ? input.approval.state : undefined)
      ? { approvalState: (input.approval as Record<string, unknown>).state as AgenticCodingApprovalState }
      : {}),
    ...(typeof input.autoExecutable === 'boolean' ? { autoExecutable: input.autoExecutable } : {}),
    blockedReasons: isStringArray(input.blockedReasons) ? input.blockedReasons : [],
    editSummary: {
      applied: editResults.filter((result) => isRecord(result) && result.status === 'applied').length,
      blocked: [
        ...editPreviews.filter((preview) => isRecord(preview) && preview.status !== 'previewed'),
        ...editResults.filter((result) => isRecord(result) && result.status !== 'applied'),
      ].length,
      declared: declaredEdits,
      previewed: editPreviews.filter((preview) => isRecord(preview) && preview.status === 'previewed').length,
    },
    ...(typeof input.generatedAt === 'string' ? { runGeneratedAt: input.generatedAt } : {}),
    ...(isAgenticCodingRunStatus(input.status) ? { status: input.status } : {}),
    validationErrors: [
      ...validationErrors,
      ...(isStringArray(input.validationErrors) ? input.validationErrors : []),
    ],
    verificationSummary,
    ...(workflow
      ? {
        workflow: {
          ...(typeof workflow.activeNodeId === 'string' ? { activeNodeId: workflow.activeNodeId } : {}),
          blocked: blockedNodeIds.length,
          completed: completedNodeIds.length,
          total: nodes.length,
        },
      }
      : {}),
  };
}

async function buildAgenticCodingProposalLoopCoworkWorkspaceManifest(
  check: AgenticCodingProposalLoopCoworkImportCheck,
): Promise<AgenticCodingProposalLoopCoworkWorkspaceManifest | undefined> {
  const manifestPanel = check.panels.find((panel) => panel.id === 'manifest');
  if (!manifestPanel) {
    return undefined;
  }

  const manifestBase = {
    artifactPath: manifestPanel.artifactPath,
    exists: manifestPanel.exists,
    materialized: [],
    materializedCount: 0,
    resolvedArtifactPath: manifestPanel.resolvedArtifactPath,
    roles: [],
    validationErrors: [],
  } satisfies AgenticCodingProposalLoopCoworkWorkspaceManifest;

  if (!manifestPanel.exists) {
    return manifestBase;
  }

  let input: unknown;
  try {
    input = await readJsonFile(manifestPanel.resolvedArtifactPath);
  } catch (error) {
    return {
      ...manifestBase,
      validationErrors: [`manifestArtifact: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(input)) {
    return {
      ...manifestBase,
      validationErrors: ['manifestArtifact must be an object'],
    };
  }

  const validationErrors: string[] = [];
  const materialized = Array.isArray(input.materialized)
    ? input.materialized.flatMap((item, index) => {
      if (!isRecord(item)) {
        validationErrors.push(`materialized[${index}] must be an object`);
        return [];
      }

      if (
        typeof item.path !== 'string'
        || typeof item.role !== 'string'
        || typeof item.safety !== 'string'
      ) {
        validationErrors.push(`materialized[${index}] must include path, role, and safety`);
        return [];
      }

      return [{
        path: item.path,
        role: item.role,
        safety: item.safety,
      }];
    })
    : [];

  if (!Array.isArray(input.materialized)) {
    validationErrors.push('materialized must be an array');
  }

  const coworkImport = isRecord(input.coworkImport) ? input.coworkImport : undefined;
  const source = isRecord(input.source) ? input.source : undefined;

  return {
    ...manifestBase,
    ...(coworkImport
      ? {
        coworkImport: {
          ...(typeof coworkImport.defaultPanelId === 'string' ? { defaultPanelId: coworkImport.defaultPanelId } : {}),
          panelCount: Array.isArray(coworkImport.panels) ? coworkImport.panels.length : 0,
          ...(typeof coworkImport.queueArtifactPath === 'string' ? { queueArtifactPath: coworkImport.queueArtifactPath } : {}),
          requiredArtifactCount: Array.isArray(coworkImport.requiredArtifactPaths)
            ? coworkImport.requiredArtifactPaths.length
            : 0,
          ...(typeof coworkImport.suggestedFocusPanelId === 'string'
            ? { suggestedFocusPanelId: coworkImport.suggestedFocusPanelId }
            : {}),
        },
      }
      : {}),
    materialized,
    materializedCount: materialized.length,
    roles: materialized.map((item) => item.role),
    ...(source
      ? {
        source: {
          ...(typeof source.activeStepId === 'string' ? { activeStepId: source.activeStepId } : {}),
          ...(isAgenticCodingApprovalState(source.approvalState) ? { approvalState: source.approvalState } : {}),
          ...(isAgenticCodingRunStatus(source.status) ? { status: source.status } : {}),
        },
      }
      : {}),
    validationErrors,
  };
}

async function collectRulesFiles(repo: string): Promise<AgenticCodingRulesFile[]> {
  return Promise.all(
    RULE_FILES.map(async (name) => ({
      path: name,
      present: await pathExists(path.join(repo, name)),
    })),
  );
}

function parseGitStatus(output: string, contract: AgenticCodingTaskContract | undefined): AgenticCodingDirtyFile[] {
  if (!contract) {
    return [];
  }

  return output
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('## '))
    .map((line) => {
      const status = line.slice(0, 2);
      const rawPath = line.slice(3).split(' -> ').pop() ?? line.slice(3);
      const filePath = normalizeGitPath(rawPath);
      return {
        allowed: isPathAllowedByContract(filePath, contract.allowedPaths),
        path: filePath,
        status,
      };
    })
    .filter((file) => {
      return !isTransientCodeBuddyPath(file.path);
    });
}

function isTransientCodeBuddyPath(filePath: string): boolean {
  return TRANSIENT_CODEBUDDY_PATHS.has(filePath)
    || TRANSIENT_CODEBUDDY_PATH_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

async function collectGitStatus(
  repo: string,
  contract: AgenticCodingTaskContract | undefined,
): Promise<{ dirtyFiles: AgenticCodingDirtyFile[]; gitStatus?: string; reason?: string }> {
  try {
    const result = await execFileAsync('git', withGitSafety(['status', '--short', '--branch', '--untracked-files=all'], repo), {
      cwd: repo,
      timeout: 15000,
      windowsHide: true,
    });
    const stdout = String(result.stdout);
    return {
      dirtyFiles: parseGitStatus(stdout, contract),
      gitStatus: stdout.trimEnd(),
    };
  } catch (error) {
    return {
      dirtyFiles: [],
      reason: `git status failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}




function buildExecutionPlan(input: {
  approvalDecision?: AgenticCodingApprovalDecisionReport;
  approvalDecisionRequired: boolean;
  blockedReasons: string[];
  contract?: AgenticCodingTaskContract;
  dirtyFiles: AgenticCodingDirtyFile[];
  editProposal?: AgenticCodingEditProposalReport;
  editPreviewRequired: boolean;
  editPreviewRequested: boolean;
  editPreviews: AgenticCodingEditPreview[];
  editRequested: boolean;
  editResults: AgenticCodingEditResult[];
  rulesFiles: AgenticCodingRulesFile[];
  validationErrors: string[];
  verification: AgenticCodingVerificationResult[];
  verificationRequested: boolean;
}): AgenticCodingPlanStep[] {
  const hasValidationErrors = input.validationErrors.length > 0;
  const isBlocked = input.blockedReasons.length > 0 || hasValidationErrors;
  const previewFailed = input.editPreviews.some((preview) => preview.status !== 'previewed');
  const editFailed = input.editResults.some((result) => result.status !== 'applied');
  const verificationFailed = input.verification.some((result) => result.status !== 'passed');

  const plan: AgenticCodingPlanStep[] = [
    {
      detail: hasValidationErrors
        ? input.validationErrors.join('; ')
        : 'Task JSON is valid and defaults were applied.',
      id: 'contract',
      status: hasValidationErrors ? 'blocked' : 'completed',
      title: 'Validate task contract',
    },
  ];

  if (!input.contract) {
    return plan;
  }

  const presentRules = input.rulesFiles.filter((rule) => rule.present).map((rule) => rule.path);
  plan.push({
    detail: presentRules.length > 0
      ? `Found ${presentRules.join(', ')}.`
      : 'No standard workspace rules files found at repository root.',
    id: 'workspace-rules',
    status: 'completed',
    title: 'Load workspace rules',
  });

  const dirtyOutsideScope = input.dirtyFiles.filter((file) => !file.allowed);
  plan.push({
    detail: dirtyOutsideScope.length > 0
      ? `Dirty files outside allowedPaths: ${dirtyOutsideScope.map((file) => file.path).join(', ')}.`
      : 'No dirty files outside allowedPaths.',
    id: 'git-preflight',
    status: dirtyOutsideScope.length > 0 ? 'blocked' : 'completed',
    title: 'Inspect git state and allowed scope',
  });

  plan.push({
    detail: isBlocked
      ? input.blockedReasons.join('; ')
      : 'Task is low-risk, scoped, and eligible for V0 preflight.',
    id: 'safety-gate',
    status: isBlocked ? 'blocked' : 'completed',
    title: 'Apply V0 safety gate',
  });

  plan.push({
    detail: `Search and inspect ${input.contract.allowedPaths.join(', ')} before proposing edits.`,
    id: 'understanding',
    status: isBlocked ? 'pending' : 'ready',
    title: 'Map affected code before edits',
  });

  plan.push({
    detail: 'Add or identify a focused regression test before risky implementation.',
    id: 'behavior-lock',
    status: isBlocked ? 'pending' : 'ready',
    title: 'Lock behavior with focused tests when needed',
  });

  plan.push({
    detail: input.editProposal
      ? `Loaded ${input.editProposal.editCount} proposed edit(s): ${input.editProposal.summary}`
      : input.contract.edits.length > 0
        ? 'Using edit operations declared directly in the task contract.'
        : 'No edit proposal file supplied.',
    id: 'edit-proposal',
    status: input.editProposal ? 'completed' : (input.contract.edits.length > 0 ? 'skipped' : 'pending'),
    title: 'Load controlled edit proposal',
  });

  plan.push({
    detail: input.editPreviews.length > 0
      ? input.editPreviews.map((preview) => `${preview.status}: ${preview.path}`).join('; ')
      : input.contract.edits.length > 0
        ? input.editPreviewRequested
          ? input.editPreviewRequired
            ? 'Preview was required before apply, but preflight blocked execution.'
            : 'Preview was requested but preflight blocked execution.'
          : 'Declared edits can be previewed with --preview-edits before applying.'
        : 'No declared edits to preview.',
    id: 'edit-preview',
    status: input.editPreviews.length > 0
      ? (previewFailed ? 'blocked' : 'completed')
      : (isBlocked ? 'pending' : input.contract.edits.length > 0 ? 'ready' : 'pending'),
    title: 'Preview scoped edits',
  });

  plan.push({
    detail: input.approvalDecision
      ? `${input.approvalDecision.decision} by ${input.approvalDecision.reviewer}: ${input.approvalDecision.reason}`
      : input.contract.edits.length > 0
        ? input.approvalDecisionRequired
          ? 'A controlled approval decision file is required before applying scoped edits.'
          : 'No approval decision file supplied; Cowork can write one after reviewing the preview.'
        : 'No declared edits require approval.',
    id: 'approval-decision',
    status: input.approvalDecision
      ? (input.approvalDecision.decision === 'approved' ? 'completed' : 'blocked')
      : input.approvalDecisionRequired
        ? 'blocked'
        : (input.contract.edits.length > 0 ? 'ready' : 'pending'),
    title: 'Consume approval decision',
  });

  plan.push({
    detail: input.editResults.length > 0
      ? input.editResults.map((result) => `${result.status}: ${result.path}`).join('; ')
      : input.contract.edits.length > 0
        ? input.editRequested
          ? 'Declared edits were requested but preflight blocked execution.'
          : 'Declared edits are ready; pass --apply-edits to modify files.'
        : 'No declared edits in this task contract.',
    id: 'scoped-edit',
    status: input.editResults.length > 0
      ? (editFailed ? 'blocked' : 'completed')
      : (isBlocked ? 'pending' : input.contract.edits.length > 0 ? 'ready' : 'pending'),
    title: 'Apply scoped edits',
  });

  plan.push({
    detail: input.verification.length > 0
      ? input.verification.map((result) => `${result.status}: ${result.command}`).join('; ')
      : input.verificationRequested
        ? 'Verification was requested but preflight blocked execution.'
        : 'Verification is declared but only runs with --run-verification in V0.',
    id: 'verification',
    status: input.verification.length > 0
      ? (verificationFailed ? 'blocked' : 'completed')
      : (input.verificationRequested ? 'blocked' : 'pending'),
    title: 'Run declared verification',
  });

  plan.push({
    detail: 'Report files, checks, risks, and next steps for Cowork or the next agent.',
    id: 'handoff',
    status: input.verification.length > 0 && !verificationFailed ? 'completed' : 'pending',
    title: 'Produce evidence and memory handoff',
  });

  return plan;
}

function buildApprovalReport(input: {
  approvalDecision?: AgenticCodingApprovalDecisionReport;
  blockedReasons: string[];
  contract?: AgenticCodingTaskContract;
  editPreviewRequired: boolean;
  editPreviews: AgenticCodingEditPreview[];
  editResults: AgenticCodingEditResult[];
  validationErrors: string[];
}): AgenticCodingApprovalReport {
  if (input.validationErrors.length > 0) {
    return {
      reason: `Task or proposal validation failed: ${input.validationErrors.join('; ')}`,
      requiredBeforeApply: input.editPreviewRequired,
      state: 'rejected',
    };
  }

  const editCount = input.contract?.edits.length ?? 0;
  if (editCount === 0) {
    return {
      reason: 'No scoped edits were declared.',
      requiredBeforeApply: input.editPreviewRequired,
      state: 'not_required',
    };
  }

  const failedPreview = input.editPreviews.find((preview) => preview.status !== 'previewed');
  if (failedPreview) {
    return {
      reason: `Scoped edit preview failed for ${failedPreview.path}: ${failedPreview.reason ?? failedPreview.status}`,
      requiredBeforeApply: input.editPreviewRequired,
      state: 'rejected',
    };
  }

  const failedEdit = input.editResults.find((result) => result.status !== 'applied');
  if (failedEdit) {
    return {
      reason: `Scoped edit application failed for ${failedEdit.path}: ${failedEdit.reason ?? failedEdit.status}`,
      requiredBeforeApply: input.editPreviewRequired,
      state: 'rejected',
    };
  }

  if (input.approvalDecision?.decision === 'rejected') {
    return {
      reason: `Scoped edit preview rejected by ${input.approvalDecision.reviewer}: ${input.approvalDecision.reason}`,
      requiredBeforeApply: input.editPreviewRequired,
      state: 'rejected',
    };
  }

  if (input.blockedReasons.length > 0) {
    return {
      reason: `Preflight blocked scoped edits: ${input.blockedReasons.join('; ')}`,
      requiredBeforeApply: input.editPreviewRequired,
      state: 'rejected',
    };
  }

  if (input.approvalDecision?.decision === 'approved') {
    return {
      reason: `Scoped edit preview approved by ${input.approvalDecision.reviewer}: ${input.approvalDecision.reason}`,
      requiredBeforeApply: input.editPreviewRequired,
      state: 'approved',
    };
  }

  if (input.editResults.length > 0) {
    return {
      reason: 'Scoped edits were applied after validation and preflight.',
      requiredBeforeApply: input.editPreviewRequired,
      state: 'approved',
    };
  }

  if (input.editPreviews.length > 0) {
    return {
      reason: 'Scoped edit preview is ready for human or Cowork approval before applying.',
      requiredBeforeApply: input.editPreviewRequired,
      state: 'needs_approval',
    };
  }

  return {
    reason: 'Scoped edits are declared but have not been previewed or applied yet.',
    requiredBeforeApply: input.editPreviewRequired,
    state: 'draft',
  };
}

function planStepToWorkflowType(stepId: string): AgenticCodingWorkflowNodeType {
  if (['contract', 'workspace-rules', 'git-preflight', 'safety-gate'].includes(stepId)) {
    return 'gate';
  }

  if (['understanding', 'behavior-lock'].includes(stepId)) {
    return 'analysis';
  }

  if (['edit-proposal', 'edit-preview', 'approval-decision'].includes(stepId)) {
    return 'approval';
  }

  if (stepId === 'scoped-edit') {
    return 'edit';
  }

  if (stepId === 'verification') {
    return 'verification';
  }

  return 'handoff';
}

function buildWorkflowReport(plan: AgenticCodingPlanStep[]): AgenticCodingWorkflowReport {
  const nodes = plan.map((step) => ({
    detail: step.detail,
    id: step.id,
    label: step.title,
    status: step.status,
    type: planStepToWorkflowType(step.id),
  }));

  const edges = plan.slice(0, -1).map((step, index) => {
    const nextStep = plan[index + 1] ?? step;
    return {
      animated: true,
      id: `edge-${step.id}-${nextStep.id}`,
      source: step.id,
      target: nextStep.id,
    };
  });

  const blockedNodeIds = plan
    .filter((step) => step.status === 'blocked')
    .map((step) => step.id);
  const completedNodeIds = plan
    .filter((step) => step.status === 'completed' || step.status === 'skipped')
    .map((step) => step.id);
  const nodeErrors = plan
    .filter((step) => step.status === 'blocked')
    .map((step) => ({
      message: step.detail,
      nodeId: step.id,
    }));
  const lastCompletedIndex = plan.findLastIndex((step) =>
    step.status === 'completed' || step.status === 'skipped'
  );
  const activeNodeId =
    blockedNodeIds[0]
    ?? plan.slice(lastCompletedIndex + 1).find((step) =>
      step.status !== 'completed' && step.status !== 'skipped'
    )?.id
    ?? plan.find((step) => step.status !== 'completed' && step.status !== 'skipped')?.id;

  return {
    activeNodeId,
    blockedNodeIds,
    completedNodeIds,
    edges,
    nodeErrors,
    nodes,
  };
}

function workflowNodeKind(node: AgenticCodingWorkflowNode): 'trigger' | 'action' | 'logic' {
  if (node.id === 'contract') {
    return 'trigger';
  }

  return node.type === 'approval' ? 'logic' : 'action';
}

function proposalLoopCanvasNodeKind(
  node: AgenticCodingWorkflowNode,
  index: number,
): 'trigger' | 'action' | 'logic' {
  if (index === 0) {
    return 'trigger';
  }

  return node.type === 'approval' ? 'logic' : 'action';
}

function workflowNodeIcon(node: { type: AgenticCodingWorkflowNodeType }): string {
  switch (node.type) {
    case 'gate':
      return 'ShieldCheck';
    case 'analysis':
      return 'Search';
    case 'approval':
      return 'ClipboardCheck';
    case 'edit':
      return 'PenTool';
    case 'verification':
      return 'CheckCircle';
    case 'handoff':
      return 'Archive';
  }
}

export function buildAgenticCodingProposalLoopCanvas(
  loop: AgenticCodingProposalLoopSnapshot,
): AgenticCodingProposalLoopCanvas {
  return {
    activeNodeId: loop.activeStepId,
    blockedNodeIds: loop.blockedStepIds,
    completedNodeIds: loop.completedStepIds,
    edges: loop.edges.map((edge) => ({
      animated: true,
      id: edge.id,
      source: edge.source,
      style: { stroke: '#14b8a6', strokeWidth: 2 },
      target: edge.target,
    })),
    generatedAt: loop.generatedAt,
    kind: 'agentic-coding-proposal-loop-canvas',
    nodes: loop.nodes.map((node, index) => ({
      data: {
        agenticType: node.type,
        description: node.detail,
        errorMessages: loop.events
          .filter((event) => event.stepId === node.id && event.severity === 'error')
          .map((event) => event.message),
        iconName: workflowNodeIcon(node),
        label: node.label,
        status: node.status,
        type: proposalLoopCanvasNodeKind(node, index),
      },
      id: node.id,
      position: { x: 250, y: 50 + index * 150 },
      type: 'customNode',
    })),
    schemaVersion: 1,
    source: {
      ...(loop.activeStepId ? { activeStepId: loop.activeStepId } : {}),
      approvalState: loop.source.approvalState,
      repo: loop.source.repo,
      status: loop.source.status,
      taskFile: loop.source.taskFile,
    },
  };
}

export function buildAgenticCodingWorkflowCanvas(
  report: AgenticCodingRunReport,
): AgenticCodingWorkflowCanvas {
  return {
    activeNodeId: report.workflow.activeNodeId,
    blockedNodeIds: report.workflow.blockedNodeIds,
    completedNodeIds: report.workflow.completedNodeIds,
    edges: report.workflow.edges.map((edge) => ({
      animated: true,
      id: edge.id,
      source: edge.source,
      style: { stroke: '#8b5cf6', strokeWidth: 2 },
      target: edge.target,
    })),
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-workflow-canvas',
    nodeErrors: report.workflow.nodeErrors,
    nodes: report.workflow.nodes.map((node, index) => ({
      data: {
        agenticType: node.type,
        description: node.detail,
        errorMessages: report.workflow.nodeErrors
          .filter((error) => error.nodeId === node.id)
          .map((error) => error.message),
        iconName: workflowNodeIcon(node),
        label: node.label,
        status: node.status,
        type: workflowNodeKind(node),
      },
      id: node.id,
      position: { x: 250, y: 50 + index * 150 },
      type: 'customNode',
    })),
    schemaVersion: 1,
    source: {
      approvalState: report.approval.state,
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
  };
}

export function buildAgenticCodingWorkflowBuilderProposalCanvas(
  report: AgenticCodingRunReport,
): AgenticCodingWorkflowBuilderProposalCanvas | undefined {
  if (!report.workflowBuilderProposal) {
    return undefined;
  }

  return {
    edges: report.workflowBuilderProposal.edges.map((edge, index) => ({
      animated: true,
      id: `proposal-edge-${edge.source}-${edge.target}-${index}`,
      source: edge.source,
      style: { stroke: '#06b6d4', strokeWidth: 2 },
      target: edge.target,
    })),
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-workflow-builder-proposal-canvas',
    nodes: report.workflowBuilderProposal.nodes.map((node, index) => ({
      data: {
        agenticType: node.agenticType,
        description: node.description,
        errorMessages: [],
        iconName: workflowNodeIcon({ type: node.agenticType }),
        label: node.label,
        status: 'pending',
        type: node.type,
      },
      id: node.id,
      position: { x: 250, y: 50 + index * 150 },
      type: 'customNode',
    })),
    schemaVersion: 1,
    source: {
      proposalFile: report.workflowBuilderProposal.file,
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
    summary: report.workflowBuilderProposal.summary,
  };
}

export function buildAgenticCodingWorkflowProgressSnapshot(
  report: AgenticCodingRunReport,
): AgenticCodingWorkflowProgressSnapshot {
  const statusCounts = report.workflow.nodes.reduce(
    (counts, node) => ({
      ...counts,
      [node.status]: counts[node.status] + 1,
    }),
    {
      blocked: 0,
      completed: 0,
      pending: 0,
      ready: 0,
      skipped: 0,
      total: report.workflow.nodes.length,
    } satisfies AgenticCodingWorkflowProgressSnapshot['counts'],
  );
  const firstNodeError = report.workflow.nodeErrors[0];
  const activeNode = report.workflow.nodes.find((node) => node.id === report.workflow.activeNodeId);
  const nextAction: AgenticCodingWorkflowProgressSnapshot['nextAction'] = firstNodeError
    ? {
      message: firstNodeError.message,
      nodeId: firstNodeError.nodeId,
      type: 'inspect_blocker',
    }
    : report.approval.state === 'needs_approval'
      ? {
        message: 'Review the scoped edit preview before applying changes.',
        nodeId: 'edit-preview',
        type: 'approve_preview',
      }
      : activeNode
        ? {
          message: `Continue with: ${activeNode.label}.`,
          nodeId: activeNode.id,
          type: 'continue',
        }
        : {
          message: 'Workflow has no pending action.',
          type: 'complete',
        };

  return {
    activeNodeId: report.workflow.activeNodeId,
    approvalState: report.approval.state,
    blockedNodeIds: report.workflow.blockedNodeIds,
    completedNodeIds: report.workflow.completedNodeIds,
    counts: statusCounts,
    fleet: report.fleet,
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-workflow-progress',
    nextAction,
    nodeErrors: report.workflow.nodeErrors,
    nodes: report.workflow.nodes.map((node) => ({
      errorMessages: report.workflow.nodeErrors
        .filter((error) => error.nodeId === node.id)
        .map((error) => error.message),
      id: node.id,
      label: node.label,
      status: node.status,
      type: node.type,
    })),
    schemaVersion: 1,
    source: {
      fleetMode: report.fleet.mode,
      fleetPolicy: report.fleet.policy,
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
  };
}

function workflowEventSeverity(
  node: AgenticCodingWorkflowNode,
  activeNodeId?: string,
): AgenticCodingWorkflowEventSeverity {
  if (node.status === 'blocked') {
    return 'error';
  }

  if (node.status === 'completed' || node.status === 'skipped') {
    return 'success';
  }

  return node.id === activeNodeId ? 'warning' : 'info';
}

export function buildAgenticCodingWorkflowEventsSnapshot(
  report: AgenticCodingRunReport,
): AgenticCodingWorkflowEventsSnapshot {
  return {
    activeNodeId: report.workflow.activeNodeId,
    events: report.workflow.nodes.map((node, index) => {
      const errorMessages = report.workflow.nodeErrors
        .filter((error) => error.nodeId === node.id)
        .map((error) => error.message);

      return {
        active: node.id === report.workflow.activeNodeId,
        id: `workflow-event-${String(index + 1).padStart(2, '0')}-${node.id}`,
        message: errorMessages.length > 0 ? errorMessages.join('; ') : node.detail,
        nodeId: node.id,
        nodeType: node.type,
        sequence: index + 1,
        severity: workflowEventSeverity(node, report.workflow.activeNodeId),
        status: node.status,
      };
    }),
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-workflow-events',
    schemaVersion: 1,
    source: {
      approvalState: report.approval.state,
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
  };
}

function proposalLoopCommand(args: string[]): AgenticCodingProposalLoopCommand {
  return {
    args,
    executable: 'buddy',
  };
}

function proposalLoopStepStatus(input: {
  blocked?: boolean;
  completed?: boolean;
  ready?: boolean;
}): AgenticCodingPlanStepStatus {
  if (input.blocked) {
    return 'blocked';
  }

  if (input.completed) {
    return 'completed';
  }

  return input.ready ? 'ready' : 'pending';
}

function proposalLoopEventSeverity(
  step: AgenticCodingProposalLoopStep,
  activeStepId?: string,
): AgenticCodingWorkflowEventSeverity {
  if (step.status === 'blocked') {
    return 'error';
  }

  if (step.status === 'completed' || step.status === 'skipped') {
    return 'success';
  }

  return step.id === activeStepId ? 'warning' : 'info';
}

function proposalLoopEventMessage(
  step: AgenticCodingProposalLoopStep,
  nextAction: AgenticCodingProposalLoopSnapshot['nextAction'],
): string {
  if (step.id === nextAction.stepId) {
    return nextAction.message;
  }

  switch (step.status) {
    case 'blocked':
      return `${step.label} is blocked.`;
    case 'completed':
      return `${step.label} completed.`;
    case 'ready':
      return `${step.label} is ready.`;
    case 'skipped':
      return `${step.label} skipped.`;
    case 'pending':
      return `${step.label} is pending.`;
  }
}

function proposalLoopNodeType(stepId: string): AgenticCodingWorkflowNodeType {
  switch (stepId) {
    case 'prepare-edit-proposal-prompt':
    case 'produce-edit-proposal':
    case 'review-edit-proposal':
      return 'analysis';
    case 'preview-scoped-edits':
    case 'apply-approved-edits':
      return 'edit';
    case 'review-preview':
      return 'approval';
    case 'run-verification':
      return 'verification';
    case 'handoff':
      return 'handoff';
    default:
      return 'analysis';
  }
}

function buildProposalLoopNodes(
  steps: AgenticCodingProposalLoopStep[],
): AgenticCodingWorkflowNode[] {
  return steps.map((step) => ({
    detail: step.safety.join(' '),
    id: step.id,
    label: step.label,
    status: step.status,
    type: proposalLoopNodeType(step.id),
  }));
}

function buildProposalLoopEdges(
  steps: AgenticCodingProposalLoopStep[],
): AgenticCodingWorkflowEdge[] {
  const edges: AgenticCodingWorkflowEdge[] = [];
  for (let index = 1; index < steps.length; index += 1) {
    const source = steps[index - 1];
    const step = steps[index];
    if (!source || !step) continue; // bounds guarantee both defined
    edges.push({
      animated: true,
      id: `proposal-loop-edge-${source.id}-${step.id}`,
      source: source.id,
      target: step.id,
    });
  }
  return edges;
}

function buildProposalLoopNextAction(
  report: AgenticCodingRunReport,
): AgenticCodingProposalLoopSnapshot['nextAction'] {
  const firstNodeError = report.workflow.nodeErrors[0];
  if (firstNodeError) {
    return {
      message: firstNodeError.message,
      stepId: firstNodeError.nodeId,
      type: 'inspect_blocker',
    };
  }

  const declaredEdits = report.contract?.edits.length ?? 0;
  const previewedEdits = report.editPreviews.filter((preview) => preview.status === 'previewed').length;
  const appliedEdits = report.editResults.filter((result) => result.status === 'applied').length;
  const hasVerificationCommands = (report.contract?.verification.length ?? 0) > 0;

  if (declaredEdits === 0) {
    return {
      message: 'Generate a controlled edit proposal JSON from the bundled prompt.',
      stepId: 'produce-edit-proposal',
      type: 'generate_edit_proposal',
    };
  }

  const editProposalErrors = report.validationErrors.filter((error) => error.startsWith('editProposalFile:'));
  if (editProposalErrors.length > 0) {
    return {
      message: 'Fix the controlled edit proposal JSON before previewing.',
      stepId: 'review-edit-proposal',
      type: 'fix_edit_proposal',
    };
  }

  if (report.editProposal && previewedEdits === 0) {
    return {
      message: 'Review the controlled edit proposal output before previewing.',
      stepId: 'review-edit-proposal',
      type: 'review_edit_proposal',
    };
  }

  if (previewedEdits === 0) {
    return {
      message: 'Preview the controlled edit proposal before requesting approval.',
      stepId: 'preview-scoped-edits',
      type: 'preview_edits',
    };
  }

  if (report.approval.state === 'needs_approval') {
    return {
      message: 'Review the scoped edit preview and write an approval decision JSON file.',
      stepId: 'review-preview',
      type: 'review_preview',
    };
  }

  if (report.approval.state === 'approved' && appliedEdits === 0) {
    return {
      message: 'Apply the approved scoped edits through the runner.',
      stepId: 'apply-approved-edits',
      type: 'apply_approved_edits',
    };
  }

  if (appliedEdits > 0 && hasVerificationCommands && report.verification.length === 0) {
    return {
      message: 'Run the declared verification commands after the approved edit.',
      stepId: 'run-verification',
      type: 'run_verification',
    };
  }

  return {
    message: 'Prepare the final handoff with report, workflow progress, and approval evidence.',
    stepId: 'handoff',
    type: 'handoff',
  };
}

export function deriveAgenticCodingProposalLoopArtifacts(
  proposalLoopFile: string,
): AgenticCodingProposalLoopArtifacts {
  const baseDir = path.dirname(path.resolve(proposalLoopFile));

  return {
    applyReportFile: path.join(baseDir, 'apply-report.json'),
    approvalDecisionFile: path.join(baseDir, 'approval-decision.json'),
    approvalDecisionPromptFile: path.join(baseDir, 'approval-decision-prompt.md'),
    approvalFile: path.join(baseDir, 'approval-state.json'),
    editProposalFile: path.join(baseDir, 'edit-proposal.json'),
    editProposalProducerDispatchFile: path.join(baseDir, 'edit-proposal-producer-dispatch.json'),
    editProposalReviewFile: path.join(baseDir, 'edit-proposal-review.json'),
    previewReportFile: path.join(baseDir, 'preview-report.json'),
    proposalPromptFile: path.join(baseDir, 'edit-proposal-prompt.md'),
    workflowEventsFile: path.join(baseDir, 'workflow-events.json'),
    workflowProgressFile: path.join(baseDir, 'workflow-progress.json'),
  };
}

export function deriveAgenticCodingProposalLoopArtifactBundlePaths(
  proposalLoopArtifactsDir: string,
): AgenticCodingProposalLoopArtifactBundlePaths {
  const baseDir = path.resolve(proposalLoopArtifactsDir);

  return {
    ...deriveAgenticCodingProposalLoopArtifacts(path.join(baseDir, 'proposal-loop.json')),
    artifactBundleFile: path.join(baseDir, 'artifact-bundle.json'),
    editProposalRequestFile: path.join(baseDir, 'edit-proposal-request.json'),
    proposalLoopNextActionFile: path.join(baseDir, 'proposal-loop-next-action.json'),
    proposalLoopCanvasFile: path.join(baseDir, 'proposal-loop-canvas.json'),
    proposalLoopFile: path.join(baseDir, 'proposal-loop.json'),
    seedReportFile: path.join(baseDir, 'seed-report.json'),
  };
}

export function buildAgenticCodingProposalLoopSnapshot(
  report: AgenticCodingRunReport,
  artifacts: AgenticCodingProposalLoopArtifacts,
): AgenticCodingProposalLoopSnapshot {
  const declaredEdits = report.contract?.edits.length ?? 0;
  const hasControlledEdits = declaredEdits > 0;
  const previewBlocked = report.editPreviews.some((preview) => preview.status !== 'previewed');
  const previewCompleted = report.editPreviews.length > 0 && !previewBlocked;
  const applyBlocked = report.editResults.some((result) => result.status !== 'applied');
  const applyCompleted = report.editResults.length > 0 && !applyBlocked;
  const verificationBlocked = report.verification.some((result) => result.status !== 'passed');
  const verificationCompleted = report.verification.length > 0 && !verificationBlocked;
  const hasVerificationCommands = (report.contract?.verification.length ?? 0) > 0;
  const blockedByPreflight = report.workflow.nodeErrors.length > 0;
  const editProposalBlocked = report.validationErrors.some((error) => error.startsWith('editProposalFile:'));
  const steps: AgenticCodingProposalLoopStep[] = [
    {
      command: proposalLoopCommand([
        'autonomous-code',
        '--task-file',
        report.taskFile,
        '--proposal-prompt-file',
        artifacts.proposalPromptFile,
        '--json',
      ]),
      id: 'prepare-edit-proposal-prompt',
      inputArtifacts: [report.taskFile],
      label: 'Prepare edit proposal prompt',
      outputArtifacts: [artifacts.proposalPromptFile],
      safety: [
        'Writes only a prompt artifact.',
        'Does not modify repository files.',
      ],
      status: proposalLoopStepStatus({
        blocked: !report.contract,
        completed: Boolean(report.contract),
      }),
    },
    {
      id: 'produce-edit-proposal',
      inputArtifacts: [artifacts.proposalPromptFile],
      label: 'Produce controlled edit proposal JSON',
      outputArtifacts: [artifacts.editProposalProducerDispatchFile, artifacts.editProposalFile],
      safety: [
        'Producer dispatch is data only.',
        'Agent output is data only.',
        'Runner validates paths, operation type, and expected occurrences before any write.',
      ],
      status: proposalLoopStepStatus({
        blocked: blockedByPreflight && !hasControlledEdits,
        completed: hasControlledEdits,
        ready: Boolean(report.contract),
      }),
    },
    {
      command: proposalLoopCommand([
        'autonomous-code',
        '--task-file',
        report.taskFile,
        '--edit-proposal-file',
        artifacts.editProposalFile,
        '--edit-proposal-review-file',
        artifacts.editProposalReviewFile,
        '--json',
      ]),
      id: 'review-edit-proposal',
      inputArtifacts: [report.taskFile, artifacts.editProposalFile],
      label: 'Review controlled edit proposal',
      outputArtifacts: [artifacts.editProposalReviewFile],
      safety: [
        'Validates producer output only.',
        'Does not preview, apply, approve, or run verification commands.',
      ],
      status: proposalLoopStepStatus({
        blocked: editProposalBlocked,
        completed: hasControlledEdits && !editProposalBlocked && (!report.editProposal || previewCompleted),
        ready: Boolean(report.editProposal) && !previewCompleted,
      }),
    },
    {
      command: proposalLoopCommand([
        'autonomous-code',
        '--task-file',
        report.taskFile,
        '--edit-proposal-file',
        artifacts.editProposalFile,
        '--preview-edits',
        '--approval-file',
        artifacts.approvalFile,
        '--approval-decision-prompt-file',
        artifacts.approvalDecisionPromptFile,
        '--workflow-progress-file',
        artifacts.workflowProgressFile,
        '--workflow-events-file',
        artifacts.workflowEventsFile,
        '--report-file',
        artifacts.previewReportFile,
        '--json',
      ]),
      id: 'preview-scoped-edits',
      inputArtifacts: [report.taskFile, artifacts.editProposalFile, artifacts.editProposalReviewFile],
      label: 'Preview scoped edits',
      outputArtifacts: [
        artifacts.previewReportFile,
        artifacts.approvalFile,
        artifacts.approvalDecisionPromptFile,
        artifacts.workflowProgressFile,
        artifacts.workflowEventsFile,
      ],
      safety: [
        'Runs in preview mode only.',
        'Produces approval and workflow artifacts before any apply.',
      ],
      status: proposalLoopStepStatus({
        blocked: previewBlocked,
        completed: previewCompleted,
        ready: hasControlledEdits && (!report.editProposal || previewCompleted),
      }),
    },
    {
      id: 'review-preview',
      inputArtifacts: [artifacts.approvalFile, artifacts.approvalDecisionPromptFile],
      label: 'Review preview and write approval decision',
      outputArtifacts: [artifacts.approvalDecisionFile],
      safety: [
        'Approval decision is JSON data only.',
        'A rejected or missing decision blocks apply when approval is required.',
      ],
      status: proposalLoopStepStatus({
        blocked: report.approval.state === 'rejected',
        completed: report.approval.state === 'approved',
        ready: report.approval.state === 'needs_approval',
      }),
    },
    {
      command: proposalLoopCommand([
        'autonomous-code',
        '--task-file',
        report.taskFile,
        '--edit-proposal-file',
        artifacts.editProposalFile,
        '--approval-decision-file',
        artifacts.approvalDecisionFile,
        '--require-approval',
        '--apply-edits',
        '--run-verification',
        '--report-file',
        artifacts.applyReportFile,
        '--json',
      ]),
      id: 'apply-approved-edits',
      inputArtifacts: [report.taskFile, artifacts.editProposalFile, artifacts.approvalDecisionFile],
      label: 'Apply approved scoped edits',
      outputArtifacts: [artifacts.applyReportFile],
      safety: [
        'Requires an approved decision file.',
        'Runner previews again before applying.',
        'Writes only validated replace_text edits inside allowedPaths.',
      ],
      status: proposalLoopStepStatus({
        blocked: applyBlocked || report.approval.state === 'rejected',
        completed: applyCompleted,
        ready: report.approval.state === 'approved',
      }),
    },
    {
      command: proposalLoopCommand([
        'autonomous-code',
        '--task-file',
        report.taskFile,
        '--edit-proposal-file',
        artifacts.editProposalFile,
        '--approval-decision-file',
        artifacts.approvalDecisionFile,
        '--require-approval',
        '--apply-edits',
        '--run-verification',
        '--report-file',
        artifacts.applyReportFile,
        '--json',
      ]),
      id: 'run-verification',
      inputArtifacts: [artifacts.applyReportFile],
      label: 'Run declared verification',
      outputArtifacts: [artifacts.applyReportFile],
      safety: [
        'Runs only commands declared in the task contract.',
        'Command validator still blocks dangerous verification commands.',
      ],
      status: proposalLoopStepStatus({
        blocked: verificationBlocked,
        completed: verificationCompleted,
        ready: applyCompleted && hasVerificationCommands,
      }),
    },
    {
      id: 'handoff',
      inputArtifacts: [
        artifacts.previewReportFile,
        artifacts.applyReportFile,
        artifacts.workflowProgressFile,
        artifacts.workflowEventsFile,
      ],
      label: 'Handoff evidence',
      outputArtifacts: [],
      safety: [
        'Summarizes reports and artifacts.',
        'Does not push, deploy, or mutate unrelated files.',
      ],
      status: proposalLoopStepStatus({
        completed: report.status === 'verified',
        ready: report.status === 'edited',
      }),
    },
  ];
  const nextAction = buildProposalLoopNextAction(report);
  const activeStepId = nextAction.stepId;
  const counts = steps.reduce(
    (summary, step) => ({
      ...summary,
      [step.status]: summary[step.status] + 1,
    }),
    {
      blocked: 0,
      completed: 0,
      pending: 0,
      ready: 0,
      skipped: 0,
      total: steps.length,
    } satisfies AgenticCodingProposalLoopSnapshot['counts'],
  );
  const nodes = buildProposalLoopNodes(steps);

  return {
    ...(nextAction.stepId ? { activeStepId: nextAction.stepId } : {}),
    artifacts,
    blockedStepIds: steps.filter((step) => step.status === 'blocked').map((step) => step.id),
    completedStepIds: steps.filter((step) => step.status === 'completed').map((step) => step.id),
    counts,
    edges: buildProposalLoopEdges(steps),
    events: steps.map((step, index) => ({
      active: step.id === activeStepId,
      id: `proposal-loop-event-${step.id}`,
      message: proposalLoopEventMessage(step, nextAction),
      sequence: index + 1,
      severity: proposalLoopEventSeverity(step, activeStepId),
      status: step.status,
      stepId: step.id,
    })),
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-proposal-loop',
    nextAction,
    nodes,
    prompts: {
      approvalDecision: renderAgenticCodingApprovalDecisionPrompt(report),
      editProposal: renderAgenticCodingEditProposalPrompt(report, { includeDirtyFiles: true }),
    },
    schemaVersion: 1,
    source: {
      ...(report.workflow.activeNodeId ? { activeNodeId: report.workflow.activeNodeId } : {}),
      approvalState: report.approval.state,
      fleetMode: report.fleet.mode,
      fleetPolicy: report.fleet.policy,
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
    steps,
  };
}

export function buildAgenticCodingEditProposalRequest(
  report: AgenticCodingRunReport,
  artifacts: AgenticCodingProposalLoopArtifactBundlePaths,
): AgenticCodingEditProposalRequest {
  const loop = buildAgenticCodingProposalLoopSnapshot(report, artifacts);

  return {
    generatedAt: report.generatedAt,
    input: {
      proposalPromptFile: artifacts.proposalPromptFile,
      taskFile: report.taskFile,
    },
    instructions: [
      'Read the proposal prompt file.',
      'Inspect only the repository files needed to produce a bounded proposal.',
      'Write only valid JSON to the edit proposal file.',
      'Do not modify repository files directly.',
      'Do not run shell commands, push, deploy, delete, rename, or rewrite broad areas.',
    ],
    kind: 'agentic-coding-edit-proposal-request',
    output: {
      editProposalFile: artifacts.editProposalFile,
      schema: editProposalOutputSchema(),
    },
    safety: [
      'This request is data-only and never applies edits by itself.',
      'The runner validates edit paths, operation type, and occurrence counts.',
      'A later preview and approval decision are still required before apply.',
    ],
    schemaVersion: 1,
    source: {
      ...(loop.activeStepId ? { activeStepId: loop.activeStepId } : {}),
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
  };
}

function editProposalOutputSchema(): Record<string, unknown> {
  return {
    summary: 'Short description of the intended change.',
    producer: 'agent-name-or-role',
    risks: ['Known risks or "none".'],
    verificationNotes: ['Commands or checks that should prove the change.'],
    edits: [{
      expectedOccurrences: 1,
      find: 'exact existing text to replace',
      path: 'relative/path/inside/allowedPaths',
      replace: 'replacement text',
      type: 'replace_text',
    }],
  };
}

function buildAgenticCodingFleetCollaborationPlan(input: {
  contract?: AgenticCodingTaskContract;
  repo: string;
  taskFile: string;
}): AgenticCodingFleetCollaborationPlan {
  const policy = input.contract?.fleetPolicy ?? 'none';

  if (policy === 'none') {
    return {
      allowedTools: [],
      chainRoles: [],
      mode: 'disabled',
      policy,
      safety: [
        'Fleet collaboration is disabled for this task contract.',
      ],
    };
  }

  const chainRoles: FleetDispatchProfile[] = policy === 'read-only-help'
    ? ['research', 'review', 'safe']
    : ['research', 'code', 'review', 'safe'];
  const collaborationPrompt = [
    'Agentic Coding Cell collaboration request.',
    `Task: ${input.contract?.task ?? input.taskFile}`,
    `Repo: ${input.repo}`,
    `Allowed paths: ${input.contract?.allowedPaths.join(', ') ?? '(unknown)'}`,
    `Verification commands: ${input.contract?.verification.join(' | ') ?? '(unknown)'}`,
    '',
    'Produce advisory output only. Do not modify files, run shell commands, push, deploy, or approve changes.',
    'The local runner remains the only authority for validating proposals, previewing edits, applying edits, and running verification.',
  ].join('\n');

  return {
    allowedTools: ['route_peer', 'peer_chain'],
    chainRoles,
    invocation: {
      args: {
        chainRoles,
        privacyTag: 'sensitive',
        prompt: collaborationPrompt,
        stageTimeoutMs: 120_000,
      },
      tool: 'peer_chain',
    },
    mode: policy === 'read-only-help' ? 'read_only_help' : 'data_only_delegated_slices',
    policy,
    safety: [
      'Fleet peers are advisory collaborators only.',
      'Peer output must be converted into the controlled edit-proposal JSON schema before the runner can use it.',
      'Preview, approval, apply, verification, push, deploy, and file writes stay runner-owned.',
    ],
  };
}

export function buildAgenticCodingEditProposalProducerDispatch(
  report: AgenticCodingRunReport,
  artifacts: AgenticCodingProposalLoopArtifacts,
): AgenticCodingEditProposalProducerDispatch {
  const loop = buildAgenticCodingProposalLoopSnapshot(report, artifacts);
  const maxToolRounds = report.contract?.maxToolRounds ?? 50;
  const fleet = report.fleet ?? buildAgenticCodingFleetCollaborationPlan({
    contract: report.contract,
    repo: report.repo,
    taskFile: report.taskFile,
  });

  return {
    allowedTools: [
      'file_read',
      'rg',
      'git_status',
      ...fleet.allowedTools,
    ],
    currentState: {
      ...(loop.activeStepId ? { activeStepId: loop.activeStepId } : {}),
      approvalState: report.approval.state,
      workflow: report.workflow,
    },
    disallowedActions: [
      'apply_patch',
      'file_write',
      'shell_exec',
      'delete_file',
      'move_file',
      'push',
      'deploy',
    ],
    generatedAt: report.generatedAt,
    fleet,
    input: {
      proposalPromptFile: artifacts.proposalPromptFile,
      repo: report.repo,
      taskFile: report.taskFile,
    },
    kind: 'agentic-coding-edit-proposal-producer-dispatch',
    messages: [
      {
        content: [
          'You are Code Buddy\'s edit-proposal producer.',
          'Read the user prompt, inspect only the bounded repository context needed, and return data only.',
          'Do not modify files, run broad shell commands, push, deploy, or approve your own output.',
          ...(report.contract ? [
            '',
            renderCodexAutonomyDirective(report.contract, { mode: 'edit-proposal' }),
          ] : []),
          ...(fleet.mode !== 'disabled' ? [
            '',
            '=== Fleet collaboration policy ===',
            `Policy: ${fleet.policy}`,
            `Mode: ${fleet.mode}`,
            `Recommended chain roles: ${fleet.chainRoles.join(' -> ')}`,
            `Recommended tool call: ${fleet.invocation?.tool ?? 'none'} ${JSON.stringify(fleet.invocation?.args ?? {})}`,
            ...fleet.safety.map((note) => `- ${note}`),
          ] : []),
          ...(report.codeexplorerEvidence ? [
            '',
            '=== CodeExplorer Context & Insights ===',
            `Likely Files to Edit: ${JSON.stringify(report.codeexplorerEvidence.likelyFiles)}`,
            `Dependent Symbols: ${JSON.stringify(report.codeexplorerEvidence.dependentSymbols)}`,
            `Tests to Watch: ${JSON.stringify(report.codeexplorerEvidence.testsToWatch)}`,
            `Notes: ${report.codeexplorerEvidence.notes || 'None'}`
          ] : []),
          ...(report.worldModelInvariants ? [
            '',
            '=== World Model Invariants ===',
            `Architecture: ${JSON.stringify(report.worldModelInvariants.architecture)}`,
            `Invariants: ${JSON.stringify(report.worldModelInvariants.invariants)}`
          ] : [])
        ].join('\n'),
        role: 'system',
      },
      {
        content: renderAgenticCodingEditProposalPrompt(report, { includeDirtyFiles: true }),
        role: 'user',
      },
    ],
    output: {
      editProposalFile: artifacts.editProposalFile,
      reviewCommand: proposalLoopCommand([
        'autonomous-code',
        '--task-file',
        report.taskFile,
        '--edit-proposal-file',
        artifacts.editProposalFile,
        '--edit-proposal-review-file',
        artifacts.editProposalReviewFile,
        '--json',
      ]),
      schema: editProposalOutputSchema(),
    },
    runPolicy: {
      cwd: report.repo,
      maxToolRounds,
      mode: 'data_only_edit_proposal',
    },
    safety: [
      'This dispatch is an invocation boundary only; it does not execute an agent.',
      'The producer may inspect files but must write only the edit proposal JSON artifact.',
      'The review command validates producer output before preview or apply.',
    ],
    schemaVersion: 1,
    source: {
      ...(loop.activeStepId ? { activeStepId: loop.activeStepId } : {}),
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
  };
}

function proposalLoopRunState(
  step: AgenticCodingProposalLoopStep | undefined,
): AgenticCodingProposalLoopRunState {
  if (!step || step.status === 'blocked') {
    return 'blocked';
  }

  if (step.command && step.status === 'ready') {
    return 'ready_command';
  }

  if (step.status === 'ready') {
    return 'human_input_required';
  }

  return 'pending';
}

function proposalLoopCommandArgText(arg: string): string {
  if (/^[A-Za-z0-9._:/\\=@-]+$/.test(arg)) {
    return arg;
  }

  return JSON.stringify(arg);
}

function proposalLoopCommandText(command: AgenticCodingProposalLoopCommand): string {
  return [command.executable, ...command.args].map(proposalLoopCommandArgText).join(' ');
}

function proposalLoopNextActionUi(input: {
  activeStep: AgenticCodingProposalLoopStep | undefined;
  nextAction: AgenticCodingProposalLoopSnapshot['nextAction'];
  runState: AgenticCodingProposalLoopRunState;
}): AgenticCodingProposalLoopNextActionUi {
  const artifactHints = {
    inputArtifacts: input.activeStep?.inputArtifacts ?? [],
    outputArtifacts: input.activeStep?.outputArtifacts ?? [],
  };
  const stepLabel = input.activeStep?.label ?? input.nextAction.type.replace(/_/g, ' ');

  if (input.runState === 'ready_command' && input.activeStep?.command) {
    return {
      artifactHints,
      primaryAction: {
        commandText: proposalLoopCommandText(input.activeStep.command),
        enabled: true,
        label: `Run: ${stepLabel}`,
        type: 'run_command',
      },
      statusText: input.nextAction.message,
    };
  }

  if (input.runState === 'human_input_required') {
    return {
      artifactHints,
      primaryAction: {
        disabledReason: input.nextAction.message,
        enabled: false,
        label: `Review: ${stepLabel}`,
        type: 'human_review',
      },
      statusText: input.nextAction.message,
    };
  }

  if (input.runState === 'blocked') {
    return {
      artifactHints,
      primaryAction: {
        disabledReason: input.nextAction.message,
        enabled: false,
        label: 'Inspect blocker',
        type: 'inspect_blocker',
      },
      statusText: input.nextAction.message,
    };
  }

  return {
    artifactHints,
    primaryAction: {
      disabledReason: input.nextAction.message,
      enabled: false,
      label: `Wait: ${stepLabel}`,
      type: 'wait',
    },
    statusText: input.nextAction.message,
  };
}

export function buildAgenticCodingProposalLoopNextActionSnapshot(
  report: AgenticCodingRunReport,
  artifacts: AgenticCodingProposalLoopArtifacts,
): AgenticCodingProposalLoopNextActionSnapshot {
  const loop = buildAgenticCodingProposalLoopSnapshot(report, artifacts);
  const activeStep = loop.steps.find((step) => step.id === loop.nextAction.stepId);
  const runState = proposalLoopRunState(activeStep);

  return {
    ...(activeStep
      ? {
        activeStep: {
          ...(activeStep.command ? { command: activeStep.command } : {}),
          id: activeStep.id,
          inputArtifacts: activeStep.inputArtifacts,
          label: activeStep.label,
          outputArtifacts: activeStep.outputArtifacts,
          safety: activeStep.safety,
          status: activeStep.status,
        },
      }
      : {}),
    artifacts,
    canRunCommand: runState === 'ready_command',
    counts: loop.counts,
    generatedAt: loop.generatedAt,
    kind: 'agentic-coding-proposal-loop-next-action',
    nextAction: loop.nextAction,
    runState,
    schemaVersion: 1,
    source: {
      ...(loop.activeStepId ? { activeStepId: loop.activeStepId } : {}),
      approvalState: loop.source.approvalState,
      repo: loop.source.repo,
      status: loop.source.status,
      taskFile: loop.source.taskFile,
    },
    ui: proposalLoopNextActionUi({
      activeStep,
      nextAction: loop.nextAction,
      runState,
    }),
  };
}

export function buildAgenticCodingProposalLoopCoworkImport(
  report: AgenticCodingRunReport,
  artifacts: AgenticCodingProposalLoopArtifactBundlePaths,
): AgenticCodingProposalLoopCoworkImport {
  const nextAction = buildAgenticCodingProposalLoopNextActionSnapshot(report, artifacts);
  const suggestedFocusPanelId =
    nextAction.runState === 'ready_command' ? 'next-action'
      : nextAction.runState === 'human_input_required' ? 'approval'
      : nextAction.runState === 'blocked' ? 'events'
      : 'canvas';

  return {
    defaultPanelId: 'canvas',
    panels: [
      {
        artifactPath: artifacts.proposalLoopCanvasFile,
        id: 'canvas',
        role: 'proposal_loop_canvas',
        title: 'Workflow canvas',
        view: 'canvas',
      },
      {
        artifactPath: artifacts.proposalLoopNextActionFile,
        id: 'next-action',
        role: 'proposal_loop_next_action',
        title: 'Next action',
        view: 'queue',
      },
      {
        artifactPath: artifacts.approvalFile,
        id: 'approval',
        role: 'approval_state',
        title: 'Approval state',
        view: 'review',
      },
      {
        artifactPath: artifacts.editProposalRequestFile,
        id: 'producer-request',
        role: 'edit_proposal_request',
        title: 'Producer request',
        view: 'prompt',
      },
      {
        artifactPath: artifacts.editProposalProducerDispatchFile,
        id: 'producer-dispatch',
        role: 'edit_proposal_producer_dispatch',
        title: 'Producer dispatch',
        view: 'prompt',
      },
      {
        artifactPath: artifacts.editProposalReviewFile,
        id: 'producer-review',
        role: 'edit_proposal_review',
        title: 'Producer review',
        view: 'review',
      },
      {
        artifactPath: artifacts.workflowEventsFile,
        id: 'events',
        role: 'workflow_events',
        title: 'Activity timeline',
        view: 'timeline',
      },
      {
        artifactPath: artifacts.seedReportFile,
        id: 'seed-report',
        role: 'seed_report',
        title: 'Seed report',
        view: 'evidence',
      },
      {
        artifactPath: artifacts.artifactBundleFile,
        id: 'manifest',
        role: 'artifact_manifest',
        title: 'Artifact manifest',
        view: 'manifest',
      },
    ],
    primaryArtifactPath: artifacts.proposalLoopFile,
    queueArtifactPath: artifacts.proposalLoopNextActionFile,
    requiredArtifactPaths: [
      artifacts.proposalLoopFile,
      artifacts.proposalLoopCanvasFile,
      artifacts.proposalLoopNextActionFile,
      artifacts.approvalFile,
      artifacts.workflowEventsFile,
    ],
    schemaVersion: 1,
    suggestedFocusPanelId,
    summary: `Import Agentic Coding proposal loop workspace for: ${report.contract?.task ?? report.taskFile}`,
  };
}

export function buildAgenticCodingProposalLoopArtifactBundle(
  report: AgenticCodingRunReport,
  artifacts: AgenticCodingProposalLoopArtifactBundlePaths,
): AgenticCodingProposalLoopArtifactBundle {
  const loop = buildAgenticCodingProposalLoopSnapshot(report, artifacts);

  return {
    artifacts,
    coworkImport: buildAgenticCodingProposalLoopCoworkImport(report, artifacts),
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-proposal-loop-artifact-bundle',
    materialized: [
      {
        path: artifacts.proposalLoopFile,
        role: 'proposal_loop_packet',
        safety: 'Describes the safe route; does not execute commands.',
      },
      {
        path: artifacts.proposalLoopCanvasFile,
        role: 'proposal_loop_canvas',
        safety: 'Visualizes the safe route for Cowork; does not grant write authority.',
      },
      {
        path: artifacts.proposalPromptFile,
        role: 'edit_proposal_prompt',
        safety: 'Prompts for controlled JSON data only.',
      },
      {
        path: artifacts.editProposalRequestFile,
        role: 'edit_proposal_request',
        safety: 'Dispatch envelope for an agent to write edit proposal JSON only.',
      },
      {
        path: artifacts.editProposalProducerDispatchFile,
        role: 'edit_proposal_producer_dispatch',
        safety: 'Agent invocation boundary; describes read-only tools and expected JSON output only.',
      },
      {
        path: artifacts.editProposalReviewFile,
        role: 'edit_proposal_review',
        safety: 'Validates producer output before preview; does not apply edits.',
      },
      {
        path: artifacts.proposalLoopNextActionFile,
        role: 'proposal_loop_next_action',
        safety: 'Compact Cowork consumer hint; does not execute the next command.',
      },
      {
        path: artifacts.approvalDecisionPromptFile,
        role: 'approval_decision_prompt',
        safety: 'Prompts for review JSON data only.',
      },
      {
        path: artifacts.approvalFile,
        role: 'approval_state',
        safety: 'Queue-friendly status artifact; does not approve or apply edits.',
      },
      {
        path: artifacts.workflowProgressFile,
        role: 'workflow_progress',
        safety: 'UI status snapshot derived from the run report.',
      },
      {
        path: artifacts.workflowEventsFile,
        role: 'workflow_events',
        safety: 'Activity timeline derived from the run report.',
      },
      {
        path: artifacts.seedReportFile,
        role: 'seed_report',
        safety: 'Full run report captured before any loop step is executed by this bundle.',
      },
      {
        path: artifacts.artifactBundleFile,
        role: 'artifact_manifest',
        safety: 'Manifest of materialized artifacts for Cowork or an agent consumer.',
      },
    ],
    schemaVersion: 1,
    source: {
      ...(loop.activeStepId ? { activeStepId: loop.activeStepId } : {}),
      approvalState: report.approval.state,
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
  };
}

export function aggregateReports(
  reports: AgenticCodingRunReport[],
  originalContract: AgenticCodingTaskContract,
  options: AgenticCodingRunOptions,
  status: AgenticCodingRunStatus,
  requestedPreviews?: AgenticCodingEditPreview[],
): AgenticCodingRunReport {
  const editPreviewRequested = requestedPreviews !== undefined;
  const mergedContract: AgenticCodingTaskContract = {
    ...originalContract,
    edits: [],
  };

  const blockedReasons: string[] = [];
  const validationErrors: string[] = [];
  const dirtyFilesMap = new Map<string, AgenticCodingDirtyFile>();
  const editPreviews: AgenticCodingEditPreview[] = [...requestedPreviews ?? []];
  const editResults: AgenticCodingEditResult[] = [];
  const verification: AgenticCodingVerificationResult[] = [];
  const rulesFilesMap = new Map<string, AgenticCodingRulesFile>();
  let gitStatus = '';

  for (const report of reports) {
    if (report.contract) {
      mergedContract.edits.push(...report.contract.edits);
    }
    blockedReasons.push(...report.blockedReasons);
    validationErrors.push(...report.validationErrors);
    for (const f of report.dirtyFiles) {
      dirtyFilesMap.set(f.path, f);
    }
    for (const r of report.rulesFiles) {
      rulesFilesMap.set(r.path, r);
    }
    if (!requestedPreviews) editPreviews.push(...report.editPreviews);
    editResults.push(...report.editResults);
    verification.push(...report.verification);
    if (report.gitStatus) {
      gitStatus = report.gitStatus;
    }
  }

  const uniqueBlockedReasons = Array.from(new Set(blockedReasons));
  const uniqueValidationErrors = Array.from(new Set(validationErrors));
  const codeexplorerEvidence = reports.find(r => r.codeexplorerEvidence)?.codeexplorerEvidence;
  const worldModelInvariants = reports.find(r => r.worldModelInvariants)?.worldModelInvariants;

  const plan = buildExecutionPlan({
    approvalDecision: undefined,
    approvalDecisionRequired: false,
    blockedReasons: uniqueBlockedReasons,
    contract: mergedContract,
    dirtyFiles: Array.from(dirtyFilesMap.values()),
    editProposal: undefined,
    editPreviewRequired: false,
    editPreviewRequested,
    editPreviews,
    editRequested: Boolean(options.applyEdits),
    editResults,
    rulesFiles: Array.from(rulesFilesMap.values()),
    validationErrors: uniqueValidationErrors,
    verification,
    verificationRequested: Boolean(options.runVerification),
  });

  const report: AgenticCodingRunReport = {
    approval: buildApprovalReport({
      approvalDecision: undefined,
      blockedReasons: uniqueBlockedReasons,
      contract: mergedContract,
      editPreviewRequired: false,
      editPreviews,
      editResults,
      validationErrors: uniqueValidationErrors,
    }),
    autoExecutable: uniqueValidationErrors.length === 0 && uniqueBlockedReasons.length === 0,
    blockedReasons: uniqueBlockedReasons,
    contract: mergedContract,
    dirtyFiles: Array.from(dirtyFilesMap.values()),
    editPreviewRequired: false,
    editPreviewRequested,
    editPreviews,
    editRequested: Boolean(options.applyEdits),
    editResults,
    fleet: buildAgenticCodingFleetCollaborationPlan({
      contract: mergedContract,
      repo: mergedContract.repo,
      taskFile: options.taskFile ? path.resolve(options.taskFile) : '',
    }),
    generatedAt: new Date().toISOString(),
    gitStatus,
    plan,
    repo: mergedContract.repo,
    rulesFiles: Array.from(rulesFilesMap.values()),
    status,
    taskFile: options.taskFile ? path.resolve(options.taskFile) : '',
    validationErrors: uniqueValidationErrors,
    verification,
    verificationRequested: Boolean(options.runVerification),
    workflow: buildWorkflowReport(plan),
    codeexplorerEvidence,
    worldModelInvariants,
  };

  return withRecursiveImprovement(report, options);
}

export function deriveAggregateRunStatus(statuses: readonly AgenticCodingRunStatus[]): AgenticCodingRunStatus {
  if (statuses.includes('validation_failed')) return 'validation_failed';
  if (statuses.includes('verification_failed')) return 'verification_failed';
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.length > 0 && statuses.every((status) => status === 'verified')) return 'verified';
  if (statuses.includes('edited')) return 'edited';
  if (statuses.includes('previewed')) return 'previewed';
  if (statuses.includes('ready')) return 'ready';
  return 'ready';
}

/** Edits already on disk: nothing is left to show, but the preview still lists them. */
function previewWrittenEdits(edits: AgenticCodingTaskContract['edits'], reason: string): AgenticCodingEditPreview[] {
  return edits.map(edit => ({
    path: edit.path, status: 'previewed' as const, before: '', after: '', occurrences: edit.expectedOccurrences, reason,
  }));
}

export function buildFinalReport(
  checkpoint: AgenticCodingCheckpoint,
  requestedPreviews?: AgenticCodingEditPreview[],
): AgenticCodingRunReport {
  const editPreviewRequested = requestedPreviews !== undefined;
  const editPreviews = requestedPreviews ?? [];
  const contract = checkpoint.contract;
  const options = checkpoint.options;
  const isBlockedCheckpoint = checkpoint.step === 'blocked';
  const blockedReasons = isBlockedCheckpoint
    ? checkpoint.blockedReasons && checkpoint.blockedReasons.length > 0
      ? checkpoint.blockedReasons
      : ['Run is blocked at the latest checkpoint.']
    : [];

  if (checkpoint.reports && checkpoint.reports.length > 0) {
    return aggregateReports(
      checkpoint.reports,
      contract,
      options,
      isBlockedCheckpoint ? 'blocked' : deriveAggregateRunStatus(checkpoint.reports.map((report) => report.status)),
      requestedPreviews,
    );
  }

  const verification = checkpoint.verification ?? [];
  const editResults = isBlockedCheckpoint
    ? []
    : contract.edits.map(e => ({ path: e.path, status: 'applied' as const, occurrences: 1 }));
  const plan = buildExecutionPlan({
    approvalDecision: undefined,
    approvalDecisionRequired: false,
    blockedReasons,
    contract,
    dirtyFiles: [],
    editProposal: undefined,
    editPreviewRequired: false,
    editPreviewRequested,
    editPreviews,
    editRequested: Boolean(options.applyEdits),
    editResults,
    rulesFiles: [],
    validationErrors: [],
    verification,
    verificationRequested: Boolean(options.runVerification),
  });

  const report: AgenticCodingRunReport = {
    approval: buildApprovalReport({
      approvalDecision: undefined,
      blockedReasons,
      contract,
      editPreviewRequired: false,
      editPreviews,
      editResults,
      validationErrors: [],
    }),
    autoExecutable: !isBlockedCheckpoint,
    blockedReasons,
    contract,
    dirtyFiles: [],
    editPreviewRequired: false,
    editPreviewRequested,
    editPreviews,
    editRequested: Boolean(options.applyEdits),
    editResults,
    fleet: buildAgenticCodingFleetCollaborationPlan({
      contract,
      repo: contract.repo,
      taskFile: options.taskFile ? path.resolve(options.taskFile) : '',
    }),
    generatedAt: checkpoint.timestamp,
    plan,
    repo: contract.repo,
    rulesFiles: [],
    status: isBlockedCheckpoint ? 'blocked' : 'verified',
    taskFile: options.taskFile ? path.resolve(options.taskFile) : '',
    validationErrors: [],
    verification,
    verificationRequested: Boolean(options.runVerification),
    workflow: buildWorkflowReport(plan),
    codeexplorerEvidence: checkpoint.codeexplorerEvidence,
    worldModelInvariants: checkpoint.worldModelInvariants,
  };

  return withRecursiveImprovement(report, options);
}

export async function runDecomposedSubtasks(
  contract: AgenticCodingTaskContract,
  options: AgenticCodingRunOptions,
  subtasks: AgenticCodingTaskContract[],
  startIndex = 0,
  existingReports: AgenticCodingRunReport[] = [],
  resumed?: AgenticCodingCheckpoint,
): Promise<AgenticCodingRunReport> {
  // Advancing even an empty subtask would replace the checkpoint.
  if (options.applyEdits !== true) {
    return buildFinalReport({
      runId: options.runId ?? '', contract, options, step: 'blocked', timestamp: new Date().toISOString(),
      blockedReasons: ['Continuing subtasks requires --apply-edits.'],
    });
  }
  // On resume, the subtask at startIndex reports again.
  const reports = existingReports.slice(0, startIndex);
  const runId = options.runId ?? `run-${Date.now()}`;
  // The checks of a subtask come from the model: only those of the whole task may run.
  const checkpointOptions = { ...options, resume: undefined, operatorVerification: options.operatorVerification ?? contract.verification };
  const updatedOptions = {
    ...checkpointOptions,
    recordObservability: false,
    runId,
    skipDecomposition: true,
  };

  const startedAt = Date.now();
  // Last known content of every file written by the finished subtasks.
  const proposalHashes: EditFingerprints = { ...resumed?.proposalHashes };
  const writtenEdits = () => reports.flatMap(report => report.contract?.edits ?? []);
  const block = async (reason: string): Promise<AgenticCodingRunReport> => {
    const aggregated = aggregateReports(reports, contract, options, 'blocked');
    const blockedReasons = [...aggregated.blockedReasons, reason];
    await saveCheckpoint({
      runId,
      options: checkpointOptions,
      contract: aggregated.contract ?? contract,
      step: 'blocked',
      blockedReasons,
      verification: aggregated.verification,
      timestamp: new Date().toISOString(),
    });
    return { ...aggregated, autoExecutable: false, blockedReasons };
  };

  if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= subtasks.length
    || reports.length !== startIndex || reports.some(report => !report.contract)) {
    return block('Incomplete subtask history: cannot prove the preceding steps.');
  }
  for (let i = startIndex; i < subtasks.length; i++) {
    const subtask = subtasks[i];
    const interrupted = i === startIndex && resumed?.subtaskRunId ? await loadCheckpoint(resumed.subtaskRunId) : null;
    const subtaskRunId = interrupted?.runId ?? `${runId}-subtask-${i + 1}-${startedAt}`;
    if (resumed && i === startIndex) {
      // The interrupted subtask proves its own files; the others must not have moved.
      const previous = { ...contract, edits: writtenEdits() };
      const targets = await readEditTargets(previous).catch(() => undefined);
      if (!targets) return block('Cannot read the files of a finished subtask.');
      const edits = previous.edits.filter(edit => {
        const key = targets.get(edit.path)!.key;
        const next = interrupted?.proposalHashes?.[key];
        return !next || !proposalHashes[key] || next[0] !== proposalHashes[key]!.at(-1);
      });
      const unapplied = await findUnappliedEdits({ ...contract, edits }, proposalHashes);
      if (unapplied) return block(`${unapplied}; the files of a finished subtask changed`);
    }
    await saveCheckpoint({
      runId,
      options: checkpointOptions,
      contract,
      step: 'decomposed',
      subtasks,
      currentSubtaskIndex: i,
      subtaskRunId,
      proposalHashes,
      reports,
      timestamp: new Date().toISOString(),
    });

    const subReport = await runAgenticCodingCell({
      ...updatedOptions,
      contract: subtask,
      runId: subtaskRunId,
      ...(interrupted ? { resume: subtaskRunId } : {}),
    });

    reports.push(subReport);

    if (subReport.status === 'verification_failed' || subReport.status === 'blocked' || subReport.status === 'validation_failed') {
      const aggregated = aggregateReports(reports, contract, options, subReport.status);
      await saveCheckpoint({
        runId,
        options: checkpointOptions,
        contract: aggregated.contract ?? contract,
        step: 'decomposed',
        subtasks,
        currentSubtaskIndex: i,
        subtaskRunId,
        proposalHashes,
        reports,
        timestamp: new Date().toISOString(),
      });
      return aggregated;
    }
    const child = await loadCheckpoint(subtaskRunId);
    for (const [key, states] of Object.entries(child?.proposalHashes ?? {})) {
      const prior = Object.hasOwn(proposalHashes, key) ? proposalHashes[key] : undefined;
      if (prior && prior.at(-1) !== states[0]) return block('Discontinuous subtask edit history.');
      proposalHashes[key] = prior ? [...prior, ...states.slice(1)] : states;
    }
  }

  const status = deriveAggregateRunStatus(reports.map((report) => report.status));
  if (status === 'verified' || status === 'edited') {
    const unapplied = await findUnappliedEdits({ ...contract, edits: writtenEdits() }, proposalHashes);
    if (unapplied) return block(`${unapplied}; a later subtask or change replaced it`);
  }
  const finalReport = aggregateReports(reports, contract, options, status);
  await saveCheckpoint({
    runId,
    options: checkpointOptions,
    contract: finalReport.contract ?? contract,
    step: 'verified',
    // Without them, a run that was only edited or ready would be reread as verified.
    reports,
    proposalHashes,
    timestamp: new Date().toISOString(),
    verification: finalReport.verification,
  });

  return finalReport;
}

export async function runAgenticCodingCell(options: AgenticCodingRunOptions): Promise<AgenticCodingRunReport> {
  // Start fresh at every observable entry. Only internal subtasks inherit the set.
  if (options.applyEdits === true && options.recordObservability !== false) {
    options = { ...options, [editedRepositories]: new Set<string>() };
  }
  let checkpointToResume: AgenticCodingCheckpoint | null = null;
  const initialTaskFile = options.taskFile ? path.resolve(options.taskFile) : '';
  // A resume writes only when this call says so, whatever the checkpoint allowed.
  const resumedRunId = options.resume;
  let mismatchedRunId = false;
  if (resumedRunId) {
    options = { ...options, applyEdits: options.applyEdits === true };
    // Asking only for a preview runs no command either.
    if (options.previewEdits && !options.applyEdits) options.runVerification ??= false;
    checkpointToResume = await loadCheckpoint(resumedRunId);
    if (checkpointToResume && checkpointToResume.runId !== resumedRunId) {
      mismatchedRunId = true;
      checkpointToResume = null;
    }
    if (checkpointToResume) {
      const { step, options: saved } = checkpointToResume;
      const finished = step === 'verified' || step === 'blocked';
      const unfinished = !finished && !options.applyEdits && (
        // Continuing subtasks replaces the checkpoint, even without writing files.
        step === 'decomposed'
        // The verification loop refuses pending edits itself, with the state of the files.
        || (hasPendingProposal(checkpointToResume) && saved.applyEdits && !options.previewEdits && !options.runVerification)
      );
      // The saved commands can write too: only this call can ask for them.
      const unrequestedChecks = !finished && !options.applyEdits && !options.previewEdits
        && Boolean(saved.runVerification) && options.runVerification === undefined;
      if (finished || unfinished || unrequestedChecks) {
        const observability = startAgenticCodingObservability(options, initialTaskFile, checkpointToResume.contract);
        observability.stepStart('resume-checkpoint', { checkpointStep: checkpointToResume.step });
        // A past success is announced again only if its edits are still there.
        const unapplied = checkpointToResume.step === 'verified'
          ? await findUnappliedEdits(checkpointToResume.contract, checkpointToResume.proposalHashes)
          : undefined;
        const reason = unfinished
          ? `The ${step === 'decomposed' ? 'decomposed ' : ''}run is unfinished. To continue it, resume with --apply-edits.`
          : unrequestedChecks
            ? 'The saved verification commands did not run. Resume with --run-verification to run them, or with --apply-edits to continue the run.'
            : unapplied && `${unapplied}; the files changed since the verification`;
        // The report describes this call, not the permission given to an earlier one.
        // Replaying a terminal report never schedules the checks saved with it.
        const runVerification = options.runVerification === true;
        const current = { ...checkpointToResume, options: { ...saved, applyEdits: options.applyEdits, runVerification } };
        const report = buildFinalReport(
          reason ? { ...current, step: 'blocked', reports: undefined, blockedReasons: [reason] } : current,
          options.previewEdits
            ? previewWrittenEdits(!reason && step === 'verified' ? current.contract.edits : [], 'already written and confirmed')
            : undefined,
        );
        observability.stepEnd('resume-checkpoint', { status: report.status });
        return observability.end(report);
      }
      // An option passed as undefined was not chosen: it must not erase a saved guard.
      options = {
        ...saved,
        runId: resumedRunId,
        ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
        // Object.entries skips symbols, including the writer shared with this call's subtasks.
        [editedRepositories]: options[editedRepositories],
      };
    }
  }

  // Absolute, so that a resume finds and recognizes the file whatever the way it is written.
  for (const key of ['editProposalFile', 'approvalDecisionFile', 'workflowBuilderProposalFile'] as const) {
    if (options[key]) options = { ...options, [key]: path.resolve(options[key]) };
  }
  const taskFile = options.taskFile ? path.resolve(options.taskFile) : '';
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const approvalDecisionRequired = Boolean(options.requireApproval && options.applyEdits);
  const editPreviewRequired = Boolean(
    (options.requirePreview || options.requireApproval || options.approvalDecisionFile) && options.applyEdits,
  );
  const editPreviewRequested = Boolean(options.previewEdits || editPreviewRequired);
  const validationErrors: string[] = [];
  const blockedReasons: string[] = [];
  let contract: AgenticCodingTaskContract | undefined;
  let approvalDecision: AgenticCodingApprovalDecisionReport | undefined;
  let editProposal: AgenticCodingEditProposalReport | undefined;
  let workflowBuilderProposal: AgenticCodingWorkflowBuilderProposalReport | undefined;

  // The checkpoint knows the current edits; saved options only hold the initial contract.
  if (options.resume && !checkpointToResume) {
    validationErrors.push(mismatchedRunId
      ? 'The checkpoint runId does not match the requested run.'
      : 'The requested checkpoint is missing or unreadable. Cannot resume from the task alone.');
  } else if (checkpointToResume || options.contract) {
    const validation = validateAgenticCodingTaskContract(checkpointToResume?.contract ?? options.contract);
    if (validation.success) {
      contract = validation.contract;
      if (checkpointToResume) checkpointToResume.contract = { ...contract };
    } else validationErrors.push(...validation.errors);

    if (contract && checkpointToResume?.step === 'decomposed' && await isSameDirectory(contract.repo, process.cwd())) {
      // Each subtask would hide the edits of the previous one in its own sandbox.
      blockedReasons.push('a self-improvement split into subtasks cannot be resumed; start a new run');
    } else if (contract && checkpointToResume?.step === 'decomposed' && checkpointToResume.subtasks?.length) {
      const observability = startAgenticCodingObservability(options, taskFile, contract);
      observability.stepStart('resume-decomposed-checkpoint', {
        currentSubtaskIndex: checkpointToResume.currentSubtaskIndex ?? 0,
        subtaskCount: checkpointToResume.subtasks.length,
      });
      const report = await runDecomposedSubtasks(
        contract,
        options,
        checkpointToResume.subtasks,
        checkpointToResume.currentSubtaskIndex ?? 0,
        checkpointToResume.reports ?? [],
        checkpointToResume
      );
      observability.stepEnd('resume-decomposed-checkpoint', { status: report.status });
      return observability.end(report);
    }
  } else if (taskFile) {
    try {
      const input = await readJsonFile(taskFile);
      const validation = validateAgenticCodingTaskContract(input);
      if (validation.success) {
        contract = validation.contract;
      } else {
        validationErrors.push(...validation.errors);
      }
    } catch (error) {
      validationErrors.push(`taskFile: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    validationErrors.push('taskFile or resume runId is required');
  }

  const observability = startAgenticCodingObservability(options, taskFile, contract);
  observability.stepStart('contract-validation', { taskFile });
  observability.stepEnd('contract-validation', {
    hasContract: Boolean(contract),
    validationErrorCount: validationErrors.length,
  });

  // A checkpoint with edits already contains the proposal it was started with.
  const resumedEdits = Boolean(checkpointToResume?.contract.edits.length);
  const savedProposalFile = checkpointToResume?.options.editProposalFile;
  if (resumedEdits && options.editProposalFile
    && options.editProposalFile !== (savedProposalFile && path.resolve(savedProposalFile))) {
    blockedReasons.push('a new edit proposal cannot be added to a resumed run that already has edits; start a new run');
  } else if (contract && options.editProposalFile && !resumedEdits) {
    observability.stepStart('edit-proposal-load', { file: path.resolve(options.editProposalFile) });
    const proposalFile = path.resolve(options.editProposalFile);
    try {
      const input = await readJsonFile(proposalFile);
      const validation = validateAgenticCodingEditProposal(input);
      if (validation.success) {
        contract = mergeEditProposal(contract, validation.proposal);
        editProposal = summarizeEditProposal(validation.proposal, proposalFile);
        if (checkpointToResume && contract.edits.length && !options.applyEdits && !options.previewEdits && !options.runVerification) {
          blockedReasons.push('The external proposal is pending. Resume with --preview-edits or --apply-edits.');
        }
      } else {
        validationErrors.push(...validation.errors.map((error) => `editProposalFile: ${error}`));
      }
    } catch (error) {
      validationErrors.push(`editProposalFile: ${error instanceof Error ? error.message : String(error)}`);
    }
    observability.stepEnd('edit-proposal-load', {
      loaded: Boolean(editProposal),
      validationErrorCount: validationErrors.length,
    });
  }

  if (contract && options.approvalDecisionFile) {
    observability.stepStart('approval-decision-load', { file: path.resolve(options.approvalDecisionFile) });
    const decisionFile = path.resolve(options.approvalDecisionFile);
    try {
      const input = await readJsonFile(decisionFile);
      const validation = validateAgenticCodingApprovalDecision(input);
      if (validation.success) {
        approvalDecision = summarizeApprovalDecision(validation.decision, decisionFile);
      } else {
        validationErrors.push(...validation.errors.map((error) => `approvalDecisionFile: ${error}`));
      }
    } catch (error) {
      validationErrors.push(`approvalDecisionFile: ${error instanceof Error ? error.message : String(error)}`);
    }
    observability.stepEnd('approval-decision-load', {
      decision: approvalDecision?.decision,
      validationErrorCount: validationErrors.length,
    });
  }

  if (contract && options.workflowBuilderProposalFile) {
    observability.stepStart('workflow-builder-proposal-load', {
      file: path.resolve(options.workflowBuilderProposalFile),
    });
    const proposalFile = path.resolve(options.workflowBuilderProposalFile);
    try {
      const input = await readJsonFile(proposalFile);
      const validation = validateAgenticCodingWorkflowBuilderProposal(input);
      if (validation.success) {
        workflowBuilderProposal = summarizeWorkflowBuilderProposal(validation.proposal, proposalFile);
      } else {
        validationErrors.push(...validation.errors.map((error) => `workflowBuilderProposalFile: ${error}`));
      }
    } catch (error) {
      validationErrors.push(`workflowBuilderProposalFile: ${error instanceof Error ? error.message : String(error)}`);
    }
    observability.stepEnd('workflow-builder-proposal-load', {
      loaded: Boolean(workflowBuilderProposal),
      validationErrorCount: validationErrors.length,
    });
  }

  const isSelfImprovement = contract && await isSameDirectory(contract.repo, process.cwd());
  if (isSelfImprovement && contract) {
    process.env.CODEBUDDY_SELF_IMPROVEMENT = 'true';
    contract.riskLevel = 'high';
  }

  const repo = contract?.repo ?? '';
  const rulesFiles = contract ? await collectRulesFiles(contract.repo) : [];
  const executionGate = contract ? assessAgenticCodingExecutionGate(contract) : undefined;
  let codeexplorerEvidence: CodeExplorerContext | undefined;
  let worldModelInvariants: WorldModelInvariants | null = null;
  if (checkpointToResume?.codeexplorerEvidence) {
    codeexplorerEvidence = checkpointToResume.codeexplorerEvidence;
  } else if (contract) {
    observability.stepStart('code-explorer-context', { task: contract.task });
    const codeExplorer = new CodeExplorerTool();
    codeexplorerEvidence = await codeExplorer.ask(contract.task);
    observability.stepEnd('code-explorer-context', { hasEvidence: Boolean(codeexplorerEvidence) });
  }
  if (checkpointToResume?.worldModelInvariants !== undefined) {
    worldModelInvariants = checkpointToResume.worldModelInvariants;
  } else if (contract) {
    observability.stepStart('world-model-read', { repo: contract.repo });
    const codeExplorer = new CodeExplorerTool();
    worldModelInvariants = await codeExplorer.readWorldModel();
    observability.stepEnd('world-model-read', { hasInvariants: Boolean(worldModelInvariants) });
  }
  let dirtyFiles: AgenticCodingDirtyFile[] = [];
  const editPreviews: AgenticCodingEditPreview[] = [];
  const editResults: AgenticCodingEditResult[] = [];
  let gitStatus: string | undefined;
  const verification: AgenticCodingVerificationResult[] = [];

  if (!contract) {
    const plan = buildExecutionPlan({
      approvalDecision,
      approvalDecisionRequired,
      blockedReasons,
      dirtyFiles,
      editProposal,
      editPreviewRequired,
      editPreviewRequested,
      editPreviews,
      editRequested: Boolean(options.applyEdits),
      editResults,
      rulesFiles,
      validationErrors,
      verification,
      verificationRequested: Boolean(options.runVerification),
    });

    return observability.end({
      approval: buildApprovalReport({
        approvalDecision,
        blockedReasons,
        editPreviewRequired,
        editPreviews,
        editResults,
        validationErrors,
      }),
      approvalDecision,
      autoExecutable: false,
      blockedReasons,
      dirtyFiles,
      editProposal,
      editPreviewRequired,
      editPreviewRequested,
      editPreviews,
      editRequested: Boolean(options.applyEdits),
      editResults,
      fleet: buildAgenticCodingFleetCollaborationPlan({
        repo,
        taskFile,
      }),
      generatedAt,
      plan,
      repo,
      rulesFiles,
      status: 'validation_failed',
      taskFile,
      validationErrors,
      verification,
      verificationRequested: Boolean(options.runVerification),
      workflow: buildWorkflowReport(plan),
      workflowBuilderProposal,
      codeexplorerEvidence,
      worldModelInvariants,
    });
  }

  let finalContract = contract;

  // The decomposer returns empty edit lists. It must never replace a saved plan
  // or discard an explicit proposal, even if the task mentions several steps.
  // Splitting calls the model and saves a plan: only a run allowed to write needs it.
  // A self-improvement stays whole: one approval and one sandbox for the task.
  if (options.applyEdits && !checkpointToResume && !isSelfImprovement
    && !finalContract.edits.length && !options.skipDecomposition && shouldDecompose(finalContract)) {
    let subtasks: AgenticCodingTaskContract[] = [];
    observability.stepStart('task-decomposition', { task: finalContract.task });
    try {
      subtasks = await decomposeTask(finalContract);
    } catch {
      subtasks = [finalContract];
    }
    observability.stepEnd('task-decomposition', { subtaskCount: subtasks.length });
    if (subtasks.length > 1) {
      const report = await runDecomposedSubtasks(
        finalContract,
        options,
        subtasks,
        0,
        []
      );
      return observability.end(report);
    }
  }

  // A run ID is not permission to create or replace state.
  if (options.applyEdits === true && options.runId && !options.resume && validationErrors.length === 0) {
    observability.stepStart('checkpoint-save', { checkpointStep: 'initialized', runId: options.runId });
    // Edits that cannot be fingerprinted cannot be applied either: refused below.
    const proposalHashes = finalContract.edits.length
      ? await readEditTargets(finalContract).then(targets => fingerprintProposal(finalContract, targets)).catch(() => undefined)
      : undefined;
    await saveCheckpoint({
      runId: options.runId,
      options,
      contract: finalContract,
      step: 'initialized',
      proposalHashes,
      timestamp: new Date().toISOString(),
      codeexplorerEvidence,
      worldModelInvariants,
    });
    observability.stepEnd('checkpoint-save', { checkpointStep: 'initialized', runId: options.runId });
  }

  observability.stepStart('preflight', { repo: finalContract.repo });
  const repoExists = await pathExists(finalContract.repo);
  if (!repoExists) {
    blockedReasons.push(`repo does not exist: ${finalContract.repo}`);
  }

  const git = repoExists
    ? await collectGitStatus(finalContract.repo, finalContract)
    : { dirtyFiles: [], reason: 'repo does not exist' };
  dirtyFiles = git.dirtyFiles;
  gitStatus = git.gitStatus;
  if (git.reason) {
    blockedReasons.push(git.reason);
  }

  // Inspect the interrupted sandbox before any automatic stash or checkout.
  const branch = gitStatus?.split('\n', 1)[0]?.match(/^## ([^ ]+)/)?.[1];
  const interruptedBranch = options.resumeStoryId && dirtyFiles.length &&
    branch?.startsWith(`tmp-self-improve-spec-${options.resumeStoryId}-`) ? branch : undefined;
  if (interruptedBranch) {
    blockedReasons.push(
      `Changes from the interrupted run are still on branch ${interruptedBranch}. ` +
      'Inspect git status, git diff and git stash list. Continue on this branch and run the checks manually, ' +
      'or save the changes with git stash push, switch back to your original branch and retry the same command.'
    );
  }

  const dirtyOutsideScope = dirtyFiles.filter((file) => !file.allowed);
  if (dirtyOutsideScope.length > 0) {
    blockedReasons.push(
      `dirty files outside allowedPaths: ${dirtyOutsideScope.map((file) => file.path).join(', ')}`
    );
  }

  const editsOutsideScope = finalContract.edits.filter((edit) =>
    !isPathAllowedByContract(edit.path, finalContract.allowedPaths)
  );
  if (editsOutsideScope.length > 0) {
    blockedReasons.push(
      `declared edit paths outside allowedPaths: ${editsOutsideScope.map((edit) => edit.path).join(', ')}`
    );
  }

  if (repoExists && finalContract) {
    const scopeResult = await evaluateScope(finalContract);
    if (!scopeResult.allowed) {
      blockedReasons.push(
        `Repository scope violation: ${scopeResult.reason || 'Task is out of scope per repo rules.'}`
      );
    }
  }
  observability.stepEnd('preflight', {
    blockedReasonCount: blockedReasons.length,
    dirtyFileCount: dirtyFiles.length,
    repoExists,
    validationErrorCount: validationErrors.length,
  });

  if (executionGate && !executionGate.autoExecutable) {
    const reasons = isSelfImprovement
      ? executionGate.reasons.filter(r => !r.includes('only auto-executes low-risk tasks') && !r.includes('touches a high-risk scope'))
      : executionGate.reasons;
    blockedReasons.push(...reasons);
  }

  if (options.maxCostUsd !== undefined) {
    if (!Number.isFinite(options.maxCostUsd) || options.maxCostUsd < 0) {
      blockedReasons.push(`maxCostUsd must be a finite non-negative number; received ${String(options.maxCostUsd)}.`);
    } else if (options.maxCostUsd < 0.01) {
      blockedReasons.push(`Cost budget of $${options.maxCostUsd.toFixed(5)} is too low to safely run agent.`);
    }
  }

  if (options.maxIterations !== undefined && (!Number.isInteger(options.maxIterations) || options.maxIterations < 1)) {
    blockedReasons.push(`maxIterations must be a positive integer; received ${String(options.maxIterations)}.`);
  }

  if (editPreviewRequested && validationErrors.length === 0 && blockedReasons.length === 0) {
    observability.stepStart('edit-preview', { editCount: finalContract.edits.length });
    if (checkpointToResume?.step === 'applied') {
      const unapplied = await findUnappliedEdits(finalContract, checkpointToResume.proposalHashes);
      if (unapplied) blockedReasons.push(unapplied);
      else editPreviews.push(...previewWrittenEdits(finalContract.edits, 'already written and confirmed'));
    } else {
      let written = 0;
      if (checkpointToResume && hasPendingProposal(checkpointToResume)) {
        try {
          written = countWrittenEdits(finalContract, await readEditTargets(finalContract), checkpointToResume.proposalHashes);
        } catch (error) {
          blockedReasons.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (blockedReasons.length === 0) {
        editPreviews.push(
          ...previewWrittenEdits(finalContract.edits.slice(0, written), 'already written before the interruption'),
          ...await previewDeclaredEdits({ ...finalContract, edits: finalContract.edits.slice(written) }),
        );
      }
      const failedPreviews = editPreviews.filter((preview) => preview.status !== 'previewed');
      if (failedPreviews.length > 0) {
        blockedReasons.push(
          `scoped edit preview failed: ${failedPreviews.map((preview) => `${preview.path} (${preview.reason ?? preview.status})`).join(', ')}`
        );
      }
    }
    observability.stepEnd('edit-preview', {
      blockedReasonCount: blockedReasons.length,
      previewedCount: editPreviews.filter((preview) => preview.status === 'previewed').length,
    });
  }

  if (approvalDecision?.decision === 'rejected') {
    blockedReasons.push(`approval decision rejected scoped edits: ${approvalDecision.reason}`);
  } else if (approvalDecisionRequired && !approvalDecision) {
    blockedReasons.push('approval decision file is required before applying scoped edits');
  }

  let originalBranch: string | undefined;
  let sandboxBranch: string | undefined;
  let rollback: AgenticCodingRunReport['rollback'];
  let sandboxInitialized = false;
  let selfImprovementApproved = false;
  let selfImprovementWipStash: string | undefined;
  // Edits of the interrupted run may be on disk: moving the tree would hide them.
  // The verification loop restores them itself, from their fingerprints.
  const resumesInPlace = Boolean(checkpointToResume?.contract.edits.length
    && (hasPendingProposal(checkpointToResume) || checkpointToResume.step === 'applied'));
  if (isSelfImprovement && resumesInPlace && options.applyEdits && !options.runVerification && hasPendingProposal(checkpointToResume)) {
    blockedReasons.push('resuming the edits of a self-improvement requires --run-verification: nothing else would undo them');
  }

  if (isSelfImprovement && (options.applyEdits || options.runVerification) && validationErrors.length === 0 && blockedReasons.length === 0) {
    const approvedByDecisionFile = Boolean(options.requireApproval && approvalDecision?.decision === 'approved');
    if (approvedByDecisionFile) {
      selfImprovementApproved = true;
    } else {
      const approval = await ConfirmationService.getInstance().requestConfirmation({
        operation: 'self_improvement',
        filename: finalContract.repo,
        content: `Self-improvement requested on Code Buddy itself. Task: ${finalContract.task}`
      });

      if (!approval.confirmed) {
        blockedReasons.push(`Self-improvement approval denied: ${approval.feedback || 'User rejected'}`);
        auditLogger.log({
          action: 'self_improvement',
          decision: 'block',
          source: 'runAgenticCodingCell',
          target: finalContract.repo,
          details: `Self-improvement approval denied: ${approval.feedback || 'User rejected'}`
        });
      } else {
        selfImprovementApproved = true;
      }
    }

    // Without permission to write, the checks run on the tree as it is.
    if (selfImprovementApproved && options.applyEdits && !resumesInPlace) {
      try {
        originalBranch = await getOriginalBranch(finalContract.repo);
        const runId = options.runId || 'default';
        sandboxBranch = await pickSandboxBranch(finalContract.repo, runId);
        selfImprovementWipStash = await stashWorkingTree(finalContract.repo, runId);
        await execFileAsync('git', withGitSafety(['checkout', '-b', sandboxBranch], finalContract.repo), { cwd: finalContract.repo });
        sandboxInitialized = true;
      } catch (error) {
        blockedReasons.push(`Failed to initialize sandbox branch for self-improvement: ${error instanceof Error ? error.message : String(error)}`);
        auditLogger.log({
          action: 'self_improvement',
          decision: 'block',
          source: 'runAgenticCodingCell',
          target: finalContract.repo,
          details: `Failed to initialize sandbox branch: ${error instanceof Error ? error.message : String(error)}`
        });
      }
    }
  }

  let executionCompleted = false;
  const applyResumedProposalInVerification = options.runVerification
    && (hasPendingProposal(checkpointToResume) || checkpointToResume?.step === 'applied');
  let applied: { proposalHashes: EditFingerprints; baseline: RollbackBaseline } | undefined;

  const saveBlockedCheckpoint = async (): Promise<void> => {
    // A read-only run never replaces the checkpoint of an earlier one.
    if (!options.runId || options.applyEdits !== true) return;
    try {
      await saveCheckpoint({
        runId: options.runId, options, contract: finalContract, step: 'blocked',
        blockedReasons, verification, timestamp: new Date().toISOString(),
      });
    } catch (saveError) {
      blockedReasons.push(`Failed to save blocked checkpoint: ${saveError instanceof Error ? saveError.message : String(saveError)}`);
    }
  };

  const blockEditApplication = async (error: unknown, resuming = false): Promise<void> => {
    if (error instanceof ProposalRollbackError || (!resuming && error instanceof ScopedEditsError)) {
      editResults.push(...error.results);
    }
    blockedReasons.push(error instanceof Error ? error.message : String(error));
    await saveBlockedCheckpoint();
  };

  // A proposal checkpoint precedes the first write. Even a prefix may be on disk.
  const refusedBeforeApply = blockedReasons.length > 0;
  try {
    if (options.applyEdits && !applyResumedProposalInVerification && validationErrors.length === 0 && blockedReasons.length === 0) {
      observability.stepStart('apply-edits', { editCount: finalContract.edits.length });
      if (checkpointToResume && (hasPendingProposal(checkpointToResume) || checkpointToResume.step === 'applied')) {
        try {
          if (checkpointToResume.step === 'applied') {
            const unapplied = await findUnappliedEdits(checkpointToResume.contract, checkpointToResume.proposalHashes);
            if (unapplied) throw new Error(unapplied);
          } else {
            await resumeProposal(checkpointToResume, options);
          }
          editResults.push(...checkpointToResume.contract.edits.map(edit => ({
            path: edit.path, status: 'applied' as const, occurrences: edit.expectedOccurrences,
          })));
        } catch (error) {
          // A failed check of earlier writes must leave their checkpoint resumable.
          if (checkpointToResume.step === 'applied') {
            blockedReasons.push(error instanceof Error ? error.message : String(error));
          } else {
            await blockEditApplication(error, true);
          }
        }
      } else if (finalContract.edits.length > 0) {
        try {
          const baseline: RollbackBaseline = new Map();
          applied = { proposalHashes: await applyNewProposal(finalContract, options, baseline), baseline };
          editResults.push(...finalContract.edits.map(edit => ({
            path: edit.path, status: 'applied' as const, occurrences: edit.expectedOccurrences,
          })));
        } catch (error) {
          await blockEditApplication(error);
        }
      }
      observability.stepEnd('apply-edits', {
        appliedCount: editResults.filter((result) => result.status === 'applied').length,
        blockedReasonCount: blockedReasons.length,
      });
    }

    if (options.applyEdits && blockedReasons.length && (checkpointToResume?.step === 'applied'
      || (checkpointToResume?.step === 'proposal_generated' && refusedBeforeApply))) {
      const preserved = preservedEditReport(checkpointToResume.contract);
      if (preserved.reason) blockedReasons.push(preserved.reason);
      editResults.push(...preserved.editResults);
    }

    if (options.runVerification && validationErrors.length === 0 && blockedReasons.length === 0 && finalContract) {
      observability.stepStart('verification', {
        commandCount: finalContract.verification.length,
        maxIterations: options.maxIterations,
      });
      const tempReport: AgenticCodingRunReport = {
        approval: buildApprovalReport({
          approvalDecision,
          blockedReasons,
          editPreviewRequired,
          editPreviews,
          editResults,
          validationErrors,
        }),
        approvalDecision,
        autoExecutable: true,
        blockedReasons,
        dirtyFiles,
        editProposal,
        editPreviewRequired,
        editPreviewRequested,
        editPreviews,
        editRequested: Boolean(options.applyEdits),
        editResults,
        fleet: buildAgenticCodingFleetCollaborationPlan({
          contract: finalContract,
          repo,
          taskFile,
        }),
        generatedAt,
        plan: [],
        repo,
        rulesFiles,
        status: 'ready',
        taskFile,
        validationErrors,
        verification,
        verificationRequested: Boolean(options.runVerification),
        workflow: {
          nodeErrors: [],
          blockedNodeIds: [],
          completedNodeIds: [],
          nodes: [],
          edges: [],
        },
        workflowBuilderProposal,
        codeexplorerEvidence,
        worldModelInvariants,
      };
      const tempArtifacts = deriveAgenticCodingProposalLoopArtifacts(
        options.editProposalFile || path.join(path.dirname(taskFile), 'proposal-loop.json')
      );
      const dispatch = buildAgenticCodingEditProposalProducerDispatch(tempReport, tempArtifacts);

      // Self-correction proposes and writes edits: only with an explicit --apply-edits.
      const loopResult = await runVerificationAndSelfCorrectionLoop(
        finalContract,
        {
          ...options, applyEdits: options.applyEdits === true,
          // A fresh proposal was saved under the destination run, even when resuming another task.
          resume: applied && options.resume ? options.runId ?? options.resume : options.resume,
        },
        dispatch,
        undefined,
        undefined,
        applied,
      );

      applied = undefined;
      finalContract = loopResult.contract;
      verification.push(...loopResult.verification);
      if (options.applyEdits) {
        // The loop owns the final state of the proposal.
        editResults.length = 0;
        if (loopResult.status === 'verified') {
          editResults.push(...finalContract.edits.map(edit => ({
            path: edit.path, status: 'applied' as const, occurrences: edit.expectedOccurrences,
          })));
        } else {
          editResults.push(...loopResult.editResults ?? []);
        }
      }
      if (loopResult.status === 'blocked') {
        blockedReasons.push(loopResult.reason ?? 'Verification loop blocked: safety, cost budget, or max iterations reached');
      }
      observability.stepEnd('verification', {
        blockedReasonCount: blockedReasons.length,
        passedCount: verification.filter((result) => result.status === 'passed').length,
        resultCount: verification.length,
      });
    }

    executionCompleted = true;
  } catch (error) {
    if (applied && options.runVerification) {
      const failures = await restoreAppliedProposal(finalContract, applied.proposalHashes, applied.baseline);
      editResults.length = 0;
      await blockEditApplication(failures.length ? new ProposalRollbackError(error, failures) : error);
    } else {
      blockedReasons.push(`Agentic coding execution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    observability.stepEnd('execution-error', {
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (selfImprovementApproved && originalBranch && sandboxBranch && sandboxInitialized) {
      const verificationFailed = verification.some((result) => result.status !== 'passed');
      const finalStatus: AgenticCodingRunStatus =
        validationErrors.length > 0 ? 'validation_failed'
          : blockedReasons.length > 0 ? 'blocked'
          : editResults.length > 0 && verification.length === 0 ? 'edited'
          : editPreviews.length > 0 && verification.length === 0 ? 'previewed'
          : verification.length === 0 ? 'ready'
          : verificationFailed ? 'verification_failed'
          : 'verified';

      if (executionCompleted && finalStatus === 'verified') {
        try {
          if (selfImprovementWipStash) {
            await restoreStashedWorkingTree(finalContract.repo, selfImprovementWipStash);
            selfImprovementWipStash = undefined;
          }
          auditLogger.log({
            action: 'self_improvement',
            decision: 'allow',
            source: 'runAgenticCodingCell',
            target: finalContract.repo,
            details: `Self-improvement verified successfully on branch ${sandboxBranch}`
          });
        } catch (restoreError) {
          const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
          blockedReasons.push(`Failed to restore pre-existing work after self-improvement: ${detail}. The stash was retained.`);
          rollback = 'failed';
          await saveBlockedCheckpoint();
          auditLogger.log({
            action: 'self_improvement',
            decision: 'block',
            source: 'runAgenticCodingCell',
            target: finalContract.repo,
            details: `Self-improvement verified, but pre-existing work restoration failed: ${detail}. The stash was retained.`
          });
        }
      } else {
        let rollbackError: unknown;
        let originalBranchRestored = false;
        try {
          const diff = await getGitDiff(finalContract.repo);
          await execFileAsync('git', withGitSafety(['reset', '--hard'], finalContract.repo), { cwd: finalContract.repo });
          await execFileAsync('git', withGitSafety(['clean', '-fd'], finalContract.repo), { cwd: finalContract.repo });
          await returnToOriginalBranch(finalContract.repo, originalBranch);
          originalBranchRestored = true;
          await execFileAsync('git', withGitSafety(['branch', '-D', sandboxBranch], finalContract.repo), { cwd: finalContract.repo });
          auditLogger.log({
            action: 'self_improvement',
            decision: 'block',
            source: 'runAgenticCodingCell',
            target: finalContract.repo,
            details: `Self-improvement rolled back (status: ${finalStatus}). Diff:\n${diff}`
          });
        } catch (error) {
          rollbackError = error;
        }

        try {
          if (selfImprovementWipStash && originalBranchRestored) {
            await restoreStashedWorkingTree(finalContract.repo, selfImprovementWipStash);
            selfImprovementWipStash = undefined;
          }
        } catch (restoreError) {
          const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
          rollbackError ??= restoreError;
          blockedReasons.push(`Failed to restore pre-existing work after rollback: ${detail}`);
          auditLogger.log({
            action: 'self_improvement',
            decision: 'block',
            source: 'runAgenticCodingCell',
            target: finalContract.repo,
            details: `Self-improvement rollback could not restore pre-existing work: ${detail}. The stash was retained.`
          });
        }

        rollback = rollbackError ? 'failed' : 'restored';
        if (rollbackError) {
          const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          const retained = selfImprovementWipStash ? ' The stash was retained.' : '';
          const reason = `Self-improvement rollback failed: ${detail}${retained}`;
          blockedReasons.push(reason);
          await saveBlockedCheckpoint();
          auditLogger.log({
            action: 'self_improvement',
            decision: 'block',
            source: 'runAgenticCodingCell',
            target: finalContract.repo,
            details: reason
          });
        }
      }
    } else if (selfImprovementWipStash) {
      try {
        await restoreStashedWorkingTree(finalContract.repo, selfImprovementWipStash);
        selfImprovementWipStash = undefined;
      } catch (restoreError) {
        const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
        blockedReasons.push(`Failed to restore pre-existing work after sandbox initialization failure: ${detail}. The stash was retained.`);
        rollback = 'failed';
        await saveBlockedCheckpoint();
        auditLogger.log({
          action: 'self_improvement',
          decision: 'block',
          source: 'runAgenticCodingCell',
          target: finalContract.repo,
          details: `Sandbox initialization failed and pre-existing work could not be restored: ${detail}. The stash was retained.`
        });
      }
    }
    if (isSelfImprovement) {
      delete process.env.CODEBUDDY_SELF_IMPROVEMENT;
    }
  }

  const verificationFailed = verification.some((result) => result.status !== 'passed');
  const status: AgenticCodingRunStatus =
    validationErrors.length > 0 ? 'validation_failed'
      : blockedReasons.length > 0 ? 'blocked'
      : editResults.length > 0 && verification.length === 0 ? 'edited'
      : editPreviews.length > 0 && verification.length === 0 ? 'previewed'
      : verification.length === 0 ? 'ready'
      : verificationFailed ? 'verification_failed'
      : 'verified';
  const plan = buildExecutionPlan({
    approvalDecision,
    approvalDecisionRequired,
    blockedReasons,
    contract: finalContract,
    dirtyFiles,
    editProposal,
    editPreviewRequired,
    editPreviewRequested,
    editPreviews,
    editRequested: Boolean(options.applyEdits),
    editResults,
    rulesFiles,
    validationErrors,
    verification,
    verificationRequested: Boolean(options.runVerification),
  });

  return observability.end({
    ...(rollback ? { rollback } : {}),
    ...(interruptedBranch ? { interruptedBranch } : {}),
    approval: buildApprovalReport({
      approvalDecision,
      blockedReasons,
      contract: finalContract,
      editPreviewRequired,
      editPreviews,
      editResults,
      validationErrors,
    }),
    approvalDecision,
    autoExecutable: validationErrors.length === 0 && blockedReasons.length === 0,
    blockedReasons,
    contract: finalContract,
    dirtyFiles,
    editProposal,
    editPreviewRequired,
    editPreviewRequested,
    editPreviews,
    editRequested: Boolean(options.applyEdits),
    editResults,
    executionGate,
    fleet: buildAgenticCodingFleetCollaborationPlan({
      contract: finalContract,
      repo: finalContract.repo,
      taskFile,
    }),
    generatedAt,
    gitStatus,
    plan,
    repo: finalContract.repo,
    rulesFiles,
    status,
    taskFile,
    validationErrors,
    verification,
    verificationRequested: Boolean(options.runVerification),
    workflow: buildWorkflowReport(plan),
    workflowBuilderProposal,
    codeexplorerEvidence,
    worldModelInvariants,
  });
}

export function buildAgenticCodingApprovalSnapshot(
  report: AgenticCodingRunReport,
): AgenticCodingApprovalSnapshot {
  const files = Array.from(new Set([
    ...(report.contract?.edits.map((edit) => edit.path) ?? []),
    ...report.editPreviews.map((preview) => preview.path),
    ...report.editResults.map((result) => result.path),
  ]));
  const blockedCount =
    report.editPreviews.filter((preview) => preview.status !== 'previewed').length
    + report.editResults.filter((result) => result.status !== 'applied').length;
  const blockedNodeId = report.workflow.blockedNodeIds[0] ?? report.workflow.activeNodeId;
  const nextAction: AgenticCodingApprovalSnapshot['nextAction'] = (() => {
    switch (report.approval.state) {
      case 'draft':
        return {
          message: 'Run a scoped edit preview before requesting approval.',
          nodeId: 'edit-preview',
          type: 'preview_required',
        };
      case 'needs_approval':
        return {
          message: report.approval.reason,
          nodeId: 'edit-preview',
          type: 'review_preview',
        };
      case 'rejected':
        return blockedNodeId
          ? {
            message: report.approval.reason,
            nodeId: blockedNodeId,
            type: 'inspect_rejection',
          }
          : {
            message: report.approval.reason,
            type: 'inspect_rejection',
          };
      case 'approved':
        return {
          message: 'Approval gate is satisfied.',
          type: 'none',
        };
      case 'not_required':
        return {
          message: 'No approval action is required.',
          type: 'none',
        };
    }
  })();
  const proposal = report.editProposal
    ? {
      file: report.editProposal.file,
      risks: report.editProposal.risks,
      summary: report.editProposal.summary,
      verificationNotes: report.editProposal.verificationNotes,
      ...(report.editProposal.producer ? { producer: report.editProposal.producer } : {}),
    }
    : undefined;
  const decision = report.approvalDecision
    ? {
      decision: report.approvalDecision.decision,
      file: report.approvalDecision.file,
      reason: report.approvalDecision.reason,
      reviewer: report.approvalDecision.reviewer,
      ...(report.approvalDecision.decidedAt ? { decidedAt: report.approvalDecision.decidedAt } : {}),
    }
    : undefined;

  return {
    ...(decision ? { decision } : {}),
    editSummary: {
      applied: report.editResults.filter((result) => result.status === 'applied').length,
      blocked: blockedCount,
      declared: report.contract?.edits.length ?? 0,
      files,
      previewed: report.editPreviews.filter((preview) => preview.status === 'previewed').length,
      ...(proposal ? { proposal } : {}),
    },
    gateNodeIds: report.workflow.nodes
      .filter((node) => node.type === 'approval')
      .map((node) => node.id),
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-approval-state',
    nextAction,
    reason: report.approval.reason,
    requiredBeforeApply: report.approval.requiredBeforeApply,
    schemaVersion: 1,
    source: {
      ...(report.workflow.activeNodeId ? { activeNodeId: report.workflow.activeNodeId } : {}),
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
    state: report.approval.state,
  };
}

export function buildAgenticCodingEditProposalReviewSnapshot(
  report: AgenticCodingRunReport,
): AgenticCodingEditProposalReviewSnapshot {
  const editProposalErrors = report.validationErrors.filter((error) => error.startsWith('editProposalFile:'));
  const files = Array.from(new Set(report.contract?.edits.map((edit) => edit.path) ?? []));
  const proposal = report.editProposal;

  if (proposal) {
    return {
      editSummary: {
        declared: report.contract?.edits.length ?? proposal.editCount,
        files,
        proposal,
      },
      generatedAt: report.generatedAt,
      kind: 'agentic-coding-edit-proposal-review',
      nextAction: {
        message: 'Controlled edit proposal is valid; run preview before requesting approval.',
        stepId: 'preview-scoped-edits',
        type: 'preview_edits',
      },
      reason: `Accepted ${proposal.editCount} controlled edit proposal item(s).`,
      schemaVersion: 1,
      source: {
        proposalFile: proposal.file,
        repo: report.repo,
        status: report.status,
        taskFile: report.taskFile,
      },
      state: 'accepted',
      validationErrors: [],
    };
  }

  if (editProposalErrors.length > 0) {
    return {
      editSummary: {
        declared: 0,
        files: [],
      },
      generatedAt: report.generatedAt,
      kind: 'agentic-coding-edit-proposal-review',
      nextAction: {
        message: 'Fix the controlled edit proposal JSON before previewing.',
        stepId: 'produce-edit-proposal',
        type: 'fix_edit_proposal',
      },
      reason: editProposalErrors.join(' | '),
      schemaVersion: 1,
      source: {
        repo: report.repo,
        status: report.status,
        taskFile: report.taskFile,
      },
      state: 'rejected',
      validationErrors: editProposalErrors,
    };
  }

  return {
    editSummary: {
      declared: 0,
      files: [],
    },
    generatedAt: report.generatedAt,
    kind: 'agentic-coding-edit-proposal-review',
    nextAction: {
      message: 'Produce a controlled edit proposal JSON file from the request envelope.',
      stepId: 'produce-edit-proposal',
      type: 'produce_edit_proposal',
    },
    reason: 'No edit proposal file was loaded.',
    schemaVersion: 1,
    source: {
      repo: report.repo,
      status: report.status,
      taskFile: report.taskFile,
    },
    state: 'missing',
    validationErrors: [],
  };
}

export function renderAgenticCodingRunReport(report: AgenticCodingRunReport): string {
  const lines: string[] = [];
  lines.push(`Agentic Coding Cell: ${report.status}`);
  if (report.rollback) lines.push(`Rollback: ${report.rollback}`);
  lines.push(`Task file: ${report.taskFile}`);
  if (report.observability) {
    lines.push(`Run: ${report.observability.runId}`);
    lines.push(`Progress events: ${report.observability.eventsPath}`);
  }
  if (report.repo) {
    lines.push(`Repo: ${report.repo}`);
  }

  if (report.contract) {
    lines.push(`Risk: ${report.contract.riskLevel}`);
    lines.push(`Allowed paths: ${report.contract.allowedPaths.join(', ')}`);
    lines.push(`Verification: ${report.contract.verification.join(' | ')}`);
  }

  if (report.recursiveImprovement) {
    lines.push('\nRecursive improvement:');
    lines.push(`- Status: ${report.recursiveImprovement.status}`);
    lines.push(
      `- Depth: ${report.recursiveImprovement.depth.current}/${report.recursiveImprovement.depth.max} `
      + `(${report.recursiveImprovement.depth.remaining} remaining)`,
    );
    lines.push(`- Reason: ${report.recursiveImprovement.reason}`);
    if (report.recursiveImprovement.nextTask) {
      lines.push(`- Next task: ${report.recursiveImprovement.nextTask.task}`);
    }
  }

  lines.push(`Fleet: ${report.fleet.policy} (${report.fleet.mode})`);
  if (report.fleet.chainRoles.length > 0) {
    lines.push(`Fleet chain: ${report.fleet.chainRoles.join(' -> ')}`);
  }

  lines.push(`Approval: ${report.approval.state}`);
  if (report.approval.requiredBeforeApply) {
    lines.push('Approval gate: preview required before apply');
  }
  lines.push(`Approval reason: ${report.approval.reason}`);

  if (report.approvalDecision) {
    lines.push(`Approval decision: ${report.approvalDecision.decision}`);
    lines.push(`Approval reviewer: ${report.approvalDecision.reviewer}`);
    lines.push(`Approval decision reason: ${report.approvalDecision.reason}`);
  }

  if (report.validationErrors.length > 0) {
    lines.push('\nValidation errors:');
    for (const error of report.validationErrors) {
      lines.push(`- ${error}`);
    }
  }

  if (report.blockedReasons.length > 0) {
    lines.push('\nBlocked reasons:');
    for (const reason of report.blockedReasons) {
      lines.push(`- ${reason}`);
    }
  }

  if (report.rulesFiles.length > 0) {
    lines.push('\nWorkspace rules:');
    for (const rule of report.rulesFiles) {
      lines.push(`- ${rule.path}: ${rule.present ? 'present' : 'missing'}`);
    }
  }

  if (report.dirtyFiles.length > 0) {
    lines.push('\nDirty files:');
    for (const file of report.dirtyFiles) {
      lines.push(`- ${file.status} ${file.path} (${file.allowed ? 'inside scope' : 'outside scope'})`);
    }
  }

  if (report.editProposal) {
    lines.push('\nEdit proposal:');
    lines.push(`- File: ${report.editProposal.file}`);
    lines.push(`- Summary: ${report.editProposal.summary}`);
    lines.push(`- Proposed edits: ${report.editProposal.editCount}`);
    if (report.editProposal.risks.length > 0) {
      lines.push(`- Risks: ${report.editProposal.risks.join(' | ')}`);
    }
  }

  if (report.workflowBuilderProposal) {
    lines.push('\nWorkflow builder proposal:');
    lines.push(`- File: ${report.workflowBuilderProposal.file}`);
    lines.push(`- Summary: ${report.workflowBuilderProposal.summary}`);
    lines.push(`- Nodes: ${report.workflowBuilderProposal.nodeCount}`);
    lines.push(`- Edges: ${report.workflowBuilderProposal.edgeCount}`);
    if (report.workflowBuilderProposal.approvalGates.length > 0) {
      lines.push(`- Approval gates: ${report.workflowBuilderProposal.approvalGates.join(' | ')}`);
    }
    if (report.workflowBuilderProposal.risks.length > 0) {
      lines.push(`- Risks: ${report.workflowBuilderProposal.risks.join(' | ')}`);
    }
  }

  if (report.editPreviewRequired) {
    lines.push('\nScoped edit preview was required before applying edits.');
  }

  if (report.editPreviewRequested && report.editPreviews.length === 0) {
    lines.push('\nScoped edit preview was requested but not run because the task is blocked.');
  }

  if (report.editPreviews.length > 0) {
    lines.push('\nScoped edit previews:');
    for (const preview of report.editPreviews) {
      lines.push(`- ${preview.status}: ${preview.path} (${preview.occurrences} occurrence(s))`);
      if (preview.reason) {
        lines.push(`  Reason: ${preview.reason}`);
      }
    }
  }

  if (report.editRequested && report.editResults.length === 0) {
    lines.push('\nScoped edits were requested but not run because the task is blocked.');
  }

  if (report.editResults.length > 0) {
    lines.push('\nScoped edit results:');
    for (const result of report.editResults) {
      lines.push(`- ${result.status}: ${result.path} (${result.occurrences} occurrence(s))`);
      if (result.reason) {
        lines.push(`  Reason: ${result.reason}`);
      }
    }
  }

  if (report.plan.length > 0) {
    lines.push('\nExecution plan:');
    for (const step of report.plan) {
      lines.push(`- ${step.status}: ${step.title}`);
      lines.push(`  ${step.detail}`);
    }
  }

  if (report.workflow.nodes.length > 0) {
    lines.push('\nWorkflow graph:');
    lines.push(`- Nodes: ${report.workflow.nodes.length}`);
    lines.push(`- Edges: ${report.workflow.edges.length}`);
    if (report.workflow.activeNodeId) {
      lines.push(`- Active node: ${report.workflow.activeNodeId}`);
    }
    if (report.workflow.blockedNodeIds.length > 0) {
      lines.push(`- Blocked nodes: ${report.workflow.blockedNodeIds.join(', ')}`);
    }
    if (report.workflow.nodeErrors.length > 0) {
      lines.push('- Node errors:');
      for (const error of report.workflow.nodeErrors) {
        lines.push(`  - ${error.nodeId}: ${error.message}`);
      }
    }
  }

  if (report.verificationRequested && report.verification.length === 0) {
    lines.push('\nVerification was requested but not run because the task is blocked.');
  }

  if (report.verification.length > 0) {
    lines.push('\nVerification results:');
    for (const result of report.verification) {
      lines.push(`- ${result.status}: ${result.command}`);
      if (result.reason) {
        lines.push(`  Reason: ${result.reason}`);
      }
    }
  }

  return lines.join('\n');
}

export async function writeAgenticCodingRunReport(
  report: AgenticCodingRunReport,
  reportFile: string,
): Promise<string> {
  const resolved = path.resolve(reportFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(report, null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingApprovalSnapshot(
  report: AgenticCodingRunReport,
  approvalFile: string,
): Promise<string> {
  const resolved = path.resolve(approvalFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(buildAgenticCodingApprovalSnapshot(report), null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingEditProposalReviewSnapshot(
  report: AgenticCodingRunReport,
  editProposalReviewFile: string,
): Promise<string> {
  const resolved = path.resolve(editProposalReviewFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(buildAgenticCodingEditProposalReviewSnapshot(report), null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingWorkflowCanvas(
  report: AgenticCodingRunReport,
  workflowFile: string,
): Promise<string> {
  const resolved = path.resolve(workflowFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(buildAgenticCodingWorkflowCanvas(report), null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingWorkflowBuilderProposalCanvas(
  report: AgenticCodingRunReport,
  workflowBuilderProposalCanvasFile: string,
): Promise<string> {
  const canvas = buildAgenticCodingWorkflowBuilderProposalCanvas(report);
  if (!canvas) {
    throw new Error('workflow builder proposal is required before writing a proposal canvas');
  }

  const resolved = path.resolve(workflowBuilderProposalCanvasFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(canvas, null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingWorkflowProgressSnapshot(
  report: AgenticCodingRunReport,
  workflowProgressFile: string,
): Promise<string> {
  const resolved = path.resolve(workflowProgressFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(buildAgenticCodingWorkflowProgressSnapshot(report), null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingWorkflowEventsSnapshot(
  report: AgenticCodingRunReport,
  workflowEventsFile: string,
): Promise<string> {
  const resolved = path.resolve(workflowEventsFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(buildAgenticCodingWorkflowEventsSnapshot(report), null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingProposalLoopSnapshot(
  report: AgenticCodingRunReport,
  proposalLoopFile: string,
): Promise<string> {
  const resolved = path.resolve(proposalLoopFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(
    resolved,
    `${JSON.stringify(
      buildAgenticCodingProposalLoopSnapshot(report, deriveAgenticCodingProposalLoopArtifacts(resolved)),
      null,
      2,
    )}\n`,
  );
  return resolved;
}

export async function writeAgenticCodingProposalLoopCanvas(
  report: AgenticCodingRunReport,
  proposalLoopCanvasFile: string,
): Promise<string> {
  const resolved = path.resolve(proposalLoopCanvasFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(
    resolved,
    `${JSON.stringify(
      buildAgenticCodingProposalLoopCanvas(
        buildAgenticCodingProposalLoopSnapshot(report, deriveAgenticCodingProposalLoopArtifacts(resolved)),
      ),
      null,
      2,
    )}\n`,
  );
  return resolved;
}

export async function writeAgenticCodingProposalLoopNextActionSnapshot(
  report: AgenticCodingRunReport,
  proposalLoopNextActionFile: string,
): Promise<string> {
  const resolved = path.resolve(proposalLoopNextActionFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(
    resolved,
    `${JSON.stringify(
      buildAgenticCodingProposalLoopNextActionSnapshot(
        report,
        deriveAgenticCodingProposalLoopArtifacts(resolved),
      ),
      null,
      2,
    )}\n`,
  );
  return resolved;
}

export async function writeAgenticCodingEditProposalProducerDispatch(
  report: AgenticCodingRunReport,
  editProposalProducerDispatchFile: string,
): Promise<string> {
  const resolved = path.resolve(editProposalProducerDispatchFile);
  const artifacts = {
    ...deriveAgenticCodingProposalLoopArtifacts(path.join(path.dirname(resolved), 'proposal-loop.json')),
    editProposalProducerDispatchFile: resolved,
  };
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(
    resolved,
    `${JSON.stringify(buildAgenticCodingEditProposalProducerDispatch(report, artifacts), null, 2)}\n`,
  );
  return resolved;
}

export async function writeAgenticCodingProposalLoopArtifactBundle(
  report: AgenticCodingRunReport,
  proposalLoopArtifactsDir: string,
): Promise<string> {
  const artifacts = deriveAgenticCodingProposalLoopArtifactBundlePaths(proposalLoopArtifactsDir);
  const loop = buildAgenticCodingProposalLoopSnapshot(report, artifacts);
  const canvas = buildAgenticCodingProposalLoopCanvas(loop);
  const editProposalRequest = buildAgenticCodingEditProposalRequest(report, artifacts);
  const editProposalProducerDispatch = buildAgenticCodingEditProposalProducerDispatch(report, artifacts);
  const nextAction = buildAgenticCodingProposalLoopNextActionSnapshot(report, artifacts);
  const bundle = buildAgenticCodingProposalLoopArtifactBundle(report, artifacts);
  await fs.mkdir(path.dirname(artifacts.artifactBundleFile), { recursive: true });
  await Promise.all([
    persistRunArtifact(artifacts.proposalLoopFile, `${JSON.stringify(loop, null, 2)}\n`),
    persistRunArtifact(artifacts.proposalLoopCanvasFile, `${JSON.stringify(canvas, null, 2)}\n`),
    persistRunArtifact(artifacts.proposalPromptFile, `${loop.prompts.editProposal}\n`),
    persistRunArtifact(artifacts.editProposalRequestFile, `${JSON.stringify(editProposalRequest, null, 2)}\n`),
    persistRunArtifact(
      artifacts.editProposalProducerDispatchFile,
      `${JSON.stringify(editProposalProducerDispatch, null, 2)}\n`,
    ),
    persistRunArtifact(
      artifacts.editProposalReviewFile,
      `${JSON.stringify(buildAgenticCodingEditProposalReviewSnapshot(report), null, 2)}\n`,
    ),
    persistRunArtifact(artifacts.proposalLoopNextActionFile, `${JSON.stringify(nextAction, null, 2)}\n`),
    persistRunArtifact(artifacts.approvalDecisionPromptFile, `${loop.prompts.approvalDecision}\n`),
    persistRunArtifact(artifacts.approvalFile, `${JSON.stringify(buildAgenticCodingApprovalSnapshot(report), null, 2)}\n`),
    persistRunArtifact(artifacts.workflowProgressFile, `${JSON.stringify(buildAgenticCodingWorkflowProgressSnapshot(report), null, 2)}\n`),
    persistRunArtifact(artifacts.workflowEventsFile, `${JSON.stringify(buildAgenticCodingWorkflowEventsSnapshot(report), null, 2)}\n`),
    persistRunArtifact(artifacts.seedReportFile, `${JSON.stringify(report, null, 2)}\n`),
    persistRunArtifact(artifacts.artifactBundleFile, `${JSON.stringify(bundle, null, 2)}\n`),
  ]);
  return artifacts.artifactBundleFile;
}

export async function writeAgenticCodingProposalLoopCoworkImport(
  report: AgenticCodingRunReport,
  proposalLoopCoworkImportFile: string,
): Promise<string> {
  const resolved = path.resolve(proposalLoopCoworkImportFile);
  const artifacts = deriveAgenticCodingProposalLoopArtifactBundlePaths(path.dirname(resolved));
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(
    resolved,
    `${JSON.stringify(buildAgenticCodingProposalLoopCoworkImport(report, artifacts), null, 2)}\n`,
  );
  return resolved;
}

export async function buildAgenticCodingProposalLoopCoworkImportCheck(
  proposalLoopCoworkImportFile: string,
): Promise<AgenticCodingProposalLoopCoworkImportCheck> {
  const resolved = path.resolve(proposalLoopCoworkImportFile);
  const generatedAt = new Date().toISOString();
  let input: unknown;

  try {
    input = await readJsonFile(resolved);
  } catch (error) {
    return {
      generatedAt,
      kind: 'agentic-coding-proposal-loop-cowork-import-check',
      missingRequiredArtifactPaths: [],
      panels: [],
      primaryArtifactExists: false,
      queueArtifactExists: false,
      requiredArtifacts: [],
      schemaVersion: 1,
      source: { importFile: resolved },
      status: 'invalid',
      validationErrors: [`importFile: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const validation = parseAgenticCodingProposalLoopCoworkImport(input);
  if (!validation.coworkImport) {
    return {
      generatedAt,
      kind: 'agentic-coding-proposal-loop-cowork-import-check',
      missingRequiredArtifactPaths: [],
      panels: [],
      primaryArtifactExists: false,
      queueArtifactExists: false,
      requiredArtifacts: [],
      schemaVersion: 1,
      source: { importFile: resolved },
      status: 'invalid',
      validationErrors: validation.errors,
    };
  }

  const coworkImport = validation.coworkImport;
  const requiredArtifacts = await Promise.all(
    coworkImport.requiredArtifactPaths.map(async (artifactPath) => {
      const resolvedPath = resolveCoworkImportArtifactPath(resolved, artifactPath);
      return {
        exists: await pathExists(resolvedPath),
        path: artifactPath,
        resolvedPath,
      };
    }),
  );
  const requiredArtifactPathSet = new Set(requiredArtifacts.map((artifact) => artifact.resolvedPath));
  const panels = await Promise.all(
    coworkImport.panels.map(async (panel) => {
      const resolvedArtifactPath = resolveCoworkImportArtifactPath(resolved, panel.artifactPath);
      return {
        ...panel,
        exists: await pathExists(resolvedArtifactPath),
        required: requiredArtifactPathSet.has(resolvedArtifactPath),
        resolvedArtifactPath,
      };
    }),
  );
  const missingRequiredArtifactPaths = requiredArtifacts
    .filter((artifact) => !artifact.exists)
    .map((artifact) => artifact.path);
  const resolvedPrimaryArtifactPath = resolveCoworkImportArtifactPath(resolved, coworkImport.primaryArtifactPath);
  const resolvedQueueArtifactPath = resolveCoworkImportArtifactPath(resolved, coworkImport.queueArtifactPath);

  return {
    defaultPanelId: coworkImport.defaultPanelId,
    generatedAt,
    kind: 'agentic-coding-proposal-loop-cowork-import-check',
    missingRequiredArtifactPaths,
    panels,
    primaryArtifactPath: coworkImport.primaryArtifactPath,
    primaryArtifactExists: await pathExists(resolvedPrimaryArtifactPath),
    queueArtifactExists: await pathExists(resolvedQueueArtifactPath),
    requiredArtifacts,
    resolvedPrimaryArtifactPath,
    schemaVersion: 1,
    source: {
      importFile: resolved,
      summary: coworkImport.summary,
    },
    status: missingRequiredArtifactPaths.length > 0 ? 'missing_required' : 'ready',
    suggestedFocusPanelId: coworkImport.suggestedFocusPanelId,
    validationErrors: [],
  };
}

export function buildAgenticCodingProposalLoopCoworkWorkspace(
  check: AgenticCodingProposalLoopCoworkImportCheck,
  queue?: AgenticCodingProposalLoopCoworkWorkspaceQueue,
  stepper?: AgenticCodingProposalLoopCoworkWorkspaceStepper,
  activity?: AgenticCodingProposalLoopCoworkWorkspaceActivity,
  approval?: AgenticCodingProposalLoopCoworkWorkspaceApproval,
  commands?: AgenticCodingProposalLoopCoworkWorkspaceCommands,
  graph?: AgenticCodingProposalLoopCoworkWorkspaceGraph,
  producer?: AgenticCodingProposalLoopCoworkWorkspaceProducer,
  evidence?: AgenticCodingProposalLoopCoworkWorkspaceEvidence,
  manifest?: AgenticCodingProposalLoopCoworkWorkspaceManifest,
): AgenticCodingProposalLoopCoworkWorkspace {
  const availablePanelIds = check.panels.filter((panel) => panel.exists).map((panel) => panel.id);
  const unavailablePanelIds = check.panels.filter((panel) => !panel.exists).map((panel) => panel.id);
  const openPanelId = check.status === 'ready'
    ? [
      check.suggestedFocusPanelId,
      check.defaultPanelId,
      availablePanelIds[0],
    ].find((panelId): panelId is string => Boolean(panelId && availablePanelIds.includes(panelId)))
    : undefined;
  const openPanel = openPanelId ? check.panels.find((panel) => panel.id === openPanelId) : undefined;
  const status: AgenticCodingProposalLoopCoworkWorkspaceStatus =
    check.status === 'ready' ? 'ready'
      : check.status === 'missing_required' ? 'needs_artifacts'
      : 'invalid';
  const primaryAction = status === 'ready'
    ? {
      enabled: true,
      label: `Open ${openPanel?.title ?? 'workspace'}`,
      ...(openPanelId ? { panelId: openPanelId } : {}),
      type: 'open_panel' as const,
    }
    : status === 'needs_artifacts'
      ? {
        disabledReason: `${check.missingRequiredArtifactPaths.length} required artifact(s) missing.`,
        enabled: false,
        label: 'Resolve missing artifacts',
        type: 'resolve_missing' as const,
      }
      : {
        disabledReason: check.validationErrors[0] ?? 'Import manifest is invalid.',
        enabled: false,
        label: 'Fix import manifest',
        type: 'fix_import' as const,
      };
  const statusText = status === 'ready'
    ? `Workspace ready: ${availablePanelIds.length}/${check.panels.length} panels available.`
    : status === 'needs_artifacts'
      ? `Workspace missing ${check.missingRequiredArtifactPaths.length} required artifact(s).`
      : 'Import manifest invalid.';
  const workspacePanels = check.panels.map((panel) => ({
    artifactPath: panel.artifactPath,
    available: panel.exists,
    id: panel.id,
    required: panel.required,
    resolvedArtifactPath: panel.resolvedArtifactPath,
    role: panel.role,
    title: panel.title,
    view: panel.view,
  }));
  const statusOrder: AgenticCodingPlanStepStatus[] = ['completed', 'ready', 'blocked', 'pending', 'skipped'];
  const statusTone = (status: AgenticCodingPlanStepStatus): 'neutral' | 'success' | 'warning' | 'danger' => {
    if (status === 'completed') return 'success';
    if (status === 'ready') return 'warning';
    if (status === 'blocked') return 'danger';
    return 'neutral';
  };
  const graphLegend: AgenticCodingProposalLoopCoworkWorkspace['graphLegend'] | undefined = graph
    ? (() => {
      const typeOrder: AgenticCodingWorkflowNodeType[] = ['gate', 'analysis', 'approval', 'edit', 'verification', 'handoff'];
      return {
        ...(graph.activeNodeId ? { activeNodeId: graph.activeNodeId } : {}),
        edgeCount: graph.edgeCount,
        mode: 'passive',
        nodeCount: graph.nodeCount,
        nodeTypes: typeOrder
          .map((type) => {
            const nodes = graph.nodes.filter((node) => node.type === type);
            return {
              canvasTypes: [...new Set(nodes.map((node) => node.canvasType))].sort(),
              count: nodes.length,
              iconNames: [...new Set(nodes.map((node) => node.iconName))].sort(),
              id: type,
              label: type,
            };
          })
          .filter((entry) => entry.count > 0),
        safetyNote: 'Graph legend is display metadata only.',
        statuses: statusOrder
          .map((status) => ({
            count: graph.nodes.filter((node) => node.status === status).length,
            id: status,
            label: status,
            tone: statusTone(status),
          }))
          .filter((entry) => entry.count > 0),
      };
    })()
    : undefined;
  const graphViewport: AgenticCodingProposalLoopCoworkWorkspace['graphViewport'] | undefined = graph && graph.nodes.length > 0
    ? (() => {
      const padding = 80;
      const xValues = graph.nodes.map((node) => node.position.x);
      const yValues = graph.nodes.map((node) => node.position.y);
      const minX = Math.min(...xValues);
      const maxX = Math.max(...xValues);
      const minY = Math.min(...yValues);
      const maxY = Math.max(...yValues);
      const computePaddedBounds = (positions: Array<{ x: number; y: number }>) => {
        if (positions.length === 0) {
          return undefined;
        }

        const positionXValues = positions.map((position) => position.x);
        const positionYValues = positions.map((position) => position.y);
        const positionMinX = Math.min(...positionXValues);
        const positionMaxX = Math.max(...positionXValues);
        const positionMinY = Math.min(...positionYValues);
        const positionMaxY = Math.max(...positionYValues);
        return {
          height: positionMaxY - positionMinY + padding * 2,
          maxX: positionMaxX + padding,
          maxY: positionMaxY + padding,
          minX: positionMinX - padding,
          minY: positionMinY - padding,
          width: positionMaxX - positionMinX + padding * 2,
        };
      };
      const activeNode = graph.activeNodeId
        ? graph.nodes.find((node) => node.id === graph.activeNodeId)
        : undefined;
      const focusNodeIds = [...graph.nodes]
        .sort((left, right) =>
          left.position.y - right.position.y
          || left.position.x - right.position.x
          || left.id.localeCompare(right.id)
        )
        .map((node) => node.id);
      const activeIndex = activeNode ? focusNodeIds.indexOf(activeNode.id) : -1;
      const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
      const nodeIdSet = new Set(nodeById.keys());
      const edgeBySource = new Map(graph.edges.map((edge) => [edge.source, edge]));
      const edgeByTarget = new Map(graph.edges.map((edge) => [edge.target, edge]));
      const edgeByPair = new Map(graph.edges.map((edge) => [`${edge.source}\u0000${edge.target}`, edge]));
      const statusBounds = statusOrder.flatMap((status) => {
        const nodes = focusNodeIds
          .map((nodeId) => nodeById.get(nodeId))
          .filter((node): node is (typeof graph.nodes)[number] => node !== undefined && node.status === status);
        const bounds = computePaddedBounds(nodes.map((node) => node.position));

        return bounds
          ? [{
            bounds,
            count: nodes.length,
            id: status,
            label: status,
            nodeIds: nodes.map((node) => node.id),
            tone: statusTone(status),
          }]
          : [];
      });
      const statusBoundsById = new Map(statusBounds.map((statusBound) => [statusBound.id, statusBound]));
      const computeBoundsCenter = (bounds: {
        maxX: number;
        maxY: number;
        minX: number;
        minY: number;
      }) => ({
        x: Math.round((bounds.minX + bounds.maxX) / 2),
        y: Math.round((bounds.minY + bounds.maxY) / 2),
      });
      const statusTransitionById = new Map<string, {
        count: number;
        edgeIds: string[];
        from: AgenticCodingPlanStepStatus;
        fromNodeIds: string[];
        fromTone: 'neutral' | 'success' | 'warning' | 'danger';
        id: string;
        isCrossStatus: boolean;
        label: string;
        to: AgenticCodingPlanStepStatus;
        toNodeIds: string[];
        toTone: 'neutral' | 'success' | 'warning' | 'danger';
      }>();
      const pushUnique = (items: string[], item: string) => {
        if (!items.includes(item)) {
          items.push(item);
        }
      };
      for (const edge of graph.edges) {
        const sourceNode = nodeById.get(edge.source);
        const targetNode = nodeById.get(edge.target);
        if (!sourceNode || !targetNode) {
          continue;
        }

        const id = `${sourceNode.status}->${targetNode.status}`;
        const existingTransition = statusTransitionById.get(id);
        const transition = existingTransition ?? {
          count: 0,
          edgeIds: [],
          from: sourceNode.status,
          fromNodeIds: [],
          fromTone: statusTone(sourceNode.status),
          id,
          isCrossStatus: sourceNode.status !== targetNode.status,
          label: `${sourceNode.status} to ${targetNode.status}`,
          to: targetNode.status,
          toNodeIds: [],
          toTone: statusTone(targetNode.status),
        };

        transition.count += 1;
        transition.edgeIds.push(edge.id);
        pushUnique(transition.fromNodeIds, edge.source);
        pushUnique(transition.toNodeIds, edge.target);
        statusTransitionById.set(id, transition);
      }
      const statusTransitions = [...statusTransitionById.values()];
      const statusTransitionBridges = statusTransitions.flatMap((transition) => {
        if (!transition.isCrossStatus) {
          return [];
        }

        const fromStatusBounds = statusBoundsById.get(transition.from);
        const toStatusBounds = statusBoundsById.get(transition.to);
        if (!fromStatusBounds || !toStatusBounds) {
          return [];
        }

        return [{
          count: transition.count,
          edgeIds: transition.edgeIds,
          from: transition.from,
          fromBounds: fromStatusBounds.bounds,
          fromCenter: computeBoundsCenter(fromStatusBounds.bounds),
          fromTone: transition.fromTone,
          id: transition.id,
          isCrossStatus: true as const,
          label: transition.label,
          to: transition.to,
          toBounds: toStatusBounds.bounds,
          toCenter: computeBoundsCenter(toStatusBounds.bounds),
          toTone: transition.toTone,
        }];
      });
      const uniqueStatusIds = (ids: AgenticCodingPlanStepStatus[]) => [...new Set(ids)];
      const statusTransitionBridgeSummary = statusTransitionBridges.length > 0
        ? {
          allBridgesCrossStatus: statusTransitionBridges.every((bridge) => bridge.isCrossStatus),
          bridgeCount: statusTransitionBridges.length,
          bridgeEdgeCount: statusTransitionBridges.reduce((count, bridge) => count + bridge.count, 0),
          bridgeIds: statusTransitionBridges.map((bridge) => bridge.id),
          fromStatusIds: uniqueStatusIds(statusTransitionBridges.map((bridge) => bridge.from)),
          toStatusIds: uniqueStatusIds(statusTransitionBridges.map((bridge) => bridge.to)),
          tonePairs: statusTransitionBridges.map((bridge) => ({
            fromTone: bridge.fromTone,
            id: bridge.id,
            toTone: bridge.toTone,
          })),
        }
        : undefined;
      const statusTransitionBridgeViewportBounds = computePaddedBounds(statusTransitionBridges.flatMap((bridge) => [
        bridge.fromCenter,
        bridge.toCenter,
      ]));
      const statusTransitionBridgeViewport = statusTransitionBridgeViewportBounds
        ? {
          bounds: statusTransitionBridgeViewportBounds,
          bridgeCount: statusTransitionBridges.length,
          bridgeEdgeCount: statusTransitionBridges.reduce((count, bridge) => count + bridge.count, 0),
          bridgeIds: statusTransitionBridges.map((bridge) => bridge.id),
          center: computeBoundsCenter(statusTransitionBridgeViewportBounds),
          padding,
        }
        : undefined;
      const statusTransitionSummary = statusTransitions.length > 0
        ? (() => {
          const crossStatusTransitions = statusTransitions.filter((transition) => transition.isCrossStatus);
          const sameStatusTransitions = statusTransitions.filter((transition) => !transition.isCrossStatus);
          const trackedEdgeCount = statusTransitions.reduce((count, transition) => count + transition.count, 0);

          return {
            crossStatusEdgeCount: crossStatusTransitions.reduce((count, transition) => count + transition.count, 0),
            crossStatusTransitionCount: crossStatusTransitions.length,
            crossStatusTransitionIds: crossStatusTransitions.map((transition) => transition.id),
            sameStatusEdgeCount: sameStatusTransitions.reduce((count, transition) => count + transition.count, 0),
            sameStatusTransitionCount: sameStatusTransitions.length,
            sameStatusTransitionIds: sameStatusTransitions.map((transition) => transition.id),
            totalEdgeCount: graph.edgeCount,
            trackedEdgeCount,
            transitionCount: statusTransitions.length,
            untrackedEdgeCount: Math.max(graph.edgeCount - trackedEdgeCount, 0),
          };
        })()
        : undefined;
      const buildFocusEntry = (index: number) => {
        const nodeId = focusNodeIds[index];
        const node = nodeId ? nodeById.get(nodeId) : undefined;
        return node
          ? {
            id: node.id,
            index,
            position: node.position,
          }
          : undefined;
      };
      const currentFocusEntry = activeIndex >= 0 ? buildFocusEntry(activeIndex) : undefined;
      const nextFocusEntry = activeIndex >= 0 ? buildFocusEntry(activeIndex + 1) : undefined;
      const previousFocusEntry = activeIndex >= 0 ? buildFocusEntry(activeIndex - 1) : undefined;
      const focusWindow = currentFocusEntry
        ? {
          current: currentFocusEntry,
          hasNext: activeIndex < focusNodeIds.length - 1,
          hasPrevious: activeIndex > 0,
          ...(nextFocusEntry ? { next: nextFocusEntry } : {}),
          ...(previousFocusEntry ? { previous: previousFocusEntry } : {}),
        }
        : undefined;
      const focusWindowEntries = focusWindow
        ? [
          ...(focusWindow.previous ? [focusWindow.previous] : []),
          focusWindow.current,
          ...(focusWindow.next ? [focusWindow.next] : []),
        ]
        : [];
      const focusWindowRangeFirst = focusWindowEntries[0];
      const focusWindowRangeLast = focusWindowEntries[focusWindowEntries.length - 1];
      const focusWindowRange = focusWindowRangeFirst && focusWindowRangeLast
        ? {
          containsEnd: focusWindowRangeLast.index === focusNodeIds.length - 1,
          containsStart: focusWindowRangeFirst.index === 0,
          endIndex: focusWindowRangeLast.index,
          nodeIds: focusWindowEntries.map((entry) => entry.id),
          size: focusWindowEntries.length,
          startIndex: focusWindowRangeFirst.index,
          totalNodeCount: focusNodeIds.length,
        }
        : undefined;
      const focusWindowBounds = focusWindow
        ? computePaddedBounds(focusWindowEntries.map((entry) => entry.position))
        : undefined;
      const focusWindowSegments: NonNullable<
        AgenticCodingProposalLoopCoworkWorkspace['graphViewport']
      >['focusWindowSegments'] = [];
      for (let index = 1; index < focusWindowEntries.length; index += 1) {
        const sourceEntry = focusWindowEntries[index - 1];
        const targetEntry = focusWindowEntries[index];
        if (!sourceEntry || !targetEntry) continue; // bounds guarantee both defined
        const edge = edgeByPair.get(`${sourceEntry.id}\u0000${targetEntry.id}`);
        if (edge) {
          focusWindowSegments.push({
            edgeId: edge.id,
            source: edge.source,
            sourcePosition: sourceEntry.position,
            target: edge.target,
            targetPosition: targetEntry.position,
          });
        }
      }
      const focusWindowStatuses = statusOrder
        .map((status) => ({
          count: focusWindowEntries.filter((entry) => nodeById.get(entry.id)?.status === status).length,
          id: status,
          label: status,
          tone: statusTone(status),
        }))
        .filter((entry) => entry.count > 0);
      const focusWindowSummary = focusWindow && focusWindowRange && activeNode
        ? {
          currentIndex: focusWindow.current.index,
          currentNodeId: focusWindow.current.id,
          currentStatus: activeNode.status,
          currentTone: statusTone(activeNode.status),
          endIndex: focusWindowRange.endIndex,
          hasNext: focusWindow.hasNext,
          hasPrevious: focusWindow.hasPrevious,
          nodeIds: focusWindowRange.nodeIds,
          segmentCount: focusWindowSegments.length,
          startIndex: focusWindowRange.startIndex,
          statusIds: focusWindowStatuses.map((entry) => entry.id),
          totalNodeCount: focusWindowRange.totalNodeCount,
          windowNodeCount: focusWindowRange.size,
        }
        : undefined;
      const buildFocusWindowControl = (
        id: 'previous' | 'current' | 'next',
        label: string,
        actionType: 'focus_previous' | 'focus_current' | 'focus_next',
        keyHint: 'ArrowUp' | 'Enter' | 'ArrowDown',
        entry: { id: string; index: number; position: { x: number; y: number } } | undefined,
        isActive: boolean,
      ) => {
        const node = entry ? nodeById.get(entry.id) : undefined;
        let disabledReason: 'no_previous_focus' | 'no_next_focus' | undefined;
        if (!entry && id === 'previous') {
          disabledReason = 'no_previous_focus';
        } else if (!entry && id === 'next') {
          disabledReason = 'no_next_focus';
        }

        return {
          actionType,
          canExecute: false as const,
          ...(disabledReason ? { disabledReason } : {}),
          enabled: Boolean(entry),
          executionMode: 'display_only' as const,
          id,
          isActive,
          keyHint,
          label,
          safetyNote: 'Focus controls are display metadata only.',
          ...(entry ? {
            targetIndex: entry.index,
            targetNodeId: entry.id,
            targetPosition: entry.position,
          } : {}),
          ...(node ? { targetStatus: node.status } : {}),
          tone: node ? statusTone(node.status) : 'neutral',
        };
      };
      const focusWindowControls = focusWindow
        ? [
          buildFocusWindowControl(
            'previous',
            'Previous focus',
            'focus_previous',
            'ArrowUp',
            focusWindow.previous,
            false,
          ),
          buildFocusWindowControl(
            'current',
            'Current focus',
            'focus_current',
            'Enter',
            focusWindow.current,
            true,
          ),
          buildFocusWindowControl(
            'next',
            'Next focus',
            'focus_next',
            'ArrowDown',
            focusWindow.next,
            false,
          ),
        ]
        : [];
      const activeFocusWindowControl = focusWindowControls.find((control) => control.isActive);
      const focusWindowControlSummary = focusWindowControls.length > 0
        ? {
          ...(activeFocusWindowControl ? { activeControlId: activeFocusWindowControl.id } : {}),
          controlCount: focusWindowControls.length,
          disabledControlIds: focusWindowControls
            .filter((control) => !control.enabled)
            .map((control) => control.id),
          enabledControlIds: focusWindowControls
            .filter((control) => control.enabled)
            .map((control) => control.id),
          keyHints: focusWindowControls.map((control) => ({
            actionType: control.actionType,
            id: control.id,
            keyHint: control.keyHint,
          })),
        }
        : undefined;
      const focusWindowControlSafety = focusWindowControls.length > 0
        ? {
          allControlsDisplayOnly: focusWindowControls.every((control) => control.executionMode === 'display_only'),
          canExecuteAny: false as const,
          controlCount: focusWindowControls.length,
          displayOnlyControlCount: focusWindowControls.filter((control) => control.executionMode === 'display_only').length,
          executableControlCount: 0,
          executionMode: 'display_only' as const,
          safetyNote: 'Focus controls are display metadata only.',
        }
        : undefined;
      const activeTrail = activeNode
        ? (() => {
          const edgeIds: string[] = [];
          const nodeIds: string[] = [];
          const segments: NonNullable<
            AgenticCodingProposalLoopCoworkWorkspace['graphViewport']
          >['activeTrailSegments'] = [];
          const visitedNodeIds = new Set<string>();
          let currentNodeId = activeNode.id;

          while (!visitedNodeIds.has(currentNodeId)) {
            visitedNodeIds.add(currentNodeId);
            nodeIds.unshift(currentNodeId);

            const incomingEdge = edgeByTarget.get(currentNodeId);
            if (!incomingEdge || !nodeIdSet.has(incomingEdge.source)) {
              break;
            }

            const sourceNode = nodeById.get(incomingEdge.source);
            const targetNode = nodeById.get(incomingEdge.target);
            if (!sourceNode || !targetNode) {
              break;
            }

            edgeIds.unshift(incomingEdge.id);
            segments.unshift({
              edgeId: incomingEdge.id,
              source: incomingEdge.source,
              sourcePosition: sourceNode.position,
              target: incomingEdge.target,
              targetPosition: targetNode.position,
            });
            currentNodeId = incomingEdge.source;
          }

          return { edgeIds, nodeIds, segments };
        })()
        : { edgeIds: [], nodeIds: [], segments: [] };
      const upcomingTrail = activeNode
        ? (() => {
          const edgeIds: string[] = [];
          const nodeIds: string[] = [];
          const segments: NonNullable<
            AgenticCodingProposalLoopCoworkWorkspace['graphViewport']
          >['upcomingTrailSegments'] = [];
          const visitedNodeIds = new Set([activeNode.id]);
          let currentNodeId = activeNode.id;

          while (true) {
            const outgoingEdge = edgeBySource.get(currentNodeId);
            if (!outgoingEdge || !nodeIdSet.has(outgoingEdge.target) || visitedNodeIds.has(outgoingEdge.target)) {
              break;
            }

            const sourceNode = nodeById.get(outgoingEdge.source);
            const targetNode = nodeById.get(outgoingEdge.target);
            if (!sourceNode || !targetNode) {
              break;
            }

            edgeIds.push(outgoingEdge.id);
            nodeIds.push(outgoingEdge.target);
            segments.push({
              edgeId: outgoingEdge.id,
              source: outgoingEdge.source,
              sourcePosition: sourceNode.position,
              target: outgoingEdge.target,
              targetPosition: targetNode.position,
            });
            visitedNodeIds.add(outgoingEdge.target);
            currentNodeId = outgoingEdge.target;
          }

          return { edgeIds, nodeIds, segments };
        })()
        : { edgeIds: [], nodeIds: [], segments: [] };
      const activeTrailPositions = activeTrail.nodeIds
        .map((nodeId) => nodeById.get(nodeId)?.position)
        .filter((position): position is { x: number; y: number } => Boolean(position));
      const activeTrailBounds = computePaddedBounds(activeTrailPositions);
      const upcomingTrailPositions = [
        ...(activeNode ? [activeNode.position] : []),
        ...upcomingTrail.nodeIds
          .map((nodeId) => nodeById.get(nodeId)?.position)
          .filter((position): position is { x: number; y: number } => Boolean(position)),
      ];
      const upcomingTrailBounds = computePaddedBounds(upcomingTrailPositions);
      const activeTrailProgress = activeIndex >= 0
        ? {
          activeIndex,
          activeOrdinal: activeIndex + 1,
          ratio: Number(((activeIndex + 1) / focusNodeIds.length).toFixed(3)),
          totalEdgeCount: graph.edgeCount,
          totalNodeCount: focusNodeIds.length,
          trailEdgeCount: activeTrail.edgeIds.length,
          trailNodeCount: activeTrail.nodeIds.length,
        }
        : undefined;
      const upcomingTrailProgress = activeIndex >= 0
        ? {
          remainingEdgeCount: upcomingTrail.edgeIds.length,
          remainingNodeCount: upcomingTrail.nodeIds.length,
          remainingRatio: Number((upcomingTrail.nodeIds.length / focusNodeIds.length).toFixed(3)),
          totalEdgeCount: graph.edgeCount,
          totalNodeCount: focusNodeIds.length,
        }
        : undefined;
      const trailProgressSummary = activeNode && activeTrailProgress && upcomingTrailProgress
        ? {
          activeNodeId: activeNode.id,
          isAtEnd: upcomingTrail.nodeIds.length === 0,
          reachedEdgeCount: activeTrail.edgeIds.length,
          reachedNodeCount: activeTrail.nodeIds.length,
          reachedRatio: activeTrailProgress.ratio,
          remainingEdgeCount: upcomingTrail.edgeIds.length,
          remainingNodeCount: upcomingTrail.nodeIds.length,
          remainingRatio: upcomingTrailProgress.remainingRatio,
          totalEdgeCount: graph.edgeCount,
          totalNodeCount: focusNodeIds.length,
        }
        : undefined;
      const renderLayers: NonNullable<AgenticCodingProposalLoopCoworkWorkspace['graphViewport']>['renderLayers'] = [
        {
          id: 'status-regions',
          itemCount: statusBounds.length,
          label: 'Status regions',
          mode: 'passive',
          order: 10,
          safetyNote: 'Render layer is display metadata only.',
          visible: statusBounds.length > 0,
        },
        {
          id: 'status-bridges',
          itemCount: statusTransitionBridges.length,
          label: 'Status bridges',
          mode: 'passive',
          order: 20,
          safetyNote: 'Render layer is display metadata only.',
          visible: statusTransitionBridges.length > 0,
        },
        {
          id: 'active-trail',
          itemCount: activeTrail.segments.length,
          label: 'Active trail',
          mode: 'passive',
          order: 30,
          safetyNote: 'Render layer is display metadata only.',
          visible: activeTrail.segments.length > 0,
        },
        {
          id: 'upcoming-trail',
          itemCount: upcomingTrail.segments.length,
          label: 'Upcoming trail',
          mode: 'passive',
          order: 40,
          safetyNote: 'Render layer is display metadata only.',
          visible: upcomingTrail.segments.length > 0,
        },
        {
          id: 'focus-window',
          itemCount: focusWindowSegments.length,
          label: 'Focus window',
          mode: 'passive',
          order: 50,
          safetyNote: 'Render layer is display metadata only.',
          visible: focusWindowSegments.length > 0,
        },
        {
          id: 'focus-controls',
          itemCount: focusWindowControls.length,
          label: 'Focus controls',
          mode: 'passive',
          order: 60,
          safetyNote: 'Render layer is display metadata only.',
          visible: focusWindowControls.length > 0,
        },
      ];
      const visibleRenderLayers = renderLayers.filter((layer) => layer.visible);
      const renderLayerSummary = renderLayers.length > 0
        ? {
          layerCount: renderLayers.length,
          layerIds: renderLayers.map((layer) => layer.id),
          mode: 'passive' as const,
          safetyNote: 'Render layers are display metadata only.',
          totalItemCount: renderLayers.reduce((count, layer) => count + layer.itemCount, 0),
          visibleLayerCount: visibleRenderLayers.length,
          visibleLayerIds: visibleRenderLayers.map((layer) => layer.id),
        }
        : undefined;
      const renderLayerSafety = renderLayers.length > 0
        ? {
          allLayersPassive: renderLayers.every((layer) => layer.mode === 'passive'),
          canExecuteAny: false as const,
          executableLayerCount: 0,
          layerCount: renderLayers.length,
          mode: 'passive' as const,
          safetyNote: 'Render layers are display metadata only.',
        }
        : undefined;
      type GraphViewport = NonNullable<AgenticCodingProposalLoopCoworkWorkspace['graphViewport']>;
      type RenderLayerId = GraphViewport['renderLayers'][number]['id'];
      type RenderLayerGroupId = GraphViewport['renderLayerGroups'][number]['id'];
      type RenderLayerGroupBadgeTone = GraphViewport['renderLayerGroupBadges'][number]['tone'];
      const buildRenderLayerGroup = (
        id: RenderLayerGroupId,
        label: string,
        order: number,
        layerIds: RenderLayerId[],
      ): GraphViewport['renderLayerGroups'][number] => {
        const groupLayers = renderLayers.filter((layer) => layerIds.includes(layer.id));
        const visibleGroupLayers = groupLayers.filter((layer) => layer.visible);

        return {
          id,
          label,
          layerCount: groupLayers.length,
          layerIds,
          mode: 'passive',
          order,
          safetyNote: 'Render layer group is display metadata only.',
          totalItemCount: groupLayers.reduce((count, layer) => count + layer.itemCount, 0),
          visibleLayerCount: visibleGroupLayers.length,
          visibleLayerIds: visibleGroupLayers.map((layer) => layer.id),
        };
      };
      const renderLayerGroupBadgeTone = (id: RenderLayerGroupId): RenderLayerGroupBadgeTone => {
        if (id === 'regions') {
          return 'success';
        }

        if (id === 'paths') {
          return 'warning';
        }

        return 'neutral';
      };
      const renderLayerGroupBadgeToneLabel = (tone: RenderLayerGroupBadgeTone): string => {
        if (tone === 'success') {
          return 'Success';
        }

        if (tone === 'warning') {
          return 'Warning';
        }

        if (tone === 'danger') {
          return 'Danger';
        }

        return 'Neutral';
      };
      const renderLayerGroups: GraphViewport['renderLayerGroups'] = [
        buildRenderLayerGroup('regions', 'Regions', 10, ['status-regions', 'status-bridges']),
        buildRenderLayerGroup('paths', 'Paths', 20, ['active-trail', 'upcoming-trail']),
        buildRenderLayerGroup('focus', 'Focus', 30, ['focus-window', 'focus-controls']),
      ];
      const visibleRenderLayerGroups = renderLayerGroups.filter((group) => group.visibleLayerCount > 0);
      const renderLayerGroupSummary = renderLayerGroups.length > 0
        ? {
          groupCount: renderLayerGroups.length,
          groupIds: renderLayerGroups.map((group) => group.id),
          mode: 'passive' as const,
          safetyNote: 'Render layer groups are display metadata only.',
          totalItemCount: renderLayerGroups.reduce((count, group) => count + group.totalItemCount, 0),
          visibleGroupCount: visibleRenderLayerGroups.length,
          visibleGroupIds: visibleRenderLayerGroups.map((group) => group.id),
        }
        : undefined;
      const renderLayerGroupSafety = renderLayerGroups.length > 0
        ? {
          allGroupsPassive: renderLayerGroups.every((group) => group.mode === 'passive'),
          canExecuteAny: false as const,
          executableGroupCount: 0,
          groupCount: renderLayerGroups.length,
          mode: 'passive' as const,
          safetyNote: 'Render layer groups are display metadata only.',
        }
        : undefined;
      const renderLayerGroupBadges: GraphViewport['renderLayerGroupBadges'] = renderLayerGroups.map((group) => {
        const countLabel = `${group.totalItemCount} item${group.totalItemCount === 1 ? '' : 's'}`;
        const tone = renderLayerGroupBadgeTone(group.id);

        return {
          accessibilityLabel: `${group.label} badge: ${countLabel}, ${tone} tone.`,
          countLabel,
          groupId: group.id,
          id: `${group.id}-badge`,
          itemCount: group.totalItemCount,
          label: group.label,
          layerCount: group.layerCount,
          mode: 'passive',
          safetyNote: 'Render layer group badge is display metadata only.',
          tone,
          visible: group.visibleLayerCount > 0,
        };
      });
      const visibleRenderLayerGroupBadges = renderLayerGroupBadges.filter((badge) => badge.visible);
      const renderLayerGroupBadgeSummary = renderLayerGroupBadges.length > 0
        ? {
          badgeCount: renderLayerGroupBadges.length,
          badgeIds: renderLayerGroupBadges.map((badge) => badge.id),
          countLabels: renderLayerGroupBadges.map((badge) => badge.countLabel),
          mode: 'passive' as const,
          safetyNote: 'Render layer group badges are display metadata only.',
          totalItemCount: renderLayerGroupBadges.reduce((count, badge) => count + badge.itemCount, 0),
          visibleBadgeCount: visibleRenderLayerGroupBadges.length,
          visibleBadgeIds: visibleRenderLayerGroupBadges.map((badge) => badge.id),
        }
        : undefined;
      const renderLayerGroupBadgeAccessibilitySummary = renderLayerGroupBadges.length > 0
        ? {
          accessibilityLabels: renderLayerGroupBadges.map((badge) => badge.accessibilityLabel),
          badgeCount: renderLayerGroupBadges.length,
          badgeIds: renderLayerGroupBadges.map((badge) => badge.id),
          labelCount: renderLayerGroupBadges.length,
          mode: 'passive' as const,
          safetyNote: 'Render layer group badge accessibility labels are display metadata only.',
        }
        : undefined;
      const renderLayerGroupBadgeAccessibilityLabels = renderLayerGroupBadges.map((badge) => badge.accessibilityLabel);
      const renderLayerGroupBadgeDuplicateAccessibilityLabels = Array.from(new Set(
        renderLayerGroupBadgeAccessibilityLabels.filter((label, index, labels) => labels.indexOf(label) !== index),
      ));
      const renderLayerGroupBadgeAccessibilityAudit = renderLayerGroupBadges.length > 0
        ? {
          allLabelsPresent: renderLayerGroupBadges.every((badge) => badge.accessibilityLabel.length > 0),
          badgeCount: renderLayerGroupBadges.length,
          duplicateLabelCount: renderLayerGroupBadgeDuplicateAccessibilityLabels.length,
          duplicateLabels: renderLayerGroupBadgeDuplicateAccessibilityLabels,
          labelCount: renderLayerGroupBadges.filter((badge) => badge.accessibilityLabel.length > 0).length,
          missingLabelCount: renderLayerGroupBadges.filter((badge) => badge.accessibilityLabel.length === 0).length,
          mode: 'passive' as const,
          safetyNote: 'Render layer group badge accessibility audit is display metadata only.',
        }
        : undefined;
      const renderLayerGroupBadgeAccessibilityIsHealthy = renderLayerGroupBadgeAccessibilityAudit
        ? renderLayerGroupBadgeAccessibilityAudit.allLabelsPresent
          && renderLayerGroupBadgeAccessibilityAudit.duplicateLabelCount === 0
        : false;
      const renderLayerGroupBadgeAccessibilityHealth = renderLayerGroupBadgeAccessibilityAudit
        ? {
          badgeCount: renderLayerGroupBadgeAccessibilityAudit.badgeCount,
          duplicateLabelCount: renderLayerGroupBadgeAccessibilityAudit.duplicateLabelCount,
          labelCount: renderLayerGroupBadgeAccessibilityAudit.labelCount,
          missingLabelCount: renderLayerGroupBadgeAccessibilityAudit.missingLabelCount,
          mode: 'passive' as const,
          safetyNote: 'Render layer group badge accessibility health is display metadata only.',
          status: renderLayerGroupBadgeAccessibilityIsHealthy ? 'ready' as const : 'needs_attention' as const,
          summary: renderLayerGroupBadgeAccessibilityIsHealthy
            ? 'All render layer group badge accessibility labels are present and unique.'
            : 'Render layer group badge accessibility labels need attention.',
          tone: renderLayerGroupBadgeAccessibilityIsHealthy ? 'success' as const : 'warning' as const,
        }
        : undefined;
      const renderLayerGroupBadgeAccessibilityChecklist = renderLayerGroupBadgeAccessibilityAudit
        ? [
          {
            badgeCount: renderLayerGroupBadgeAccessibilityAudit.badgeCount,
            id: 'labels-present' as const,
            issueCount: renderLayerGroupBadgeAccessibilityAudit.missingLabelCount,
            label: 'Labels present',
            mode: 'passive' as const,
            safetyNote: 'Render layer group badge accessibility checklist is display metadata only.',
            status: renderLayerGroupBadgeAccessibilityAudit.allLabelsPresent ? 'ready' as const : 'needs_attention' as const,
            summary: renderLayerGroupBadgeAccessibilityAudit.allLabelsPresent
              ? 'All render layer group badge accessibility labels are present.'
              : 'Some render layer group badge accessibility labels are missing.',
            tone: renderLayerGroupBadgeAccessibilityAudit.allLabelsPresent ? 'success' as const : 'warning' as const,
          },
          {
            badgeCount: renderLayerGroupBadgeAccessibilityAudit.badgeCount,
            id: 'labels-unique' as const,
            issueCount: renderLayerGroupBadgeAccessibilityAudit.duplicateLabelCount,
            label: 'Labels unique',
            mode: 'passive' as const,
            safetyNote: 'Render layer group badge accessibility checklist is display metadata only.',
            status: renderLayerGroupBadgeAccessibilityAudit.duplicateLabelCount === 0 ? 'ready' as const : 'needs_attention' as const,
            summary: renderLayerGroupBadgeAccessibilityAudit.duplicateLabelCount === 0
              ? 'All render layer group badge accessibility labels are unique.'
              : 'Some render layer group badge accessibility labels are duplicated.',
            tone: renderLayerGroupBadgeAccessibilityAudit.duplicateLabelCount === 0 ? 'success' as const : 'warning' as const,
          },
        ]
        : undefined;
      const renderLayerGroupBadgeAccessibilityChecklistSummary = renderLayerGroupBadgeAccessibilityChecklist
        ? {
          badgeCount: renderLayerGroupBadgeAccessibilityChecklist[0]?.badgeCount ?? 0,
          checkCount: renderLayerGroupBadgeAccessibilityChecklist.length,
          checkIds: renderLayerGroupBadgeAccessibilityChecklist.map((check) => check.id),
          issueCount: renderLayerGroupBadgeAccessibilityChecklist.reduce((count, check) => count + check.issueCount, 0),
          mode: 'passive' as const,
          needsAttentionCheckCount: renderLayerGroupBadgeAccessibilityChecklist.filter((check) => check.status === 'needs_attention').length,
          readyCheckCount: renderLayerGroupBadgeAccessibilityChecklist.filter((check) => check.status === 'ready').length,
          safetyNote: 'Render layer group badge accessibility checklist summary is display metadata only.',
          status: renderLayerGroupBadgeAccessibilityChecklist.every((check) => check.status === 'ready')
            ? 'ready' as const
            : 'needs_attention' as const,
          tone: renderLayerGroupBadgeAccessibilityChecklist.every((check) => check.status === 'ready')
            ? 'success' as const
            : 'warning' as const,
        }
        : undefined;
      const renderLayerGroupBadgeSafety = renderLayerGroupBadges.length > 0
        ? {
          allBadgesPassive: renderLayerGroupBadges.every((badge) => badge.mode === 'passive'),
          badgeCount: renderLayerGroupBadges.length,
          canExecuteAny: false as const,
          executableBadgeCount: 0,
          mode: 'passive' as const,
          safetyNote: 'Render layer group badges are display metadata only.',
        }
        : undefined;
      const renderLayerGroupBadgeToneSummary = renderLayerGroupBadges.length > 0
        ? {
          badgeCount: renderLayerGroupBadges.length,
          mode: 'passive' as const,
          safetyNote: 'Render layer group badge tones are display metadata only.',
          toneIds: renderLayerGroupBadges.map((badge) => badge.tone),
          tonePairs: renderLayerGroupBadges.map((badge) => ({
            badgeId: badge.id,
            tone: badge.tone,
          })),
          uniqueToneCount: new Set(renderLayerGroupBadges.map((badge) => badge.tone)).size,
          uniqueToneIds: Array.from(new Set(renderLayerGroupBadges.map((badge) => badge.tone))),
        }
        : undefined;
      const renderLayerGroupBadgeToneLegend: GraphViewport['renderLayerGroupBadgeToneLegend'] = renderLayerGroupBadgeToneSummary?.uniqueToneIds.map((tone) => {
        const toneBadges = renderLayerGroupBadges.filter((badge) => badge.tone === tone);

        return {
          badgeCount: toneBadges.length,
          badgeIds: toneBadges.map((badge) => badge.id),
          id: `${tone}-badge-tone`,
          label: renderLayerGroupBadgeToneLabel(tone),
          mode: 'passive',
          safetyNote: 'Render layer group badge tone legend is display metadata only.',
          tone,
        };
      });
      const renderLayerGroupBadgeToneLegendSummary = renderLayerGroupBadgeToneLegend
        ? {
          badgeCount: renderLayerGroupBadgeToneLegend.reduce((count, item) => count + item.badgeCount, 0),
          labelIds: renderLayerGroupBadgeToneLegend.map((item) => item.id),
          labels: renderLayerGroupBadgeToneLegend.map((item) => item.label),
          legendCount: renderLayerGroupBadgeToneLegend.length,
          mode: 'passive' as const,
          safetyNote: 'Render layer group badge tone legend summary is display metadata only.',
          toneIds: renderLayerGroupBadgeToneLegend.map((item) => item.tone),
        }
        : undefined;
      return {
        ...(graph.activeNodeId ? { activeNodeId: graph.activeNodeId } : {}),
        ...(activeIndex >= 0 ? { activeIndex } : {}),
        ...(activeNode ? { activePosition: activeNode.position } : {}),
        ...(activeTrailBounds ? { activeTrailBounds } : {}),
        activeTrailEdgeIds: activeTrail.edgeIds,
        activeTrailNodeIds: activeTrail.nodeIds,
        ...(activeTrailProgress ? { activeTrailProgress } : {}),
        activeTrailSegments: activeTrail.segments,
        ...(trailProgressSummary ? { trailProgressSummary } : {}),
        upcomingTrailEdgeIds: upcomingTrail.edgeIds,
        upcomingTrailNodeIds: upcomingTrail.nodeIds,
        ...(upcomingTrailBounds ? { upcomingTrailBounds } : {}),
        ...(upcomingTrailProgress ? { upcomingTrailProgress } : {}),
        upcomingTrailSegments: upcomingTrail.segments,
        bounds: {
          height: maxY - minY + padding * 2,
          maxX: maxX + padding,
          maxY: maxY + padding,
          minX: minX - padding,
          minY: minY - padding,
          width: maxX - minX + padding * 2,
        },
        center: {
          x: Math.round((minX + maxX) / 2),
          y: Math.round((minY + maxY) / 2),
        },
        edgeCount: graph.edgeCount,
        statusBounds,
        statusTransitionBridges,
        ...(statusTransitionBridgeSummary ? { statusTransitionBridgeSummary } : {}),
        ...(statusTransitionBridgeViewport ? { statusTransitionBridgeViewport } : {}),
        statusTransitions,
        ...(statusTransitionSummary ? { statusTransitionSummary } : {}),
        renderLayers,
        ...(renderLayerSummary ? { renderLayerSummary } : {}),
        ...(renderLayerSafety ? { renderLayerSafety } : {}),
        renderLayerGroups,
        ...(renderLayerGroupSummary ? { renderLayerGroupSummary } : {}),
        ...(renderLayerGroupSafety ? { renderLayerGroupSafety } : {}),
        renderLayerGroupBadges,
        ...(renderLayerGroupBadgeSummary ? { renderLayerGroupBadgeSummary } : {}),
        ...(renderLayerGroupBadgeAccessibilitySummary ? { renderLayerGroupBadgeAccessibilitySummary } : {}),
        ...(renderLayerGroupBadgeAccessibilityAudit ? { renderLayerGroupBadgeAccessibilityAudit } : {}),
        ...(renderLayerGroupBadgeAccessibilityHealth ? { renderLayerGroupBadgeAccessibilityHealth } : {}),
        ...(renderLayerGroupBadgeAccessibilityChecklist ? { renderLayerGroupBadgeAccessibilityChecklist } : {}),
        ...(renderLayerGroupBadgeAccessibilityChecklistSummary ? { renderLayerGroupBadgeAccessibilityChecklistSummary } : {}),
        ...(renderLayerGroupBadgeSafety ? { renderLayerGroupBadgeSafety } : {}),
        ...(renderLayerGroupBadgeToneSummary ? { renderLayerGroupBadgeToneSummary } : {}),
        ...(renderLayerGroupBadgeToneLegend ? { renderLayerGroupBadgeToneLegend } : {}),
        ...(renderLayerGroupBadgeToneLegendSummary ? { renderLayerGroupBadgeToneLegendSummary } : {}),
        ...(focusWindowBounds ? { focusWindowBounds } : {}),
        ...(focusWindowRange ? { focusWindowRange } : {}),
        focusWindowSegments,
        focusWindowStatuses,
        ...(focusWindowSummary ? { focusWindowSummary } : {}),
        focusWindowControls,
        ...(focusWindowControlSummary ? { focusWindowControlSummary } : {}),
        ...(focusWindowControlSafety ? { focusWindowControlSafety } : {}),
        ...(focusWindow ? { focusWindow } : {}),
        focusNodeIds,
        mode: 'passive',
        nodeCount: graph.nodeCount,
        padding,
        safetyNote: 'Graph viewport is display metadata only.',
      };
    })()
    : undefined;
  const navigationGroupDefinitions: Array<{
    id: 'workflow' | 'review' | 'producer' | 'evidence';
    label: string;
    panelIds: string[];
  }> = [
    { id: 'workflow', label: 'Workflow', panelIds: ['canvas', 'next-action', 'events'] },
    { id: 'review', label: 'Review', panelIds: ['approval', 'producer-review'] },
    { id: 'producer', label: 'Producer', panelIds: ['producer-request', 'producer-dispatch'] },
    { id: 'evidence', label: 'Evidence', panelIds: ['seed-report', 'manifest'] },
  ];
  const navigation = {
    ...(openPanelId ? { activePanelId: openPanelId } : {}),
    availableCount: availablePanelIds.length,
    ...(check.defaultPanelId ? { defaultPanelId: check.defaultPanelId } : {}),
    groups: navigationGroupDefinitions.map((group) => {
      const panelIds = group.panelIds.filter((panelId) => workspacePanels.some((panel) => panel.id === panelId));
      return {
        availablePanelIds: panelIds.filter((panelId) => availablePanelIds.includes(panelId)),
        id: group.id,
        label: group.label,
        panelIds,
        unavailablePanelIds: panelIds.filter((panelId) => unavailablePanelIds.includes(panelId)),
      };
    }),
    missingRequiredCount: check.missingRequiredArtifactPaths.length,
    panelCount: check.panels.length,
    ...(check.suggestedFocusPanelId ? { recommendedPanelId: check.suggestedFocusPanelId } : {}),
    requiredCount: workspacePanels.filter((panel) => panel.required).length,
    tabs: workspacePanels.map((panel) => ({
      active: panel.id === openPanelId,
      available: panel.available,
      ...(!panel.available ? { disabledReason: 'Artifact is missing.' } : {}),
      id: panel.id,
      recommended: panel.id === check.suggestedFocusPanelId,
      required: panel.required,
      title: panel.title,
      view: panel.view,
    })),
  };
  const guardrails = {
    ...(approval?.state ? { approvalState: approval.state } : {}),
    ...(typeof queue?.canRunCommand === 'boolean' ? { canRunCommand: queue.canRunCommand } : {}),
    commandCount: commands?.commandCount ?? 0,
    disallowedActions: [...new Set(producer?.dispatch?.disallowedActions ?? [])].sort(),
    missingRequiredCount: check.missingRequiredArtifactPaths.length,
    needsApprovalDecision: approval?.state === 'needs_approval',
    needsHumanReview: queue?.runState === 'human_input_required'
      || approval?.state === 'needs_approval'
      || producer?.review?.state === 'missing',
    ...(producer?.dispatch?.mode ? { producerMode: producer.dispatch.mode } : {}),
    readOnlyTools: [...new Set(producer?.dispatch?.allowedTools ?? [])].sort(),
    readyCommandCount: commands?.readyCommandCount ?? 0,
    ...(typeof approval?.requiredBeforeApply === 'boolean' ? { requiredBeforeApply: approval.requiredBeforeApply } : {}),
    safetyNotes: [...new Set([
      ...(commands?.commands.flatMap((command) => command.safety) ?? []),
      ...(producer?.request?.safety ?? []),
      ...(manifest?.materialized.map((artifact) => artifact.safety) ?? []),
    ])].sort(),
    validationErrors: [
      ...(queue?.validationErrors ?? []),
      ...(approval?.validationErrors ?? []),
      ...(commands?.validationErrors ?? []),
      ...(producer?.validationErrors ?? []),
    ],
  };
  const supervision = (() => {
    if (status === 'invalid') {
      return {
        panelId: 'manifest',
        reason: 'Import manifest is invalid.',
        required: true,
        state: 'blocked' as const,
      };
    }

    if (status === 'needs_artifacts') {
      return {
        panelId: 'manifest',
        reason: 'Required artifacts are missing.',
        required: true,
        state: 'blocked' as const,
      };
    }

    if (approval?.state === 'needs_approval') {
      return {
        ...(approval.nextAction ? { actionType: approval.nextAction.type } : {}),
        approvalState: approval.state,
        panelId: 'approval',
        reason: approval.reason ?? 'Approval decision is needed before applying edits.',
        required: true,
        state: 'human_review_required' as const,
      };
    }

    if (producer?.review?.state === 'missing') {
      return {
        ...(producer.review.nextAction ? { actionType: producer.review.nextAction.type } : {}),
        panelId: 'producer-review',
        producerReviewState: producer.review.state,
        reason: 'Producer output review is missing.',
        required: true,
        state: 'human_review_required' as const,
      };
    }

    if (queue?.runState === 'human_input_required') {
      return {
        ...(queue.nextActionType ? { actionType: queue.nextActionType } : {}),
        ...(queue.activeStepId ? { stepId: queue.activeStepId } : {}),
        panelId: openPanelId ?? 'approval',
        reason: queue.uiPrimaryAction?.disabledReason ?? 'Human review is required before the next command.',
        required: true,
        state: 'human_review_required' as const,
      };
    }

    if (queue?.runState === 'ready_command') {
      return {
        ...(queue.nextActionType ? { actionType: queue.nextActionType } : {}),
        ...(queue.activeStepId ? { stepId: queue.activeStepId } : {}),
        panelId: 'next-action',
        reason: 'Next command is ready for review.',
        required: false,
        state: 'ready_for_command' as const,
      };
    }

    if (queue?.runState === 'blocked') {
      return {
        ...(queue.nextActionType ? { actionType: queue.nextActionType } : {}),
        ...(queue.activeStepId ? { stepId: queue.activeStepId } : {}),
        panelId: 'events',
        reason: queue.uiPrimaryAction?.disabledReason ?? 'The proposal loop is blocked.',
        required: true,
        state: 'blocked' as const,
      };
    }

    return {
      reason: 'No human supervision is currently requested.',
      required: false,
    state: 'idle' as const,
    };
  })();
  const supervisionPanelId = 'panelId' in supervision ? supervision.panelId : undefined;
  const reviewChecklistItems = [
    {
      id: 'open-review-panel',
      label: `Open ${supervisionPanelId ?? openPanelId ?? 'review'} panel`,
      ...(supervisionPanelId ?? openPanelId ? { panelId: supervisionPanelId ?? openPanelId } : {}),
      status: supervision.required ? 'pending' as const : 'completed' as const,
    },
    {
      id: 'inspect-preview',
      label: 'Inspect preview, affected files, and proposed changes',
      panelId: 'approval',
      status: approval?.state === 'approved' || approval?.state === 'not_required'
        ? 'completed' as const
        : approval?.state === 'rejected'
          ? 'blocked' as const
          : 'pending' as const,
    },
    {
      id: 'confirm-guardrails',
      label: 'Confirm guardrails before any command or write',
      panelId: 'manifest',
      status: guardrails.validationErrors.length > 0 ? 'blocked' as const : 'completed' as const,
    },
    {
      id: 'write-approval-decision',
      label: 'Write an approval decision artifact after review',
      panelId: 'approval',
      status: approval?.state === 'approved'
        ? 'completed' as const
        : approval?.state === 'needs_approval'
          ? 'pending' as const
          : approval?.state === 'rejected'
            ? 'blocked' as const
            : 'pending' as const,
    },
  ];
  const reviewChecklistStatus: 'pending' | 'completed' | 'blocked' = reviewChecklistItems.some((item) => item.status === 'blocked')
    ? 'blocked'
    : reviewChecklistItems.some((item) => item.status === 'pending')
      ? 'pending'
      : 'completed';
  const reviewChecklistNextItemId = reviewChecklistItems.find((item) => item.status === 'pending')?.id;
  const reviewChecklist = {
    affectedFiles: approval?.affectedFiles ?? producer?.review?.affectedFiles ?? [],
    items: reviewChecklistItems,
    ...(reviewChecklistNextItemId ? { nextItemId: reviewChecklistNextItemId } : {}),
    required: reviewChecklistStatus !== 'completed',
    status: reviewChecklistStatus,
  };
  const decisionForm: AgenticCodingProposalLoopCoworkWorkspace['decisionForm'] = {
    affectedFiles: approval?.affectedFiles ?? [],
    allowedDecisions: ['approved', 'rejected'],
    artifactKind: 'agentic-coding-approval-decision',
    defaultDecision: 'rejected',
    panelId: 'approval',
    reason: approval?.reason ?? supervision.reason,
    required: approval?.state === 'needs_approval',
    requiredFields: ['kind', 'reviewer', 'decision', 'reason'],
    safetyNotes: [
      'Decision form is a passive UI descriptor.',
      'The runner validates the approval-decision JSON before applying edits.',
      'Use rejected unless the preview is fully inspected and acceptable.',
    ],
  };
  const badges: AgenticCodingProposalLoopCoworkWorkspace['badges'] = [
    {
      detail: statusText,
      id: 'workspace-status',
      label: 'Workspace',
      tone: status === 'ready' ? 'success' : status === 'needs_artifacts' ? 'warning' : 'danger',
      value: status,
    },
    {
      ...(approval?.reason ? { detail: approval.reason } : {}),
      id: 'approval-state',
      label: 'Approval',
      tone: approval?.state === 'approved' || approval?.state === 'not_required'
        ? 'success'
        : approval?.state === 'rejected'
          ? 'danger'
          : approval?.state === 'needs_approval'
            ? 'warning'
            : 'neutral',
      value: approval?.state ?? 'unknown',
    },
    {
      detail: supervision.reason,
      id: 'supervision-state',
      label: 'Supervision',
      tone: supervision.state === 'blocked'
        ? 'danger'
        : supervision.state === 'human_review_required'
          ? 'warning'
          : supervision.state === 'ready_for_command'
            ? 'success'
            : 'neutral',
      value: supervision.state,
    },
    {
      detail: `${availablePanelIds.length}/${check.panels.length} panels available.`,
      id: 'artifact-availability',
      label: 'Artifacts',
      tone: check.missingRequiredArtifactPaths.length > 0 ? 'warning' : 'success',
      value: `${check.missingRequiredArtifactPaths.length} missing`,
    },
    {
      detail: `${commands?.commandCount ?? 0} command(s) prepared for display only.`,
      id: 'command-readiness',
      label: 'Commands',
      tone: (commands?.readyCommandCount ?? 0) > 0 ? 'success' : 'neutral',
      value: `${commands?.readyCommandCount ?? 0}/${commands?.commandCount ?? 0} ready`,
    },
    {
      detail: reviewChecklistNextItemId ? `Next: ${reviewChecklistNextItemId}` : 'All checklist items completed.',
      id: 'review-checklist',
      label: 'Checklist',
      tone: reviewChecklist.status === 'blocked'
        ? 'danger'
        : reviewChecklist.status === 'pending'
          ? 'warning'
          : 'success',
      value: reviewChecklist.status,
    },
  ];
  const layoutRegionDefinitions: Array<{
    id: AgenticCodingProposalLoopCoworkWorkspace['layout']['regions'][number]['id'];
    label: string;
    panelIds: string[];
    primaryPanelId: string;
  }> = [
    { id: 'workflow-map', label: 'Workflow map', panelIds: ['canvas', 'next-action', 'events'], primaryPanelId: 'canvas' },
    { id: 'operator-review', label: 'Operator review', panelIds: ['approval', 'producer-review'], primaryPanelId: 'approval' },
    { id: 'producer-handoff', label: 'Producer handoff', panelIds: ['producer-request', 'producer-dispatch'], primaryPanelId: 'producer-request' },
    { id: 'evidence-strip', label: 'Evidence strip', panelIds: ['seed-report', 'manifest'], primaryPanelId: 'seed-report' },
  ];
  const layout: AgenticCodingProposalLoopCoworkWorkspace['layout'] = {
    badgeStrip: {
      badgeIds: badges.map((badge) => badge.id),
      placement: 'top',
    },
    density: 'compact',
    regions: layoutRegionDefinitions.map((region) => {
      const panelIds = region.panelIds.filter((panelId) => workspacePanels.some((panel) => panel.id === panelId));
      const primaryPanelId = panelIds.includes(region.primaryPanelId)
        ? region.primaryPanelId
        : panelIds.find((panelId) => availablePanelIds.includes(panelId));
      return {
        active: panelIds.some((panelId) => panelId === openPanelId),
        availablePanelIds: panelIds.filter((panelId) => availablePanelIds.includes(panelId)),
        id: region.id,
        label: region.label,
        panelIds,
        ...(primaryPanelId ? { primaryPanelId } : {}),
        required: workspacePanels.some((panel) => panelIds.includes(panel.id) && panel.required),
        unavailablePanelIds: panelIds.filter((panelId) => unavailablePanelIds.includes(panelId)),
      };
    }),
  };
  const artifactShelfGroups: AgenticCodingProposalLoopCoworkWorkspace['artifactShelf']['groups'] = layout.regions.map((region) => {
    const panels = workspacePanels.filter((panel) => region.panelIds.includes(panel.id));
    const primaryPanel = panels.find((panel) => panel.id === region.primaryPanelId)
      ?? panels.find((panel) => panel.available)
      ?? panels[0];
    return {
      availableArtifactCount: panels.filter((panel) => panel.available).length,
      id: region.id,
      label: region.label,
      panelIds: panels.map((panel) => panel.id),
      ...(primaryPanel ? { primaryArtifactPath: primaryPanel.resolvedArtifactPath, primaryPanelId: primaryPanel.id } : {}),
      requiredArtifactCount: panels.filter((panel) => panel.required).length,
      totalArtifactCount: panels.length,
      unavailableArtifactCount: panels.filter((panel) => !panel.available).length,
    };
  });
  const artifactShelf: AgenticCodingProposalLoopCoworkWorkspace['artifactShelf'] = {
    availableArtifactCount: workspacePanels.filter((panel) => panel.available).length,
    groups: artifactShelfGroups,
    missingRequiredCount: check.missingRequiredArtifactPaths.length,
    mode: 'passive',
    requiredArtifactCount: workspacePanels.filter((panel) => panel.required).length,
    totalArtifactCount: workspacePanels.length,
  };
  const activeRegionId = layout.regions.find((region) => region.active)?.id;
  const activeBadgeIds = badges
    .filter((badge) => badge.tone === 'danger' || badge.tone === 'warning')
    .map((badge) => badge.id);
  const focus: AgenticCodingProposalLoopCoworkWorkspace['focus'] = {
    activeBadgeIds,
    ...(openPanelId ? { activePanelId: openPanelId } : {}),
    ...(activeRegionId ? { activeRegionId } : {}),
    reason: supervision.reason,
    ...(check.suggestedFocusPanelId ? { recommendedPanelId: check.suggestedFocusPanelId } : {}),
    supervisionState: supervision.state,
  };
  const panelStates: AgenticCodingProposalLoopCoworkWorkspace['panelStates'] = workspacePanels.map((panel) => {
    const regionId = layout.regions.find((region) => region.panelIds.includes(panel.id))?.id;
    const attentionBadgeIds = panel.id === openPanelId ? activeBadgeIds : [];
    const attentionBadgeTones = badges
      .filter((badge) => attentionBadgeIds.includes(badge.id))
      .map((badge) => badge.tone);
    const attentionTone = attentionBadgeTones.includes('danger')
      ? 'danger' as const
      : attentionBadgeTones.includes('warning')
        ? 'warning' as const
        : 'neutral' as const;
    return {
      active: panel.id === openPanelId,
      attentionBadgeIds,
      attentionTone,
      available: panel.available,
      ...(!panel.available ? { disabledReason: 'Artifact is missing.' } : {}),
      id: panel.id,
      recommended: panel.id === check.suggestedFocusPanelId,
      ...(regionId ? { regionId } : {}),
      required: panel.required,
      title: panel.title,
      view: panel.view,
    };
  });
  const actionRail: AgenticCodingProposalLoopCoworkWorkspace['actionRail'] = {
    actions: [
      {
        badgeIds: activeBadgeIds,
        ...(!openPanelId ? { disabledReason: 'No available panel is selected.' } : {}),
        enabled: Boolean(openPanelId),
        id: 'open-active-panel',
        label: openPanelId ? `Open ${openPanelId}` : 'Open workspace panel',
        ...(openPanelId ? { panelId: openPanelId } : {}),
        safetyNote: 'Opens an existing Cowork panel only.',
        type: 'open_panel',
      },
      {
        badgeIds: decisionForm.required ? ['approval-state', 'supervision-state'] : [],
        ...(!decisionForm.required ? { disabledReason: 'No approval decision is currently requested.' } : {}),
        enabled: decisionForm.required,
        id: 'fill-approval-decision',
        label: 'Fill approval decision',
        panelId: decisionForm.panelId,
        safetyNote: 'Produces a user-authored decision artifact; the runner still validates it before apply.',
        type: 'fill_form',
      },
      {
        badgeIds: guardrails.validationErrors.length > 0 ? ['artifact-availability'] : [],
        enabled: true,
        id: 'inspect-guardrails',
        label: 'Inspect guardrails',
        panelId: 'manifest',
        safetyNote: 'Displays safety constraints without changing repository state.',
        type: 'open_panel',
      },
      {
        badgeIds: queue?.canRunCommand ? ['command-readiness'] : [],
        ...(!queue?.canRunCommand ? { disabledReason: queue?.uiPrimaryAction?.disabledReason ?? 'No command is ready to copy.' } : {}),
        enabled: queue?.canRunCommand === true,
        id: 'copy-next-command',
        label: 'Copy next command',
        panelId: 'next-action',
        safetyNote: 'Copies command text for review; it does not execute the command.',
        type: 'copy_command',
      },
    ],
    mode: 'passive',
    ...(openPanelId ? { primaryActionId: 'open-active-panel' as const } : {}),
  };
  const operatorBriefSeverity: AgenticCodingProposalLoopCoworkWorkspace['operatorBrief']['severity'] =
    supervision.state === 'blocked'
      ? 'danger'
      : supervision.state === 'human_review_required'
        ? 'warning'
        : supervision.state === 'ready_for_command'
          ? 'success'
          : 'info';
  const operatorBriefPanelId = supervisionPanelId ?? openPanelId;
  const operatorBrief: AgenticCodingProposalLoopCoworkWorkspace['operatorBrief'] = {
    body: supervision.reason,
    evidence: [
      `${availablePanelIds.length}/${check.panels.length} panels available`,
      `${commands?.readyCommandCount ?? 0}/${commands?.commandCount ?? 0} commands ready`,
      `checklist ${reviewChecklist.status}`,
    ],
    headline: supervision.required
      ? `Review needed: ${operatorBriefPanelId ?? 'workspace'}`
      : supervision.state === 'ready_for_command'
        ? 'Command ready for review'
        : 'Workspace ready',
    ...(actionRail.primaryActionId ? { nextActionId: actionRail.primaryActionId as AgenticCodingProposalLoopCoworkWorkspace['operatorBrief']['nextActionId'] } : {}),
    ...(operatorBriefPanelId ? { panelId: operatorBriefPanelId } : {}),
    severity: operatorBriefSeverity,
    state: supervision.state,
  };
  const operatorHandoffPanelId = operatorBriefPanelId;
  const operatorHandoffPanel = operatorHandoffPanelId
    ? workspacePanels.find((panel) => panel.id === operatorHandoffPanelId)
    : undefined;
  const operatorHandoffRegionId = operatorHandoffPanelId
    ? panelStates.find((panel) => panel.id === operatorHandoffPanelId)?.regionId
    : activeRegionId;
  const operatorHandoff: AgenticCodingProposalLoopCoworkWorkspace['operatorHandoff'] = {
    ...(actionRail.primaryActionId ? { actionId: actionRail.primaryActionId as AgenticCodingProposalLoopCoworkWorkspace['operatorHandoff']['actionId'] } : {}),
    ...(operatorHandoffPanel ? { artifactPath: operatorHandoffPanel.resolvedArtifactPath } : {}),
    evidence: operatorBrief.evidence,
    mode: 'passive',
    ...(operatorHandoffPanelId ? { panelId: operatorHandoffPanelId } : {}),
    ...(operatorHandoffRegionId ? { regionId: operatorHandoffRegionId } : {}),
    required: supervision.required,
    safetyNotes: [
      'Operator handoff is display metadata only.',
      'The runner still validates approval and preview artifacts before any write.',
    ],
    state: supervision.state,
    summary: operatorBrief.body,
    title: operatorBrief.headline,
  };
  const hermesProfile = buildHermesAgentProfile('balanced');
  const hermesToolset = hermesProfile.toolsets.find((toolset) => toolset.profile === hermesProfile.defaultDispatchProfile)
    ?? hermesProfile.toolsets[0];
  const harness: AgenticCodingProposalLoopCoworkWorkspace['harness'] = {
    activeState: {
      ...(openPanelId ? { activePanelId: openPanelId } : {}),
      ...(queue?.activeStepId ? { activeStepId: queue.activeStepId } : {}),
      ...(approval?.state ? { approvalState: approval.state } : {}),
      ...(typeof queue?.canRunCommand === 'boolean' ? { canRunCommand: queue.canRunCommand } : {}),
      missingRequiredCount: check.missingRequiredArtifactPaths.length,
      readyCommandCount: commands?.readyCommandCount ?? 0,
      ...(check.suggestedFocusPanelId ? { recommendedPanelId: check.suggestedFocusPanelId } : {}),
      supervisionState: supervision.state,
      workspaceStatus: status,
    },
    canExecute: false,
    contractTerms: [
      {
        authority: 'The task contract and import manifest define the bounded run.',
        definedBy: 'task.json, coworkImport, artifact-bundle.json',
        id: 'run',
        label: 'Run',
        safetyNote: 'A workspace summary never starts or resumes a run.',
      },
      {
        authority: 'Evidence is read from immutable run artifacts and compact snapshots.',
        definedBy: 'seed-report.json, workflow-events.json, workflow-progress.json',
        id: 'evidence',
        label: 'Evidence',
        safetyNote: 'Evidence display does not imply approval or command readiness.',
      },
      {
        authority: 'Sensitive actions are blocked unless the runner validates the relevant artifacts.',
        definedBy: 'guardrails, disallowedActions, readOnlyTools',
        id: 'sensitive-action',
        label: 'Sensitive action',
        safetyNote: 'Display metadata cannot grant write, shell, push or deploy authority.',
      },
      {
        authority: 'The proposal loop graph defines the safe route through proposal, review, preview, approval and verification.',
        definedBy: 'proposal-loop.json, proposal-loop-canvas.json',
        id: 'workflow',
        label: 'Workflow',
        safetyNote: 'Graph nodes and edges are passive UI state until a reviewed command is run explicitly.',
      },
      {
        authority: 'Human or Cowork review is represented by an approval-decision artifact consumed by the runner.',
        definedBy: 'approval-state.json, approval-decision.json',
        id: 'human-approval',
        label: 'Human approval',
        safetyNote: 'The default decision posture stays rejected until review writes an approved decision.',
      },
      {
        authority: 'Memory and lessons are durable learning surfaces, not hidden side effects of this workspace export.',
        definedBy: 'Hermes memory and lessons native surfaces',
        id: 'memory-or-lesson',
        label: 'Memory or lesson',
        safetyNote: 'Workspace export does not write memory or lessons.',
      },
      {
        authority: 'Agent producers may prepare data-only edit proposals but cannot edit files directly.',
        definedBy: 'edit-proposal-producer-dispatch.json, edit-proposal-review.json',
        id: 'agent-boundary',
        label: 'Agent boundary',
        safetyNote: 'Producer dispatch is read-only guidance; preview and apply remain runner-owned.',
      },
    ],
    executionMode: 'display_only',
    hermes: {
      agentId: 'hermes',
      dispatchProfile: hermesProfile.defaultDispatchProfile,
      lifecycleStages: HERMES_HOOK_STAGE_DEFINITIONS.map((stage) => ({
        blocksOperation: stage.blocksOperation,
        coreTouchpoint: stage.coreTouchpoint,
        label: stage.label,
        purpose: stage.purpose,
        stage: stage.stage,
        userHookEvent: stage.userHookEvent,
      })),
      nativeSurfaces: hermesProfile.nativeSurfaces.map((surface) => ({
        codeBuddySurface: surface.codeBuddySurface,
        id: surface.id,
        label: surface.label,
        purpose: surface.purpose,
      })),
      operatingRules: hermesProfile.operatingRules,
      toolsetId: hermesToolset?.toolsetId ?? 'fleet.hermes.balanced',
    },
    kind: 'agentic-coding-harness-contract',
    label: 'Harness / security and orchestration contract',
    mode: 'passive',
    objective: 'Converge Cowork, Code Buddy, CodeExplorer, Fleet and workflow artifacts around explicit authority boundaries.',
    safetyNotes: [
      'Harness data is display metadata only.',
      'It defines what each artifact means; it does not execute, approve, write memory, push or deploy.',
      'Runner validation remains the authority for preview, approval and apply.',
    ],
    schemaVersion: 1,
  };
  const reviewRouteActionByStepId: Partial<Record<string, AgenticCodingProposalLoopCoworkWorkspace['actionRail']['actions'][number]['id']>> = {
    'confirm-guardrails': 'inspect-guardrails',
    'open-review-panel': 'open-active-panel',
    'write-approval-decision': 'fill-approval-decision',
  };
  const reviewRoute: AgenticCodingProposalLoopCoworkWorkspace['reviewRoute'] = {
    mode: 'passive',
    ...(reviewChecklist.nextItemId ? { nextStepId: reviewChecklist.nextItemId } : {}),
    required: reviewChecklist.required,
    steps: reviewChecklist.items.map((item) => {
      const actionId = reviewRouteActionByStepId[item.id];
      const panel = item.panelId ? workspacePanels.find((workspacePanel) => workspacePanel.id === item.panelId) : undefined;
      const panelState = item.panelId ? panelStates.find((workspacePanel) => workspacePanel.id === item.panelId) : undefined;
      const action = actionId ? actionRail.actions.find((candidate) => candidate.id === actionId) : undefined;
      return {
        ...(actionId ? { actionId } : {}),
        active: item.id === reviewChecklist.nextItemId,
        ...(panel ? { artifactPath: panel.resolvedArtifactPath } : {}),
        id: item.id,
        label: item.label,
        ...(item.panelId ? { panelId: item.panelId } : {}),
        ...(panelState?.regionId ? { regionId: panelState.regionId } : {}),
        safetyNote: action?.safetyNote ?? 'Display this review step only; do not execute repository actions.',
        status: item.status,
      };
    }),
  };

  return {
    ...(activity ? { activity } : {}),
    actionRail,
    ...(approval ? { approval } : {}),
    artifactShelf,
    availablePanelIds,
    badges,
    ...(commands ? { commands } : {}),
    decisionForm,
    defaultPanelId: check.defaultPanelId,
    ...(evidence ? { evidence } : {}),
    focus,
    generatedAt: check.generatedAt,
    ...(graph ? { graph } : {}),
    ...(graphLegend ? { graphLegend } : {}),
    ...(graphViewport ? { graphViewport } : {}),
    guardrails,
    harness,
    kind: 'agentic-coding-proposal-loop-cowork-workspace',
    ...(manifest ? { manifest } : {}),
    missingRequiredArtifactPaths: check.missingRequiredArtifactPaths,
    layout,
    navigation,
    ...(openPanelId ? { openPanelId } : {}),
    operatorBrief,
    operatorHandoff,
    panels: workspacePanels,
    panelStates,
    ...(producer ? { producer } : {}),
    ...(queue ? { queue } : {}),
    reviewChecklist,
    reviewRoute,
    schemaVersion: 1,
    source: {
      ...check.source,
      checkStatus: check.status,
    },
    status,
    supervision,
    ...(stepper ? { stepper } : {}),
    suggestedFocusPanelId: check.suggestedFocusPanelId,
    ui: {
      primaryAction,
      statusText,
    },
    unavailablePanelIds,
  };
}

export async function writeAgenticCodingProposalLoopCoworkImportCheck(
  proposalLoopCoworkImportFile: string,
  proposalLoopCoworkImportCheckFile: string,
): Promise<string> {
  const resolved = path.resolve(proposalLoopCoworkImportCheckFile);
  const check = await buildAgenticCodingProposalLoopCoworkImportCheck(proposalLoopCoworkImportFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(check, null, 2)}\n`);
  return resolved;
}

export async function writeAgenticCodingProposalLoopCoworkWorkspace(
  proposalLoopCoworkImportFile: string,
  proposalLoopCoworkWorkspaceFile: string,
): Promise<string> {
  const resolved = path.resolve(proposalLoopCoworkWorkspaceFile);
  const check = await buildAgenticCodingProposalLoopCoworkImportCheck(proposalLoopCoworkImportFile);
  const queue = await buildAgenticCodingProposalLoopCoworkWorkspaceQueue(check);
  const stepper = await buildAgenticCodingProposalLoopCoworkWorkspaceStepper(check);
  const activity = await buildAgenticCodingProposalLoopCoworkWorkspaceActivity(check);
  const approval = await buildAgenticCodingProposalLoopCoworkWorkspaceApproval(check);
  const commands = await buildAgenticCodingProposalLoopCoworkWorkspaceCommands(check);
  const graph = await buildAgenticCodingProposalLoopCoworkWorkspaceGraph(check);
  const producer = await buildAgenticCodingProposalLoopCoworkWorkspaceProducer(check);
  const evidence = await buildAgenticCodingProposalLoopCoworkWorkspaceEvidence(check);
  const manifest = await buildAgenticCodingProposalLoopCoworkWorkspaceManifest(check);
  const workspace = buildAgenticCodingProposalLoopCoworkWorkspace(
    check,
    queue,
    stepper,
    activity,
    approval,
    commands,
    graph,
    producer,
    evidence,
    manifest,
  );
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${JSON.stringify(workspace, null, 2)}\n`);
  return resolved;
}

export function renderAgenticCodingApprovalDecisionPrompt(report: AgenticCodingRunReport): string {
  if (!report.contract) {
    return [
      'Agentic Coding Cell approval decision prompt could not be generated.',
      '',
      'Validation errors:',
      ...report.validationErrors.map((error) => `- ${error}`),
    ].join('\n');
  }

  return [
    'You are reviewing an Agentic Coding Cell scoped edit preview.',
    '',
    'Return only valid JSON. Do not include Markdown fences or commentary.',
    '',
    'Required JSON schema:',
    JSON.stringify({
      kind: 'agentic-coding-approval-decision',
      schemaVersion: 1,
      decision: 'approved|rejected',
      reviewer: 'human-or-cowork-reviewer-id',
      reason: 'Short reason for the decision.',
      decidedAt: 'optional ISO-8601 timestamp',
    }, null, 2),
    '',
    'Decision rules:',
    '- Use decision "approved" only if every previewed edit is acceptable and inside the requested scope.',
    '- Use decision "rejected" if a preview is missing, ambiguous, outside scope, risky, or needs changes.',
    '- Do not propose file edits in this decision artifact.',
    '- The runner will validate this JSON and apply edits only when --require-approval sees decision "approved".',
    '',
    'Task contract:',
    `- Repo: ${report.contract.repo}`,
    `- Task: ${report.contract.task}`,
    `- Risk level: ${report.contract.riskLevel}`,
    `- Allowed paths: ${report.contract.allowedPaths.join(', ')}`,
    '',
    'Current approval state:',
    JSON.stringify(buildAgenticCodingApprovalSnapshot(report), null, 2),
    '',
    'Scoped edit previews:',
    ...(report.editPreviews.length > 0
      ? report.editPreviews.flatMap((preview) => [
        `- ${preview.status}: ${preview.path} (${preview.occurrences} occurrence(s))`,
        `  Before: ${JSON.stringify(preview.before)}`,
        `  After: ${JSON.stringify(preview.after)}`,
        ...(preview.reason ? [`  Reason: ${preview.reason}`] : []),
      ])
      : ['- No preview is available; reject unless a separate reviewed preview exists.']),
  ].join('\n');
}

export function renderAgenticCodingWorkflowBuilderPrompt(
  report: AgenticCodingRunReport,
  options: AgenticCodingWorkflowBuilderPromptOptions = {},
): string {
  if (!report.contract) {
    return [
      'Agentic Coding Cell workflow builder prompt could not be generated.',
      '',
      'Validation errors:',
      ...report.validationErrors.map((error) => `- ${error}`),
    ].join('\n');
  }

  const currentCanvas = options.includeCurrentCanvas === false
    ? []
    : [
      '',
      'Current runner canvas:',
      JSON.stringify(buildAgenticCodingWorkflowCanvas(report), null, 2),
    ];

  return [
    'You are designing a PostCommander-style workflow for the Agentic Coding Cell.',
    '',
    'Return only valid JSON. Do not include Markdown fences or commentary.',
    '',
    'Required JSON schema:',
    JSON.stringify({
      kind: 'agentic-coding-workflow-builder-proposal',
      schemaVersion: 1,
      summary: 'Short explanation of the proposed coding workflow.',
      nodes: [{
        id: 'contract',
        label: 'Validate task contract',
        description: 'What this node checks or performs.',
        agenticType: 'gate|analysis|approval|edit|verification|handoff',
        type: 'trigger|action|logic',
      }],
      edges: [{
        source: 'contract',
        target: 'workspace-rules',
      }],
      approvalGates: ['Human or Cowork approval points before file writes.'],
      coworkVisualizationNotes: ['How Cowork should display progress, errors, and evidence.'],
      risks: ['Known risks or "none".'],
    }, null, 2),
    '',
    'Task contract:',
    `- Repo: ${report.contract.repo}`,
    `- Task: ${report.contract.task}`,
    `- Risk level: ${report.contract.riskLevel}`,
    `- Allowed paths: ${report.contract.allowedPaths.join(', ')}`,
    `- Verification commands: ${report.contract.verification.join(' | ')}`,
    '',
    'Builder rules:',
    '- Preserve the existing safety order: contract, workspace rules, git preflight, gate, analysis, proposal, preview, approval, edit, verification, handoff.',
    '- Use graph nodes and edges only; do not propose direct file edits in this artifact.',
    '- Keep every write behind a preview and approval node.',
    '- Include progress and error visibility for Cowork.',
    '- Keep the workflow executable by a conservative runner; avoid speculative tools or hidden side effects.',
    '- If the task is blocked, make the blocked node explicit instead of inventing progress.',
    '',
    'Current run status:',
    `- Status: ${report.status}`,
    `- Approval state: ${report.approval.state}`,
    `- Active node: ${report.workflow.activeNodeId ?? 'none'}`,
    `- Blocked reasons: ${report.blockedReasons.length > 0 ? report.blockedReasons.join(' | ') : 'none'}`,
    ...currentCanvas,
  ].join('\n');
}

export function renderAgenticCodingEditProposalPrompt(
  report: AgenticCodingRunReport,
  options: AgenticCodingEditProposalPromptOptions = {},
): string {
  if (!report.contract) {
    return [
      'Agentic Coding Cell edit proposal prompt could not be generated.',
      '',
      'Validation errors:',
      ...report.validationErrors.map((error) => `- ${error}`),
    ].join('\n');
  }

  const dirtyFiles = options.includeDirtyFiles
    ? report.dirtyFiles.map((file) => `- ${file.status} ${file.path} (${file.allowed ? 'inside allowedPaths' : 'outside allowedPaths'})`)
    : [];

  return [
    'You are preparing a controlled edit proposal for the Agentic Coding Cell.',
    '',
    'Return only valid JSON. Do not include Markdown fences or commentary.',
    '',
    'Required JSON schema:',
    JSON.stringify({
      summary: 'Short description of the intended change.',
      producer: 'agent-name-or-role',
      risks: ['Known risks or "none".'],
      verificationNotes: ['Commands or checks that should prove the change.'],
      edits: [{
        type: 'replace_text',
        path: 'relative/path/inside/allowedPaths',
        find: 'exact existing text to replace',
        replace: 'replacement text',
        expectedOccurrences: 1,
      }],
    }, null, 2),
    '',
    'Task contract:',
    `- Repo: ${report.contract.repo}`,
    `- Task: ${report.contract.task}`,
    `- Risk level: ${report.contract.riskLevel}`,
    `- Allowed paths: ${report.contract.allowedPaths.join(', ')}`,
    `- Verification commands: ${report.contract.verification.join(' | ')}`,
    `- Max files changed: ${report.contract.maxFilesChanged}`,
    '',
    renderCodexAutonomyDirective(report.contract, { mode: 'edit-proposal' }),
    '',
    'Safety rules:',
    '- Propose replace_text edits only.',
    '- Use paths inside allowedPaths only.',
    '- Use exact text from files; do not invent context.',
    '- Set expectedOccurrences to the exact count that should be replaced.',
    '- Keep edits minimal and reversible.',
    '- Do not propose deletes, renames, shell commands, pushes, deploys, secrets, or broad rewrites.',
    '- If the task cannot be done safely, do not invent edits; stop and report the blocker outside this proposal artifact.',
    '',
    'Preflight status:',
    `- Status: ${report.status}`,
    `- Blocked reasons: ${report.blockedReasons.length > 0 ? report.blockedReasons.join(' | ') : 'none'}`,
    `- Workspace rules found: ${report.rulesFiles.filter((rule) => rule.present).map((rule) => rule.path).join(', ') || 'none at repo root'}`,
    ...(dirtyFiles.length > 0 ? ['', 'Dirty files:', ...dirtyFiles] : []),
    '',
    'Before applying any proposal, the runner will validate this JSON, preview edits with --preview-edits, and only write with --apply-edits.',
  ].join('\n');
}

export async function writeAgenticCodingEditProposalPrompt(
  report: AgenticCodingRunReport,
  proposalPromptFile: string,
  options?: AgenticCodingEditProposalPromptOptions,
): Promise<string> {
  const resolved = path.resolve(proposalPromptFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${renderAgenticCodingEditProposalPrompt(report, options)}\n`);
  return resolved;
}

export async function writeAgenticCodingApprovalDecisionPrompt(
  report: AgenticCodingRunReport,
  approvalDecisionPromptFile: string,
): Promise<string> {
  const resolved = path.resolve(approvalDecisionPromptFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${renderAgenticCodingApprovalDecisionPrompt(report)}\n`);
  return resolved;
}

export async function writeAgenticCodingWorkflowBuilderPrompt(
  report: AgenticCodingRunReport,
  workflowBuilderPromptFile: string,
  options?: AgenticCodingWorkflowBuilderPromptOptions,
): Promise<string> {
  const resolved = path.resolve(workflowBuilderPromptFile);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await persistRunArtifact(resolved, `${renderAgenticCodingWorkflowBuilderPrompt(report, options)}\n`);
  return resolved;
}
