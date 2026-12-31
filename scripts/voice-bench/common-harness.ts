/** Common, text-free measurement boundary for synthetic voice drivers. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { traceVoiceLatency, withVoiceLatencyScope, type VoiceLatencyScope } from '../../src/sensory/voice-latency.js';

export type BenchBoundary = 'software_loopback' | 'device';
export interface BenchTurn {
  readonly turnId: string;
  /** Synthetic corpus reference, on the same monotonic clock as observations. */
  humanEnded(): void;
  observed(boundary: BenchBoundary, isContent: boolean): void;
  resumed(): void;
  stopped(boundary: BenchBoundary): void;
}
export interface BenchDriver {
  readonly variant: VoiceLatencyScope['variant'];
  run(caseId: string, turn: BenchTurn): Promise<void>;
}
export interface BenchRunOptions {
  output: string;
  cases: readonly string[];
  drivers: readonly BenchDriver[];
  passes: number;
}

/** Drivers own capture/playback and must settle all callbacks before resolving. */
export async function runCommonBench(options: BenchRunOptions): Promise<void> {
  const { output, cases, drivers, passes } = options;
  if (!isAbsolute(output) || !Number.isInteger(passes) || passes < 1 || !cases.length || !drivers.length ||
      new Set(cases).size !== cases.length || cases.some(id => !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) ||
      new Set(drivers.map(d => d.variant)).size !== drivers.length) throw new Error('Invalid bench configuration');
  await mkdir(output, { recursive: false });
  const env = { CODEBUDDY_VOICE_LATENCY: 'true', CODEBUDDY_VOICE_LATENCY_JSONL: join(output, 'events.jsonl') };
  const results: Array<Record<string, unknown>> = [];
  await writeFile(join(output, 'config.json'), JSON.stringify({ passes, cases: cases.length,
    variants: drivers.map(d => d.variant), boundary: 'driver_observed_only' }, null, 2), { flag: 'wx' });
  await writeFile(join(output, 'events.jsonl'), '', { flag: 'wx', mode: 0o600 });
  await writeFile(join(output, 'results.json'), '[]\n', { flag: 'wx' });
  for (let pass = 1; pass <= passes; pass++) {
    for (const driver of (pass % 2 ? drivers : [...drivers].reverse())) {
      for (const caseId of cases) {
        await withVoiceLatencyScope({ caseId, pass, variant: driver.variant, category: 'conversation' }, async () => {
          const turnId = `${caseId}-${pass}`;
          let content = false, ended = false, pendingStop = false, missedStops = 0, errors = 0;
          let observations = 0, resumptions = 0, stops = 0;
          let active = true;
          const observedBoundaries = new Set<BenchBoundary>();
          let interruptedBoundaries = new Set<BenchBoundary>();
          const turn: BenchTurn = {
            turnId,
            humanEnded: () => {
              if (!active) return;
              if (ended) return;
              ended = true;
              traceVoiceLatency('last_phoneme_reference', { turnId }, env);
            },
            observed: (boundary, isContent) => {
              if (!active) return;
              if (boundary !== 'software_loopback' && boundary !== 'device') throw new Error('Invalid boundary');
              observations++;
              observedBoundaries.add(boundary);
              if (isContent) content = true;
              traceVoiceLatency('playback_observed', { turnId, boundary, isContent }, env);
            },
            resumed: () => {
              if (!active) return;
              if (pendingStop) missedStops++;
              pendingStop = true;
              interruptedBoundaries = new Set(observedBoundaries);
              resumptions++;
              traceVoiceLatency('human_during_playback', { turnId }, env);
            },
            stopped: boundary => {
              if (!active) return;
              if (!pendingStop) return;
              if (boundary !== 'software_loopback' && boundary !== 'device') throw new Error('Invalid boundary');
              if (!interruptedBoundaries.has(boundary)) return;
              pendingStop = false;
              stops++;
              traceVoiceLatency('playback_stopped_observed', { turnId, boundary }, env);
            },
          };
          try { await driver.run(caseId, turn); } catch { errors++; }
          active = false;
          try {
            const records = (await readFile(join(output, 'events.jsonl'), 'utf8')).split('\n').filter(Boolean)
              .map(line => JSON.parse(line) as { caseId?: string; variant?: string; pass?: number; phase?: string })
              .filter(record => record.caseId === caseId && record.variant === driver.variant && record.pass === pass);
            const count = (phase: string) => records.filter(record => record.phase === phase).length;
            if (count('last_phoneme_reference') !== Number(ended) || count('playback_observed') !== observations ||
                count('human_during_playback') !== resumptions || count('playback_stopped_observed') !== stops) errors++;
          } catch { errors++; }
          const retained = errors === 0 && ended && content && !pendingStop && missedStops === 0;
          traceVoiceLatency('case_end', { turnId, ok: retained }, env);
          results.push({ caseId, pass, variant: driver.variant, category: 'conversation', retained,
            early: 0, accepted: 1, errors, outputCount: Number(content) });
          await writeFile(join(output, 'results.json'), JSON.stringify(results, null, 2));
        });
      }
    }
  }
}
