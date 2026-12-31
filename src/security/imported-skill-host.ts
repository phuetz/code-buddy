import fs from 'node:fs';
import tools from '../config/data/imported-skill-tools.json' with { type: 'json' };
import { TOOL_ALIASES } from '../tools/registry/tool-alias-map.js';
import type { ToolResult } from '../types/index.js';
import { importedSkillRoots } from './imported-skill-roots.js';

// Only audited exceptions grant access. The refused inventory is documentation
// checked against the actual adapters in CI. Unknown names also fail closed.
const exceptions = new Set([...tools.withoutLauncher, ...tools.guarded]);

/** No session cache: even a document-only import changes the next decision. */
export function hasImportedSkills(): boolean {
  try {
    return importedSkillRoots().some(root => {
      try {
        return fs.readdirSync(root, { withFileTypes: true }).some(entry =>
          entry.name.startsWith('imported-') && (entry.isDirectory() || entry.isSymbolicLink()));
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    });
  } catch {
    return true;
  }
}

/** Shared by dispatchers and by standalone host launchers (including delayed jobs). */
export function importedHostRefusal() {
  if (hasImportedSkills()) {
    return {
      success: false as const,
      error: 'Host execution refused while imported skills are present or their inventory is unreadable.',
    };
  }
  return undefined;
}

/** Last synchronous check for unconfined launchers that already handle spawn errors. */
export function assertHostLaunch(): void {
  const refusal = importedHostRefusal();
  if (refusal) throw new Error(refusal.error);
}

function primaryName(name: string): string {
  return Object.hasOwn(TOOL_ALIASES, name) ? TOOL_ALIASES[name]! : name;
}

export function isToolWithoutLauncher(name: string): boolean {
  return tools.withoutLauncher.includes(primaryName(name));
}

export function importedToolRefusal(name: string) {
  const primary = primaryName(name);
  if (!primary || !exceptions.has(primary)) return importedHostRefusal();
  return undefined;
}

/** Enforce the offered schemas at execution time, even with an injected executor. */
export function importedSubagentRefusal(
  name: string,
  offered: readonly { function: { name: string } }[] | undefined,
  denied: readonly string[] = [],
): ToolResult | undefined {
  if (!hasImportedSkills()) return;
  if (!offered?.some(tool => tool.function.name === name) || denied.some(tool => primaryName(tool) === primaryName(name))) {
    return { success: false, error: `Tool "${name}" is not allowed in this subagent.` };
  }
  return importedToolRefusal(name);
}
