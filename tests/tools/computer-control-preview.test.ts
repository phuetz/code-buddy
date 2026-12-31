import { expect, it, vi } from 'vitest';
import { ComputerControlTool } from '../../src/tools/computer-control-tool.js';

vi.mock('../../src/tools/screenshot-tool.js', () => ({
  ScreenshotTool: class {
    async capture() { return { success: true, data: { path: 'fixture.png' } }; }
  },
}));
vi.mock('../../src/tools/ocr-tool.js', () => ({
  OCRTool: class {
    async extractText() {
      return { success: true, data: { text: 'demo://fixture:ocr-marker' + 'a'.repeat(2000) + '@host' } };
    }
  },
}));

it('filters typed and visual evidence before clipping, without changing the action', async () => {
  const type = vi.fn();
  const tool = Object.assign(Object.create(ComputerControlTool.prototype) as ComputerControlTool, {
    automation: { type },
    snapshotManager: {
      takeSnapshot: async () => ({}),
      toTextRepresentation: () => 'password: fixture-snapshot-marker',
    },
  });
  const input = { action: 'type' as const, text: 'demo://fixture:typed-marker' + 'a'.repeat(60) + '@host', visualContext: true };
  await tool['collectVisualContextIfRequested'](input);
  const result = await tool['typeText'](input);
  expect(type).toHaveBeenCalledWith(input.text, { delay: 30 });
  expect(result.success).toBe(true);
  expect.soft(result.output).toContain('[REDACTED]');
  expect.soft(result.data).toMatchObject({ visualContext: {
    ocrText: expect.stringContaining('[REDACTED]'), snapshotText: expect.stringContaining('[REDACTED]'),
  } });
  expect(JSON.stringify(result)).not.toContain('marker');
});
