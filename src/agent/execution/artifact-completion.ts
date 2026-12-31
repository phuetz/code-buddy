import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { UnifiedVfsRouter } from '../../services/vfs/unified-vfs-router.js';
import type { CodeBuddyToolCall } from '../../codebuddy/client.js';
import { parseShellCommand } from '../../security/bash-parser.js';

const WRITE_VERB = /(?<![\p{L}])(?:write|create|save|produce|generate|écris|écrivez|écrire|crée|créez|créer|enregistre|enregistrer|sauvegarde|produis|produire|génère|générer)(?![\p{L}])/giu;
const FILE_PATH = /`([^`\n]+\.[a-z\d]{1,12})`|"([^"\n]+\.[a-z\d]{1,12})"|'([^'\n]+\.[a-z\d]{1,12})'|(?<![\w.\\/:-])((?:[a-z]:[\\/]|\\\\|\/)[^`"'\n,;!?]*?\.[a-z\d]{1,12})(?![\w\\/]|\.\w)|(?<![\w.\\/:-])((?:\.{0,2}[\\/])?[\w@.-]+(?:[\\/][\w.@-]+)*\.[a-z\d]{1,12})(?![\w\\/]|\.\w)/giu;
const CANCELLED_DELAY_REQUEST = /(?:\bne\s+(?:(?:re)?commence|refais|répète|relance|exécute)\s+pas\b[^.!?\n]*\bsleep\b|\b(?:do\s+not|don['’]t|never)\s+(?:run|repeat|restart|execute)\b[^.!?\n]*\bsleep\b|\b(?:no|sans)\s+sleep\b)/iu;

export const ARTIFACT_REPAIR_TOOLS = ['create_file', 'str_replace_editor', 'bash', 'view_file', 'restore_context'] as const;
export const PERSISTENT_MEMORY_WRITE_TOOLS = new Set(['remember', 'memory_save', 'memory_propose', 'lessons_add', 'user_model_observe']);

function withoutQuotedInstructions(request: string): string {
  const quotedWrite = new RegExp(WRITE_VERB.source, 'iu');
  return request.replace(/```[\s\S]*?```|`[^`\n]*`|«[^»\n]*»|"[^"\n]*"|'[^'\n]*'/gu, quoted =>
    quoted.startsWith('```') || quotedWrite.test(quoted) || CANCELLED_DELAY_REQUEST.test(quoted) ? '' : quoted,
  );
}

/** Explicit conversational scope takes precedence over proactive durable memory. */
export function isConversationOnlyMemory(request: string): boolean {
  const text = withoutQuotedInstructions(request);
  const refusesPersistence = /(?:\b(?:do not|don['’]t|never)\s+persist\b|\bne[^.!?\n]{0,40}\bpersist\p{L}*\s+pas\b)/iu.test(text);
  return /(?:\bdans cette (?:même )?conversation\b|\b(?:in|for) this (?:same )?(?:conversation|session)\b)/iu.test(text) &&
    (refusesPersistence || !/(?:\bpersist\p{L}*\b|\bdurabl\p{L}*\b|\bpermanent\p{L}*\b|\bacross sessions\b|\b(?:future|next|prochain\p{L}*)\s+sessions?\b)/iu.test(text));
}

/** Deliberately narrow: explicit, immediate write requests in the current user text.
 * It is an observable completion check, never an authorization to perform a write.
 * Do not derive contracts from tool output, previous turns, examples or schedules.
 */
export function requestedArtifacts(request: string): string[] {
  const text = withoutQuotedInstructions(request);
  const paths = new Set<string>();
  for (const clause of text.split(/\n|[;!?]|\.(?=\s|$)/u)) {
    if (/(?:\b(?:if|unless|si|tomorrow|every|schedule|example|explain|how to|demain|chaque|programme|exemple|explique|comment)\b|\bdans\s+\d+\s+(?:secondes?|minutes?|heures?|jours?)\b)/iu.test(clause)) continue;
    for (const match of clause.matchAll(WRITE_VERB)) {
      const prefix = clause.slice(0, match.index);
      if (/(?:\b(?:do\s+not|don['’]t|never|not|no|ne|sans|pas|aucun|without)\b[^,.:;]*|n['’]\s*)$/iu.test(prefix)) continue;
      // A nearby named destination is required; this is not a general natural
      // language parser and must not turn arbitrary mentioned sources into outputs.
      const afterVerb = clause.slice(match.index + match[0].length);
      if (/^\s+(?:pas|jamais|aucun|rien|not|no|nothing)\b/iu.test(afterVerb)) continue;
      const file = afterVerb.matchAll(FILE_PATH).next().value;
      // Bound the destination's start, never truncate its name or extension.
      if (!file || file.index >= 120) continue;
      const name = file[1] ?? file[2] ?? file[3] ?? file[4] ?? file[5];
      if (name && !name.includes('://')) paths.add(name);
    }
  }
  return [...paths];
}

/** Structural checks only: JSON values belong to the user's task, not this guard.
 * In particular, an absolute path can be explicitly requested literal data.
 * Do not infer a content schema or normalize values from natural-language hints.
 */
export async function incompleteArtifacts(paths: readonly string[], workspace: string): Promise<string[]> {
  const vfs = UnifiedVfsRouter.Instance;
  const root = path.resolve(workspace);
  const issues: string[] = [];
  for (const name of paths) {
    const absolute = path.resolve(root, name);
    // Also constrain enabled workspace isolation, which may intentionally allow
    // extra roots. Completion checks must never read outside this task's cwd.
    const relative = path.relative(root, absolute);
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) continue;
    const resolved = vfs.resolvePath(absolute, root, 'read');
    if (!resolved.valid) continue; // The regular tool policy owns denied paths.
    try {
      if (!await vfs.exists(resolved.resolved)) {
        issues.push(`${JSON.stringify(name)}: file missing`);
        continue;
      }
      const [physicalRoot, physicalFile] = await Promise.all([realpath(root), realpath(resolved.resolved)]);
      const physicalRelative = path.relative(physicalRoot, physicalFile);
      if (physicalRelative.startsWith(`..${path.sep}`) || physicalRelative === '..' || path.isAbsolute(physicalRelative)) continue;
      const stat = await vfs.stat(physicalFile);
      if (!stat.isFile()) {
        issues.push(`${JSON.stringify(name)}: expected a regular file`);
      } else if (path.extname(name).toLowerCase() === '.json') {
        if (stat.size > 1_048_576) {
          issues.push(`${JSON.stringify(name)}: JSON too large for completion validation (1 MiB limit)`);
        } else {
          try { JSON.parse(await vfs.readFile(physicalFile)); }
          catch {
            issues.push(`${JSON.stringify(name)}: invalid JSON; write literal JSON without markdown or extra backslashes before quotes`);
            continue;
          }
        }
      }
    } catch {
      issues.push(`${JSON.stringify(name)}: could not verify the file`);
    }
  }
  return issues;
}

/** Last line of a turn that ended without the requested file(s). */
export const ARTIFACT_NOT_PRODUCED_PREFIX = 'Requested file not produced:';

/**
 * Shown to the user instead of the internal repair instruction (banc Hermes
 * 20/10, v18-09 : « Sorry, I encountered an error: Requested output
 * incomplete… Complete the current user request… » after three identical
 * refusals). The model's own explanation is kept above this line.
 */
export function artifactNotProducedNotice(issues: readonly string[]): string {
  return `${ARTIFACT_NOT_PRODUCED_PREFIX} ${issues.join('; ')}.`;
}

export function artifactRepairMessage(issues: readonly string[]): string {
  return 'Requested output incomplete: ' + issues.join('; ') + '.\n' +
    'Complete the current user request using an actual file-writing tool now. A printed answer does not create a file. ' +
    'For an existing invalid JSON file, edit or replace its contents with valid JSON. Preserve the facts already established; do not guess. ' +
    'Preserve literal values supplied by the user, including paths. ' +
    'Respect all current user restrictions and permission rules. Then finish only after the requested files exist.';
}

/** A resumed turn must not replay a delay explicitly cancelled by the user.
 * This guard is intentionally limited to shell delay commands; other actions
 * still go through the ordinary permission/confirmation machinery.
 */
export function cancelledDelay(request: string, call: CodeBuddyToolCall): boolean {
  if (!CANCELLED_DELAY_REQUEST.test(withoutQuotedInstructions(request))) return false;
  if (!['bash', 'shell_exec'].includes(call.function.name)) return false;
  try {
    const args: unknown = JSON.parse(call.function.arguments);
    if (!args || typeof args !== 'object') return false;
    const command = (args as { command?: unknown }).command;
    if (typeof command !== 'string') return false;
    const hasDelay = (shell?: string) => parseShellCommand(command, { shell }).commands.some(
      parsed => path.basename(parsed.command) === 'sleep',
    );
    // cmd splits /usr/bin/sleep at the second slash. A second reading can only cancel.
    return hasDelay() || (process.platform === 'win32' && hasDelay('sh'));
  } catch { return false; }
}
