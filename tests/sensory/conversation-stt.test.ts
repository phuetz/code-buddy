import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
const harness = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ spawn: harness.spawn }));
import { ConversationStt, CONVERSATION_WHISPER_SCRIPT } from '../../src/sensory/conversation-stt.js';
let worker: ConversationStt;
let child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.useFakeTimers();
  child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  harness.spawn.mockReset(); harness.spawn.mockReturnValue(child); worker = new ConversationStt();
});
afterEach(() => { worker.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
describe('verified resident STT', () => {
  it('does not accept a plain ready before the decoder self-test', async () => {
    const prepared = worker.prepare(50); const rejected = expect(prepared).rejects.toThrow('deadline');
    await flush(); child.stdout.write('{"ready":true}\n'); await vi.advanceTimersByTimeAsync(50);
    await rejected; expect(child.kill).toHaveBeenCalledOnce();
  });
  it('consumes the lazy Whisper generator before emitting verified readiness', () => {
    expect(CONVERSATION_WHISPER_SCRIPT.indexOf('list(model.transcribe')).toBeLessThan(CONVERSATION_WHISPER_SCRIPT.indexOf("'verified': True"));
    expect(CONVERSATION_WHISPER_SCRIPT).toContain('cpu_threads=4');
  });
  it('keeps the worker hot, filtering segments individually', async () => {
    const prepared = worker.prepare(1000); await flush();
    child.stdout.write('{"ready":true,"verified":true}\n'); await prepared;
    const first = worker.transcribe('first.wav'); await flush();
    const req = JSON.parse(child.stdin.read().toString()) as { id: string };
    child.stdout.write(JSON.stringify({ id: req.id, segments: ['Oui.', 'Sous-titrage Amara.org', 'On continue.'] }) + '\n');
    expect(await first).toBe('Oui. On continue.');
    const second = worker.transcribe('second.wav'); await flush();
    const req2 = JSON.parse(child.stdin.read().toString()) as { id: string };
    child.stdout.write(JSON.stringify({ id: req2.id, segments: ['Bonjour.'] }) + '\n');
    expect(await second).toBe('Bonjour.'); expect(harness.spawn).toHaveBeenCalledTimes(1);
  });
  it('kills a hot but stalled decoder at the per-turn deadline', async () => {
    vi.stubEnv('CODEBUDDY_CONVERSATION_STT_TIMEOUT_MS', '50');
    const prepared = worker.prepare(); await flush(); child.stdout.write('{"ready":true,"verified":true}\n'); await prepared;
    const rejected = expect(worker.transcribe('stalled.wav')).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(50); await rejected; expect(child.kill).toHaveBeenCalledOnce();
  });
  it('cancels preload manually and refuses late ready notifications', async () => {
    const abort = new AbortController();
    const prepared = worker.prepare(1000, abort.signal); const rejected = expect(prepared).rejects.toThrow('interrupted');
    await flush(); abort.abort(); child.stdout.write('{"ready":true,"verified":true}\n');
    await rejected; expect(child.kill).toHaveBeenCalledOnce();
  });
});
