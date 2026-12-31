/**
 * Approvals Command
 *
 * Shows the approval decisions really taken by the confirmation gates (read
 * from the audit log) and dry-runs the shell approval chain.
 *
 * Usage:
 *   buddy approvals [--granted|--denied] [--limit N] [--json]
 *   buddy approvals list [--granted|--denied] [--limit N] [--json]
 *   buddy approvals test "<command>" [--cwd <dir>] [--workspace-root <dir>] [--json]
 *   buddy approvals policy
 *
 * `ApprovalsStore` below is an in-memory queue with no producer; it is kept
 * (not deleted) pending the owner's decision recorded at the repository root.
 */

import type { Command } from 'commander';
import { resolve as resolvePath } from 'path';
import { formatApprovalHistory, readApprovalHistory } from '../../security/approval-history.js';

// ============================================================================
// Types
// ============================================================================

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRequest {
  id: string;
  action: string;
  tool: string;
  args: Record<string, unknown>;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  status: ApprovalStatus;
  createdAt: Date;
  decidedAt?: Date;
  decidedBy?: string;
  sessionId?: string;
}

// ============================================================================
// In-Memory Approvals Store (production would persist)
// ============================================================================

class ApprovalsStore {
  private static instance: ApprovalsStore | null = null;
  private requests: Map<string, ApprovalRequest> = new Map();
  private idCounter = 0;

  static getInstance(): ApprovalsStore {
    if (!ApprovalsStore.instance) {
      ApprovalsStore.instance = new ApprovalsStore();
    }
    return ApprovalsStore.instance;
  }

  static resetInstance(): void {
    ApprovalsStore.instance = null;
  }

  create(req: Omit<ApprovalRequest, 'id' | 'status' | 'createdAt'>): ApprovalRequest {
    const id = `apr_${++this.idCounter}_${Date.now()}`;
    const approval: ApprovalRequest = {
      ...req,
      id,
      status: 'pending',
      createdAt: new Date(),
    };
    this.requests.set(id, approval);
    return approval;
  }

  approve(id: string, decidedBy?: string): boolean {
    const req = this.requests.get(id);
    if (!req || req.status !== 'pending') return false;
    req.status = 'approved';
    req.decidedAt = new Date();
    req.decidedBy = decidedBy || 'cli';
    return true;
  }

  deny(id: string, decidedBy?: string): boolean {
    const req = this.requests.get(id);
    if (!req || req.status !== 'pending') return false;
    req.status = 'denied';
    req.decidedAt = new Date();
    req.decidedBy = decidedBy || 'cli';
    return true;
  }

  list(filter?: { status?: ApprovalStatus }): ApprovalRequest[] {
    let reqs = Array.from(this.requests.values());
    if (filter?.status) {
      reqs = reqs.filter(r => r.status === filter.status);
    }
    return reqs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  get(id: string): ApprovalRequest | undefined {
    return this.requests.get(id);
  }

  expireOld(maxAgeMs: number = 3600_000): number {
    const now = Date.now();
    let expired = 0;
    for (const req of this.requests.values()) {
      if (req.status === 'pending' && now - req.createdAt.getTime() > maxAgeMs) {
        req.status = 'expired';
        expired++;
      }
    }
    return expired;
  }
}

export { ApprovalsStore };

// ============================================================================
// Command Registration
// ============================================================================

const NO_PENDING_QUEUE =
  'Pending approvals are answered in the session that asked for them (terminal prompt, Cowork, PWA or remote channel); ' +
  'there is no cross-process queue to list or answer from here.';

function parseLimit(value: string): number {
  const limit = Number.parseInt(value, 10);
  return Number.isFinite(limit) && limit > 0 ? limit : 20;
}

function printHistory(opts: { granted?: boolean; approved?: boolean; denied?: boolean; limit: string; json?: boolean }): void {
  const decision = opts.denied ? 'denied' : opts.granted || opts.approved ? 'granted' : undefined;
  const result = readApprovalHistory({ limit: parseLimit(opts.limit), ...(decision ? { decision } : {}) });
  console.log(opts.json ? JSON.stringify(result, null, 2) : formatApprovalHistory(result));
}

export function registerApprovalsCommands(program: Command): void {
  // No options on the parent: the root program does not use positional
  // options, so a parent --json would swallow `approvals test … --json`.
  // `list` is the default subcommand, so `buddy approvals --denied` works.
  const approvals = program
    .command('approvals')
    .description('Show recorded approval decisions and dry-run the shell approval chain');

  approvals
    .command('list', { isDefault: true })
    .description('List recorded approval decisions from the audit log (newest first)')
    .option('--granted', 'Show only granted decisions')
    .option('--approved', 'Alias of --granted')
    .option('--denied', 'Show only denied decisions')
    .option('--pending', 'Unavailable: pending approvals live in the asking session')
    .option('--limit <n>', 'Limit results', '20')
    .option('--json', 'Print JSON')
    .action(function (this: Command, opts) {
      if (opts.pending) this.error(NO_PENDING_QUEUE);
      printHistory(opts);
    });

  approvals
    .command('test')
    .description('Dry-run: would this shell command be allowed, sandboxed, asked or blocked, and by which rule? Nothing is executed')
    .argument('<command...>', 'Shell command to evaluate (quote it)')
    .option('--cwd <dir>', 'Working directory to evaluate in', process.cwd())
    .option('--workspace-root <dir>', 'Initial session root. Defaults to --cwd.')
    .option('--json', 'Print JSON')
    .addHelpText('after', '\nmake always asks: a Makefile can run any program. A check written in advance with --verify still runs.')
    .action(async (commandParts: string[], opts: { cwd: string; workspaceRoot?: string; json?: boolean }) => {
      const { explainShellCommand, formatShellDryRun } = await import('../../tools/bash/dry-run.js');
      const cwd = resolvePath(opts.cwd);
      const result = await explainShellCommand(commandParts.join(' '), cwd, resolvePath(opts.workspaceRoot ?? opts.cwd));
      console.log(opts.json ? JSON.stringify(result, null, 2) : formatShellDryRun(result));
      // Scriptable: a blocked command exits 1, every other verdict exits 0.
      if (result.outcome === 'blocked') process.exitCode = 1;
    });

  approvals
    .command('approve', { hidden: true })
    .argument('<id>', 'Approval request ID')
    .action(function (this: Command) {
      this.error(NO_PENDING_QUEUE);
    });

  approvals
    .command('deny', { hidden: true })
    .argument('<id>', 'Approval request ID')
    .action(function (this: Command) {
      this.error(NO_PENDING_QUEUE);
    });

  approvals
    .command('policy')
    .description('Show the permission mode that decides approvals in this process')
    .argument('[action]', 'show (default)')
    .action(async function (this: Command, action?: string) {
      if (action && action !== 'show') {
        this.error('Approval policy is not stored here: start a session with --permission-mode <mode> (or the --security-mode alias), or use /security mode inside a session.');
      }
      const { getPermissionModeManager } = await import('../../security/permission-modes.js');
      console.log(`Permission mode: ${getPermissionModeManager().getMode()}`);
      console.log('Set it per session with --permission-mode default|plan|acceptEdits|dontAsk|bypassPermissions.');
      console.log('Security-mode aliases: suggest=default, auto-edit=acceptEdits, full-auto=acceptEdits (shell commands still ask).');
    });
}
