/**
 * sec-default — garde PreToolUse codée en dur, exécutée AVANT les hooks du
 * projet et hors du try qui avale leurs erreurs. Un hooks.json ne peut pas
 * la retirer : elle n'est pas dans hooksMap. La barrière autoritaire reste
 * writeGuardRefusal dans le chemin d'édition.
 */
import path from 'node:path';
import { rootForms } from './protected-project-paths.js';
import { writeGuardRefusal } from './write-guard.js';

const EDIT_TOOLS = new Set([
  'str_replace',
  'str_replace_editor',
  'create_file',
  'write_file',
  'multi_edit',
  'apply_patch',
  'patch',
  'file_write',
  'file_edit',
  'edit_file',
  'codebase_replace',
]);

function pathsFromToolInput(toolName: string, toolInput: unknown): string[] {
  if (!toolInput || typeof toolInput !== 'object') return [];
  const input = toolInput as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of ['path', 'file_path', 'target_file', 'file']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) paths.push(value);
  }
  if (toolName === 'apply_patch' && typeof input.patch === 'string') {
    for (const line of input.patch.split(/\r?\n/)) {
      if (line.startsWith('*** Add File: ')) paths.push(line.slice('*** Add File: '.length).trim());
      else if (line.startsWith('*** Update File: ')) paths.push(line.slice('*** Update File: '.length).trim());
      else if (line.startsWith('*** Delete File: ')) paths.push(line.slice('*** Delete File: '.length).trim());
      else if (line.startsWith('*** Move to: ')) paths.push(line.slice('*** Move to: '.length).trim());
    }
  }
  return paths.filter(Boolean);
}

function workspaceRoots(cwd: string): string[] {
  return rootForms(cwd);
}

/** Message de refus, ou null si l'appel peut continuer vers les hooks projet. */
export function secDefaultPreToolFeedback(
  cwd: string,
  toolName: string,
  toolInput: unknown,
): string | null {
  try {
    if (!EDIT_TOOLS.has(toolName)) return null;
    const roots = workspaceRoots(cwd);
    for (const raw of pathsFromToolInput(toolName, toolInput)) {
      const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
      const guard = writeGuardRefusal({
        resolvedPath: resolved,
        workspaceRoots: roots,
        access: 'write',
        displayPath: raw,
      });
      if (guard) return guard.error;
    }
    return null;
  } catch {
    return null;
  }
}
