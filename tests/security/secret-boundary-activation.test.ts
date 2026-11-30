import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';
import { RunStore } from '../../src/observability/run-store.js';
import { executeSendMessage } from '../../src/channels/send-message.js';

let root: string;
let previousUmask: number;
let store: RunStore | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-activation-'));
  previousUmask = process.umask(0o002);
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
});
afterEach(async () => {
  vi.restoreAllMocks();
  store?.dispose(); await store?.whenStreamsClosed(); store = undefined;
  vi.unstubAllEnvs(); process.umask(previousUmask);
  fs.rmSync(root, { recursive: true, force: true });
});
function scheduler() {
  const cron = path.join(root, '.codebuddy', 'cron');
  return new CronScheduler({ persistPath: path.join(cron, 'jobs.json'), historyPath: path.join(cron, 'runs') });
}
const spec = { name: 'qa', type: 'every' as const, schedule: { every: 60000 }, task: { type: 'message' as const, message: 'qa' } };

describe.skipIf(process.platform !== 'linux')('activation of private output on product-created paths', () => {
  it('creates the cron registry and history in 0700 under umask 002', async () => {
    const cron = scheduler();
    await cron.loadFromDisk();
    const job = await cron.addJob(spec);
    cron.setTaskExecutor(async () => 'ordinary output');
    expect((await cron.runJobNow(job.id))?.status).toBe('success');
    await cron.start(); await cron.stop();
    for (const dir of ['.codebuddy', '.codebuddy/cron', '.codebuddy/cron/runs']) {
      expect(fs.statSync(path.join(root, dir)).mode & 0o777).toBe(0o700);
    }
    expect(fs.statSync(path.join(root, '.codebuddy/cron/jobs.json')).mode & 0o777).toBe(0o600);
  });
  it('refuses an inherited 0755 cron directory with a named remedy before executing', async () => {
    const dir = path.join(root, 'cron'); fs.mkdirSync(dir, { mode: 0o755 });
    const cron = new CronScheduler({ persistPath: path.join(dir, 'jobs.json'), historyPath: path.join(dir, 'runs') });
    const execute = vi.fn(async () => 'ordinary'); cron.setTaskExecutor(execute);
    await expect(cron.loadFromDisk()).rejects.toThrow(dir);
    await expect(cron.loadFromDisk()).rejects.toThrow('chmod 700');
    expect(execute).not.toHaveBeenCalled();
    expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('refuses a registry that became 0755 before a run, with no executor or history side effect', async () => {
    const cron = scheduler(); await cron.loadFromDisk(); const job = await cron.addJob(spec);
    const dir = path.join(root, '.codebuddy', 'cron');
    const before = fs.readFileSync(path.join(dir, 'jobs.json')); fs.chmodSync(dir, 0o755);
    const execute = vi.fn(async () => 'ordinary'); cron.setTaskExecutor(execute);
    await expect(cron.runJobNow(job.id)).rejects.toThrow('chmod 700');
    expect(execute).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, 'jobs.json'))).toEqual(before);
    expect(fs.existsSync(path.join(dir, 'runs'))).toBe(false);
  });
  it('reports a persistence refusal without emitting an unobserved error event', async () => {
    const dir = path.join(root, 'cron'); fs.mkdirSync(dir, { mode: 0o755 });
    const cron = new CronScheduler({ persistPath: path.join(dir, 'jobs.json') });
    const emit = vi.spyOn(cron, 'emit');
    await expect(cron.addJob(spec)).rejects.toThrow('chmod 700');
    expect(emit.mock.calls.some(call => call[0] === 'error')).toBe(false);
  });
  it('leaves an inherited 0775 runtime home untouched and names the remediation', () => {
    const dir = path.join(root, '.codebuddy'); fs.mkdirSync(dir, { mode: 0o775 });
    expect(() => new RunStore(path.join(dir, 'runs'))).toThrow(dir);
    expect(() => new RunStore(path.join(dir, 'runs'))).toThrow('chmod 700');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o775);
  });
  it('names an inherited 0644 outbox and chmod 600 without transport or modification', async () => {
    const file = path.join(root, 'outbox.jsonl'); fs.writeFileSync(file, 'original\n', { mode: 0o644 });
    const send = vi.fn();
    const attempt = () => executeSendMessage({ channel: 'cli', channelId: 'qa', content: 'ordinary', dryRun: false, approvedBy: 'operator' },
      { outboxPath: file, channelManager: { send } as never });
    await expect(attempt()).rejects.toThrow(file);
    await expect(attempt()).rejects.toThrow('chmod 600');
    expect(send).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('original\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
  });
  it.each([
    ['Map', () => new Map([['token', 'qa-fixture']])],
    ['Error', () => new Error('qa-fixture')],
    ['Buffer', () => Buffer.from('qa-fixture')],
    ['accessor', () => ({ get token() { throw new Error('qa-fixture'); } })],
  ] as const)('drops an unsupported %s observability event without breaking a tool turn', async (_kind, value) => {
    store = new RunStore(path.join(root, 'runs'));
    const id = store.startRun('ordinary');
    expect(() => store!.emit(id, { type: 'tool_result', data: { object: value() } })).not.toThrow();
    expect(() => store!.emit(id, { type: 'tool_result', data: { output: 'ordinary' } })).not.toThrow();
    store.endRun(id, 'completed'); await store.whenStreamsClosed();
    const raw = fs.readFileSync(path.join(root, 'runs', id, 'events.jsonl'), 'utf8');
    expect(raw).not.toContain('qa-fixture');
    expect(raw).toContain('ordinary');
  });
});
