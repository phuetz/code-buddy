import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ContextMentionParser } from '../../src/input/context-mentions.js';

let root: string;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9N0AAAAASUVORK5CYII=', 'base64');
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-paths-'));
  for (const name of ['100%.png', 'a%20b.png', 'a b.png', 'a%ZZb.png', 'plain.png']) {
    await fs.writeFile(path.join(root, name), png);
  }
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it.each(['100%.png', 'a%20b.png', 'a%ZZb.png', 'plain.png'])('reads the literal @image path %s, even when a decoded spelling also exists', async name => {
  const file = path.join(root, name);
  const result = await new ContextMentionParser().expandMentions(`Inspect @image:${file}`);
  expect(result.contexts[0]?.error).toBeUndefined();
  expect(result.contexts[0]?.resolved).toBe(file);
  expect(result.contexts[0]?.content).toBe(`data:image/png;base64,${png.toString('base64')}`);
});

it('still resolves the encoded path inserted by clipboard paste, including spaces', async () => {
  const file = path.join(root, 'a b.png');
  const result = await new ContextMentionParser().expandMentions(`Inspect @image:${encodeURIComponent(file)}`);
  expect(result.contexts[0]?.error).toBeUndefined();
  expect(result.contexts[0]?.resolved).toBe(file);
  expect(result.contexts[0]?.content).toContain('data:image/png;base64,');
});
