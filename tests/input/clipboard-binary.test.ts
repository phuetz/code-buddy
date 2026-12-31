import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MultimodalInputManager } from '../../src/input/multimodal-input.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

// Intercept the process boundary on every host. No command falls through to PATH.
const fixture = vi.hoisted(() => ({ platform: 'linux', spawn: vi.fn() }));
vi.mock('os', async importOriginal => ({
  ...await importOriginal<typeof import('os')>(), platform: () => fixture.platform,
}));
vi.mock('child_process', () => ({ spawn: fixture.spawn }));

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9N0AAAAASUVORK5CYII=', 'base64');

describe.each(['linux', 'darwin', 'win32'])('binary clipboard on %s', platform => {
  let root: string;
  let manager: MultimodalInputManager;
  beforeEach(() => {
    root = makeTmpDir('clipboard-');
    fixture.platform = platform;
    fixture.spawn.mockReset();
    manager = new MultimodalInputManager({ tempDir: root });
    Object.assign(manager, { capabilities: { clipboardAvailable: true } });
  });
  afterEach(() => { manager.dispose(); removeTestDir(root); });

  function provide(bytes: Buffer) {
    fixture.spawn.mockImplementation((command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      let output: Buffer | undefined;
      if (command === 'xclip') {
        if (args[0] !== '-version') {
          expect(args).toEqual(['-selection', 'clipboard', '-t', 'image/png', '-o']);
          output = bytes;
        }
      } else if (command === 'osascript' || command === 'powershell') {
        const script = args.at(-1)!;
        const file = command === 'osascript'
          ? /open for access "([^"]+)"/.exec(script)?.[1]
          : /\$img\.Save\('((?:''|[^'])+)'/.exec(script)?.[1]?.replaceAll("''", "'");
        if (!file || path.dirname(file) !== root) throw new Error('Unexpected clipboard destination');
        fs.writeFileSync(file, bytes, { flag: 'wx' });
      } else {
        // Image dimensions fall back to the local PNG header.
        throw new Error('No external program available');
      }
      setImmediate(() => {
        child.stdout.end(output);
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    });
  }

  it('captures exact binary PNG bytes without shell redirection', async () => {
    provide(png);
    const image = await manager.loadFromClipboard();
    expect(fixture.spawn.mock.calls[0]?.[0]).toBe(
      platform === 'linux' ? 'xclip' : platform === 'darwin' ? 'osascript' : 'powershell');
    expect(fs.readFileSync(image.localPath)).toEqual(png);
    expect(image.mimeType).toBe('image/png');
    if (process.platform !== 'win32') expect(fs.statSync(image.localPath).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['text only', Buffer.from('juste du texte')],
    ['truncated PNG signature', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ] as const)('rejects %s returned with exit code zero and leaves no image', async (_name, bytes) => {
    provide(bytes);
    await expect(manager.loadFromClipboard()).rejects.toThrow(/image PNG.*presse-papier/);
    expect(manager.getAllImages()).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
