import { cleanPreviewValue, maskKeyLines, privateLine } from './tool-preview.js';
import { spawn } from 'child_process';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { workspaceFileRefusal } from '../security/workspace-file-policy.js';
import path from 'node:path';
import { getRipgrepPath } from '../utils/ripgrep-path.js';
import { isSecretFileReadAllowedByOperator, SECRET_SEARCH_EXCLUDE_GLOBS } from '../security/secret-files.js';
import type { TextSearchOptions } from './search.js';

const TYPE_ALIASES = new Map([
  ['javascript', 'js'], ['typescript', 'ts'], ['python', 'py'], ['markdown', 'md'],
  ['csharp', 'cs'], ['c#', 'cs'], ['c++', 'cpp'], ['shell', 'sh'], ['bash', 'sh'],
  ['golang', 'go'], ['rs', 'rust'], ['rb', 'ruby'], ['yml', 'yaml'],
]);

// A comma separates globs only at the top level, never in *.{ts,js},
// a character class, or an escaped filename.
function splitGlobs(pattern: string, exclude = false): string[] {
  // Normalize paths before looking at commas. Leave literal punctuation and
  // paired escapes intact for ripgrep.
  const raw = pattern;
  pattern = pattern.replace(/\\([,[\]{}]?)/g, (match, char: string, offset: number) => {
    if (char === ',' || char === ']' || char === '}') return match;
    if ((char === '[' || char === '{') && pattern.indexOf(char === '[' ? '\\]' : '\\}', offset + 2) >= 0) return match;
    return '/' + char;
  });
  const globs: string[] = [];
  let start = 0;
  let braces = 0;
  let inClass = false;
  const separators: number[] = [];
  for (let i = 0; i <= pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\' && i + 1 < pattern.length) {
      if (!inClass && !braces && pattern[i + 1] === ',') separators.push(i);
      i++;
      continue;
    }
    if (i === pattern.length || (char === ',' && !inClass && !braces)) {
      // A trailing backslash makes a directory list explicit on both
      // platforms. Ambiguous Windows includes must not widen a search.
      const parts = raw.slice(start, i).trim().split('\\,').map(part => part.trim());
      const last = parts.pop()!;
      const bare = (part: string) => /^[a-z_-][\w-]*$/i.test(part);
      const directory = (part: string) => /^[\w.-]+(?:\\[\w.-]+)*$/.test(part);
      const directoryList = parts.length > 0 && (
        (last.endsWith('\\') && parts.every(directory) && directory(last.slice(0, -1))) ||
        (process.platform === 'win32' && (
          (exclude && parts.every(directory) && /^(?:\*\*\/)?\*\.[\w.{},-]+$/.test(last)) ||
          (parts.every(bare) && (exclude ? bare(last.replace(/\/$/, '')) : parts.length > 1 && bare(last)))
        ))
      );
      if (directoryList) {
        for (const pos of separators) {
          globs.push(pattern.slice(start, pos).trim() + '/');
          start = pos + 2;
        }
      }
      globs.push(pattern.slice(start, i).trim());
      separators.length = 0;
      start = i + 1;
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') inClass = true;
    else if (char === '{') braces++;
    else if (char === '}' && braces > 0) braces--;
  }
  return globs.filter(Boolean);
}

export function searchFilterArgs(options: TextSearchOptions, callerFilters = true): string[] {
  const args = ['--no-require-git'];
  if (options.includeHidden) args.push('--hidden');
  if (callerFilters) {
    for (const type of options.fileTypes ?? []) {
      const key = type.trim().toLowerCase();
      if (key) args.push('--type', TYPE_ALIASES.get(key) ?? key);
    }
    if (options.includePattern) {
      for (const glob of splitGlobs(options.includePattern)) args.push('--glob', glob);
    }
    if (options.excludePattern) {
      for (const glob of splitGlobs(options.excludePattern, true)) args.push('--glob', glob.startsWith('!') ? glob : `!${glob}`);
    }
    for (const file of options.excludeFiles ?? []) args.push('--glob', `!${file.replaceAll('\\', '/')}`);
  }
  for (const glob of ['!.git/**', '!node_modules/**', '!.DS_Store', '!*.log']) args.push('--glob', glob);
  if (!isSecretFileReadAllowedByOperator()) {
    for (const glob of SECRET_SEARCH_EXCLUDE_GLOBS) args.push('--iglob', glob);
  }
  return args;
}

export function missingSearchDirectory(directory: string): boolean {
  try { return !statSync(directory).isDirectory(); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
    throw error;
  }
}

/** Count paths without reading file contents, bounded to five seconds. */
function countFiles(directory: string, options: TextSearchOptions, filtered: boolean): Promise<number | undefined> {
  return new Promise(resolve => {
    const cwd = path.resolve(directory);
    const proc = spawn(path.resolve(getRipgrepPath()).replace(/\.asar([\\/])/, '.asar.unpacked$1'), [
      '--files', '--null', '--no-ignore-parent', ...searchFilterArgs(options, filtered), '--', '.',
    ], { cwd });
    let count = 0;
    let settled = false;
    const finish = (value: number | undefined): void => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(value);
    };
    const timer = setTimeout(() => { proc.kill(); finish(undefined); }, 5000);
    proc.stdout?.on('data', (data: Buffer) => { for (const byte of data) if (byte === 0) count++; });
    proc.stderr?.on('data', () => { /* Drain diagnostics; failed counts are marked unknown. */ });
    proc.on('error', () => finish(undefined));
    proc.on('close', code => finish(code === 0 || code === 1 ? count : undefined));
  });
}

export async function diagnoseEmptySearch(directory: string, options: TextSearchOptions): Promise<string> {
  if (missingSearchDirectory(directory)) return `Directory does not exist: ${directory}`;
  const filters = Boolean(options.includePattern || options.excludePattern || options.fileTypes?.length || options.excludeFiles?.length);
  let counts = 'No glob/type filters requested.';
  if (filters) {
    const [before, after] = await Promise.all([countFiles(directory, options, false), countFiles(directory, options, true)]);
    counts = before !== undefined && after !== undefined
      ? `${Math.max(0, before - after)} files excluded by glob/type filters; ${after} eligible files.`
      : 'Files excluded by glob/type filters: unknown (file enumeration failed or timed out).';
  }
  return `Directory exists: ${directory}\n${counts}\nEnumeration respects gitignore, hidden-file options and protected-file rules. Try a broader glob or a smaller literal pattern.`;
}

// Match only the caller's pattern. Private rows are decided from a snapshot
// before emitting a hit, including rows before an unmatched closing fence.
export function searchPatterns(query: string): string[] {
  return ['-e', query, '--', '.'];
}

interface TextMatch {
  file: string;
  line: number;
  text: string;
  match: string;
}

const maxSearchFileBytes = 1024 * 1024;

// The workspace policy includes the secret path check (spelling and real
// target). Refused paths produce no hit, even one with masked text.
type Snapshot = string[] | 'refused' | null;
function readSearchLines(file: string, root: string): Snapshot {
  try {
    if (workspaceFileRefusal(file, 'read', root)) return 'refused';
    const fd = openSync(file, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxSearchFileBytes) return null;
      // Read one extra byte to detect growth without an unbounded allocation.
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const n = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (!n) break;
        offset += n;
      }
      if (offset !== stat.size) return null;
      // Match ripgrep's BOM detection. A malformed snapshot cannot verify
      // even a matching row, since another line can affect its privacy.
      const bytes = buffer.subarray(0, offset);
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      return maskKeyLines(text.split(/\r?\n/));
    } finally { closeSync(fd); }
  } catch { return null; }
}

export function searchPreview(root: string) {
  const files = new Map<string, Snapshot>();
  return {
    // ripgrep brackets each file's matches with begin/end records.
    end(file: string) { files.delete(path.resolve(root, file)); },
    accept(hit: TextMatch): boolean {
      const file = path.resolve(root, hit.file);
      if (!files.has(file)) files.set(file, readSearchLines(file, root));
      const lines = files.get(file);
      if (lines === 'refused') return false;
      if (lines) {
        const rows = hit.text.replace(/\r?\n$/, '').split(/\r?\n/);
        const first = hit.line - 1;
        if (rows.some((_, i) => lines[first + i] === privateLine)) return false;
        // Never echo stale text from a different snapshot.
        if (rows.every((row, i) => lines[first + i] === row)) {
          const raw = hit.text.trim();
          hit.text = cleanPreviewValue(raw);
          if (hit.text !== raw) hit.match = '[REDACTED]';
          return true;
        }
      }
      hit.text = '[REDACTED: unable to verify file]';
      hit.match = '[REDACTED]';
      return true;
    },
  };
}
