/**
 * A peer invocation that the PolicyEngine sends to `needs_approval` must be
 * confirmed by a human, and fail closed otherwise (CLAUDE.md, fleet section).
 * The bridge asked ConfirmationService as an ordinary local FILE operation,
 * so LOCAL conveniences approved the REMOTE request with nobody confirming:
 * the "don't ask again" file flag, the acceptEdits / dontAsk modes and
 * CODEBUDDY_AUTO_CONFIRM. PolicyEngine and ConfirmationService are real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { wirePeerToolBridge, unwirePeerToolBridge, _unwireForTests } from '../../src/fleet/peer-tool-bridge.js';
import { dispatchPeerRequest, _resetPeerRpcForTests, type PeerMethodContext } from '../../src/server/websocket/peer-rpc.js';
import { getToolRegistry } from '../../src/tools/registry.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { getPermissionModeManager } from '../../src/security/permission-modes.js';

describe('peer needs_approval is never granted by local conveniences', () => {
  let root: string;
  const ctx: PeerMethodContext = { connectionId: 'secret-review-peer', scopes: ['*'], traceId: 't', depth: 0 };
  let approval: ReturnType<typeof vi.spyOn>;
  const savedAutoConfirm = process.env.CODEBUDDY_AUTO_CONFIRM;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-needs-approval-'));
    // Checked file paths no longer trigger approval by keyword alone. Use
    // sensitive peer metadata so the real policy still returns needs_approval.
    await fs.writeFile(path.join(root, 'notes.txt'), 'not-a-real-token');
    process.env.CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT = root;
    process.env.CODEBUDDY_PEER_TOOL_ALLOWLIST = 'view_file';
    delete process.env.CODEBUDDY_AUTO_CONFIRM;
    vi.spyOn(getToolRegistry(), 'isFleetSafe').mockReturnValue(true);
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    getPermissionModeManager().setMode('default');
    approval = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation');
    _resetPeerRpcForTests();
    wirePeerToolBridge();
  });

  afterEach(async () => {
    unwirePeerToolBridge();
    _unwireForTests();
    _resetPeerRpcForTests();
    vi.restoreAllMocks();
    getPermissionModeManager().setMode('default');
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    delete process.env.CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT;
    delete process.env.CODEBUDDY_PEER_TOOL_ALLOWLIST;
    if (savedAutoConfirm === undefined) delete process.env.CODEBUDDY_AUTO_CONFIRM;
    else process.env.CODEBUDDY_AUTO_CONFIRM = savedAutoConfirm;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function readFlaggedFile(): Promise<{ ok: boolean; text: string }> {
    const res = await dispatchPeerRequest(
      { id: 'r', method: 'peer.tool.invoke', params: { tool: 'view_file', args: { file_path: 'notes.txt' } } },
      ctx,
    );
    expect(approval).toHaveBeenCalledWith(expect.objectContaining({ forcePrompt: true }));
    return { ok: res.ok, text: JSON.stringify(res) };
  }

  it('baseline: refused without a confirmer', async () => {
    const res = await readFlaggedFile();
    expect(res.ok).toBe(false);
    expect(res.text).not.toContain('not-a-real-token');
  });

  it('after a local "don\'t ask again" for file operations', async () => {
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    const res = await readFlaggedFile();
    expect(res.ok).toBe(false);
    expect(res.text).not.toContain('not-a-real-token');
  });

  it.each(['acceptEdits', 'dontAsk'] as const)('in %s mode', async (mode) => {
    getPermissionModeManager().setMode(mode);
    const res = await readFlaggedFile();
    expect(res.ok).toBe(false);
    expect(res.text).not.toContain('not-a-real-token');
  });

  it('with CODEBUDDY_AUTO_CONFIRM=true', async () => {
    process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    const res = await readFlaggedFile();
    expect(res.ok).toBe(false);
    expect(res.text).not.toContain('not-a-real-token');
  });
});
