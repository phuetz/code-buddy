import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { renderNativeFashionClip } from '../../scripts/gpuNode/render-native-fashion-clip.js';

it('reports the first required template even when its failed read completes last', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'template-order-'));
  const workflowsDir = path.join(root, 'workflows');
  const readFile = fs.readFile.bind(fs);
  const pending: Promise<never>[] = [];
  const spy = vi.spyOn(fs, 'readFile').mockImplementation((file, ...args) => {
    if (String(file).startsWith(`${workflowsDir}${path.sep}`)) {
      const failed = new Promise<never>((_resolve, reject) => {
        setTimeout(() => {
          reject(Object.assign(new Error('Missing fixture template'), { code: 'ENOENT' }));
        }, String(file).endsWith('i2v-wan-lightx2v.json') ? 50 : 0);
      });
      pending.push(failed);
      return failed;
    }
    return readFile(file, ...args);
  });
  try {
    await expect(renderNativeFashionClip({
      scene: 'pilot-black-dress-turn',
      keyframe: path.join(root, 'approved-keyframe.png'),
      comfyUrl: 'http://127.0.0.1:1',
      segments: 1,
      seed: 4100,
      workDir: path.join(root, 'work'),
      outPath: path.join(root, 'final.mp4'),
      batchId: 'template-order',
      journalPath: path.join(root, 'retry.jsonl'),
      skipUpscale: false,
      skipInterpolate: false,
      force: false,
      maxMinutes: 1,
      workflowsDir,
      seedVr2Batch: 5,
    }, {
      probeComfy: async () => ({ ok: true, devices: [] }),
    })).rejects.toThrow(/Required ComfyUI API template is missing.*i2v-wan-lightx2v\.json/u);
  } finally {
    await Promise.allSettled(pending);
    spy.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
