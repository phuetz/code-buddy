import { execFileSync } from 'node:child_process';
import { executableCandidates } from '../utils/command-exists.js';
import { getWorkspaceIsolation } from '../workspace/workspace-isolation.js';
import { importedHostRefusal } from './imported-skill-host.js';
import { getNativeSandboxAdditionalPaths } from './native-sandbox.js';
import { trackedInventory, unknownRepo } from './tracked-secret-shell.js';

/** PreCompact and background task IDs are synchronous APIs. Never defer admission. */
export function hostCommandRefusalSync(cwd = process.cwd()): string | undefined {
  const refusal = importedHostRefusal();
  if (refusal) return refusal.error;
  try {
    const workspace = getWorkspaceIsolation();
    const inventory = trackedInventory(cwd, [workspace.getActiveWorkspaceRoot(),
      ...workspace.getConfig().additionalAllowedPaths, ...getNativeSandboxAdditionalPaths()], executableCandidates);
    let step = inventory.next();
    while (!step.done) {
      const { git, args, options } = step.value;
      step = inventory.next(execFileSync(git, args, { ...options, stdio: ['ignore', 'pipe', 'ignore'] }));
    }
    return step.value ?? importedHostRefusal()?.error;
  } catch {
    return unknownRepo;
  }
}
