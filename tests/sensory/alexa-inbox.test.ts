import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AlexaInboxReader, startAlexaInbox } from '../../src/sensory/alexa-inbox.js';
import { createLogger } from '../../src/utils/logger.js';

const inodeSpoof = vi.hoisted(() => ({
  enabled: false,
  inboxPath: '',
  statePath: '',
  inboxIno: 2n ** 53n,
  stateIno: 2n ** 53n + 1n,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const spoof = <T extends { dev: number | bigint; ino: number | bigint }>(stats: T, ino: bigint): T => {
    const bigint = typeof stats.ino === 'bigint';
    return {
      ...stats,
      dev: bigint ? 1n : 1,
      ino: bigint ? ino : Number(ino),
    } as T;
  };
  const mockedOpen = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (!inodeSpoof.enabled || String(args[0]) !== inodeSpoof.inboxPath) return handle;
    const realStat = handle.stat.bind(handle);
    handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
      return spoof(await realStat(...statArgs), inodeSpoof.inboxIno);
    }) as typeof handle.stat;
    return handle;
  }) as typeof actual.open;
  const mockedStat = (async (...args: Parameters<typeof actual.stat>) => {
    const stats = await actual.stat(...args);
    return inodeSpoof.enabled && String(args[0]) === inodeSpoof.statePath
      ? spoof(stats, inodeSpoof.stateIno)
      : stats;
  }) as typeof actual.stat;
  return { ...actual, open: mockedOpen, stat: mockedStat };
});

const line = (id: string, text = 'Une demande fictive') => JSON.stringify({
  recu: '2026-11-07T15:18:21+0100', source: 'alexa:lisa-maison', texte: text,
  locale: 'fr-FR', requete: id, lu: false,
}) + '\n';

describe('Alexa append-only inbox', () => {
  let root: string;
  let inboxPath: string;
  let statePath: string;
  const readers: AlexaInboxReader[] = [];
  let stops: Array<() => Promise<void>> = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'alexa-inbox-'));
    inboxPath = join(root, 'boite.jsonl');
    statePath = join(root, 'state.json');
    vi.stubEnv('HOME', root);
  });
  afterEach(async () => {
    inodeSpoof.enabled = false;
    inodeSpoof.inboxIno = 2n ** 53n;
    inodeSpoof.stateIno = 2n ** 53n + 1n;
    for (const stop of stops) await stop();
    stops = [];
    for (const reader of readers.splice(0)) await reader.stop();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  function reader(respond = vi.fn(async () => {}), extra = {}) {
    const r = new AlexaInboxReader({ inboxPath, statePath, respond, ...extra });
    readers.push(r);
    return r;
  }

  it('does no IO or response when opt-in is absent', async () => {
    const respond = vi.fn();
    stops.push(await startAlexaInbox(respond, { CODEBUDDY_ALEXA_INBOX_PATH: inboxPath }));
    expect(respond).not.toHaveBeenCalled();
    await expect(stat(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('marks pre-existing messages read, including an old partial line completed later', async () => {
    const oldPartial = line('old-partial');
    await writeFile(inboxPath, line('old') + oldPartial.slice(0, -8), { mode: 0o600 });
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    await appendFile(inboxPath, oldPartial.slice(-8) + line('fresh'));
    await r.poll();
    expect(respond.mock.calls.map(([m]) => m.requete)).toEqual(['fresh']);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    expect(state.read).toEqual(['old', 'old-partial', 'fresh']);
  });

  it('handles an inbox created after arming and never rewrites its bytes or permissions', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    const bytes = line('new');
    await writeFile(inboxPath, bytes, { mode: 0o600 });
    await r.poll();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(await readFile(inboxPath, 'utf8')).toBe(bytes);
    expect((await stat(inboxPath)).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    expect((await stat(statePath)).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
  });

  it('serializes polls and takes appends made during a response on the next pass', async () => {
    const respond = vi.fn(async () => { await appendFile(inboxPath, line('during')); });
    const r = reader(respond);
    await r.poll();
    await writeFile(inboxPath, line('first'));
    const first = r.poll();
    expect(r.poll()).toBe(first);
    await first;
    expect(respond.mock.calls.map(([m]) => m?.requete)).toEqual(['first']);
    respond.mockImplementation(async () => {});
    await r.poll();
    expect(respond.mock.calls.map(([m]) => m?.requete)).toEqual(['first', 'during']);
  });

  it('preserves split UTF-8 and newline boundaries, skipping malformed complete lines', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    const bytes = Buffer.from(line('unicode', 'été 🏡'));
    const split = bytes.indexOf(Buffer.from('🏡')) + 1;
    await writeFile(inboxPath, bytes.subarray(0, split));
    await r.poll();
    expect(respond).not.toHaveBeenCalled();
    await appendFile(inboxPath, bytes.subarray(split));
    await appendFile(inboxPath, '{broken json}\n' + line('after'));
    await r.poll();
    expect(respond.mock.calls.map(([m]) => m.texte)).toEqual(['été 🏡', 'Une demande fictive']);
  });

  it('resumes an incomplete line after restart without re-answering completed requests', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    const second = line('second');
    await writeFile(inboxPath, line('first') + second.slice(0, -3));
    await r.poll();
    await r.stop();
    const next = reader(respond);
    await next.poll();
    await appendFile(inboxPath, second.slice(-3) + line('first'));
    await next.poll();
    expect(respond.mock.calls.map(([m]) => m.requete)).toEqual(['first', 'second']);
  });

  it('keeps the rolling rate budget through restart and leaves excess messages pending', async () => {
    let now = 100_000;
    const respond = vi.fn();
    const options = { maxPerMinute: 2, now: () => now };
    const r = reader(respond, options);
    await r.poll();
    await writeFile(inboxPath, line('one') + line('two') + line('three'));
    await r.poll();
    expect(respond).toHaveBeenCalledTimes(2);
    await r.stop();
    const next = reader(respond, options);
    await next.poll();
    expect(respond).toHaveBeenCalledTimes(2);
    now += 60_000;
    await next.poll();
    expect(respond.mock.calls.map(([m]) => m.requete)).toEqual(['one', 'two', 'three']);
  });

  it('ignores blank, >500-character and incorrect-source messages without storing their text', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    await writeFile(inboxPath, line('blank', '  ') + line('long', 'x'.repeat(501)) +
      line('wrong').replace('alexa:lisa-maison', 'elsewhere') + line('ok', '🏡'.repeat(500)));
    await r.poll();
    expect(respond.mock.calls.map(([m]) => m.requete)).toEqual(['ok']);
    expect(await readFile(statePath, 'utf8')).not.toContain('🏡');
  });

  it('bounds oversized lines and still processes the following message', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    await writeFile(inboxPath, 'x'.repeat(300_000));
    await r.poll();
    await appendFile(inboxPath, '\n' + line('after-huge'));
    await r.poll();
    expect(respond.mock.calls.map(([m]) => m.requete)).toEqual(['after-huge']);
  });

  it('retains request deduplication when the inbox is replaced', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    await writeFile(inboxPath, line('first'));
    await r.poll();
    await rm(inboxPath);
    await writeFile(inboxPath, line('first') + line('new'));
    await r.poll();
    expect(respond.mock.calls.map(([m]) => m.requete)).toEqual(['first', 'new']);
  });

  it('fails closed with corrupt state and with inbox/state aliases', async () => {
    await writeFile(inboxPath, line('old'));
    await writeFile(statePath, '{');
    const respond = vi.fn();
    await expect(reader(respond).poll()).rejects.toThrow('state unreadable');
    await rm(statePath);
    await link(inboxPath, statePath);
    await expect(reader(respond).poll()).rejects.toThrow('same file');
    expect(() => new AlexaInboxReader({ inboxPath, statePath: inboxPath, respond })).toThrow('must differ');
    expect(await readFile(inboxPath, 'utf8')).toBe(line('old'));
    expect(respond).not.toHaveBeenCalled();
  });

  it('distinguishes 64-bit NTFS file identities that collide as numbers', async () => {
    await writeFile(inboxPath, '');
    await writeFile(statePath, JSON.stringify({
      version: 1, offset: 0, bootstrapUntil: 0, file: '', read: [], responses: [],
    }));
    inodeSpoof.enabled = true;
    inodeSpoof.inboxPath = inboxPath;
    inodeSpoof.statePath = statePath;
    await expect(reader().poll()).resolves.toBeUndefined();
  });

  it('upgrades a safe legacy file identity without replaying consumed messages', async () => {
    const first = line('first');
    const second = line('second');
    inodeSpoof.inboxIno = 12_345n;
    inodeSpoof.stateIno = 12_347n;
    await writeFile(inboxPath, first + second);
    await writeFile(statePath, JSON.stringify({
      version: 1,
      offset: Buffer.byteLength(first),
      bootstrapUntil: Buffer.byteLength(first),
      file: `1:${Number(inodeSpoof.inboxIno)}`,
      read: ['first'],
      responses: [],
    }));
    inodeSpoof.enabled = true;
    inodeSpoof.inboxPath = inboxPath;
    inodeSpoof.statePath = statePath;
    const respond = vi.fn();
    await reader(respond).poll();
    expect(respond.mock.calls.map(([message]) => message.requete)).toEqual(['second']);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    expect(state.file).toBe(`v2:1:${inodeSpoof.inboxIno}`);
    expect(state.bootstrapUntil).toBe(Buffer.byteLength(first));
  });

  it('fails closed on an ambiguous legacy identity with progress and changes no bytes or modes', async () => {
    const first = line('first');
    inodeSpoof.inboxIno = 2n ** 53n + 1n;
    inodeSpoof.stateIno = 2n ** 53n + 3n;
    await writeFile(inboxPath, first + line('new'), { mode: 0o600 });
    await writeFile(statePath, JSON.stringify({
      version: 1,
      offset: Buffer.byteLength(first),
      bootstrapUntil: Buffer.byteLength(first),
      file: `1:${Number(inodeSpoof.inboxIno)}`,
      read: ['first'],
      responses: [100],
    }), { mode: 0o600 });
    const inboxBefore = await readFile(inboxPath);
    const stateBefore = await readFile(statePath);
    const inboxMode = (await stat(inboxPath)).mode;
    const stateMode = (await stat(statePath)).mode;
    inodeSpoof.enabled = true;
    inodeSpoof.inboxPath = inboxPath;
    inodeSpoof.statePath = statePath;
    const respond = vi.fn();
    await expect(reader(respond).poll()).rejects.toThrow('ambiguous legacy');
    expect(respond).not.toHaveBeenCalled();
    expect(await readFile(inboxPath)).toEqual(inboxBefore);
    expect(await readFile(statePath)).toEqual(stateBefore);
    expect((await stat(inboxPath)).mode).toBe(inboxMode);
    expect((await stat(statePath)).mode).toBe(stateMode);
  });

  it('upgrades an ambiguous legacy identity when no progress exists', async () => {
    inodeSpoof.inboxIno = 2n ** 53n + 1n;
    inodeSpoof.stateIno = 2n ** 53n + 3n;
    await writeFile(inboxPath, '');
    await writeFile(statePath, JSON.stringify({
      version: 1,
      offset: 0,
      bootstrapUntil: 0,
      file: `1:${Number(inodeSpoof.inboxIno)}`,
      read: [],
      responses: [],
    }));
    inodeSpoof.enabled = true;
    inodeSpoof.inboxPath = inboxPath;
    inodeSpoof.statePath = statePath;
    const respond = vi.fn();
    await reader(respond).poll();
    expect(respond).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(statePath, 'utf8')).file).toBe(`v2:1:${inodeSpoof.inboxIno}`);
  });

  it('detects rotation between exact identities whose legacy numbers collide', async () => {
    const firstIno = 2n ** 53n;
    const nextIno = firstIno + 1n;
    const oldLine = line('old');
    await writeFile(inboxPath, oldLine);
    await writeFile(statePath, JSON.stringify({
      version: 1,
      offset: Buffer.byteLength(oldLine),
      bootstrapUntil: 0,
      file: `v2:1:${firstIno}`,
      read: ['old'],
      responses: [],
    }));
    inodeSpoof.enabled = true;
    inodeSpoof.inboxPath = inboxPath;
    inodeSpoof.statePath = statePath;
    inodeSpoof.inboxIno = nextIno;
    inodeSpoof.stateIno = nextIno + 2n;
    await writeFile(inboxPath, line('new'));
    const respond = vi.fn();
    await reader(respond).poll();
    expect(Number(firstIno)).toBe(Number(nextIno));
    expect(respond.mock.calls.map(([message]) => message.requete)).toEqual(['new']);
    expect(JSON.parse(await readFile(statePath, 'utf8')).file).toBe(`v2:1:${nextIno}`);
  });

  it('does not send when the durable claim cannot be written, then recovers cleanly', async () => {
    const respond = vi.fn();
    const r = reader(respond);
    await r.poll();
    await writeFile(inboxPath, line('pending'));
    await rm(statePath);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(statePath);
    await expect(r.poll()).rejects.toBeDefined();
    expect(respond).not.toHaveBeenCalled();
    await rm(statePath, { recursive: true });
    await r.poll();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('claims before calling the brain, redacts nested diagnostics, and never retries a failed send', async () => {
    const text = 'DICTEE-CONFIDENTIELLE';
    const log = createLogger({ level: 'debug', silent: true, source: text });
    const respond = vi.fn(async () => {
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      expect(state.read).toContain('request');
      await Promise.resolve();
      log.error(text, new Error(text));
      throw new Error(text);
    });
    const r = reader(respond);
    await r.poll();
    await writeFile(inboxPath, line('request', text));
    await r.poll();
    await r.stop();
    await reader(respond).poll();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(log.getHistory()[0]).toMatchObject({
      message: '[private-turn] diagnostic', context: { chars: text.length }, source: 'private-turn',
    });
    expect(JSON.stringify(log.getHistory())).not.toContain(text);
    log.info('ordinary concurrent diagnostic');
    expect(log.getHistory().at(-1)?.message).toBe('ordinary concurrent diagnostic');
  });

  it('polls on its timer and drains an in-flight response before stopping', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const respond = vi.fn(() => pending);
    const stop = await startAlexaInbox(respond, {
      CODEBUDDY_ALEXA_INBOX: 'true', CODEBUDDY_ALEXA_INBOX_PATH: inboxPath,
      CODEBUDDY_ALEXA_INBOX_STATE: statePath, CODEBUDDY_ALEXA_INBOX_POLL_MS: '250',
    });
    stops.push(stop);
    await writeFile(inboxPath, line('timer'));
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    let stopped = false;
    const drain = stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await drain;
    await appendFile(inboxPath, line('after-stop'));
    await new Promise(resolve => setTimeout(resolve, 280));
    expect(respond).toHaveBeenCalledTimes(1);
  });
});
