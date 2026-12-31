/**
 * CODEBUDDY_CODE_VALIDATION puts the generated-code validator in front of the
 * real write tools. It had no production caller: a model could write
 * `os.system(...)` through create_file, str_replace, multi_edit or apply_patch
 * whatever the setting. Off stays byte-identical; `block` refuses before any
 * write, `warn` reports and journals.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { MultiEditTool } from '../../src/tools/multi-edit.js';
import { ApplyPatchTool } from '../../src/tools/apply-patch.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { auditLogger } from '../../src/security/audit-logger.js';
import { initializeWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { removeTestDir } from '../helpers/tmp.js';

const DANGEROUS = 'import os\n\ndef deploy(target):\n    os.system("rsync -a build/ " + target)\n';

describe('generated-code validation on the real write tools', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-code-validation-'));
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    initializeWorkspaceIsolation({ directory: dir });
    editor = new TextEditorTool();
    editor.setBaseDirectory(dir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    editor.dispose();
    resetWorkspaceIsolation();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    removeTestDir(dir);
  });

  it('off (default) writes a flagged file unchanged and adds nothing to the result', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', '');
    const target = path.join(dir, 'deploy.py');
    const result = await editor.create(target, DANGEROUS);
    expect(result.success).toBe(true);
    expect(result.output).not.toContain('Code validation');
    expect(fs.readFileSync(target, 'utf-8')).toBe(DANGEROUS);
  });

  it('block refuses create_file before writing anything', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'block');
    const target = path.join(dir, 'deploy.py');
    const before = auditLogger.getEntriesByAction('code_validation', 1000).length;
    const result = await editor.create(target, DANGEROUS);
    expect(result.success).toBe(false);
    expect(result.error).toContain('refused this write — nothing was written');
    expect(result.error).toContain('[HIGH] L4 os.system() call');
    expect(fs.existsSync(target)).toBe(false);
    const entries = auditLogger.getEntriesByAction('code_validation', 1000);
    expect(entries.length).toBe(before + 1);
    expect(entries.at(-1)).toMatchObject({ decision: 'block', source: 'code-validator', findingsCount: 1 });
  });

  it('warn writes the file, reports the finding and journals it', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'warn');
    const target = path.join(dir, 'deploy.py');
    const result = await editor.create(target, DANGEROUS);
    expect(result.success).toBe(true);
    expect(result.output).toContain('Code validation (CODEBUDDY_CODE_VALIDATION=warn) flagged the added code');
    expect(result.output).toContain('L4 os.system() call');
    expect(fs.readFileSync(target, 'utf-8')).toBe(DANGEROUS);
    expect(auditLogger.getEntriesByAction('code_validation', 1000).at(-1)).toMatchObject({ decision: 'warn' });
  });

  it('block refuses a str_replace that adds a dangerous call', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'block');
    const target = path.join(dir, 'deploy.py');
    fs.writeFileSync(target, 'def deploy(target):\n    print(target)\n');
    const result = await editor.strReplace(target, 'print(target)', 'os.system("ls " + target)');
    expect(result.success).toBe(false);
    expect(fs.readFileSync(target, 'utf-8')).toBe('def deploy(target):\n    print(target)\n');
  });

  it('only judges added lines: editing elsewhere in a file that already has the call still works', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'block');
    const target = path.join(dir, 'deploy.py');
    fs.writeFileSync(target, DANGEROUS);
    const result = await editor.strReplace(
      target,
      'def deploy(target):\n    os.system("rsync -a build/ " + target)',
      'def deploy(target):\n    """Copy the build."""\n    os.system("rsync -a build/ " + target)',
    );
    expect(result.success).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toContain('"""Copy the build."""');
  });

  it('block refuses replace_lines and insert', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'block');
    const target = path.join(dir, 'deploy.py');
    fs.writeFileSync(target, 'a = 1\nb = 2\n');
    expect((await editor.replaceLines(target, 1, 1, 'os.system("id")')).success).toBe(false);
    expect((await editor.insert(target, 2, 'os.system("id")')).success).toBe(false);
    expect(fs.readFileSync(target, 'utf-8')).toBe('a = 1\nb = 2\n');
  });

  it('block refuses multi_edit and apply_patch', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'block');
    const target = path.join(dir, 'deploy.py');
    fs.writeFileSync(target, 'a = 1\n');
    const multi = new MultiEditTool();
    multi.setBaseDirectory(dir);
    expect((await multi.execute(target, [{ old_string: 'a = 1', new_string: 'os.system("id")' }])).success).toBe(false);

    const patch = ['*** Begin Patch', '*** Add File: tool.py', '+import os', '+os.system("id")', '*** End Patch'].join('\n');
    const patched = await new ApplyPatchTool().execute({ patch }, dir);
    expect(patched.success).toBe(false);
    expect(patched.error).toContain('CODEBUDDY_CODE_VALIDATION=block');
    expect(fs.existsSync(path.join(dir, 'tool.py'))).toBe(false);
    expect(fs.readFileSync(target, 'utf-8')).toBe('a = 1\n');
  });

  it('does not scan prose: documentation quoting the call is written', async () => {
    vi.stubEnv('CODEBUDDY_CODE_VALIDATION', 'block');
    const target = path.join(dir, 'NOTES.md');
    const result = await editor.create(target, 'Never call `os.system("rm -rf " + path)`.\n');
    expect(result.success).toBe(true);
  });
});
