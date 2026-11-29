import { describe, expect, it, vi } from 'vitest';
import { ONE_CLICK_DEPLOY_CHANNEL, registerOneClickDeployIpc } from '../src/main/one-click-deploy-ipc.js';
import type { OneClickReport } from '../../src/deploy/one-click-types.js';

describe('registerOneClickDeployIpc', () => {
  it('forces dry-run unless apply is explicitly true', async () => {
    const run = vi.fn(async (req: { apply?: boolean; dryRun?: boolean }) => {
      return {
        ok: true,
        dryRun: req.dryRun !== false,
        projectRoot: '/x',
        durationMs: 1,
        steps: [],
        rollback: { supported: false, summary: '', commands: [] },
      } satisfies OneClickReport;
    });
    const handlers = new Map<string, Parameters<import('electron').IpcMain['handle']>[1]>();
    const ipcMain = {
      handle: (channel: string, fn: Parameters<import('electron').IpcMain['handle']>[1]) => {
        handlers.set(channel, fn);
      },
    };
    registerOneClickDeployIpc(ipcMain, run);
    const handler = handlers.get(ONE_CLICK_DEPLOY_CHANNEL);
    expect(handler).toBeTypeOf('function');
    await handler?.({} as import('electron').IpcMainInvokeEvent, { projectRoot: '/x' });
    expect(run).toHaveBeenCalledWith({ projectRoot: '/x', apply: false, dryRun: true });
    await handler?.({} as import('electron').IpcMainInvokeEvent, { projectRoot: '/x', apply: true, dryRun: true });
    expect(run).toHaveBeenLastCalledWith({ projectRoot: '/x', apply: false, dryRun: true });
    await handler?.({} as import('electron').IpcMainInvokeEvent, { projectRoot: '/x', apply: true });
    expect(run).toHaveBeenLastCalledWith({ projectRoot: '/x', apply: true, dryRun: false });
  });
});
