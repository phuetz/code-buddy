/**
 * `peer.tool.invoke` search filtered ripgrep lines with `/^(.+):(\d+):/`.
 * The `.+` is greedy: on a line whose CONTENT holds `:NN:` (a time such as
 * `12:30:45`), the captured "path" ran into the content, the secret-file
 * classifier no longer recognised it and the line of a credentials file
 * (`token.json`, `secrets.json`, not covered by the ripgrep exclusion globs)
 * was returned to the remote peer. Searching a single file returned nothing
 * at all, because ripgrep prints no file name for a single path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { wirePeerToolBridge, unwirePeerToolBridge, _unwireForTests } from '../../src/fleet/peer-tool-bridge.js';
import { dispatchPeerRequest, _resetPeerRpcForTests, type PeerMethodContext } from '../../src/server/websocket/peer-rpc.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import { getToolRegistry } from '../../src/tools/registry.js';
import { auditLogger } from '../../src/security/audit-logger.js';

describe('peer search never returns lines of secret files', () => {
  let workspace: string;
  const ctx: PeerMethodContext = { connectionId: 'peer-search', scopes: ['*'], traceId: 't', depth: 0 };

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-search-secret-'));
    process.env.CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT = workspace;
    process.env.CODEBUDDY_PEER_TOOL_ALLOWLIST = 'view_file,list_directory,search';
    vi.spyOn(getToolRegistry(), 'isFleetSafe').mockReturnValue(true);
    vi.spyOn(PolicyEngine.getInstance(), 'evaluate').mockReturnValue({ decision: 'allow', reason: 'Allowed' });
    auditLogger.clear();
    _resetPeerRpcForTests();
    wirePeerToolBridge();

    await fs.mkdir(path.join(workspace, 'proj'));
    // google-auth `Credentials.to_json()` layout: one line, ISO expiry.
    await fs.writeFile(
      path.join(workspace, 'proj', 'token.json'),
      '{"token": "ya29.FAKE-ACCESS", "refresh_token": "1//FAKE-REFRESH-TOKEN", "expiry": "2026-10-19T12:30:45.123456Z"}\n',
    );
    await fs.writeFile(path.join(workspace, 'proj', 'secrets.json'), '{"note":"rotated 12:30:45","pwd":"hunter2-LEAK"}\n');
    await fs.writeFile(path.join(workspace, 'proj', 'notes.txt'), 'FAKE-REFRESH and hunter2-LEAK were rotated at 12:30:45\n');
    await fs.writeFile(path.join(workspace, 'proj', 'plain.txt'), 'the word hunter2 appears here\n');
    await fs.writeFile(path.join(workspace, 'proj', '.gitignore'), 'ignored.txt\n');
    await fs.writeFile(path.join(workspace, 'proj', 'ignored.txt'), 'hunter2 ignored locally\n');
  });

  afterEach(async () => {
    unwirePeerToolBridge();
    _unwireForTests();
    _resetPeerRpcForTests();
    vi.restoreAllMocks();
    delete process.env.CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT;
    delete process.env.CODEBUDDY_PEER_TOOL_ALLOWLIST;
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function search(query: string, searchPath: string): Promise<string> {
    const res = await dispatchPeerRequest(
      { id: `s-${query}`, method: 'peer.tool.invoke', params: { tool: 'search', args: { query, path: searchPath } } },
      ctx,
    );
    expect(res.ok).toBe(true);
    return (res.payload as { output: string }).output;
  }

  it('drops the matching line of token.json even when it contains a time', async () => {
    const output = await search('FAKE-REFRESH', 'proj');
    expect(output).not.toContain('1//FAKE-REFRESH-TOKEN');
    expect(output).toContain('notes.txt');
  });

  it('drops the matching line of secrets.json', async () => {
    const output = await search('hunter2', 'proj');
    expect(output).not.toContain('"pwd"');
    expect(output).toContain('notes.txt');
    expect(output).not.toContain('ignored.txt');
  });

  it('returns the matches when the path is a single ordinary file', async () => {
    const output = await search('hunter2', 'proj/plain.txt');
    expect(output).toContain('the word hunter2 appears here');
  });
});
