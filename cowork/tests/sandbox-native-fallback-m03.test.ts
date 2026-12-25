import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxAdapter, type SandboxAdapterConfig } from '../src/main/sandbox/sandbox-adapter';

const { initialize } = vi.hoisted(() => ({ initialize: vi.fn(async () => undefined) }));
vi.mock('../src/main/config/config-store', () => ({ configStore: { get: () => true } }));
vi.mock('../src/main/sandbox/native-executor', () => ({ NativeExecutor: class { initialize = initialize; } }));

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => Object.defineProperty(process, 'platform', originalPlatform));

describe('M03 existing fail-closed native fallback', () => {
  it.each(['win32', 'darwin'])('rejects a background fallback on %s before native initialization', async (platform) => {
    Object.defineProperty(process, 'platform', { value: platform });
    const adapter = new SandboxAdapter() as unknown as { initializeNative: (config: SandboxAdapterConfig) => Promise<void> };
    await expect(adapter.initializeNative({ workspacePath: 'qa' })).rejects.toThrow('not explicitly approved');
    expect(initialize).not.toHaveBeenCalled();
  });
  it('accepts an explicitly approved background fallback', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const adapter = new SandboxAdapter() as unknown as { initializeNative: (config: SandboxAdapterConfig) => Promise<void> };
    await adapter.initializeNative({ workspacePath: 'qa', allowNativeFallback: true });
    expect(initialize).toHaveBeenCalledWith({ workspacePath: 'qa', allowNativeFallback: true });
  });
});
