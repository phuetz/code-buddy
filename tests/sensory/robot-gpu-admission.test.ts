import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { loadLocalModelCatalogue } from '../../src/config/local-model-policy.js';
import { RobotGpuAdmission, type RobotGpuRequest } from '../../src/sensory/robot-gpu-admission.js';
import type { RobotGpuSample } from '../../src/sensory/robot-gpu-nvml.js';

const uuid = 'GPU-12345678-4321-4321-4321-123456789abc';
const { robotGpuAdmission: policy } = loadLocalModelCatalogue({});
const reading = (usedMiB = 5000, owned: [number, number][] = []): RobotGpuSample => ({
  totalMiB: 16303, usedMiB, freeMiB: 16303 - usedMiB, computeMiBByPid: new Map(owned),
});
const processDouble = (pid?: number) => Object.assign(new EventEmitter(), { pid, kill: vi.fn() });
const asChild = (child: ReturnType<typeof processDouble>) => child as unknown as ChildProcess;

describe('Admission VRAM Lisa', () => {
  it('réévalue la marge juste avant de lancer et refuse 1 Mio au-dessus de la borne', async () => {
    const probe = Promise.withResolvers<RobotGpuSample>();
    const admission = new RobotGpuAdmission(uuid, policy, () => probe.promise);
    const launch = vi.fn(() => asChild(processDouble(1)));
    const start = admission.start({ client: 'voice', reservationMiB: 3000 }, launch);
    expect(admission.getState().queued).toEqual(['voice']);
    probe.resolve(reading(10232));
    await expect(start).rejects.toMatchObject({ reason: 'global-headroom' });
    expect(launch).not.toHaveBeenCalled();
    expect(admission.getState().lastDecision).toMatchObject({ state: 'refused', reason: 'global-headroom' });
  });

  it('ordonne les demandes en attente et garde le FIFO pour la même priorité', async () => {
    const admission = new RobotGpuAdmission(uuid, policy, async () => reading());
    const clients: RobotGpuRequest['client'][] = ['fleet', 'eyes', 'vlm', 'voice', 'eyes'];
    const launches: number[] = [];
    await Promise.all(clients.map((client, index) => admission.start({ client, reservationMiB: 10 }, () => {
      launches.push(index);
      return asChild(processDouble(index + 1));
    })));
    expect(launches).toEqual([3, 1, 4, 2, 0]);
  });

  it('annule une demande en file et conserve une réservation lancée jusqu’à sa sortie', async () => {
    const probe = Promise.withResolvers<RobotGpuSample>();
    const admission = new RobotGpuAdmission(uuid, policy, () => probe.promise);
    const pending = new AbortController();
    const running = new AbortController();
    const child = processDouble(1);
    const neverLaunch = vi.fn(() => asChild(processDouble(2)));
    const queued = admission.start({ client: 'voice', reservationMiB: 30, signal: pending.signal }, neverLaunch);
    const active = admission.start({ client: 'eyes', reservationMiB: 20, signal: running.signal }, () => asChild(child));
    pending.abort();
    await expect(queued).rejects.toMatchObject({ reason: 'cancelled' });
    probe.resolve(reading());
    await active;
    running.abort();
    expect(neverLaunch).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(admission.getState().reservedMiB).toBe(20);
    child.emit('exit', 7, null);
    child.emit('close', 7, null);
    expect(admission.getState().reservedMiB).toBe(0);
  });

  it('compte la part observée du processus possédé une fois et borne aussi les dépassements gérés', async () => {
    const probe = vi.fn().mockResolvedValueOnce(reading(0)).mockResolvedValueOnce(reading(9000, [[10, 8000], [99, 500]]))
      .mockResolvedValueOnce(reading(10000, [[10, 9500]]));
    const admission = new RobotGpuAdmission(uuid, policy, probe);
    const owned = processDouble(10);
    const second = processDouble(11);
    await admission.start({ client: 'voice', reservationMiB: 8500 }, () => asChild(owned));
    await admission.start({ client: 'eyes', reservationMiB: 3731 }, () => asChild(second));
    // 9000 + (8500 - 8000) + 3731 = 13231, soit 3072 Mio libres.
    await expect(admission.start({ client: 'fleet', reservationMiB: 82 }, () => asChild(processDouble(12))))
      .rejects.toMatchObject({ reason: 'managed-limit' });
    expect(admission.getState().reservedMiB).toBe(12231);
    owned.emit('exit', 0);
    second.emit('exit', 0);
    expect(admission.getState().reservedMiB).toBe(0);
  });

  it('refuse la sonde indisponible et restitue la réservation pour les deux formes d’échec de spawn', async () => {
    const probe = vi.fn().mockRejectedValueOnce(new Error('sonde')).mockResolvedValue(reading());
    const admission = new RobotGpuAdmission(uuid, policy, probe);
    const failed = processDouble();
    const request = { client: 'voice', reservationMiB: 100 } as const;
    const launch = vi.fn(() => asChild(failed));
    await expect(admission.start(request, launch)).rejects.toMatchObject({ reason: 'telemetry-unavailable' });
    expect(launch).not.toHaveBeenCalled();
    await expect(admission.start(request, () => { throw new Error('spawn'); })).rejects.toMatchObject({ reason: 'spawn-failed' });
    expect(admission.getState().reservedMiB).toBe(0);
    const start = admission.start(request, launch);
    await Promise.resolve();
    expect(admission.getState().reservedMiB).toBe(100);
    failed.emit('error', new Error('ENOENT'));
    await expect(start).rejects.toMatchObject({ reason: 'spawn-failed' });
    expect(admission.getState().reservedMiB).toBe(0);
  });
});
