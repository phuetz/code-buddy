import type { ChildProcess } from 'node:child_process';
import type { z } from 'zod';
import { loadLocalModelCatalogue, type RobotGpuPolicy, robotGpuClientSchema } from '../config/local-model-policy.js';
import { nvidiaGpuUuid, readRobotGpu, type RobotGpuSample } from './robot-gpu-nvml.js';

type Client = z.infer<typeof robotGpuClientSchema>;
type Refusal = 'invalid-configuration' | 'invalid-request' | 'cancelled' | 'telemetry-unavailable'
  | 'managed-limit' | 'global-headroom' | 'spawn-failed';

export class RobotGpuAdmissionError extends Error {
  constructor(readonly reason: Refusal) {
    super(`Admission VRAM Lisa : ${reason}`);
    this.name = 'RobotGpuAdmissionError';
  }
}

export interface RobotGpuRequest {
  client: Client;
  reservationMiB: number;
  signal?: AbortSignal;
}

interface Pending {
  request: RobotGpuRequest;
  launch: (uuid: string) => ChildProcess;
  resolve: (child: ChildProcess) => void;
  reject: (error: RobotGpuAdmissionError) => void;
  dequeue: () => void;
}

interface Reservation {
  request: RobotGpuRequest;
  child?: ChildProcess;
}

type Decision = { client: Client; reservationMiB: number } & (
  { state: 'admitted' } | { state: 'refused'; reason: Refusal }
);

/** One queue per Buddy process. The probe, reservation and synchronous spawn are serialized. */
export class RobotGpuAdmission {
  private readonly queue: Pending[] = [];
  private readonly active = new Set<Reservation>();
  private draining = false;
  private lastDecision?: Decision;

  constructor(
    readonly uuid: string,
    private readonly policy: RobotGpuPolicy,
    private readonly probe = () => readRobotGpu(uuid, policy.probeTimeoutMs),
  ) {}

  get reachyReservationMiB(): number { return this.policy.reachyReservationMiB; }

  getState() {
    return {
      queued: this.queue.map(({ request }) => request.client),
      activeCount: this.active.size,
      reservedMiB: Array.from(this.active).reduce((sum, { request }) => sum + request.reservationMiB, 0),
      lastDecision: this.lastDecision && { ...this.lastDecision },
    };
  }

  /** The callback must synchronously spawn a fresh, directly owned child on the supplied GPU. */
  start<Child extends ChildProcess>(request: RobotGpuRequest, launch: (uuid: string) => Child): Promise<Child>;
  start(request: RobotGpuRequest, launch: Pending['launch']): Promise<ChildProcess> {
    const { client, reservationMiB, signal } = request;
    return new Promise((resolve, reject) => {
      const entry: Pending = { request: { client, reservationMiB, signal }, launch, resolve, reject, dequeue };
      function dequeue() { signal?.removeEventListener('abort', cancel); }
      const cancel = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        this.refuse(entry, 'cancelled');
      };
      if (!robotGpuClientSchema.safeParse(client).success || !Number.isSafeInteger(reservationMiB) || reservationMiB <= 0) {
        this.refuse(entry, 'invalid-request');
      } else if (signal?.aborted) {
        this.refuse(entry, 'cancelled');
      } else {
        signal?.addEventListener('abort', cancel, { once: true });
        this.queue.push(entry);
        this.queue.sort((a, b) => this.policy.priority.indexOf(a.request.client) - this.policy.priority.indexOf(b.request.client));
        if (!this.draining) void this.drain();
      }
    });
  }

  private refuse(entry: Pending, reason: Refusal): void {
    entry.dequeue();
    this.lastDecision = { client: entry.request.client, reservationMiB: entry.request.reservationMiB, state: 'refused', reason };
    entry.reject(new RobotGpuAdmissionError(reason));
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length) {
        // A higher-priority request can arrive during the probe; choose after it completes.
        let sample: RobotGpuSample | undefined;
        try { sample = await this.probe(); } catch { /* The requester receives telemetry-unavailable. */ }
        const entry = this.queue.shift();
        if (!entry) continue;
        entry.dequeue();
        const reason = sample ? this.check(sample, entry.request.reservationMiB) : 'telemetry-unavailable';
        if (reason) this.refuse(entry, reason);
        else this.launch(entry);
      }
    } finally {
      this.draining = false;
    }
  }

  private check(sample: RobotGpuSample, requestedMiB: number): Refusal | undefined {
    let usedByOwnedMiB = 0;
    let unallocatedMiB = 0;
    let reservedMiB = 0;
    for (const { child, request } of this.active) {
      const observed = sample.computeMiBByPid.get(child?.pid ?? 0) ?? 0;
      usedByOwnedMiB += observed;
      unallocatedMiB += Math.max(0, request.reservationMiB - observed);
      reservedMiB += request.reservationMiB;
    }
    // If the two readings disagree, grant no per-process credit against global memory.
    const outstandingMiB = usedByOwnedMiB <= sample.usedMiB ? unallocatedMiB : reservedMiB;
    if (usedByOwnedMiB + unallocatedMiB + requestedMiB > this.policy.managedLimitMiB) return 'managed-limit';
    const freeMiB = Math.min(sample.freeMiB, sample.totalMiB - sample.usedMiB);
    if (freeMiB - outstandingMiB - requestedMiB < this.policy.minimumFreeMiB) return 'global-headroom';
    return undefined;
  }

  private launch(entry: Pending): void {
    const { request } = entry;
    const reservation: Reservation = { request };
    // No await separates the capacity check, reservation and spawn.
    this.active.add(reservation);
    let child: ChildProcess;
    try {
      child = entry.launch(this.uuid);
    } catch {
      this.active.delete(reservation);
      this.refuse(entry, 'spawn-failed');
      return;
    }
    reservation.child = child;
    const cancel = () => { child.kill('SIGTERM'); };
    const release = () => {
      this.active.delete(reservation);
      request.signal?.removeEventListener('abort', cancel);
    };
    child.once('exit', release);
    child.once('close', release);
    child.on('error', () => {
      if (child.pid !== undefined) return;
      release();
      this.refuse(entry, 'spawn-failed');
    });
    const admitted = () => {
      this.lastDecision = { client: request.client, reservationMiB: request.reservationMiB, state: 'admitted' };
      request.signal?.addEventListener('abort', cancel, { once: true });
      if (request.signal?.aborted) cancel();
      entry.resolve(child);
    };
    if (child.pid !== undefined) admitted();
    else child.once('spawn', admitted);
  }
}

let shared: RobotGpuAdmission | undefined;

export function getRobotGpuAdmission(): RobotGpuAdmission | undefined {
  if (process.env.CODEBUDDY_ROBOT_GPU_BUDGET !== 'true') return undefined;
  const uuid = process.env.CODEBUDDY_ROBOT_GPU_UUID?.trim();
  if (!uuid || !nvidiaGpuUuid.test(uuid) || (shared && shared.uuid !== uuid)) {
    throw new RobotGpuAdmissionError('invalid-configuration');
  }
  return shared ??= new RobotGpuAdmission(uuid, loadLocalModelCatalogue().robotGpuAdmission);
}
