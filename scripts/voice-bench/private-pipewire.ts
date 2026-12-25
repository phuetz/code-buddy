/** Isolated, hardware-free PipeWire graph. Never connects to the user's daemon. */
import { AsyncResource } from 'node:async_hooks';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import type { VoiceStepOptions } from '../../src/sensory/voice-loop.js';
import { PcmPlaybackObservation } from '../../src/sensory/voice-playback-observer.js';

const exec = promisify(execFile);
// PipeWire binds `<runtime>/cb-pw` and the longer `<runtime>/cb-pw-manager`;
// sun_path holds 108 bytes on Linux (104 on BSD/macOS), terminator included.
const LONGEST_SOCKET = 'cb-pw-manager';
const SUN_PATH_BYTES = process.platform === 'linux' ? 108 : 104;
const socketPathFits = (runtime: string) => Buffer.byteLength(join(runtime, LONGEST_SOCKET)) < SUN_PATH_BYTES;
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
interface GraphObject { id: number; type: string; info?: { props?: Record<string, unknown> } }
interface OwnedProcess {
  child: ChildProcessWithoutNullStreams;
  exited: Promise<number | null>;
  closed: boolean;
  code?: number | null;
}

/** An observed quiet interval, never a player-process exit. PCM16 mono only. */
export class PcmQuietWindow {
  private carry = Buffer.alloc(0);
  private quiet = 0;
  constructor(private readonly requiredFrames: number, private readonly threshold: number) {
    if (!Number.isInteger(requiredFrames) || requiredFrames < 1 || !Number.isInteger(threshold) || threshold < 0) {
      throw new Error('Invalid quiet window');
    }
  }
  push(chunk: Buffer): boolean {
    const data = Buffer.concat([this.carry, chunk]);
    const length = data.length - data.length % 2;
    this.carry = Buffer.from(data.subarray(length));
    for (let i = 0; i < length; i += 2) {
      this.quiet = Math.abs(data.readInt16LE(i)) <= this.threshold ? this.quiet + 1 : 0;
      if (this.quiet >= this.requiredFrames) return true;
    }
    return false;
  }
}

interface PrivatePlaybackOptions extends VoiceStepOptions {
  /** Called only after monitor PCM has established a quiet interval following abort. */
  onPlaybackStoppedObserved?: (boundary: 'software_loopback') => void;
}

export class PrivatePipewirePlayer {
  private readonly processes: OwnedProcess[] = [];
  private env: NodeJS.ProcessEnv = {};
  private runtime = '';
  private recorder?: OwnedProcess;
  private observe?: (chunk: Buffer) => void;
  private capturedBytes = 0;
  private sequence = 0;
  private diagnostics = '';
  private created = false;
  private constructor(private readonly output: string) {}

  static async start(output: string): Promise<PrivatePipewirePlayer> {
    const player = new PrivatePipewirePlayer(resolve(output));
    try { await player.initialize(); return player; }
    catch (error) {
      if (player.created) {
        try { await writeFile(join(player.output, 'failed-graph.json'), JSON.stringify(await player.graph(), null, 2)); }
        catch { /* daemon may never have started */ }
      }
      await player.close(); throw error;
    }
  }

  private spawn(command: string, args: string[]): OwnedProcess {
    const child = spawn(command, args, { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const owned: OwnedProcess = { child, closed: false, exited: Promise.resolve(null) };
    owned.exited = new Promise(resolveExit => {
      child.once('error', error => { this.diagnostics += `${command}: ${error.message}\n`; });
      child.once('close', code => { owned.closed = true; owned.code = code; resolveExit(code); });
    });
    child.stderr.on('data', chunk => { this.diagnostics = (this.diagnostics + String(chunk)).slice(-8192); });
    this.processes.push(owned);
    return owned;
  }

  private async command(command: string, args: string[]): Promise<string> {
    return (await exec(command, ['-r', 'cb-pw', ...args], { env: this.env, timeout: 3000 })).stdout;
  }

  private async graph(): Promise<GraphObject[]> {
    return JSON.parse(await this.command('pw-dump', [])) as GraphObject[];
  }

  private async until(condition: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (await condition()) return;
      await pause(20);
    }
    throw new Error('Private PipeWire graph deadline exceeded');
  }

  private async initialize(): Promise<void> {
    // A short, task-owned directory also keeps the Unix socket below sun_path's limit.
    await mkdir(this.output, { recursive: false });
    this.created = true;
    this.runtime = await mkdtemp(join(this.output, 'r-'));
    if (!socketPathFits(this.runtime)) {
      // A deep checkout leaves no room for the manager socket: use a short,
      // still task-owned directory, removed by close() like the default one.
      await rm(this.runtime, { recursive: true, force: true });
      this.runtime = await mkdtemp(join(tmpdir(), 'cbpw-'));
      if (!socketPathFits(this.runtime)) throw new Error('Private PipeWire socket path too long');
    }
    this.env = { ...process.env, XDG_RUNTIME_DIR: this.runtime, PIPEWIRE_RUNTIME_DIR: this.runtime, PIPEWIRE_REMOTE: 'cb-pw' };
    delete this.env.DBUS_SESSION_BUS_ADDRESS;
    delete this.env.DBUS_SYSTEM_BUS_ADDRESS;
    delete this.env.PULSE_SERVER;
    const config = `context.properties = {
      core.daemon = true core.name = cb-pw support.dbus = false
      default.clock.rate = 16000 default.clock.quantum = 160
      default.clock.min-quantum = 160 default.clock.max-quantum = 160
    }
    context.spa-libs = { audio.convert.* = audioconvert/libspa-audioconvert support.* = support/libspa-support }
    context.modules = [
      { name = libpipewire-module-protocol-native } { name = libpipewire-module-metadata }
      { name = libpipewire-module-spa-node-factory } { name = libpipewire-module-client-node }
      { name = libpipewire-module-access } { name = libpipewire-module-adapter }
      { name = libpipewire-module-link-factory }
    ]
    context.objects = [
      { factory = spa-node-factory args = { factory.name = support.node.driver node.name = Dummy-Driver node.group = pipewire.dummy priority.driver = 20000 } }
      { factory = adapter args = {
        factory.name = support.null-audio-sink node.name = cb-voice-output media.class = Audio/Sink
        audio.position = [ MONO ] monitor.channel-volumes = true
        adapter.auto-port-config = { mode = dsp monitor = true position = preserve }
      } }
    ]`;
    const file = join(this.output, 'private.conf');
    await writeFile(file, config, { flag: 'wx', mode: 0o600 });
    const daemon = this.spawn('pipewire', ['-c', file]); daemon.child.stdout.resume();
    await this.until(async () => {
      if (daemon.closed) throw new Error(`Private PipeWire daemon failed: ${this.diagnostics.trim().slice(-400)}`);
      try { return (await this.graph()).some(o => o.info?.props?.['node.name'] === 'cb-voice-output'); }
      catch { return false; }
    });
    this.recorder = this.spawn('pw-record', ['-R', 'cb-pw', '--target', '0', '--format', 's16',
      '--rate', '16000', '--channels', '1', '--latency', '10ms',
      '--properties', 'node.name=cb-voice-recorder node.autoconnect=false node.dont-fallback=true node.dont-reconnect=true adapter.auto-port-config={ mode = dsp monitor = false position = preserve }', '-']);
    this.recorder.child.stdout.on('data', (chunk: Buffer) => { this.capturedBytes += chunk.length; this.observe?.(chunk); });
    await this.until(async () => (await this.graph()).some(o => o.info?.props?.['port.alias'] === 'cb-voice-recorder:input_MONO'));
    await this.command('pw-link', ['cb-voice-output:monitor_MONO', 'cb-voice-recorder:input_MONO']);
    await this.until(async () => this.capturedBytes >= 320);
    const graph = await this.graph();
    if (graph.some(o => o.type.endsWith(':Device') || String(o.info?.props?.['factory.name'] ?? '').startsWith('api.alsa'))) {
      throw new Error('Unexpected physical device in private graph');
    }
    await writeFile(join(this.output, 'graph.json'), JSON.stringify(graph, null, 2), { flag: 'wx' });
  }

  async play(file: string, opts: PrivatePlaybackOptions = {}): Promise<boolean> {
    if (opts.signal?.aborted) return false;
    const observer = new PcmPlaybackObservation();
    let observed = false;
    let interrupted = false;
    let draining = false;
    const quiet = new PcmQuietWindow(1600, 50); // 100 ms at 16 kHz, threshold matches start observer.
    let stopped = false;
    let resolveStopped: (() => void) | undefined;
    const stoppedObservation = new Promise<void>(resolveStop => { resolveStopped = resolveStop; });
    this.observe = AsyncResource.bind((chunk: Buffer) => {
      // A callback may abort while this chunk is being delivered. Those PCM samples
      // predate that abort and cannot establish a post-interruption quiet window.
      const wasInterrupted = interrupted;
      const wasDraining = draining;
      const result = observer.push(chunk);
      if (result) opts.onPlaybackClock?.({ playedFrames: result.playedFrames, sampleRate: 16000,
        atMs: performance.now(), boundary: 'software_loopback' });
      if (result?.first) { observed = true; opts.onPlaybackObserved?.('software_loopback'); }
      if (observed && (wasInterrupted || wasDraining) && !stopped && quiet.push(chunk)) {
        stopped = true;
        if (wasInterrupted) opts.onPlaybackStoppedObserved?.('software_loopback');
        resolveStopped?.();
      }
    });
    const name = `cb-voice-player-${++this.sequence}`;
    const player = this.spawn('pw-play', ['-R', 'cb-pw', '--target', '0', '--latency', '10ms',
      '--properties', `node.name=${name} node.autoconnect=false node.dont-fallback=true node.dont-reconnect=true adapter.auto-port-config={ mode = dsp monitor = false position = preserve }`, file]);
    player.child.stdout.resume();
    const abort = () => { interrupted = true; player.child.kill('SIGTERM'); };
    const timer = setTimeout(abort, 20_000);
    opts.signal?.addEventListener('abort', abort, { once: true });
    if (opts.signal?.aborted) abort();
    let success = false;
    let silenceMissing = false;
    try {
      await this.until(async () => {
        if (player.closed) throw new Error('Private playback exited before graph link');
        return (await this.graph()).some(o => o.info?.props?.['port.alias'] === `${name}:output_MONO`);
      });
      await this.command('pw-link', [`${name}:output_MONO`, 'cb-voice-output:playback_MONO']);
      const code = await player.exited;
      // Drain the monitor transport; player exit alone is never a sound observation.
      if (!observed && code === 0) await this.until(async () => observed, 1000);
      if (observed && !interrupted) draining = true;
      success = code === 0 && observed && !opts.signal?.aborted;
    } finally {
      clearTimeout(timer); opts.signal?.removeEventListener('abort', abort);
      if ((interrupted || draining) && observed && !stopped) await Promise.race([stoppedObservation, pause(1000)]);
      this.observe = undefined;
      await this.stop(player);
      silenceMissing = (interrupted || draining) && observed && !stopped;
    }
    if (silenceMissing) throw new Error('Private monitor did not observe silence');
    return success;
  }

  private async stop(owned: OwnedProcess): Promise<void> {
    if (!owned.closed) owned.child.kill('SIGTERM');
    await Promise.race([owned.exited, pause(1000)]);
    if (!owned.closed) { owned.child.kill('SIGKILL'); await owned.exited; }
    owned.child.stdin.destroy(); owned.child.stdout.destroy(); owned.child.stderr.destroy();
  }

  async close(): Promise<void> {
    this.observe = undefined;
    for (const owned of [...this.processes].reverse()) await this.stop(owned);
    if (this.runtime) await rm(this.runtime, { recursive: true, force: true });
    if (!this.created) return;
    await writeFile(join(this.output, 'lifecycle.json'), JSON.stringify({
      boundary: 'software_loopback', allChildrenClosed: this.processes.every(p => p.closed),
      processes: this.processes.map(p => ({ pid: p.child.pid, closed: p.closed, exitCode: p.code })),
      capturedBytes: this.capturedBytes, diagnostics: this.diagnostics,
    }, null, 2));
  }
}
