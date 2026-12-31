/** Two writers of one session, two processes on one lock: nothing lost, one holder. */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEntry } from '../../src/agent/types.js';
import { withSessionLock } from '../../src/persistence/session-lock.js';
import { SessionStore } from '../../src/persistence/session-store.js';
import { makeTmpDir, removeTestDirAsync, repoScratchRoot } from '../helpers/tmp.js';

const title = vi.hoisted(() => vi.fn(async () => 'New conversation'));
vi.mock('../../src/utils/conversation-title.js', () => ({ generateSessionTitle: title }));

describe('session concurrency', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir('session-concurrency-', repoScratchRoot(process.cwd()));
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', path.join(dir, 'sessions'));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTestDirAsync(dir);
  });

  it('keeps the messages added while usage, task state and title are written', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('shared');
    const other = new SessionStore({ useSQLite: false });
    await store.resumeSession(id);
    await other.resumeSession(id);
    const work: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i++) {
      work.push(
        store.addMessageToCurrentSession({ type: 'user', content: `message-${i}`, timestamp: new Date() }),
        other.attachUsageToCurrentSession({ provider: 'x', inputTokens: i, outputTokens: 1, totalCost: 0, turns: i }),
        other.saveTaskState({ step: i }),
        store.resumeSession(id),
      );
    }
    await Promise.all(work);
    const session = await store.loadSession(id);
    const contents = session?.messages.map((message) => message.content) ?? [];
    expect(contents.filter((content) => content.startsWith('message-'))).toHaveLength(20);
    expect(contents.filter((content) => content === 'Task state checkpoint')).toHaveLength(20);
    expect(session?.inputTokens).toBe(19);
  });

  it('keeps every message posted through the HTTP store API, and metadata changes', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('api');
    await Promise.all(Array.from({ length: 15 }, (_, i) => Promise.all([
      store.addMessage(id, { role: 'user', content: `post-${i}`, timestamp: new Date().toISOString() }),
      store.updateSession(id, { name: `name-${i}` }),
    ])));
    const session = await store.loadSession(id);
    expect(session?.messages).toHaveLength(15);
    expect(session?.name).toMatch(/^name-/);
    await expect(store.addMessage('missing', { role: 'user', content: 'x', timestamp: '' })).rejects.toThrow(/not found/);
  });

  const entry = (content: string, second: number, type: ChatEntry['type'] = 'user'): ChatEntry =>
    ({ type, content, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)) });
  const contentsOf = async (store: SessionStore, id: string) => (await store.loadSession(id))?.messages.map((message) => message.content);

  it('keeps what others added when the whole conversation is saved', async () => {
    const store = new SessionStore({ useSQLite: false });
    const other = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('shared');
    await store.updateCurrentSession([entry('question', 1), entry('draft', 2, 'assistant')]);
    await other.addMessage(id, { role: 'user', content: 'from the phone', timestamp: entry('', 3).timestamp.toISOString() });
    await store.saveTaskState({ step: 1 });
    const history = [entry('question', 1), entry('answer', 2, 'assistant'), entry('next', 4)];
    await store.updateCurrentSession(history);
    await store.updateCurrentSession(history);
    // Corrected in place, nothing twice, additions in their place.
    expect((await contentsOf(store, id))?.filter((content) => content !== 'Task state checkpoint'))
      .toEqual(['question', 'answer', 'from the phone', 'next']);
    expect(await store.loadTaskState()).toEqual({ step: 1 });
    // What the conversation itself drops (/clear, compaction) is still dropped.
    await store.updateCurrentSession([entry('fresh start', 5)]);
    expect((await contentsOf(store, id))?.filter((content) => content !== 'Task state checkpoint'))
      .toEqual(['from the phone', 'fresh start']);
  });

  it('does not bring an old draft back after a failed write', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('failure');
    await store.updateCurrentSession([entry('draft', 1, 'assistant')]);
    const write = vi.spyOn(store as unknown as { writeSessionUnlocked: () => Promise<void> }, 'writeSessionUnlocked')
      .mockRejectedValueOnce(new Error('disk full'));
    await expect(store.updateCurrentSession([entry('final', 1, 'assistant')])).rejects.toThrow('disk full');
    write.mockRestore();
    await store.updateCurrentSession([entry('final', 1, 'assistant')]);
    expect(await contentsOf(store, id)).toEqual(['final']);
  });

  it('drops resumed messages that the conversation dropped, and keeps later additions', async () => {
    const writer = new SessionStore({ useSQLite: false });
    const { id } = await writer.createSession('resumed');
    await writer.updateCurrentSession([entry('old one', 1), entry('old two', 2)]);
    const store = new SessionStore({ useSQLite: false });
    await store.resumeSession(id);
    await writer.addMessage(id, { role: 'user', content: 'meanwhile', timestamp: entry('', 3).timestamp.toISOString() });
    await store.updateCurrentSession([entry('old two', 2)]);
    expect(await contentsOf(store, id)).toEqual(['old two', 'meanwhile']);
  });

  it('places an added message by its instant, whatever the date format', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('dates');
    const add = (content: string, timestamp: string) => store.addMessage(id, { role: 'user', content, timestamp });
    await add('no date', '');
    await add('not a date', 'yesterday');
    await add('without milliseconds', '2026-01-01T00:00:01Z');
    await add('other zone', '2026-01-01T02:00:03+02:00');
    const own = (content: string, ms: number): ChatEntry => ({ type: 'user', content, timestamp: new Date(Date.UTC(2026, 0, 1) + ms) });
    await store.updateCurrentSession([own('first', 500), own('second', 1_500), own('third', 3_500)]);
    expect(await contentsOf(store, id))
      .toEqual(['first', 'without milliseconds', 'second', 'other zone', 'third', 'no date', 'not a date']);
  });

  it.each(['createSession', 'resumeSession', 'detach'])('keeps the additions of the next session when %s happens during a save', async (how) => {
    const store = new SessionStore({ useSQLite: false });
    const other = new SessionStore({ useSQLite: false });
    const next = (await other.createSession('next')).id;
    await other.updateCurrentSession([entry('loaded', 1)]);
    const { id } = await store.createSession('previous');
    await other.addMessage(id, { role: 'user', content: 'before the switch', timestamp: entry('', 0).timestamp.toISOString() });
    const saving = store.updateCurrentSession([entry('old', 1)]);
    let current = next;
    if (how === 'createSession') current = (await store.createSession('fresh')).id;
    else {
      if (how === 'detach') store.detachCurrentSession();
      await store.resumeSession(next);
    }
    await saving;
    await other.addMessage(current, { role: 'user', content: 'from the phone', timestamp: entry('', 2).timestamp.toISOString() });
    await store.updateCurrentSession([entry('mine', 3)]);
    expect(await contentsOf(store, current)).toEqual(['from the phone', 'mine']);
    expect(await contentsOf(store, id)).toEqual(['before the switch', 'old']);
  });

  it.each<[string, (store: SessionStore) => Promise<unknown>[], string[]]>([
    ['added, then saved with it: once', (store) => [
      store.addMessageToCurrentSession(entry('two', 2)), store.updateCurrentSession([entry('one', 1), entry('two', 2)]),
    ], ['one', 'two']],
    ['added, then cleared: gone', (store) => [
      store.addMessageToCurrentSession(entry('two', 2)), store.updateCurrentSession([]),
    ], []],
    ['saved without it, then added: kept', (store) => [
      store.updateCurrentSession([entry('one', 1)]), store.addMessageToCurrentSession(entry('two', 2)),
    ], ['one', 'two']],
    ['saved, added, saved with it: once', (store) => [
      store.updateCurrentSession([entry('one', 1)]), store.addMessageToCurrentSession(entry('two', 2)),
      store.updateCurrentSession([entry('one', 1), entry('two', 2)]),
    ], ['one', 'two']],
  ])('applies concurrent calls in their order (%s)', async (_name, calls, expected) => {
    const first = new SessionStore({ useSQLite: false });
    const { id } = await first.createSession('order');
    await first.updateCurrentSession([entry('one', 1)]);
    await Promise.all(calls(first));
    expect(await contentsOf(first, id)).toEqual(expected);
    // Also as the very first writes of a store that only resumed the session.
    await first.updateCurrentSession([entry('one', 1)]);
    const store = new SessionStore({ useSQLite: false });
    await store.resumeSession(id);
    await Promise.all(calls(store));
    expect(await contentsOf(store, id)).toEqual(expected);
  });

  it('knows what it saved before the next holder of the lock starts', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('known');
    const known = () => [...((store as unknown as { conversation: { known?: Set<string> } }).conversation.known ?? [])].length;
    const saving = store.updateCurrentSession([entry('one', 1), entry('two', 2)]);
    const next = withSessionLock(path.join(dir, 'sessions', `${id}.json`), async () => known());
    expect(await next).toBe(2);
    await saving;
  });

  it('does not take a message for known when adding it failed', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('failed addition');
    const write = vi.spyOn(store as unknown as { writeSessionUnlocked: () => Promise<void> }, 'writeSessionUnlocked')
      .mockRejectedValueOnce(new Error('disk full'));
    await expect(store.addMessageToCurrentSession(entry('lost', 1))).rejects.toThrow('disk full');
    write.mockRestore();
    const same = entry('lost', 1);
    await store.addMessage(id, { role: 'user', content: same.content, timestamp: same.timestamp.toISOString() });
    await store.updateCurrentSession([entry('mine', 2)]);
    expect(await contentsOf(store, id)).toEqual(['lost', 'mine']);
  });

  it('does not hold the lock while a title is generated', async () => {
    let finish!: (title: string) => void;
    title.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('untitled');
    const adding = store.addMessageToCurrentSession(entry('first', 1));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await store.addMessage(id, { role: 'user', content: 'second', timestamp: entry('', 2).timestamp.toISOString() });
    expect(await contentsOf(store, id)).toEqual(['first', 'second']);
    finish('A generated title');
    await adding;
    expect((await store.loadSession(id))?.name).toBe('A generated title');
    expect(await contentsOf(store, id)).toEqual(['first', 'second']);
  });

  it('waits for a lock held briefly by another process, then gives up', async () => {
    const file = path.join(dir, 'waited.json');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const hold = () => fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: holder.pid, timestamp: Date.now(), hostname: 'x' }));
      hold();
      setTimeout(() => fs.unlinkSync(`${file}.lock`), 300);
      expect(await withSessionLock(file, async () => 'done')).toBe('done');
      hold();
      await expect(withSessionLock(file, async () => 'never')).rejects.toThrow(`locked by PID ${holder.pid}`);
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('keeps the messages of two processes writing the same session', async () => {
    const store = new SessionStore({ useSQLite: false });
    const { id } = await store.createSession('two processes');
    const module = pathToFileURL(path.resolve('src/persistence/session-store.ts')).href;
    const at = Date.now() + 5_000;
    const script = `const {SessionStore}=await import(${JSON.stringify(module)});const s=new SessionStore({useSQLite:false});`
      + `const n=process.argv[1];while(Date.now()<${at});`
      + `for(let i=0;i<15;i++)await s.addMessage(${JSON.stringify(id)},{role:'user',content:n+'-'+i,timestamp:new Date().toISOString()});console.log('done');`;
    const outputs = await Promise.all(['a', 'b', 'c'].map((name) => new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, name], { cwd: process.cwd() });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.on('close', () => resolve(output));
    })));
    for (const output of outputs) expect(output).toContain('done');
    expect(new Set(await contentsOf(store, id)).size).toBe(45);
  }, 60_000);

  it.each([['over a stale lock', true], ['on a free lock', false]])('has one holder per lock %s', async (_name, stale) => {
    const rounds = 150;
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    if (stale) {
      for (let i = 0; i < rounds; i++) {
        fs.writeFileSync(path.join(dir, `${i}.json.lock`), JSON.stringify({ pid: dead, timestamp: 1, hostname: 'x' }));
      }
    }
    const module = pathToFileURL(path.resolve('src/persistence/session-lock.ts')).href;
    const at = Date.now() + 4_000;
    // Every process aims at the same lock at the same instant and never releases it.
    const script = `const {SessionLock}=await import(${JSON.stringify(module)});const held=[];`
      + `for(let i=0;i<${rounds};i++){while(Date.now()<${at}+i*10);`
      + `if(new SessionLock(${JSON.stringify(dir + path.sep)}+i+'.json').acquire())held.push(i);}`
      + `process.removeAllListeners('exit');console.log('held '+JSON.stringify(held));`
      + `await new Promise(done=>process.stdin.once('data',done).once('end',done));process.exit(0);`;
    const holders = await Promise.all(Array.from({ length: 6 }, () => new Promise<{ held: number[]; end: () => void }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: process.cwd() });
      let output = '';
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.stdout.on('data', (chunk) => {
        output += chunk;
        const match = /held (\[.*\])\n/.exec(output);
        if (match) resolve({ held: JSON.parse(match[1]!) as number[], end: () => child.stdin.end('x') });
      });
      child.on('close', () => reject(new Error(output)));
    })));
    const counts = new Map<number, number>();
    for (const { held, end } of holders) {
      for (const round of held) counts.set(round, (counts.get(round) ?? 0) + 1);
      end();
    }
    expect([...counts].filter(([, count]) => count > 1)).toEqual([]);
    // Contention may leave a stale lock to a later attempt, but not every time.
    expect(counts.size).toBeGreaterThan(rounds / 2);
    expect(fs.readdirSync(dir).filter((name) => !/^\d+\.json\.lock$/.test(name))).toEqual([]);
  }, 60_000);
});
