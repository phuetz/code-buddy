import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startReachyProcess } from '../../src/sensory/reachy-process.js';
import { getRobotGpuAdmission } from '../../src/sensory/robot-gpu-admission.js';

const doubles = vi.hoisted(() => ({
  spawn: vi.fn(),
  probe: vi.fn(),
  readFile: vi.fn(),
  mkdir: vi.fn(async () => undefined),
  mkdtemp: vi.fn(),
  rm: vi.fn(async () => undefined),
  register: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: doubles.spawn,
}));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile: doubles.readFile,
  mkdir: doubles.mkdir, mkdtemp: doubles.mkdtemp,
  writeFile: vi.fn(async () => undefined), rm: doubles.rm,
}));
vi.mock('../../src/utils/graceful-shutdown.js', () => ({
  isShuttingDown: () => false,
  getShutdownManager: () => ({ registerHandler: doubles.register, unregisterHandler: vi.fn() }),
}));
vi.mock('../../src/sensory/robot-gpu-nvml.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/sensory/robot-gpu-nvml.js')>(),
  readRobotGpu: doubles.probe,
}));
vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

class ReachyChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  constructor(readonly pid: number) { super(); }
  finish(code: number) {
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
  kill() {
    queueMicrotask(() => this.finish(0));
    return true;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CODEBUDDY_VOICE_REACHY', 'true');
  vi.stubEnv('CODEBUDDY_VOICE_REACHY_CONFIG', '/test/config.json');
  vi.stubEnv('CODEBUDDY_ROBOT_GPU_BUDGET', undefined);
  const stateDir = join(process.env.HOME!, 'reachy-gpu-test');
  doubles.mkdtemp.mockImplementation(async prefix => `${prefix}${doubles.mkdtemp.mock.calls.length}`);
  doubles.readFile.mockResolvedValue(JSON.stringify({
    python: '/test/faux-python', stateDir, realtimeUrl: 'ws://127.0.0.1:8765/v1/realtime',
    inputNode: 'cb-voice-bench-abcd-mic', outputNode: 'cb-voice-bench-abcd-out', tools: [],
  }));
  doubles.spawn.mockImplementation(() => {
    const child = new ReachyChild(100 + doubles.spawn.mock.calls.length);
    setImmediate(() => child.stdout.write('CODEBUDDY_REACHY_READY\n'));
    return child;
  });
});
afterEach(() => { vi.unstubAllEnvs(); });

it.skipIf(process.platform !== 'linux')('démarre deux demandes Reachy en parallèle, drapeau GPU absent', async () => {
  const url = 'http://127.0.0.1:5799';
  const stops = await Promise.all([startReachyProcess(url), startReachyProcess(url)]);
  await Promise.all(stops.map(stop => stop()));
  expect(doubles.spawn).toHaveBeenCalledTimes(2);
  expect(doubles.probe).toHaveBeenCalledTimes(0);
  for (const [, , options] of doubles.spawn.mock.calls) expect(options.env).not.toHaveProperty('CUDA_VISIBLE_DEVICES');
});

const uuid = 'GPU-12345678-4321-4321-4321-123456789abc';
const sample = { totalMiB: 16303, usedMiB: 5000, freeMiB: 11303, computeMiBByPid: new Map() };

it.skipIf(process.platform !== 'linux')('admet un seul démarrage Reachy concurrent et libère après une sortie en erreur', async () => {
  vi.stubEnv('CODEBUDDY_ROBOT_GPU_BUDGET', 'true');
  vi.stubEnv('CODEBUDDY_ROBOT_GPU_UUID', uuid);
  doubles.probe.mockResolvedValue(sample);
  const url = 'http://127.0.0.1:5799';
  const results = await Promise.allSettled([startReachyProcess(url), startReachyProcess(url)]);
  const started = results.filter(result => result.status === 'fulfilled');
  const refused = results.filter(result => result.status === 'rejected');
  expect(started).toHaveLength(1);
  expect(refused).toMatchObject([{ reason: { reason: 'global-headroom' } }]);
  expect(doubles.spawn).toHaveBeenCalledTimes(1);
  expect(doubles.spawn.mock.calls[0]?.[2].env.CUDA_VISIBLE_DEVICES).toBe(uuid);
  const admission = getRobotGpuAdmission();
  expect(admission?.getState()).toMatchObject({ activeCount: 1, reservedMiB: 4586 });
  const child = doubles.spawn.mock.results[0]?.value as ReachyChild;
  child.finish(7);
  expect(admission?.getState()).toMatchObject({ activeCount: 0, reservedMiB: 0 });
  await Promise.all(started.map(result => result.value()));
});
