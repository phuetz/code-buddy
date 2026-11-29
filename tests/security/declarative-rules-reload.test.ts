/**
 * `.codebuddy/settings.json` permissions were cached for the life of the
 * process: a deny rule added during a session (typically after seeing the
 * agent go somewhere it should not) was ignored until restart, and
 * `clearPermissionsCache` has no caller. A file that failed to parse cached
 * `{}` with a debug-level log only, silently dropping every deny rule.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkDeclarativePermission, clearPermissionsCache } from '../../src/security/declarative-rules.js';
import { logger } from '../../src/utils/logger.js';

describe('declarative permissions follow edits of settings.json', () => {
  let root: string;
  let settings: string;
  let tick = 0;

  function writeSettings(content: string): void {
    fs.writeFileSync(settings, content);
    // Distinct mtimes even on coarse filesystems.
    tick += 10;
    const when = new Date(Date.now() + tick * 1000);
    fs.utimesSync(settings, when, when);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-declarative-reload-'));
    fs.mkdirSync(path.join(root, '.codebuddy'));
    settings = path.join(root, '.codebuddy', 'settings.json');
    clearPermissionsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPermissionsCache();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('applies a deny rule added after the first check', () => {
    writeSettings(JSON.stringify({ permissions: { deny: ['Edit(secrets/**)'] } }));
    expect(checkDeclarativePermission('Edit', { file_path: 'private/notes.txt' }, root)).toBe('ask');

    writeSettings(JSON.stringify({ permissions: { deny: ['Edit(secrets/**)', 'Edit(private/**)'] } }));
    expect(checkDeclarativePermission('Edit', { file_path: 'private/notes.txt' }, root)).toBe('deny');
  });

  it('warns visibly when the permissions file cannot be parsed', () => {
    const warn = vi.spyOn(logger, 'warn');
    writeSettings('{ "permissions": { "deny": ["Edit(secrets/**)"], } ');
    checkDeclarativePermission('Edit', { file_path: 'secrets/key.txt' }, root);
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/settings\.json/);
  });
});
