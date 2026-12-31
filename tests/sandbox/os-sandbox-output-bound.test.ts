import { describe, expect, it } from 'vitest';
import { OSSandbox, detectCapabilities } from '../../src/sandbox/os-sandbox.js';

const flood = 'head -c 80000000 /dev/zero | tr "\\0" x; echo END';

describe.skipIf(process.platform === 'win32')('OS sandbox output bound', () => {
  for (const backend of ['none', 'bubblewrap'] as const) {
    it(`keeps a bounded head and tail of a flood with the ${backend} launcher`, async ctx => {
      if (backend === 'bubblewrap' && !(await detectCapabilities()).bubblewrap) ctx.skip();
      const sandbox = new OSSandbox(backend === 'none'
        ? { backend: 'none', allowUnsandboxed: true }
        : { backend, workDir: process.cwd() });
      const result = await sandbox.execShell(flood);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.length).toBeLessThan(34 * 1024 * 1024);
      expect(result.stdout).toContain('bytes omitted');
      expect(result.stdout.endsWith('END\n')).toBe(true);
    });
  }

  it('keeps a long but reasonable output whole', async () => {
    const sandbox = new OSSandbox({ backend: 'none', allowUnsandboxed: true });
    const result = await sandbox.execShell('head -c 2000000 /dev/zero | tr "\\0" x');
    expect(result.stdout).toHaveLength(2_000_000);
  });
});
