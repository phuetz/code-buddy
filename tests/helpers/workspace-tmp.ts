import fs from 'node:fs';
import os from 'node:os';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

/** Place the workspace root on the OS temp dir so a test that writes into its own temp dir stays inside the boundary. */
export function useTmpdirWorkspace(): () => void {
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: fs.realpathSync(os.tmpdir()) });
  return () => resetWorkspaceIsolation();
}
