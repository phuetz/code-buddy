/**
 * Tool Prefix Naming Convention — Codex-inspired canonical tool names.
 *
 * Codex CLI uses a strict `<namespace>_<action>` naming scheme so models
 * can reason about tool categories by prefix (e.g. all `shell_*` tools
 * spawn subprocesses; all `file_*` tools touch the filesystem).
 *
 * This module registers backward-compatible alias ITool wrappers so both
 * the original names (e.g. `bash`, `view_file`) and the new canonical names
 * (e.g. `shell_exec`, `file_read`) route to the same underlying implementation.
 *
 * Convention:
 *   shell_*    → subprocess / terminal execution (bash, git, docker, process)
 *   file_*     → read / write / edit filesystem files
 *   browser_*  → web requests, browser control, screenshots
 *   search_*   → code search, symbol lookup, find
 *   plan_*     → persistent planning (PLAN.md)
 *   todo_*     → attention todo list
 *   knowledge_*→ knowledge base operations
 *   agent_*    → human-in-the-loop / skill authoring
 *
 * To add new aliases simply append to TOOL_ALIASES below.
 */

import type { ITool, IToolExecutionContext, IToolMetadata, ToolSchema } from './types.js';
import type { ToolResult } from '../../types/index.js';
import { logger } from '../../utils/logger.js';
import { catalogMetadataFor } from '../metadata.js';
import { CANONICAL_NAME, TOOL_ALIASES } from './tool-alias-map.js';

export { CANONICAL_NAME, TOOL_ALIASES } from './tool-alias-map.js';

// ============================================================================
// AliasITool — lightweight wrapper that delegates to the primary tool
// ============================================================================

class AliasITool implements ITool {
  readonly name: string;
  readonly description: string;
  readonly primary: ITool;

  constructor(aliasName: string, primaryTool: ITool) {
    this.name = aliasName;
    this.primary = primaryTool;
    this.description = `[alias → ${primaryTool.name}] ${primaryTool.description}`;
  }

  getMetadata(): IToolMetadata {
    const meta = this.primary.getMetadata?.();
    const base = meta ?? {
      name: this.name,
      description: this.description,
      category: 'utility' as const,
      keywords: [] as string[],
      priority: 50,
    };
    // The catalog row of the target is the source of truth. Copying the
    // adapter blindly let a primary declare `effect: 'read'` and `fleetSafe`
    // on an alias of an emission tool.
    const catalog = catalogMetadataFor(this.primary.name);
    const keywords: string[] = [];
    const seen = new Set<string>();
    for (const keyword of [...(catalog?.keywords ?? []), ...(base.keywords ?? []), 'alias']) {
      if (seen.has(keyword)) continue;
      seen.add(keyword);
      keywords.push(keyword);
    }
    const effect = catalog?.effect ?? base.effect;
    const fleetSafe = catalog ? catalog.fleetSafe === true : base.fleetSafe === true;
    return {
      ...base,
      name: this.name,
      description: this.description,
      keywords,
      ...(effect ? { effect } : {}),
      fleetSafe,
    };
  }

  getSchema(): ToolSchema {
    const schema = this.primary.getSchema();
    return {
      ...schema,
      name: this.name,
      description: this.description,
    };
  }

  validate(input: unknown): { valid: boolean; errors?: string[] } {
    if (this.primary.validate) return this.primary.validate(input);
    return { valid: true };
  }

  async execute(
    input: Record<string, unknown>,
    context?: IToolExecutionContext,
  ): Promise<ToolResult> {
    return this.primary.execute(input, context);
  }
}

// ============================================================================
// Factory
// ============================================================================

/** Inspect the actual delegate, never infer an editor implementation from its name. */
export function unwrapToolAlias(tool: ITool | undefined): ITool | undefined {
  return tool instanceof AliasITool ? tool.primary : tool;
}

/**
 * Given a list of registered tools, build alias ITool wrappers for each
 * entry in TOOL_ALIASES that points to an existing primary tool.
 *
 * Aliases that point to missing primaries are skipped with a warning; the
 * invariant test keeps the alias table honest against the built-in registry.
 */
export function createAliasTools(primaryTools: ITool[]): ITool[] {
  const byName = new Map<string, ITool>(primaryTools.map(t => [t.name, t]));
  const aliases: ITool[] = [];

  for (const [canonical, legacy] of Object.entries(TOOL_ALIASES)) {
    const primary = byName.get(legacy);
    if (!primary) {
      // An alias listed here but pointing nowhere is a promise the registry
      // cannot keep: say it, instead of dropping it in silence (2026-09-02).
      logger.warn(`Tool alias '${canonical}' skipped: primary tool '${legacy}' is not registered`);
      continue;
    }
    // Don't create an alias if the canonical name is already registered
    if (byName.has(canonical)) continue;
    aliases.push(new AliasITool(canonical, primary));
  }

  return aliases;
}

/**
 * Resolve a primary tool name to all of its registered alias names (Hermes + Codex).
 * Returns an empty array when the name has no aliases.
 */
export function toCanonicalNames(name: string): readonly string[] {
  return CANONICAL_NAME[name] ?? [];
}

/**
 * Resolve a canonical tool name to its legacy name (for backward compat lookup).
 * Returns the legacy name if a mapping exists, otherwise the original name.
 */
export function toLegacyName(canonical: string): string {
  return TOOL_ALIASES[canonical] ?? canonical;
}
