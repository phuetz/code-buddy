import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';
import { filterSecretBoundary } from '../security/secret-boundary.js';
import { ToolPreview, cleanPreviewValue, maskKeyLines } from './tool-preview.js';
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
async function safeRoot(root: string): Promise<string> { if (!path.isAbsolute(root)) throw new Error('root must be absolute'); const resolved = path.resolve(root); if (!(await fs.lstat(resolved)).isDirectory()) throw new Error('root is not a directory'); return resolved; }
async function readLines(root: string, file: string): Promise<string[]> {
  const resolved = path.resolve(root, file);
  assertWorkspaceFile(resolved, 'read', root);
  const stat = await fs.lstat(resolved);
  if (!stat.isFile()) throw new Error('Expected a regular file');
  if (stat.size > 1024 * 1024) throw new Error('Diff limit: 1 MiB per file. Compare smaller files.');
  const text = await fs.readFile(resolved, 'utf8');
  const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/, 20001) : [];
  if (lines.length > 20000) throw new Error('Diff limit: 20000 lines per file. Compare smaller files.');
  return lines;
}

function lcs(a: string[], b: string[]): Uint32Array[] {
  // At most 16 MB of cells, including the zero row and column.
  if ((a.length + 1) * (b.length + 1) > 4_000_000) {
    throw new Error('Diff limit: over 4000000 comparison cells. Compare smaller files.');
  }
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  return table;
}
function unified(aName: string, bName: string, a: string[], b: string[]): string {
  const table = lcs(a, b);
  const left = maskKeyLines(a);
  const right = maskKeyLines(b);
  const out = [`--- ${aName}`, `+++ ${bName}`];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(' ' + (left[i] === a[i] ? right[j] : left[i]));
      i++;
      j++;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      out.push('+' + right[j++]);
    } else {
      out.push('-' + left[i++]);
    }
  }
  return out.join('\n');
}

// Preserve structured ordering after redaction. In the text
// observation, flush additions only after all deletions in the same hunk.
function displayDiff(diff: string): string {
  const lines = diff.split('\n');
  const output = lines.slice(0, 2);
  const added: string[] = [];
  for (const line of lines.slice(2)) {
    if (line.startsWith('+')) {
      added.push(line);
      continue;
    }
    if (line.startsWith(' ')) {
      for (const addition of added) output.push(addition);
      added.length = 0;
    }
    output.push(line);
  }
  return output.concat(added).join('\n');
}

export class DiffFilesTool {
  readonly name = 'diff_files';
  readonly description = 'Produce a unified diff between two files under a bounded root using a simple LCS algorithm.';

  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      const root = await safeRoot(String(input.root ?? ''));
      const left = String(input.left ?? '');
      const right = String(input.right ?? '');
      const raw = unified(left, right, await readLines(root, left), await readLines(root, right));
      const changed = raw.split('\n').slice(2).filter(line => /^[+-]/.test(line)).length;
      const diff = filterSecretBoundary(raw).value.split('\n').map(cleanPreviewValue).join('\n');
      const lines = displayDiff(diff).split('\n');
      const preview = new ToolPreview();
      preview.add(lines[1]!);
      // Skip long unchanged runs before they can exhaust either preview budget.
      let leftLine = 1;
      let rightLine = 1;
      for (let i = 2; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.startsWith(' ')) {
          let end = i + 1;
          while (lines[end]?.startsWith(' ')) end++;
          if (end - i > 6 || lines.slice(i, end).join('').length > 512) {
            leftLine += end - i;
            rightLine += end - i;
            if (end < lines.length) preview.add(`@@ -${leftLine} +${rightLine} @@`);
            i = end - 1;
            continue;
          }
        }
        preview.add(line);
        if (!line.startsWith('+')) leftLine++;
        if (!line.startsWith('-')) rightLine++;
      }
      const output = preview.render(lines[0]!, 'Compare smaller files or inspect the relevant lines with view_file.');
      return { success: true, output, data: { root: cleanPreviewValue(root), left: cleanPreviewValue(left), right: cleanPreviewValue(right), diff, changed } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
export const DIFF_FILES_TOOL_DEFINITION = { type: 'function' as const, function: { name: 'diff_files', description: 'Unified diff between two files under root.', parameters: { type: 'object', properties: { root: { type: 'string' }, left: { type: 'string' }, right: { type: 'string' } }, required: ['root', 'left', 'right'] } } };
