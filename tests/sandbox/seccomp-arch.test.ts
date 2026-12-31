import { afterEach, describe, expect, it } from 'vitest';
import { OSSandbox, clearCapabilitiesCache, detectCapabilities } from '../../src/sandbox/os-sandbox.js';

const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
const pretend = (value: string) => Object.defineProperty(process, 'arch', { ...arch, value });
afterEach(() => {
  Object.defineProperty(process, 'arch', arch);
  clearCapabilitiesCache();
});

describe.skipIf(process.platform !== 'linux')('the x86_64 seccomp filter on another architecture', () => {
  it('is not offered on arm64', async () => {
    clearCapabilitiesCache();
    pretend('arm64');
    const caps = await detectCapabilities();
    expect(caps.landlock).toBe(false);
    expect(caps.recommended).not.toBe('landlock');
  });

  it('falls back to bubblewrap, never to no sandbox, when landlock is requested', async ctx => {
    clearCapabilitiesCache();
    pretend('arm64');
    if (!(await detectCapabilities()).bubblewrap) ctx.skip();
    const sandbox = new OSSandbox({ backend: 'landlock' });
    await sandbox.initialize();
    expect(sandbox.getBackend()).toBe('bubblewrap');
  });
});
