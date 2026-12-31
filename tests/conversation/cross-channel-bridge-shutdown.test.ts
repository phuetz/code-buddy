import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { logger } from '../../src/utils/logger.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CrossChannelConversationBridge,
  type CrossChannelBridgeConfig,
} from '../../src/conversation/cross-channel-bridge.js';

let root: string;
let historyPath: string;

function bridge(overrides: Partial<CrossChannelBridgeConfig> = {}, deliver = vi.fn(async () => true)) {
  return new CrossChannelConversationBridge({
    enabled: true,
    companionName: 'Lisa',
    conversationId: 'lisa-test',
    target: { channel: 'telegram', channelId: '42' },
    mirrorVoice: true,
    coworkEnabled: true,
    mirrorCowork: true,
    coworkHistoryTurns: 24,
    persist: true,
    historyPath,
    maxEvents: 200,
    ...overrides,
  }, { deliver });
}

const turn = (content: string) => ({ role: 'user' as const, content });
const from = (messageId: string) => ({ sessionId: 'session', messageId });
/** Another process is writing: its lock is younger than the takeover limit. */
const hold = () => writeFile(`${historyPath}.lock`, '');
const release = () => unlink(`${historyPath}.lock`);
const contents = async () => (await readFile(historyPath, 'utf8')).trim().split('\n')
  .map((line) => (JSON.parse(line) as { content: string }).content);
const kept = () => readdir(`${historyPath}.pending`).catch(() => [] as string[]);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bridge-shutdown-'));
  historyPath = join(root, 'conversations', 'lisa.jsonl');
  await mkdir(join(root, 'conversations'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('shared journal when the process leaves', () => {
  it('keeps a waiting turn on disk, and the next start writes it once', async () => {
    await hold();
    const leaving = bridge();
    const first = leaving.recordCoworkTurn(turn('un'), from('1'));
    const second = leaving.recordCoworkTurn(turn('deux'), from('2'));

    expect(leaving.prepareToClose()).toBe(0);
    expect(await kept()).toHaveLength(2);
    expect(existsSync(historyPath)).toBe(false);

    const deliver = vi.fn(async () => true);
    const next = bridge({}, deliver);
    await release();
    await next.flushJournal();
    // The old process was still alive: whichever writes first, nothing is doubled.
    await Promise.all([first, second]);
    await leaving.flush();

    expect(await contents()).toEqual(['un', 'deux']);
    expect(await kept()).toEqual([]);
    expect(next.history()).toEqual([turn('un'), turn('deux')]);
    expect(deliver).not.toHaveBeenCalled();

    await bridge().flushJournal();
    expect(await contents()).toEqual(['un', 'deux']);
  });

  it('does not write again a turn saved just before the process ended', async () => {
    const leaving = bridge();
    await hold();
    const pending = leaving.recordCoworkTurn(turn('un'), from('1'));
    leaving.prepareToClose();
    const [name] = await kept();
    const copy = await readFile(join(`${historyPath}.pending`, name!), 'utf8');
    await release();
    await pending;
    // The process ended between the append and the removal of the copy.
    await writeFile(join(`${historyPath}.pending`, name!), copy);

    await bridge().flushJournal();
    expect(await contents()).toEqual(['un']);
    expect(await kept()).toEqual([]);
  });

  it('also keeps a turn that arrives while leaving, and one whose write fails', async () => {
    const leaving = bridge();
    expect(leaving.prepareToClose()).toBe(0);
    await mkdir(historyPath);
    await expect(leaving.recordCoworkTurn(turn('tard'), from('1'))).resolves.toBe(false);
    expect(await kept()).toHaveLength(1);

    await rm(historyPath, { recursive: true });
    await bridge().flushJournal();
    expect(await contents()).toEqual(['tard']);
  });

  it('counts the turns that could not be kept', async () => {
    await hold();
    await writeFile(`${historyPath}.pending`, 'not a directory');
    const leaving = bridge();
    const pending = leaving.recordCoworkTurn(turn('un'), from('1'));
    expect(leaving.prepareToClose()).toBe(1);
    await release();
    await pending;
    expect(leaving.prepareToClose()).toBe(0);
    expect(await contents()).toEqual(['un']);
  });

  it('leaves an unreadable copy in place and still writes the others', async () => {
    await mkdir(`${historyPath}.pending`);
    await writeFile(join(`${historyPath}.pending`, '0-broken.json'), '{"id":');
    await hold();
    const leaving = bridge();
    const pending = leaving.recordCoworkTurn(turn('un'), from('1'));
    leaving.prepareToClose();
    await release();
    await pending;
    await bridge().flushJournal();
    expect(await contents()).toEqual(['un']);
    expect(await kept()).toEqual(['0-broken.json']);
  });

  it('waits for the journal without waiting for a slow mirror', async () => {
    let answer: (value: boolean) => void = () => undefined;
    const deliver = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const slow = bridge({}, deliver);
    const pending = slow.recordCoworkTurn(turn('un'), from('1'));
    await slow.flushJournal();
    expect(await contents()).toEqual(['un']);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    answer(true);
    await expect(pending).resolves.toBe(true);
  });
});

it.each(['before', 'middle', 'newline', 'after', 'unlink'])('recovers once in a new process after %s', fault => {
  const child = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('./journal-restart.mjs', import.meta.url)), historyPath, ...args,
  ], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
  const result = child(fault);
  expect.soft(child()).toEqual(['A', 'B']);
  expect(result).toEqual({ ok: fault === 'unlink', copies: 1 });
});

it('does not resume kept turns when persistence is disabled', async () => {
  await mkdir(historyPath);
  const leaving = bridge();
  leaving.prepareToClose();
  await leaving.recordCoworkTurn(turn('un'), from('1'));
  await rm(historyPath, { recursive: true });
  await bridge({ persist: false }).flushJournal();
  expect(await kept()).toHaveLength(1);
  expect(existsSync(historyPath)).toBe(false);
});

it('retries local failures immediately on the next write, unlike a failed mirror', async () => {
  const sender = bridge({}, vi.fn(async () => false));
  await mkdir(historyPath);
  await sender.recordCoworkTurn(turn('un'), from('1'));
  expect(await kept()).toHaveLength(1);
  await rm(historyPath, { recursive: true });
  await sender.recordCoworkTurn(turn('deux'), from('2'));
  expect(await contents()).toEqual(['un', 'deux']);
  expect(await kept()).toEqual([]);
});

it('counts local failures even before shutdown when the copy also failed', async () => {
  const sender = bridge();
  await mkdir(historyPath);
  await writeFile(historyPath + '.pending', 'blocked');
  await sender.recordCoworkTurn(turn('un'), from('1'));
  expect(sender.prepareToClose()).toBe(1);
  expect(sender.prepareToClose()).toBe(1);
});

it('clears copies and the journal together under the same lock', async () => {
  const sender = bridge();
  await sender.recordCoworkTurn(turn('un'), from('1'));
  const directory = historyPath + '.pending';
  await mkdir(directory);
  const old = await readFile(historyPath, 'utf8');
  await writeFile(join(directory, 'left.json'), old);
  await mkdir(join(directory, 'blocked.json'));
  await expect(sender.clearHistory()).rejects.toThrow(/permissions.*retry/i);
  expect(await contents()).toEqual(['un']);
  await rm(join(directory, 'blocked.json'), { recursive: true });
  await writeFile(join(directory, 'left.json'), old);
  await hold();
  const clearing = sender.clearHistory();
  await new Promise(resolve => setTimeout(resolve, 40));
  expect(await kept()).toContain('left.json');
  await release();
  await clearing;
  expect(sender.history()).toEqual([]);
  expect(await kept()).toEqual([]);
  const next = bridge();
  await next.flushJournal();
  expect(next.history()).toEqual([]);
  expect(existsSync(historyPath)).toBe(false);
});

it('does not reimport a forgotten copy older than the compacted window', async () => {
  const sender = bridge({ maxHistoryBytes: 32768 });
  await sender.recordCoworkTurn(turn('ancien'), from('0'));
  const old = await readFile(historyPath, 'utf8');
  await new Promise(resolve => setTimeout(resolve, 5));
  for (let i = 1; i <= 10; i++) await sender.recordCoworkTurn(turn('x'.repeat(4096)), from(String(i)));
  expect(await contents()).not.toContain('ancien');
  await mkdir(historyPath + '.pending');
  await writeFile(join(historyPath + '.pending', 'old.json'), old);
  await bridge().flushJournal();
  expect(await contents()).not.toContain('ancien');
  expect(await kept()).toEqual([]);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'reports read-only copies, then clears them on retry without resurrection', async () => {
    const sender = bridge();
    await sender.recordCoworkTurn(turn('un'), from('1'));
    const directory = historyPath + '.pending';
    await mkdir(directory);
    await writeFile(join(directory, 'pending.json'), await readFile(historyPath));
    await chmod(directory, 0o500);
    try {
      await expect(sender.clearHistory()).rejects.toThrow(/permissions.*retry/i);
    } finally {
      await chmod(directory, 0o700);
    }
    await sender.clearHistory();
    const next = bridge();
    await next.flushJournal();
    expect(next.history()).toEqual([]);
  },
);

it('does not rewrite a copy erased while recovery waited for the lock', async () => {
  const sender = bridge();
  await sender.recordCoworkTurn(turn('un'), from('1'));
  const directory = historyPath + '.pending';
  await mkdir(directory);
  await writeFile(join(directory, 'pending.json'), await readFile(historyPath));
  await hold();
  const next = bridge();
  await unlink(join(directory, 'pending.json'));
  await unlink(historyPath);
  await release();
  await next.flushJournal();
  expect(existsSync(historyPath)).toBe(false);
});

it('forgets failed in-memory turns on clear, including during shutdown', async () => {
  const sender = bridge();
  await mkdir(historyPath);
  await sender.recordCoworkTurn(turn('forgotten'), from('1'));
  expect(await kept()).toHaveLength(1);
  await rm(historyPath, { recursive: true });
  await sender.clearHistory();
  expect(sender.history()).toEqual([]);
  expect(sender.prepareToClose()).toBe(0);
  expect(await kept()).toEqual([]);
});

it('retires the failed copy immediately when the transport itself retries', async () => {
  const sender = bridge();
  const input = { ...turn('retry'), channel: 'telegram' as const, channelId: '42', externalId: 'X' };
  await mkdir(historyPath);
  expect(await sender.claimChannelTurnDurably(input)).toBe('failed');
  expect(await kept()).toHaveLength(1);
  await rm(historyPath, { recursive: true });
  expect(await sender.claimChannelTurnDurably(input)).toBe('committed');
  expect(await kept()).toEqual([]);
  expect(await contents()).toEqual(['retry']);
});

it('only clears atomic temporaries belonging to this journal or its copies', async () => {
  const sender = bridge();
  await mkdir(historyPath);
  await sender.recordCoworkTurn(turn('old'), from('1'));
  await rm(historyPath, { recursive: true });
  const dir = historyPath + '.pending';
  const suffix = '.tmp.123.123456abcdef';
  const copy = join(dir, (await kept())[0]!);
  const own = [historyPath + suffix, copy + suffix];
  const other = [historyPath + suffix + '.bak', historyPath + '.other' + suffix,
    join(dir, 'manual.json' + suffix), copy + '.tmp.123.notes'];
  for (const file of [...own, ...other]) await writeFile(file, 'old');
  await sender.clearHistory();
  for (const file of own) expect(existsSync(file)).toBe(false);
  for (const file of other) expect(await readFile(file, 'utf8')).toBe('old');
});

it('does not expire a slow live writer or release a successor', async () => {
  const { tryJournalLock } = await import('../../src/utils/file-lock.js');
  const { utimes, rename } = await import('node:fs/promises');
  const lock = historyPath + '.lock';
  const owner = tryJournalLock(historyPath, 30000)!;
  await utimes(lock, 1, 1);
  expect(tryJournalLock(historyPath, 30000)).toBeUndefined();
  expect(owner.owned()).toBe(true);
  await rename(lock, lock + '.old');
  const successor = tryJournalLock(historyPath, 30000)!;
  expect(owner.owned()).toBe(false);
  expect(() => owner.release()).toThrow();
  expect(successor.owned()).toBe(true);
  successor.release();
  await hold();
  await utimes(lock, 1, 1);
  tryJournalLock(historyPath, 30000)!.release();
  expect(existsSync(lock)).toBe(false);
});

it.each(['compact', 'clear', 'retry'])('stops before %s if ownership changes and preserves the copy', fault => {
  const result = JSON.parse(execFileSync(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('./journal-restart.mjs', import.meta.url)), historyPath, fault,
  ], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
  expect(result).toEqual({ ok: false, copies: 1, successor: true, intact: true });
});

it('claims a complete line left by a failed append exactly once, even with a leftover copy', async () => {
  const sender = bridge();
  const input = { ...turn('retry'), channel: 'telegram' as const, channelId: '42', externalId: 'X' };
  await mkdir(historyPath);
  expect(await sender.claimChannelTurnDurably(input)).toBe('failed');
  const copy = join(historyPath + '.pending', (await kept())[0]!);
  const saved = await readFile(copy, 'utf8');
  const event = JSON.parse(saved);
  delete event.awaitingRetry;
  await rm(historyPath, { recursive: true });
  await writeFile(historyPath, JSON.stringify(event));
  const first = bridge();
  const second = bridge();
  await Promise.all([first.flushJournal(), second.flushJournal()]);
  const results = await Promise.all([first.claimChannelTurnDurably(input), second.claimChannelTurnDurably(input)]);
  expect(results.sort()).toEqual(['committed', 'duplicate']);
  await writeFile(copy, saved);
  const fresh = bridge();
  await fresh.flushJournal();
  expect(await fresh.claimChannelTurnDurably(input)).toBe('duplicate');
  expect(await contents()).toEqual(['retry']);
});

it('can discover the target from an abandoned journal before the first new write', async () => {
  await bridge().recordCoworkTurn(turn('saved'), from('1'));
  const child = fileURLToPath(new URL('../../src/utils/file-lock.ts', import.meta.url));
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url';
    const { tryJournalLock } = await import(pathToFileURL(process.argv[1]));
    if (!tryJournalLock(process.argv[2], 30000)) process.exit(1);
  `, child, historyPath]);
  const reader = bridge({ target: undefined });
  expect(reader.isActive()).toBe(true);
  expect(reader.history()).toEqual([turn('saved')]);
  await reader.recordCoworkTurn(turn('new'), from('2'));
  expect(await contents()).toEqual(['saved', 'new']);
});

// Linux start ticks are simulated in a child, including EPERM and inaccessible procfs.
describe.skipIf(process.platform !== 'linux')('journal owner at startup', () => {
  for (const [owner, state, platform = 'linux'] of [
    // The host PID is missing in Linux. Conversely, a Linux PID is missing on the host.
    ['host-missing', 'unknown'], ['host-unreadable', 'unknown'], ['host-no-proc', 'unknown'],
    ['other-dead', 'unknown', 'darwin'], ['other-dead', 'unknown', 'win32'],
    ['dead', 'unknown', 'darwin'], ['dead', 'unknown', 'win32'],
    ['host-missing', 'dead', 'darwin'], ['host-missing', 'dead', 'win32'],
    ['local-live', 'alive'], ['local-dead', 'dead'], ['other-live', 'unknown'],
    ['other-dead', 'unknown'], ['unreadable', 'unknown'],
    ['live', 'alive'], ['dead', 'dead'], ['same', 'alive'],
    ['reused', 'dead'], ['unknown', 'unknown'], ['foreign', 'unknown'],
  ] as const) {
    it.each(['empty', 'present'])(platform + ' reading ' + owner + ' with %s journal', initial => {
      const child = (script: string, ...args: string[]) => JSON.parse(execFileSync(process.execPath, [
        '--import', 'tsx', fileURLToPath(new URL(script, import.meta.url)), historyPath, ...args,
      ], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
      const result = child('./journal-owner.mjs', owner, initial, platform);
      const fresh = child('./journal-restart.mjs');
      const blocked = state !== 'dead';
      const present = initial === 'present';
      const advice = expect.stringContaining(historyPath + '.lock');
      expect.soft(result).toMatchObject({
        state, seen: !blocked && present ? ['A'] : [], kept: blocked, ok: !blocked,
        opening: blocked && present ? [advice] : [], warnings: blocked ? [advice] : [],
      });
      if (owner === 'unreadable' || owner === 'host-unreadable') {
        expect.soft(result.currentProcessStart).toMatch(/^ns-unknown-linux-\d+$/);
      }
      if (owner === 'host-no-proc') expect.soft(result.currentProcessStart).toMatch(/^ns-unknown-local-/);
      if (platform !== 'linux') expect.soft(result.currentProcessStart).toMatch(/^local-/);
      if (owner !== 'foreign') {
        expect.soft(result.lineage.runId).toBe(blocked ? 'old' : 'new');
        if (state === 'unknown') expect.soft(result.refusal).toMatch(/no run is active.*container/i);
        if (state === 'alive') expect.soft(result.refusal).toMatch(/already running/i);
        if (!blocked) expect.soft(result.lineage.ownerStart).toBe(result.currentProcessStart);
        if (!blocked && platform === 'linux') expect.soft(result.currentProcessStart).toMatch(/^ns-41-linux-\d+$/);
      }
      const wait = state === 'alive' || owner.startsWith('other-') || owner === 'unreadable' ||
        (blocked && (owner.startsWith('host-') || platform !== 'linux'));
      if (wait) {
        for (const message of result.opening) {
          expect.soft(message).toMatch(/wait for the writer.*if the wait continues.*crash.*host.*container/i);
          expect.soft(message).not.toMatch(/remove/i);
        }
      }
      for (const message of [...(wait ? [] : result.opening), ...result.warnings]) {
        expect.soft(message).toMatch(/remove .*only if no other Code Buddy.*container/i);
      }
      expect(fresh).toEqual(present ? ['A', 'B'] : ['B']);
    });
  }
});

it('warns without disclosing a never-written turn older than the compacted window', async () => {
  const sender = bridge();
  await sender.recordCoworkTurn(turn('retained'), from('1'));
  const line = JSON.parse(await readFile(historyPath, 'utf8'));
  await writeFile(historyPath, JSON.stringify({ ...line, compacted: true }) + '\n');
  await mkdir(historyPath + '.pending');
  await writeFile(join(historyPath + '.pending', 'old.json'), JSON.stringify({
    ...line, id: 'another', externalId: 'never', timestamp: new Date(0).toISOString(), content: 'private text',
  }));
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    await bridge().flushJournal();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/copy.*older.*window/i));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private text');
    expect(await contents()).toEqual(['retained']);
    expect(await kept()).toEqual([]);
  } finally { warn.mockRestore(); }
});

it('retires only exact abandoned staging directories of this journal', async () => {
  const { currentProcessStart, tryJournalLock } = await import('../../src/utils/file-lock.js');
  const prefix = historyPath + '.lock.new-';
  const dead = process.pid + '_' + currentProcessStart.replace(/\d+(?:\.\d+)?$/, '0') + '_' + randomUUID();
  const live = process.pid + '_' + currentProcessStart + '_' + randomUUID();
  const cases = [
    ['ABC123', dead, ''], ['ABC124', live, ''], ['ABC125', 'notes', ''],
    ['ABC126', dead, 'text'], ['ABC127', dead, ''], ['ABC128', '', ''],
    ['ABC129', dead.replace(/_.*_/, '_other_'), ''], ['ABC123.extra', dead, ''],
    ['ABC131', dead, ''], ['ABC132', process.pid + '_ns-42-linux-0_' + randomUUID(), ''],
    ['ABC130', dead.slice(0, -36) + 'a'.repeat(36), ''],
  ] as const;
  for (const [suffix, name, data] of cases) {
    await mkdir(prefix + suffix);
    if (name) await writeFile(join(prefix + suffix, name), data);
  }
  await link(join(prefix + 'ABC131', dead), join(root, 'other-link'));
  await writeFile(join(prefix + 'ABC127', 'notes'), '');
  tryJournalLock(historyPath, 30000)!.release();
  expect(existsSync(prefix + 'ABC123')).toBe(false);
  for (const [suffix, name, data] of cases.slice(1)) {
    expect(existsSync(prefix + suffix)).toBe(true);
    if (name) expect(await readFile(join(prefix + suffix, name), 'utf8')).toBe(data);
  }
});
