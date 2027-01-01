/**
 * Code Mode catalog types and name bindings.
 *
 * Shared by the runner and the preflight checker. Neither imports the other.
 */

import type { ToolResult } from '../types/index.js';

export type ToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ToolResult>;

export interface ToolCatalogEntry {
  name: string;
  description?: string;
  parameters?: unknown;
}

/** Per-agent/per-session bridge injected by ToolHandler for one invocation. */
export interface CodeExecRuntime {
  /** Stable isolation key. Include both the owning agent and current session. */
  scopeId: string;
  sessionId?: string;
  agentId?: string;
  cwd?: string;
  availableTools: readonly string[];
  toolMetadata?: readonly { name: string; description: string }[];
  toolCatalog?: readonly ToolCatalogEntry[];
  parallelTools?: readonly string[];
  onOutput?: (delta: string) => void;
  /** The bridge refused a call before it could reach the executor. */
  onToolDenied?: () => void;
  resultFormat?: 'structured' | 'legacy';
  executor: ToolExecutor;
  abortSignal?: AbortSignal;
}

export const CODE_EXEC_LIMITS = Object.freeze({
  defaultTimeoutMs: 30_000,
  minTimeoutMs: 100,
  maxTimeoutMs: 60_000,
  maxCodeChars: 256 * 1024,
  maxOutputChars: 50_000,
  maxErrorChars: 10_000,
  maxToolResultChars: 100_000,
  maxToolCalls: 64,
  maxAvailableTools: 512,
  maxStoreEntries: 128,
  maxStoreBytes: 256 * 1024,
  maxScopes: 128,
  scopeTtlMs: 2 * 60 * 60 * 1000,
});

export function sanitizeToolName(name: string): string {
  const replaced = name.replace(/[^a-zA-Z0-9_$]/g, '_');
  if (!replaced) return '_tool';
  return /^[a-zA-Z_$]/.test(replaced) ? replaced : `_${replaced}`;
}

export interface ToolBinding {
  exposedName: string;
  toolName: string;
}

export function buildToolBindings(toolNames: readonly string[]): ToolBinding[] {
  const bindings: ToolBinding[] = [];
  const seenTools = new Set<string>();
  const seenBindings = new Set<string>(['call']);

  // Keep discovery reachable even when direct bindings hit their budget.
  const ordered = toolNames.includes('tool_search') ? ['tool_search', ...toolNames] : toolNames;
  for (const toolName of ordered) {
    if (bindings.length >= CODE_EXEC_LIMITS.maxAvailableTools) break;
    if (
      typeof toolName !== 'string' ||
      !toolName ||
      toolName === 'code_exec' ||
      toolName === 'exec' ||
      seenTools.has(toolName)
    ) {
      continue;
    }
    seenTools.add(toolName);
    const baseName = sanitizeToolName(toolName);
    let exposedName = baseName;
    let suffix = 2;
    while (seenBindings.has(exposedName)) exposedName = `${baseName}_${suffix++}`;
    seenBindings.add(exposedName);
    bindings.push({ exposedName, toolName });
  }
  return bindings;
}
