/**
 * The tokenised regex strategy had no identifier boundary: a search for
 * `count=total+1;` matched the tail of `account = total+1;`, so str_replace
 * rewrote the middle of another identifier (`account` → `ac` + new text) and
 * reported success. A token that starts or ends with an identifier character
 * must not match inside a longer identifier.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { multiStrategyMatch } from '../../src/utils/multi-strategy-match.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('regex strategy respects identifier boundaries', () => {
  it('does not match the tail of a longer identifier', () => {
    expect(multiStrategyMatch('account = total+1;\n', 'count=total+1;')).toBeNull();
  });

  it('does not match a prefix of a longer identifier', () => {
    expect(multiStrategyMatch('result = sum(a, b)+offsetValue;\n', 'sum(a,b)+offset')).toBeNull();
  });

  it('still tolerates reformatted whitespace at real boundaries', () => {
    const match = multiStrategyMatch('const total = add( a ,b );\n', 'total=add(a,b);');
    expect(match?.strategy).toBe('regex');
    expect(match?.matched).toBe('total = add( a ,b );');
  });

  describe('str_replace end to end', () => {
    let dir: string;
    let editor: TextEditorTool;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-regex-'));
      (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
      ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
      editor = new TextEditorTool();
      editor.setBaseDirectory(dir);
    });

    afterEach(() => {
      editor.dispose();
      (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    it('leaves another identifier intact when the text is not in the file', async () => {
      const p = path.join(dir, 'f.ts');
      fs.writeFileSync(p, 'account = total+1;\n');
      const r = await editor.strReplace(p, 'count=total+1;', 'n = 0;');
      expect(r.success).toBe(false);
      expect(fs.readFileSync(p, 'utf-8')).toBe('account = total+1;\n');
    });
  });
});
