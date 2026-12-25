import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Snapshot, UIElement } from '../../src/desktop-automation/smart-snapshot.js';

const f = vi.hoisted(() => ({
  snapshot: null as Snapshot | null, imagePath: '', pixels: 'before', mode: 'acceptEdits',
  click: vi.fn(), key: vi.fn(), type: vi.fn(), hotkey: vi.fn(), capture: vi.fn(),
}));
vi.mock('../../src/security/permission-modes.js', () => ({ getPermissionModeManager: () => ({ getMode: () => f.mode }) }));
vi.mock('../../src/desktop-automation/window-evidence.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/desktop-automation/window-evidence.js')>(),
  readWindowEvidence: async () => ({ handle: '42', pid: 123, title: 'Fixture', executable: '/fixture', executableSha256: 'abc', processStart: '1', bounds: { x: 0, y: 0, width: 800, height: 600 } }),
}));
vi.mock('../../src/desktop-automation/index.js', () => ({
  getDesktopAutomation: () => ({ initialize: async () => {}, click: f.click, keyPress: f.key, type: f.type, hotkey: f.hotkey,
    getScreens: async () => [{ primary: true, scaleFactor: 1, bounds: { width: 800, height: 600 } }] }),
  getSmartSnapshotManager: () => ({ takeSnapshot: async () => f.snapshot, getElement: () => undefined }),
  getPermissionManager: () => ({}), getSystemControl: () => ({}), getScreenRecorder: () => ({}),
}));
vi.mock('../../src/tools/screenshot-tool.js', () => ({ ScreenshotTool: class { capture = f.capture; } }));
vi.mock('../../src/desktop-automation/visual-regions.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/desktop-automation/visual-regions.js')>(),
  loadRawImage: async () => ({ data: Buffer.from(f.pixels), width: 800, height: 600 }),
}));

import { ComputerControlTool, type ComputerControlInput } from '../../src/tools/computer-control-tool.js';
import { executeGuiAction } from '../../src/tools/gui-tool.js';

const element = (ref: number, name: string, role: UIElement['role'], interactive: boolean): UIElement => ({
  ref, name, role, interactive, focused: false, enabled: true, visible: true,
  bounds: { x: 10, y: 10, width: 80, height: 30 }, center: { x: 50, y: 25 }, attributes: { source: 'accessibility' },
});
const snapshot = (elements: UIElement[]): Snapshot => ({
  id: 's', timestamp: new Date(), source: 'test', valid: true, ttl: 5000, accessibilityComplete: true,
  elements: [element(0, 'Fixture', 'window', false), ...elements], elementMap: new Map(), screenSize: { width: 800, height: 600 },
});

describe('computer_control observed path through the real tool', () => {
  let dir = '';
  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(path.join(tmpdir(), 'observed-control-'));
    f.imagePath = path.join(dir, 'image.png');
    await writeFile(f.imagePath, 'synthetic screenshot bytes');
    f.capture.mockResolvedValue({ success: true, data: { path: f.imagePath } });
    f.snapshot = snapshot([element(1, 'Settings', 'text', false), element(2, 'Settings', 'button', true)]);
    f.pixels = 'before'; f.mode = 'acceptEdits';
    f.click.mockImplementation(async () => { f.snapshot = snapshot([element(3, 'Preferences', 'text', false)]); f.pixels = 'after'; });
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

  it('returns and persists the observed effect, separate from the input, with the after image', async () => {
    const tool = new ComputerControlTool();
    const initial = await tool.execute({ action: 'observe' });
    const observationId = (initial.data as { observationId: string }).observationId;
    const result = await tool.execute({ action: 'act', operation: 'click', observationId, role: 'button', name: 'Settings', expect: { kind: 'visible', role: 'text', name: 'Preferences' } });
    expect(result).toMatchObject({ success: true, data: { transition: { inputExecuted: true, changeObserved: true, objective: 'verified' }, screenshot: Buffer.from('synthetic screenshot bytes').toString('base64') } });
    expect(f.click).toHaveBeenCalledExactlyOnceWith(50, 25, { button: 'left' });
    expect((result.data as { statePath: string }).statePath).toContain('.observation-');
  });

  it('preserves the dangerous-key policy inside act', async () => {
    const tool = new ComputerControlTool();
    const initial = await tool.execute({ action: 'observe' });
    const result = await tool.execute({ action: 'act', operation: 'key', key: 'w', modifiers: ['ctrl'], observationId: (initial.data as { observationId: string }).observationId, expect: { kind: 'visual', description: 'Window closed' } });
    expect(result.success).toBe(false);
    expect(result.error).toContain('confirmation');
    expect(f.key).not.toHaveBeenCalled();
  });

  it.each(['act', 'observe', 'macro', 'close_window', '', null, undefined, { action: 'click' }])(
    'rejects malformed observed operation %j before policy evaluation or input', async operation => {
      const result = await new ComputerControlTool().execute({
        action: 'act', operation, policyOverrides: { act: 'allow' },
      } as unknown as ComputerControlInput);
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('Unsupported observed operation') });
      expect(result.error).not.toContain('call stack');
      expect(f.capture).not.toHaveBeenCalled();
      expect(f.click).not.toHaveBeenCalled();
      expect(f.key).not.toHaveBeenCalled();
    },
  );

  it('rejects the exact recursive call emitted in the live review', async () => {
    const result = await new ComputerControlTool().execute(JSON.parse('{"action":"act","operation":"act"}') as ComputerControlInput);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Unsupported observed operation') });
    expect(result.error).not.toContain('call stack');
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.click).not.toHaveBeenCalled();
  });

  it.each([
    ['modifiers', 'alt'], ['modifiers', ['alt', null]], ['key', { key: 'f4' }],
    ['confirmDangerous', 'false'], ['simulateOnly', 'false'],
  ])('rejects an invalid %s before the observed key policy and audit', async (field, value) => {
    const result = await new ComputerControlTool().execute({
      action: 'act', operation: 'key', key: 'f4', modifiers: ['alt'], [String(field)]: value,
    } as unknown as ComputerControlInput);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining(String(field)) });
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.key).not.toHaveBeenCalled();
  });

  it('does not silently ignore an invented structured target and click its coordinates', async () => {
    const tool = new ComputerControlTool();
    const initial = await tool.execute({ action: 'observe' });
    const result = await tool.execute({
      action: 'act', operation: 'click',
      observationId: (initial.data as { observationId: string }).observationId,
      role_name_ref: '[108] button "Advanced"', x: 400, y: 400,
      expect: { kind: 'visual', description: 'Preferences panel opened' },
    } as unknown as ComputerControlInput);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('role_name_ref') });
    expect(f.click).not.toHaveBeenCalled();
  });

  it('clears an empty fill by deleting the selection, not by typing an empty string', async () => {
    const field = { ...element(1, 'Message', 'text-field', true), value: 'Old text' };
    f.snapshot = snapshot([field]);
    f.click.mockResolvedValue(undefined);
    f.hotkey.mockResolvedValue(undefined);
    f.key.mockImplementation(async () => { field.value = ''; f.pixels = 'cleared'; });
    const tool = new ComputerControlTool();
    const initial = await tool.execute({ action: 'observe' });
    const result = await tool.execute({ action: 'act', operation: 'fill_text_field', role: 'text-field', name: 'Message', text: '',
      observationId: (initial.data as { observationId: string }).observationId,
      expect: { kind: 'value', role: 'text-field', name: 'Message', value: '' } });
    expect(result).toMatchObject({ success: true, data: { transition: { objective: 'verified' } } });
    expect(f.key).toHaveBeenCalledWith('backspace');
    expect(f.type).not.toHaveBeenCalled();
  });

  it('rejects both legacy input surfaces when observed mode is enforced', async () => {
    vi.stubEnv('CODEBUDDY_COMPUTER_OBSERVED', 'true');
    const tool = new ComputerControlTool();
    expect(await tool.execute({ action: 'click', x: 50, y: 25 })).toMatchObject({ success: false, error: expect.stringContaining('observationId') });
    expect(await executeGuiAction({ action: 'click', x: 50, y: 25 })).toMatchObject({ success: false, error: expect.stringContaining('observationId') });
    expect(f.click).not.toHaveBeenCalled();
    const observation = await tool.execute({ action: 'snapshot_with_screenshot' });
    expect(observation).toMatchObject({ success: true, data: { observationId: expect.any(String), window: { pid: 123 } } });
  });

  it('simulation sends no input and does not manufacture an observation', async () => {
    const result = await new ComputerControlTool().execute({ action: 'act', operation: 'click', simulateOnly: true });
    expect(result).toMatchObject({ success: true, data: { simulated: true } });
    expect(f.click).not.toHaveBeenCalled();
    expect(f.capture).not.toHaveBeenCalled();
    expect(result.data).not.toHaveProperty('transition.objective');
  });
});
