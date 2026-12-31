import { describe, expect, it } from 'vitest';
import { OSSandbox } from '../../src/sandbox/os-sandbox.js';

const sandbox = () => new OSSandbox({ backend: 'none', allowUnsandboxed: true, allowNetwork: false, timeout: 5000 });

describe.skipIf(process.platform === 'win32')('OS sandbox per-call options', () => {
  it('does not keep the settings of one call for the next one', async () => {
    const box = sandbox();
    const before = box.getConfig();
    await box.execute('true', { networkEnabled: true, timeout: 1234, env: { FIXTURE: '1' }, workDir: '/' });
    expect(box.getConfig()).toEqual(before);
  });

  it('does not run a command whose signal is already aborted', async () => {
    const result = await sandbox().execute('echo ran', { signal: AbortSignal.abort() });
    expect(result.success).toBe(false);
    expect(result.output).not.toContain('ran');
  });
});
