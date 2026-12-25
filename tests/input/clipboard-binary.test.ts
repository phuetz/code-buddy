import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MultimodalInputManager } from '../../src/input/multimodal-input.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
it.skipIf(process.platform === 'win32')('captures exact binary PNG bytes from the clipboard command, without shell redirection arguments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipboard-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9N0AAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(root, 'xclip'), `#!/bin/sh
if [ "$1" = "-version" ]; then exit 0; fi
for arg in "$@"; do if [ "$arg" = ">" ]; then exit 2; fi; done
cat '${root}/source.png'
`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'source.png'), png);
  vi.stubEnv('PATH', `${root}${path.delimiter}${process.env.PATH}`);
  const manager = new MultimodalInputManager({ tempDir: path.join(root, 'images') });
  vi.spyOn(manager, 'initialize').mockImplementation(async () => ({ clipboardAvailable: true, screenshotAvailable: false, ocrAvailable: false, imageProcessingAvailable: false }));
  // loadFromClipboard consumes the cached capability snapshot populated by initialize.
  Object.assign(manager, { capabilities: { clipboardAvailable: true } });
  try {
    const image = await manager.loadFromClipboard();
    expect(fs.readFileSync(image.localPath)).toEqual(png);
    expect(image.mimeType).toBe('image/png');
    expect(fs.statSync(image.localPath).mode & 0o777).toBe(0o600);
  } finally { manager.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === 'win32').each([
  ['text only', Buffer.from('juste du texte')],
  ['truncated PNG signature', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
])('rejects %s returned with exit code zero, leaves no file and creates no image', async (_name, bytes) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipboard-invalid-'));
  fs.writeFileSync(path.join(root, 'xclip'), `#!/bin/sh
if [ "$1" = "-version" ]; then exit 0; fi
cat '${root}/source'
`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'source'), bytes);
  vi.stubEnv('PATH', `${root}${path.delimiter}${process.env.PATH}`);
  const manager = new MultimodalInputManager({ tempDir: path.join(root, 'images') });
  vi.spyOn(manager, 'initialize').mockResolvedValue({ clipboardAvailable: true, screenshotAvailable: false, ocrAvailable: false, imageProcessingAvailable: false });
  Object.assign(manager, { capabilities: { clipboardAvailable: true } });
  try {
    await expect(manager.loadFromClipboard()).rejects.toThrow(/image PNG.*presse-papier/);
    expect(manager.getAllImages()).toEqual([]);
    expect(fs.readdirSync(path.join(root, 'images'))).toEqual([]);
  } finally { manager.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
});
