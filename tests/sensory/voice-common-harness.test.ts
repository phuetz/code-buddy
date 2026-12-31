import { pythonExecutable } from '../setup/platform-fixtures.js';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCommonBench, type BenchDriver } from '../../scripts/voice-bench/common-harness.js';
import { PrivatePipewirePlayer } from '../../scripts/voice-bench/private-pipewire.js';
import { makeVoiceReply } from '../../src/sensory/voice-loop.js';
import { _resetVoiceActivityForTests } from '../../src/sensory/voice-activity.js';
import { RealtimeController } from '../../src/sensory/realtime-controller.js';
import { FakeRealtimeBackend } from '../../src/sensory/realtime-fake-backend.js';

function available(): boolean {
  try {
    if (process.platform !== 'linux') return false;
    for (const cmd of ['pipewire', 'pw-record', 'pw-play', 'pw-link', 'pw-dump']) execFileSync(cmd, ['--version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}
function tone(): Buffer {
  const frames = 8000, audio = Buffer.alloc(44 + frames * 2);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVE', 8);
  audio.write('fmt ', 12); audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22); audio.writeUInt32LE(16000, 24); audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) audio.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / 16000) * 1000), 44 + i * 2);
  return audio;
}

describe('banc commun sans texte privé', () => {
  it('counts missing replies and each interruption, without recording driver errors', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'common-'));
    const output = join(root, 'run');
    const driver: BenchDriver = { variant: 'lisa', async run(id, turn) {
      turn.humanEnded();
      if (id === 'failed') throw new Error('private error text');
      turn.observed('software_loopback', true);
      if (id === 'interrupt') { turn.resumed(); turn.resumed(); turn.stopped('software_loopback'); }
    } };
    try {
      await runCommonBench({ output, cases: ['ok', 'interrupt', 'failed'], drivers: [driver], passes: 1 });
      const rows = JSON.parse(readFileSync(join(output, 'results.json'), 'utf8'));
      expect(rows.map((r: { retained: boolean }) => r.retained)).toEqual([true, false, false]);
      const raw = readFileSync(join(output, 'events.jsonl'), 'utf8');
      expect(raw).not.toContain('private error text');
      expect(raw).toContain('playback_stopped_observed');
      expect(JSON.parse(raw.split('\n')[0]!).phase).toBe('last_phoneme_reference');
      execFileSync(pythonExecutable, [resolve('scripts/voice-bench/summarize.py'), output], { stdio: 'ignore' });
      const summary = JSON.parse(readFileSync(join(output, 'summary.json'), 'utf8'));
      expect(summary.complete).toBe(true);
      const group = summary.groups['lisa/conversation'];
      expect(group.n).toBe(3);
      expect(group.retained).toBe(1);
      expect(group.observed_by_boundary.software_loopback.barge_stop).toMatchObject({ attempts: 2, n: 1, missing: 1 });
      await expect(runCommonBench({ output: 'relative', cases: ['ok'], drivers: [driver], passes: 1 }))
        .rejects.toThrow('Invalid bench configuration');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('ignores late callbacks after the driver has settled', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'common-late-'));
    let late: (() => void) | undefined;
    const driver: BenchDriver = { variant: 'lisa', async run(_id, turn) {
      turn.humanEnded(); turn.observed('software_loopback', true);
      late = () => { turn.resumed(); turn.stopped('software_loopback'); };
    } };
    try {
      const output = join(root, 'run');
      await runCommonBench({ output, cases: ['one'], drivers: [driver], passes: 1 });
      const before = readFileSync(join(output, 'events.jsonl'), 'utf8');
      late?.();
      expect(readFileSync(join(output, 'events.jsonl'), 'utf8')).toBe(before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('feeds the same case identifiers to both drivers and alternates pass order', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'common-pair-'));
    const order: string[] = [];
    const driver = (variant: 'lisa' | 'realtime'): BenchDriver => ({ variant, async run(id, turn) {
      order.push(`${variant}:${id}`); turn.humanEnded(); turn.observed('software_loopback', true);
    } });
    try {
      await runCommonBench({ output: join(root, 'run'), cases: ['a', 'b'],
        drivers: [driver('lisa'), driver('realtime')], passes: 2 });
      expect(order).toEqual(['lisa:a', 'lisa:b', 'realtime:a', 'realtime:b',
        'realtime:a', 'realtime:b', 'lisa:a', 'lisa:b']);
      const rows = JSON.parse(readFileSync(join(root, 'run', 'results.json'), 'utf8'));
      expect(rows).toHaveLength(8);
      expect(rows.every((r: { retained: boolean }) => r.retained)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(!available())('measures the existing reply handler at a private monitor and after interruption', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'common-pw-'));
    let player: PrivatePipewirePlayer | undefined;
    try {
      player = await PrivatePipewirePlayer.start(join(root, 'audio'));
      const driver: BenchDriver = { variant: 'lisa', async run(id, turn) {
        _resetVoiceActivityForTests();
        const voice = makeVoiceReply({ rootDir: root, avatarEnabled: false,
          replyFn: async () => 'Réponse synthétique.', synth: async () => {
            const wav = join(root, `tone-${id}.wav`); writeFileSync(wav, tone()); return wav;
          },
          play: (file, opts) => player!.play(file, { ...opts,
            onPlaybackObserved: boundary => {
              turn.observed(boundary, true); opts?.onPlaybackObserved?.(boundary);
              if (id === 'interrupt') { turn.resumed(); voice.interrupt(); }
            },
            onPlaybackStoppedObserved: boundary => turn.stopped(boundary),
          }),
        });
        turn.humanEnded();
        await voice('Question synthétique.', { turnId: turn.turnId });
      } };
      const output = join(root, 'run');
      await runCommonBench({ output, cases: ['normal', 'interrupt'], drivers: [driver], passes: 1 });
      const rows = JSON.parse(readFileSync(join(output, 'results.json'), 'utf8'));
      const events = readFileSync(join(output, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect({ retained: rows.map((r: { retained: boolean }) => r.retained),
        phases: events.map(e => `${e.caseId}:${e.phase}`) }).toEqual({ retained: [true, true], phases: [
          'normal:last_phoneme_reference', 'normal:playback_observed', 'normal:case_end',
          'interrupt:last_phoneme_reference', 'interrupt:playback_observed',
          'interrupt:human_during_playback', 'interrupt:playback_stopped_observed', 'interrupt:case_end',
        ] });
      expect(events.filter(e => e.phase === 'playback_observed')).toHaveLength(2);
      expect(events.filter(e => e.phase === 'playback_stopped_observed')).toHaveLength(1);
      expect(events.every(e => !('text' in e))).toBe(true);
      if (process.env.CODEBUDDY_COMMON_BENCH_PROOF) {
        execFileSync(pythonExecutable, [resolve('scripts/voice-bench/summarize.py'), output], { stdio: 'ignore' });
        cpSync(output, process.env.CODEBUDDY_COMMON_BENCH_PROOF, { recursive: true, force: false, errorOnExist: true });
      }
    } finally { await player?.close(); _resetVoiceActivityForTests(); rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  it.skipIf(!available())('runs the same synthetic cases through the existing handler and fake controller', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'common-pair-pw-'));
    let player: PrivatePipewirePlayer | undefined;
    try {
      player = await PrivatePipewirePlayer.start(join(root, 'audio'));
      const lisa: BenchDriver = { variant: 'lisa', async run(id, turn) {
        _resetVoiceActivityForTests();
        const voice = makeVoiceReply({ rootDir: root, avatarEnabled: false,
          replyFn: async () => 'Réponse synthétique.', synth: async () => {
            const wav = join(root, `lisa-${id}.wav`); writeFileSync(wav, tone()); return wav;
          },
          play: (file, opts) => player!.play(file, { ...opts,
            onPlaybackObserved: boundary => {
              turn.observed(boundary, true); opts?.onPlaybackObserved?.(boundary);
              if (id === 'interrupt') { turn.resumed(); voice.interrupt(); }
            },
            onPlaybackStoppedObserved: boundary => turn.stopped(boundary),
          }),
        });
        turn.humanEnded(); await voice('Question synthétique.', { turnId: turn.turnId });
      } };
      const rt: BenchDriver = { variant: 'realtime', async run(id, turn) {
        const backend = new FakeRealtimeBackend(16);
        const pcm = tone().subarray(44);
        const controller = new RealtimeController(backend, { maxInputBytes: 320, maxOutputBytes: pcm.length,
          maxHistoryChars: 100, maxItemsPerTurn: 4, maxToolArgsChars: 100 });
        await controller.open();
        try {
          turn.humanEnded();
          const current = controller.startTurn(turn.turnId);
          backend.emit({ ...current.key, itemId: 'synthetic', text: 'Réponse synthétique.', pcm });
          controller.generationComplete(current.key);
          const audio = tone(); audio.set(controller.peekOutput(pcm.length), 44);
          const wav = join(root, `rt-${id}.wav`); writeFileSync(wav, audio);
          let consumed = 0;
          let cancel: Promise<void> | undefined;
          await player!.play(wav, { signal: current.signal,
            onPlaybackClock: clock => {
              if (current.signal.aborted) return;
              const total = Math.min(pcm.length, clock.playedFrames * 2);
              if (total > consumed) { controller.consume(total - consumed); consumed = total; }
            },
            onPlaybackObserved: boundary => {
              turn.observed(boundary, true);
              if (id === 'interrupt') { turn.resumed(); cancel = controller.interrupt(); }
            },
            onPlaybackStoppedObserved: boundary => turn.stopped(boundary),
          });
          await cancel;
          if (id === 'interrupt') expect(backend.truncations).toHaveLength(1);
        } finally { await controller.close(); }
      } };
      const output = join(root, 'run');
      await runCommonBench({ output, cases: ['normal', 'interrupt'], drivers: [lisa, rt], passes: 1 });
      const rows = JSON.parse(readFileSync(join(output, 'results.json'), 'utf8'));
      expect(rows.map((r: { variant: string; retained: boolean }) => [r.variant, r.retained]))
        .toEqual([['lisa', true], ['lisa', true], ['realtime', true], ['realtime', true]]);
      execFileSync(pythonExecutable, [resolve('scripts/voice-bench/summarize.py'), output], { stdio: 'ignore' });
      const summary = JSON.parse(readFileSync(join(output, 'summary.json'), 'utf8'));
      expect(summary.complete).toBe(true);
      for (const variant of ['lisa', 'realtime']) {
        const group = summary.groups[`${variant}/conversation`];
        expect(group.n).toBe(2);
        expect(group.observed_by_boundary.software_loopback.content.n).toBe(2);
        expect(group.observed_by_boundary.software_loopback.barge_stop).toMatchObject({ attempts: 1, n: 1, missing: 0 });
      }
      if (process.env.CODEBUDDY_COMMON_PAIR_PROOF) {
        cpSync(output, process.env.CODEBUDDY_COMMON_PAIR_PROOF, { recursive: true, force: false, errorOnExist: true });
      }
    } finally { await player?.close(); _resetVoiceActivityForTests(); rmSync(root, { recursive: true, force: true }); }
  }, 30_000);
});
