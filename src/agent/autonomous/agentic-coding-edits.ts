import { refuseTrackedSecretExecution } from '../../security/tracked-secret-shell.js';
import { assertHostLaunch } from '../../security/imported-skill-host.js';
/**
 * Edit application + verification execution for the agentic-coding runner.
 *
 * Extracted from agentic-coding-runner.ts to break the
 * `agentic-coding-runner ↔ verification-loop` import cycle (Phase 2.1 cycle 3)
 * and to continue decomposing the 8.4K-LOC god file (Phase 2.2). The runner and
 * verification-loop both import from here; this module never value-imports the
 * runner (types only), so no cycle is reintroduced.
 *
 * SECURITY — secret redaction: this module installs a global patch on
 * `fs.writeFile` that redacts secrets on string writes EXCEPT while declared
 * edits are being applied (`isApplyingEdits`). The patch MUST stay on the
 * DEFAULT export of `node:fs/promises` (`import fs from ...`) — the singleton is
 * shared across modules, so a namespace import would silently bypass redaction.
 * Behaviour is pinned by tests/agent/autonomous/agentic-coding-redaction.test.ts.
 */
import fs from 'node:fs/promises';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from '../../security/data-redaction.js';
import { validateCommand as validateShell } from '../../tools/bash/command-validator.js';
import { validateCommand } from '../../utils/input-validation/command-validator.js';
import { isPathAllowedByContract, resolveScopedFile } from './agentic-coding-paths.js';
import { readTargetIdentity } from './edit-fingerprints.js';
import type { AgenticCodingTaskContract } from './agentic-coding-contract.js';
import type {
  AgenticCodingEditResult,
  AgenticCodingEditPreview,
  AgenticCodingVerificationResult,
} from './agentic-coding-runner.js';

const MAX_CAPTURE_CHARS = 4000;

let isApplyingEdits = false;
const originalWriteFile = fs.writeFile;
fs.writeFile = function (
  path: any,
  data: any,
  options?: any
): Promise<void> {
  if (!isApplyingEdits && typeof data === 'string') {
    data = redactSecrets(data);
  }
  return originalWriteFile.call(fs, path, data, options);
} as any;

export async function persistRunArtifact(filePath: string, content: string): Promise<void> {
  const redacted = redactSecrets(content);
  await originalWriteFile(filePath, redacted, 'utf8');
}

const execAsync = promisify(exec);

function truncateOutput(value: string): string {
  if (value.length <= MAX_CAPTURE_CHARS) {
    return value;
  }

  return `${value.slice(0, MAX_CAPTURE_CHARS)}\n...[truncated ${value.length - MAX_CAPTURE_CHARS} chars]`;
}

function countOccurrences(value: string, search: string): number {
  let count = 0;
  let index = value.indexOf(search);

  while (index !== -1) {
    count += 1;
    index = value.indexOf(search, index + search.length);
  }

  return count;
}

export async function applyDeclaredEdits(
  contract: AgenticCodingTaskContract,
  attemptedWrites?: Set<string>,
): Promise<AgenticCodingEditResult[]> {
  isApplyingEdits = true;
  try {
    const results: AgenticCodingEditResult[] = [];

    for (const edit of contract.edits) {
      if (!isPathAllowedByContract(edit.path, contract.allowedPaths)) {
        results.push({
          occurrences: 0,
          path: edit.path,
          reason: `edit path is outside allowedPaths: ${edit.path}`,
          status: 'blocked',
        });
        continue;
      }

      try {
        const { real } = await resolveScopedFile(contract.repo, edit.path, contract.allowedPaths);
        const current = await fs.readFile(real, 'utf8');
        const occurrences = countOccurrences(current, edit.find);

        if (occurrences !== edit.expectedOccurrences) {
          results.push({
            occurrences,
            path: edit.path,
            reason: `expected ${edit.expectedOccurrences} occurrence(s), found ${occurrences}`,
            status: 'blocked',
          });
          continue;
        }

        // A rejected write can already have truncated the file.
        attemptedWrites?.add(edit.path);
        await fs.writeFile(real, current.split(edit.find).join(edit.replace), 'utf8');
        results.push({
          occurrences,
          path: edit.path,
          status: 'applied',
        });
      } catch (error) {
        results.push({
          occurrences: 0,
          path: edit.path,
          reason: error instanceof Error ? error.message : String(error),
          status: 'failed',
        });
      }
    }

    return results;
  } finally {
    isApplyingEdits = false;
  }
}

export async function previewDeclaredEdits(
  contract: AgenticCodingTaskContract,
): Promise<AgenticCodingEditPreview[]> {
  const previews: AgenticCodingEditPreview[] = [];
  const staged = new Map<string, string>();

  for (const edit of contract.edits) {
    if (!isPathAllowedByContract(edit.path, contract.allowedPaths)) {
      previews.push({
        after: '',
        before: '',
        occurrences: 0,
        path: edit.path,
        reason: `edit path is outside allowedPaths: ${edit.path}`,
        status: 'blocked',
      });
      continue;
    }

    try {
      const { real } = await resolveScopedFile(contract.repo, edit.path, contract.allowedPaths);
      const identity = await readTargetIdentity(real);
      const current = staged.get(identity) ?? await fs.readFile(real, 'utf8');
      const occurrences = countOccurrences(current, edit.find);

      if (occurrences !== edit.expectedOccurrences) {
        previews.push({
          after: '',
          before: truncateOutput(current),
          occurrences,
          path: edit.path,
          reason: `expected ${edit.expectedOccurrences} occurrence(s), found ${occurrences}`,
          status: 'blocked',
        });
        continue;
      }

      const next = current.split(edit.find).join(edit.replace);
      staged.set(identity, next);
      previews.push({
        after: truncateOutput(next),
        before: truncateOutput(current),
        occurrences,
        path: edit.path,
        status: 'previewed',
      });
    } catch (error) {
      previews.push({
        after: '',
        before: '',
        occurrences: 0,
        path: edit.path,
        reason: error instanceof Error ? error.message : String(error),
        status: 'failed',
      });
    }
  }

  return previews;
}

function isCommandNotFound(error: any, stderr: string): boolean {
  if (error.code === 'ENOENT' || error.code === 127 || error.code === 9009) {
    return true;
  }
  const msg = (error.message || '').toLowerCase();
  const errText = stderr.toLowerCase();
  return (
    msg.includes('not found') ||
    msg.includes('enoent') ||
    msg.includes('not recognized') ||
    errText.includes('not found') ||
    errText.includes('enoent') ||
    errText.includes('not recognized')
  );
}

/**
 * Nobody is there to approve: only a check that the operator wrote in advance, word for
 * word (`written`), may run, even when its form is unknown. A refusal still holds.
 */
export async function runVerificationCommands(
  contract: AgenticCodingTaskContract,
  timeoutMs: number,
  written: readonly string[] = [],
): Promise<AgenticCodingVerificationResult[]> {
  const results: AgenticCodingVerificationResult[] = [];

  for (const command of contract.verification) {
    const planned = written.includes(command);
    const refusal = planned && await refuseTrackedSecretExecution(contract.repo);
    if (refusal) {
      results.push({ command, exitCode: 1, reason: refusal.error, status: 'blocked', stderr: '', stdout: '' });
      continue;
    }
    const validation = planned ? validateCommand(command)
      : { valid: false, error: 'This check was not written in advance by the operator' };
    const shell = validation.valid && validateShell(command, undefined, { cwd: contract.repo });
    if (!shell || (!shell.valid && !shell.unknown)) {
      results.push({
        command,
        exitCode: 1,
        reason: (shell ? shell.reason : validation.error) ?? 'command failed validation',
        status: 'blocked',
        stderr: '',
        stdout: '',
      });
      continue;
    }

    try {
      assertHostLaunch();
      const result = await execAsync(command, {
        cwd: contract.repo,
        timeout: timeoutMs,
        windowsHide: true,
      });
      results.push({
        command,
        exitCode: 0,
        status: 'passed',
        stderr: truncateOutput(String(result.stderr)),
        stdout: truncateOutput(String(result.stdout)),
      });
    } catch (error) {
      const commandError = error as Error & {
        code?: number;
        stderr?: string | Buffer;
        stdout?: string | Buffer;
      };
      const stderrStr = String(commandError.stderr ?? '');
      const isBlocked = isCommandNotFound(commandError, stderrStr);
      results.push({
        command,
        exitCode: typeof commandError.code === 'number' ? commandError.code : 1,
        reason: commandError.message,
        status: isBlocked ? 'blocked' : 'failed',
        stderr: truncateOutput(stderrStr),
        stdout: truncateOutput(String(commandError.stdout ?? '')),
      });
    }
  }

  return results;
}
