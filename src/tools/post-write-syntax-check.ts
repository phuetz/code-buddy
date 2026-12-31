import { hasImportedSkills } from '../security/imported-skill-host.js';
import { maskKeyLines, previewLines } from './tool-preview.js';
/**
 * Post-write syntax check for JavaScript files written by the edit tools.
 *
 * A small local model that breaks a `.mjs` file with one bad edit used to get
 * a plain "Updated …" and only discovered the breakage minutes later, through a
 * failing test it often misread. `node --check` on the written file is cheap
 * (tens of milliseconds) and exact: it uses Node's own parser and the nearest
 * package.json to decide ESM vs CommonJS.
 *
 * The check never blocks the write and never throws. It only runs under a real
 * Node runtime (not Bun, not Electron, whose executable would start an app) and
 * only for files that exist on disk.
 */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

const CHECKED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const CHECK_TIMEOUT_MS = 5_000;
const MAX_ERROR_LINES = 6;

function canSpawnNodeCheck(): boolean {
  const versions = process.versions as NodeJS.ProcessVersions & { bun?: string; electron?: string };
  return !versions.bun && !versions.electron;
}

/**
 * Returns a warning block to append to a successful edit result, or '' when the
 * file parses, is not JavaScript, or cannot be checked here.
 */
export function postWriteSyntaxWarning(resolvedPath: string, displayPath: string = resolvedPath): string {
  if (!CHECKED_EXTENSIONS.has(path.extname(resolvedPath).toLowerCase())) return '';
  if (!canSpawnNodeCheck() || !existsSync(resolvedPath)) return '';
  if (hasImportedSkills()) return '\n\nHost syntax check skipped because imported skills may be present.';
  try {
    const result = spawnSync(process.execPath, ['--check', resolvedPath], {
      cwd: path.dirname(resolvedPath),
      encoding: 'utf8',
      timeout: CHECK_TIMEOUT_MS,
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    if (result.error || result.status === 0 || result.status === null) return '';
    const source = maskKeyLines(readFileSync(resolvedPath, 'utf8').split('\n'));
    const diagnostic = result.stderr || result.stdout || '';
    const location = /:(\d+)\r?\n/.exec(diagnostic);
    const hidden = location ? source[Number(location[1]) - 1] === '[REDACTED:private_key]'
      : source.includes('[REDACTED:private_key]');
    const details = hidden ? '[REDACTED:private_key]' : previewLines(diagnostic)
      .map((line) => line.replace(/\s+$/, ''))
      .filter((line) => line.length > 0 && !/^\s+at /.test(line) && !/^Node\.js v\d/.test(line))
      .slice(0, MAX_ERROR_LINES)
      .join('\n');
    return [
      '',
      '',
      `⚠️ Syntax check failed after this edit (node --check ${displayPath}):`,
      details || 'node --check reported an error without details.',
      'The file was written but will not run. Fix this file now (view_file, then str_replace_editor) before running tests or claiming the task is done.',
    ].join('\n');
  } catch {
    return '';
  }
}
