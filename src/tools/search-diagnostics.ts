import { spawn } from 'child_process';
import { statSync } from 'node:fs';
import { getRipgrepPath } from '../utils/ripgrep-path.js';
import { isSecretFileReadAllowedByOperator, SECRET_SEARCH_EXCLUDE_GLOBS } from '../security/secret-files.js';
import type { TextSearchOptions } from './search.js';

export function searchFilterArgs(options: TextSearchOptions, callerFilters = true): string[] {
  const args = ['--no-require-git'];
  if (options.includeHidden) args.push('--hidden');
  if (callerFilters) {
    for (const type of options.fileTypes ?? []) args.push('--type', type);
    if (options.includePattern) args.push('--glob', options.includePattern);
    if (options.excludePattern) args.push('--glob', `!${options.excludePattern}`);
    for (const file of options.excludeFiles ?? []) args.push('--glob', `!${file}`);
  }
  for (const glob of ['!.git/**', '!node_modules/**', '!.DS_Store', '!*.log']) args.push('--glob', glob);
  if (!isSecretFileReadAllowedByOperator()) {
    for (const glob of SECRET_SEARCH_EXCLUDE_GLOBS) args.push('--glob', glob);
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
    const proc = spawn(getRipgrepPath(), ['--files', '--null', ...searchFilterArgs(options, filtered), directory]);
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
