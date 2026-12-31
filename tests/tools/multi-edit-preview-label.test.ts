/**
 * C1 (essai réel 23/11): the approval preview of multi_edit must not say
 * « Updated » before anything is written; the result after the write does.
 */
import * as fs from 'fs-extra';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MultiEditTool, resetMultiEditTool } from '../../src/tools/multi-edit.js';
import { repoScratchRoot } from '../helpers/tmp.js';

const requestConfirmation = vi.fn();

vi.mock('../../src/utils/confirmation-service', () => ({
  ConfirmationService: {
    getInstance: () => ({
      getSessionFlags: () => ({ fileOperations: false, allOperations: false }),
      requestConfirmation: (...args: unknown[]) => requestConfirmation(...args),
    }),
  },
}));

vi.mock('../../src/checkpoints/checkpoint-manager', () => ({
  getCheckpointManager: () => ({ checkpointBeforeEdit: vi.fn() }),
}));

describe('multi_edit approval preview label', () => {
  let tempDir: string;
  let tool: MultiEditTool;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(repoScratchRoot(process.cwd()), 'multi-edit-label-'));
    tool = new MultiEditTool();
    tool.setBaseDirectory(tempDir);
    requestConfirmation.mockReset();
  });

  afterEach(async () => {
    await fs.remove(tempDir);
    resetMultiEditTool();
  });

  it('keeps distinct approvals for edits with identical redacted previews', async () => {
    const file = path.join(tempDir, 'block.md');
    const original = ['-----BEGIN ' + 'PRIVATE KEY-----', 'fixture-marker', '-----END ' + 'PRIVATE KEY-----'].join('\n');
    await fs.writeFile(file, original);
    requestConfirmation.mockResolvedValue({ confirmed: false });
    for (const value of ['one-marker', 'two-marker']) {
      const result = await tool.execute(file, [{ old_string: 'fixture-marker', new_string: value }]);
      expect(result.success).toBe(false);
    }
    const [first, second] = requestConfirmation.mock.calls.map(([args]) => args);
    expect(first.content).toContain('[REDACTED:private_key]');
    expect(first.content).not.toContain('marker');
    expect(second.content).toBe(first.content);
    expect(first.approvalKey).not.toBe(second.approvalKey);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('previews « Proposed change to », keeps the file on refusal, says « Updated » after the write', async () => {
    const file = path.join(tempDir, 'calc.js');
    await fs.writeFile(file, 'return a - b;\n}\n');
    const edits = [{ old_string: 'a - b', new_string: 'a + b' }];

    requestConfirmation.mockResolvedValueOnce({ confirmed: false, feedback: 'Operation cancelled by user' });
    const refused = await tool.execute(file, edits);
    const preview = (requestConfirmation.mock.calls[0]?.[0] as { content: string }).content;
    expect(preview.split('\n')[0]).toMatch(/^Proposed change to .*calc\.js with 1 addition and 1 removal$/);
    expect(preview).not.toMatch(/^Updated /m);
    expect(refused.success).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('return a - b;\n}\n');

    requestConfirmation.mockResolvedValueOnce({ confirmed: true });
    const accepted = await tool.execute(file, edits);
    expect(accepted.success).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe('return a + b;\n}\n');
    expect(accepted.output).toMatch(/^Updated .*calc\.js with 1 addition and 1 removal$/m);
    expect(accepted.output).not.toContain('Proposed change to');
  });
});
