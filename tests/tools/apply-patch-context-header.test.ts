/**
 * The `@@ <context>` header of a hunk was parsed and then ignored. In the
 * Codex patch format (which `seekSequence` ports) the header locates the hunk:
 * the old lines are searched AFTER the context line. Ignoring it applied a
 * hunk meant for `second()` to the identical body of `first()`, with success.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool, computePatchedFiles, parsePatch } from '../../src/tools/apply-patch.js';

const TWO_FUNCTIONS = 'def first():\n    return 1\n\ndef second():\n    return 1\n';
const PATCH = [
  '*** Begin Patch',
  '*** Update File: a.py',
  '@@ def second():',
  '-    return 1',
  '+    return 2',
  '*** End Patch',
].join('\n');
const EXPECTED = 'def first():\n    return 1\n\ndef second():\n    return 2\n';

describe('apply_patch honours the @@ context header', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-apply-patch-header-'));
    fs.writeFileSync(path.join(dir, 'a.py'), TWO_FUNCTIONS);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('edits the function named by the header (default path)', async () => {
    const result = await new ApplyPatchTool().execute({ patch: PATCH }, dir);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'a.py'), 'utf-8')).toBe(EXPECTED);
  });

  it('computes the same content for the review gate', () => {
    const { changes, errors } = computePatchedFiles(parsePatch(PATCH), dir);
    expect(errors).toEqual([]);
    expect(changes).toEqual([{ path: 'a.py', newContent: EXPECTED }]);
  });

  it('keeps applying when the header is a unified-diff range or absent from the file', async () => {
    const lenient = PATCH.replace('@@ def second():', '@@ -4,2 +4,2 @@');
    const result = await new ApplyPatchTool().execute({ patch: lenient }, dir);
    expect(result.success).toBe(true);
    // Without a usable header the first occurrence is still the target.
    expect(fs.readFileSync(path.join(dir, 'a.py'), 'utf-8')).toBe(
      'def first():\n    return 2\n\ndef second():\n    return 1\n',
    );
  });
});
