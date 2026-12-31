import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
/**
 * The unicode-normalised strategy searched the NORMALISED source but cut the
 * match out of the ORIGINAL source at the same offsets. Normalisation is not
 * length-preserving ("…" → "...", "→" → "=>", "≠" → "!="), so any such
 * character before the match shifted the cut: str_replace then replaced a
 * misaligned fragment and reported success ("const" became "coconst", the
 * line ending was eaten). The match must be mapped back to original offsets.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { multiStrategyMatch } from '../../src/utils/multi-strategy-match.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const SOURCE = "titre = 'Chargement…'\nconst msg = 'hello';\n";
const SMART_SEARCH = 'const msg = ‘hello’;';

describe('unicode-normalised match maps back to the original offsets', () => {
  it('returns the original fragment when a length-changing character precedes it', () => {
    const match = multiStrategyMatch(SOURCE, SMART_SEARCH);
    expect(match?.matched).toBe("const msg = 'hello';");
  });

  it('maps arrows and not-equal signs as well', () => {
    const source = 'const a = 1; // a → b ≠ c\nlog("done");\n';
    const match = multiStrategyMatch(source, 'log(“done”);');
    expect(match?.matched).toBe('log("done");');
  });

  describe('str_replace end to end', () => {
    let dir: string;
    let editor: TextEditorTool;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-unicode-'));
    initializeWorkspaceIsolation({ directory: dir });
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

    it('replaces exactly the matched statement', async () => {
      const p = path.join(dir, 'f.ts');
      fs.writeFileSync(p, SOURCE);
      const r = await editor.strReplace(p, SMART_SEARCH, "const msg = 'bye';");
      expect(r.success).toBe(true);
      expect(fs.readFileSync(p, 'utf-8')).toBe("titre = 'Chargement…'\nconst msg = 'bye';\n");
    });
  });
});
