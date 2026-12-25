import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writePrivateOutput, createPrivateOutputStream } from '../../src/security/private-output.js';
import { executeSendMessage } from '../../src/channels/send-message.js';
import { ChannelManager, MockChannel } from '../../src/channels/core.js';

let root: string;
let oldUmask: number;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-output-'));
  oldUmask = process.umask(0o022);
  vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); process.umask(oldUmask);
  fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('private output storage (Linux)', () => {
  it('creates real 0700 directories, 0600 files and exclusive 0600 staging under umask 022', () => {
    const file = path.join(root, 'registry', 'inbox', 'entry.json');
    const open = vi.spyOn(fs, 'openSync');
    const rename = vi.spyOn(fs, 'renameSync');
    rename.mockImplementation((src, dst) => {
      expect(fs.statSync(src).mode & 0o777).toBe(0o600);
      expect(open.mock.calls.some(call => typeof call[1] === 'number' && (call[1] & fs.constants.O_EXCL) !== 0)).toBe(true);
      rename.mockRestore(); fs.renameSync(src, dst);
    });
    writePrivateOutput(file, 'safe');
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    writePrivateOutput(file, '\nnext', true);
    expect(fs.readFileSync(file, 'utf8')).toBe('safe\nnext');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['entry.json']);
  });
  it('refuses an open directory or parent, without repairing permissions', () => {
    const dir = path.join(root, 'open'); fs.mkdirSync(dir, { mode: 0o755 });
    expect(() => writePrivateOutput(path.join(dir, 'entry'), 'safe')).toThrow('private storage');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
    fs.chmodSync(dir, 0o777);
    expect(() => writePrivateOutput(path.join(dir, 'child', 'entry'), 'safe')).toThrow('private storage');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('refuses existing files too open and hard links, and preserves their exact bytes', () => {
    const original = path.join(root, 'original'); fs.writeFileSync(original, 'ordinary bytes', { mode: 0o644 });
    expect(() => writePrivateOutput(original, 'replacement')).toThrow();
    expect(fs.statSync(original).mode & 0o777).toBe(0o644);
    fs.chmodSync(original, 0o600); const linked = path.join(root, 'linked'); fs.linkSync(original, linked);
    expect(() => writePrivateOutput(linked, 'replacement', true)).toThrow();
    expect(fs.readFileSync(original, 'utf8')).toBe('ordinary bytes');
    expect(fs.readFileSync(linked, 'utf8')).toBe('ordinary bytes');
  });
  it('rejects hostile final and ancestor symlinks without touching targets', () => {
    const target = path.join(root, 'target'); fs.mkdirSync(target, { mode: 0o700 });
    const original = path.join(target, 'entry'); fs.writeFileSync(original, 'unchanged', { mode: 0o600 });
    const link = path.join(root, 'link'); fs.symlinkSync(original, link);
    expect(() => writePrivateOutput(link, 'replacement', true)).toThrow();
    fs.unlinkSync(link); fs.symlinkSync(target, link);
    expect(() => writePrivateOutput(path.join(link, 'entry'), 'replacement')).toThrow();
    expect(() => writePrivateOutput(path.join(link, 'new', 'entry'), 'replacement')).toThrow();
    expect(fs.readFileSync(original, 'utf8')).toBe('unchanged');
    expect(fs.readdirSync(target)).toEqual(['entry']);
  });
  it('refuses a directory replaced by a symlink immediately before opening it', () => {
    const dir = path.join(root, 'dir'); fs.mkdirSync(dir, { mode: 0o700 });
    const target = path.join(root, 'target'); fs.mkdirSync(target, { mode: 0o700 });
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]).startsWith('/proc/self/fd/') && String(args[0]).endsWith('/dir')) {
        fs.renameSync(dir, `${dir}-old`); fs.symlinkSync(target, dir);
      }
      return open(...args);
    });
    expect(() => writePrivateOutput(path.join(dir, 'entry'), 'replacement')).toThrow();
    expect(fs.readdirSync(target)).toEqual([]);
  });
  it('keeps original after a disk error or interrupted commit, removing only our temporary', () => {
    const file = path.join(root, 'entry'); fs.writeFileSync(file, 'original', { mode: 0o600 });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk unavailable'); });
    expect(() => writePrivateOutput(file, 'replacement')).toThrow('private storage');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(root)).toEqual(['entry']);
    rename.mockRestore();
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('ENOSPC'); });
    expect(() => writePrivateOutput(file, 'replacement')).toThrow('private storage');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(root)).toEqual(['entry']);
  });
  it('preserves a hostile preexisting temporary when exclusive creation fails', () => {
    const file = path.join(root, 'entry'); fs.writeFileSync(file, 'original', { mode: 0o600 });
    const open = fs.openSync;
    let injected = false;
    vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (!injected && String(args[0]).includes('.tmp-')) {
        injected = true;
        fs.writeFileSync(args[0], 'hostile original', { mode: 0o600 });
      }
      return open(...args);
    });
    expect(() => writePrivateOutput(file, 'replacement')).toThrow('private storage');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(injected).toBe(true);
    const hostile = fs.readdirSync(root).find(name => name.includes('.tmp-'))!;
    expect(fs.readFileSync(path.join(root, hostile), 'utf8')).toBe('hostile original');
  });
  it('refuses insecure outbox before a live send', async () => {
    const dir = path.join(root, 'open'); fs.mkdirSync(dir, { mode: 0o755 });
    const manager = new ChannelManager(); const channel = new MockChannel();
    const send = vi.spyOn(channel, 'send'); manager.registerChannel(channel);
    await expect(executeSendMessage({ channel: 'cli', channelId: 'qa', content: 'ordinary', approvedBy: 'operator', dryRun: false },
      { outboxPath: path.join(dir, 'outbox'), channelManager: manager })).rejects.toThrow('private storage');
    expect(send).not.toHaveBeenCalled(); expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('censors known values and key patterns in an actionable diagnostic path', () => {
    const password = 'qa-path-password-opaque-73!';
    const fixture = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    vi.stubEnv('QA_PASSWORD', password);
    const dir = path.join(root, password); fs.mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, fixture); fs.writeFileSync(file, 'ordinary', { mode: 0o644 });
    try {
      writePrivateOutput(file, 'replacement');
      expect.unreachable('insecure file must be refused');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain(password); expect(message).not.toContain(fixture);
      expect(message).toContain('[REDACTED:runtime]');
      expect(message).toContain('[REDACTED:openai_key]');
      expect(message).toContain('chmod 600');
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('ordinary');
  });
  it('creates a private journal stream and closes its own descriptor', async () => {
    const file = path.join(root, 'journal', 'events');
    const stream = createPrivateOutputStream(file);
    await new Promise<void>((resolve, reject) => { stream.on('error', reject); stream.on('close', resolve); stream.end('safe\n'); });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('safe\n');
  });
});
