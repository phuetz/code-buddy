/**
 * Closed plan-posture list (Patrice, 2026-11-11).
 *
 * `effect === 'read'` stays the read-only rule. Five named tools are allowed
 * again in permission mode `plan` without becoming read-only, auto-approved
 * in default or acceptEdits, or any wider on the fleet, peer allowlist, or
 * group:safe. The git_summary case goes through ToolHandler, not only
 * checkPermission.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

import { getOperatingModeManager } from '../../src/agent/operating-modes.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { PLAN_POSTURE_TOOLS as shippedPlanPostureTools } from '../../src/config/plan-posture-tools.js';
import { getPeerToolAllowlist } from '../../src/fleet/permissions.js';
import {
  PermissionModeManager,
  getPermissionModeManager,
  resetPermissionModeManager,
} from '../../src/security/permission-modes.js';
import { getToolGroups } from '../../src/security/tool-policy/tool-groups.js';
import { TOOL_METADATA } from '../../src/tools/metadata.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

const execFileAsync = promisify(execFile);

const PLAN_POSTURE_TOOLS = [
  'web_search',
  'web_fetch',
  'weather',
  'stock_quote',
  'git_summary',
] as const;
const STILL_DENIED = [
  'web_scrape',
  'community_search',
  'knowledge_graph',
  'design_system',
  'terminate',
  'write_file',
] as const;

function metadata(name: string) {
  return TOOL_METADATA.find((entry) => entry.name === name);
}

async function git(root: string, args: string[]): Promise<void> {
  await execFileAsync('git', ['-C', root, ...args]);
}

describe('plan posture closed list', () => {
  afterEach(() => {
    resetPermissionModeManager();
  });

  it('allows the five named tools in plan mode and refuses the neighbours', () => {
    const plan = new PermissionModeManager({ mode: 'plan' });
    const normal = new PermissionModeManager({ mode: 'default' });
    const edits = new PermissionModeManager({ mode: 'acceptEdits' });

    for (const tool of PLAN_POSTURE_TOOLS) {
      expect(plan.isReadOnlyTool(tool), `${tool} stays outside the read-only class`).toBe(false);
      expect(plan.checkPermission('execute', tool), `${tool} in plan`).toMatchObject({
        allowed: true,
        prompted: false,
      });
      expect(normal.checkPermission('execute', tool), `${tool} in default`).toMatchObject({
        allowed: true,
        prompted: true,
      });
      expect(edits.checkPermission('execute', tool), `${tool} in acceptEdits`).toMatchObject({
        allowed: true,
        prompted: true,
      });
    }

    for (const tool of STILL_DENIED) {
      expect(plan.isReadOnlyTool(tool), tool).toBe(false);
      expect(plan.checkPermission('execute', tool).allowed, `${tool} denied in plan`).toBe(false);
    }

    expect(plan.checkPermission('execute', 'view_file')).toMatchObject({
      allowed: true,
      prompted: false,
    });
    expect(plan.checkPermission('execute', 'browser_search')).toMatchObject({
      allowed: true,
      prompted: false,
    });
    expect(plan.checkPermission('execute', 'web_extract')).toMatchObject({
      allowed: true,
      prompted: false,
    });
    expect(plan.isReadOnlyTool('browser_search')).toBe(false);
    expect(normal.checkPermission('execute', 'browser_search')).toMatchObject({
      allowed: true,
      prompted: true,
    });
    expect(
      [
        'view_file',
        'web_search',
        'web_fetch',
        'weather',
        'stock_quote',
        'git_summary',
        'web_scrape',
        'terminate',
        'write_file',
      ]
        .filter((name) => plan.isPlanCatalogueTool(name))
        .sort()
    ).toEqual(['git_summary', 'stock_quote', 'view_file', 'weather', 'web_fetch', 'web_search']);
  });

  it('ships exactly the five names and shows them in operating plan mode', () => {
    expect([...shippedPlanPostureTools]).toEqual([...PLAN_POSTURE_TOOLS]);
    for (const name of shippedPlanPostureTools) {
      expect(metadata(name)?.name, name).toBe(name);
    }

    const manager = getOperatingModeManager();
    const previous = manager.getMode();
    manager.setMode('plan');
    try {
      for (const tool of PLAN_POSTURE_TOOLS) {
        expect(manager.isToolAllowed(tool), tool).toBe(true);
      }
      expect(manager.isToolAllowed('web_scrape')).toBe(false);
      expect(manager.isToolAllowed('terminate')).toBe(false);
      expect(manager.isToolAllowed('write_file')).toBe(false);
    } finally {
      manager.setMode(previous);
    }
  });

  it('does not widen fleetSafe, the peer allowlist, or group:safe', () => {
    const peer = getPeerToolAllowlist();
    expect([...peer].sort()).toEqual(['list_directory', 'search', 'view_file']);

    for (const tool of PLAN_POSTURE_TOOLS) {
      const entry = metadata(tool);
      expect(entry?.fleetSafe, `${tool} fleetSafe`).toBe(true);
      expect(entry?.effect, `${tool} effect`).not.toBe('read');
      expect(peer.has(tool), `${tool} peer`).toBe(false);
    }

    // Explicit policy groups win over the fleetSafe fallback. Snapshot the
    // current map so the plan list cannot silently retarget group:safe.
    expect(getToolGroups('web_search')).toEqual(['group:web', 'group:web:search']);
    expect(getToolGroups('web_fetch')).toEqual(['group:web', 'group:web:fetch']);
    expect(getToolGroups('weather')).toEqual(['group:safe']);
    expect(getToolGroups('stock_quote')).toEqual(['group:safe']);
    expect(getToolGroups('git_summary')).toEqual(['group:safe']);
    expect(getToolGroups('web_scrape')).toEqual(['group:safe']);
    expect(getToolGroups('terminate')).toEqual(['group:safe']);
    expect(metadata('web_scrape')?.fleetSafe).toBe(true);
    expect(metadata('terminate')?.fleetSafe).not.toBe(true);
    expect(peer.has('web_scrape')).toBe(false);
    expect(peer.has('terminate')).toBe(false);
    expect(getToolGroups('write_file')).not.toContain('group:safe');
  });

  it('executes git_summary through ToolHandler while permission mode is plan', async () => {
    // Plan mode stays bounded to the workspace (cwd), so the fixture repository
    // lives in the gitignored tmp/ of the repository; a root outside is refused
    // (plan-posture-workspace-boundary.test.ts).
    const root = makeTmpDir('plan-posture-git-', repoScratchRoot(process.cwd()));
    try {
      await git(root, ['init']);
      await git(root, ['config', 'user.email', 'test@example.com']);
      await git(root, ['config', 'user.name', 'Test User']);
      await fs.writeFile(path.join(root, 'tracked.txt'), 'hello\n');
      await git(root, ['add', 'tracked.txt']);
      await git(root, ['commit', '-m', 'initial commit']);

      resetPermissionModeManager();
      getPermissionModeManager().setMode('plan');
      const handler = new ToolHandler({
        checkpointManager: {
          checkpointBeforeCreate: () => undefined,
          checkpointBeforeEdit: () => undefined,
        } as never,
        hooksManager: {
          executeHooks: async () => [],
        } as never,
        marketplace: {
          executeTool: async () => ({ success: false, error: 'unused' }),
        } as never,
        repairCoordinator: {
          isRepairEnabled: () => false,
        } as never,
      });

      const result = await handler.executeTool({
        id: 'plan-git-summary',
        type: 'function',
        function: {
          name: 'git_summary',
          arguments: JSON.stringify({ root }),
        },
      });

      expect(result.success, result.error).toBe(true);
      const data = result.data as { isRepo?: boolean; lastCommit?: { subject?: string } };
      expect(data.isRepo).toBe(true);
      expect(data.lastCommit?.subject).toBe('initial commit');
    } finally {
      removeTestDir(root);
    }
  });
});
