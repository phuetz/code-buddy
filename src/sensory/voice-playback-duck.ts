/** Per-child PulseAudio/PipeWire gain. Never changes a sink or another application's stream. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

type Run = (args: string[]) => Promise<string>;
const runPactl: Run = async args => (await promisify(execFile)('pactl', args, { timeout: 1000, maxBuffer: 1024 * 1024 })).stdout;
interface Input {
  index: number;
  properties?: Record<string, string>;
  volume?: Record<string, { value: number }>;
}

/** Exported seam: identifies only the exact child PID, never a human-readable node name. */
export function createPlaybackDucker(pid: number, run: Run = runPactl) {
  let live = true;
  let original: { index: number; values: number[] } | undefined;
  let queue = Promise.resolve();
  return {
    setGain(gain: number): Promise<void> {
      queue = queue.then(async () => {
        if (!live || !Number.isInteger(pid) || pid <= 0) return;
        try {
          const inputs: Input[] = JSON.parse(await run(['--format=json', 'list', 'sink-inputs']));
          const input = inputs.find(item => item.properties?.['application.process.id'] === String(pid));
          if (!live || !input || !Number.isInteger(input.index)) return;
          if (!original || original.index !== input.index) {
            const values = Object.values(input.volume ?? {}).map(channel => channel.value);
            if (!values.length || values.some(value => !Number.isFinite(value) || value < 0)) return;
            original = { index: input.index, values };
          }
          const factor = Math.max(0, Math.min(1, gain));
          await run(['set-sink-input-volume', String(input.index), ...original.values.map(v => String(Math.round(v * factor)))]);
        } catch { /* unavailable Pulse stream: no global mixer fallback */ }
      });
      return queue;
    },
    close(): void { live = false; },
  };
}

const players = new Set<ReturnType<typeof createPlaybackDucker>>();
let ducked = false;
export function registerVoicePlayback(pid: number | undefined): () => void {
  if (process.env.CODEBUDDY_VOICE_BARGE_STAGED !== 'true' || pid === undefined) return () => {};
  const player = createPlaybackDucker(pid);
  players.add(player);
  if (ducked) void player.setGain(.25);
  return () => { player.close(); players.delete(player); };
}
export function duckVoicePlayback(active: boolean): void {
  if (process.env.CODEBUDDY_VOICE_BARGE_STAGED !== 'true') return;
  ducked = active;
  for (const player of players) void player.setGain(active ? .25 : 1);
}
