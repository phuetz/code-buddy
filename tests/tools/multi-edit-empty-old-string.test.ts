/**
 * multi_edit accepted an empty old_string: `content.includes('')` is always
 * true, so the edit "matched" at offset 0 and new_string was silently
 * prepended to the file, with a success result. An empty old_string
 * identifies no location: the whole batch must be refused untouched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MultiEditTool } from '../../src/tools/multi-edit.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('multi_edit refuses an empty old_string', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-multi-edit-empty-'));
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
  });

  afterEach(() => {
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('leaves the file unchanged and reports the faulty edit', async () => {
    const p = path.join(dir, 'f.ts');
    fs.writeFileSync(p, 'const a = 1;\n');
    const tool = new MultiEditTool();
    tool.setBaseDirectory(dir);

    const r = await tool.execute(p, [
      { old_string: 'const a = 1;', new_string: 'const a = 2;' },
      { old_string: '', new_string: 'HEADER\n' },
    ]);

    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Edit #2/);
    expect(fs.readFileSync(p, 'utf-8')).toBe('const a = 1;\n');
  });
});
