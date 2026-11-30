import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinuxNativeProvider } from '../../src/desktop-automation/linux-native-provider.js';
import { NutJsProvider } from '../../src/desktop-automation/nutjs-provider.js';
import { executeGuiAction } from '../../src/tools/gui-tool.js';
import { execFileSync } from 'child_process';

const observed = vi.hoisted(() => ({ text: '' }));
vi.mock('@nut-tree-fork/nut-js', () => ({
  // Reproduce the actual libnut/X11 loss measured in Cowork on 2026-10-15.
  keyboard: { type: vi.fn(async (text: string) => { observed.text += Array.from(text).filter(char => char.codePointAt(0)! <= 127).join(''); }) },
}));
vi.mock('child_process', () => ({ execFileSync: vi.fn(), execSync: vi.fn(), exec: vi.fn() }));

describe('Linux text reaches the focused application intact', () => {
  const platform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.stubEnv('CODEBUDDY_USE_REAL_NUTJS_IN_TESTS', '1');
    observed.text = '';
    vi.mocked(execFileSync).mockReset().mockImplementation((_file, _args, options) => {
      observed.text += String((options as { input?: string }).input ?? '');
      return Buffer.from('');
    });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.unstubAllEnvs();
  });
  const text = 'Crème brûlée — tâches en français ✅\n$(literal); "été"';
  it('computer_control provider preserves accented text and shell metacharacters', async () => {
    const provider = new NutJsProvider(); await provider.initialize();
    await provider.type(text);
    expect(observed.text).toBe(text);
  });
  it('gui_control preserves the same text even when nut-js is installed', async () => {
    expect((await executeGuiAction({ action: 'type', text })).success).toBe(true);
    expect(observed.text).toBe(text);
  });
  it('also preserves text on the native Linux fallback', async () => {
    const provider = new LinuxNativeProvider(); await provider.initialize();
    await provider.type(text, { delay: 30 });
    expect(observed.text).toBe(text);
  });
  it('paces Unicode keymap changes at the delay verified against real Electron', async () => {
    const provider = new NutJsProvider(); await provider.initialize();
    await provider.type('été', { delay: 30 });
    expect(execFileSync).toHaveBeenCalledWith('xdotool',
      ['type', '--clearmodifiers', '--delay', '120', '--file', '-'],
      expect.objectContaining({ input: 'été' }));
  });
  it('keeps the native ASCII path', async () => {
    const provider = new NutJsProvider(); await provider.initialize();
    await provider.type('hello');
    expect(observed.text).toBe('hello');
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it('reports a missing Unicode backend instead of silently dropping characters', async () => {
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error('spawnSync xdotool ENOENT'); });
    const provider = new NutJsProvider(); await provider.initialize();
    await expect(provider.type(text)).rejects.toThrow('ENOENT');
    const result = await executeGuiAction({ action: 'type', text });
    expect(result.success).toBe(false);
    expect(result.error).toContain('ENOENT');
    expect(observed.text).toBe('');
  });
});
