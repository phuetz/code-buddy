import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const nvidiaGpuUuid = /^GPU-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export interface RobotGpuSample {
  totalMiB: number;
  usedMiB: number;
  freeMiB: number;
  computeMiBByPid: ReadonlyMap<number, number>;
}

const run = promisify(execFile);

function parseInteger(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Compteur NVML invalide');
  }
  return Number(value);
}

/** Read only. Take the global reading last, immediately before the admission decision. */
export async function readRobotGpu(uuid: string, timeout: number): Promise<RobotGpuSample> {
  if (!nvidiaGpuUuid.test(uuid)) throw new Error('UUID NVIDIA complet requis');
  const query = async (field: string) => (await run('nvidia-smi', [
    '-i', uuid, field, '--format=csv,noheader,nounits',
  ], { timeout, maxBuffer: 128 * 1024, windowsHide: true })).stdout.trim();
  const processes = await query('--query-compute-apps=gpu_uuid,pid,used_gpu_memory');
  const computeMiBByPid = new Map<number, number>();
  for (const row of processes.split('\n').filter(Boolean)) {
    const [device, pidText, memoryText, extra] = row.split(',').map(field => field.trim());
    if (device?.toLowerCase() !== uuid.toLowerCase() || extra !== undefined) {
      throw new Error('GPU inattendu dans le relevé NVML des processus');
    }
    const pid = parseInteger(pidText);
    // Some driver modes report a process without a usable per-process byte count.
    if (memoryText === '[Not Supported]' || memoryText === '[N/A]') continue;
    const memoryMiB = parseInteger(memoryText);
    computeMiBByPid.set(pid, Math.max(computeMiBByPid.get(pid) ?? 0, memoryMiB));
  }
  const global = await query('--query-gpu=uuid,memory.total,memory.used,memory.free');
  const [device, total, used, free, extra] = global.split(',').map(field => field.trim());
  if (device?.toLowerCase() !== uuid.toLowerCase() || extra !== undefined) {
    throw new Error('GPU inattendu dans le relevé NVML global');
  }
  const totalMiB = parseInteger(total);
  const usedMiB = parseInteger(used);
  const freeMiB = parseInteger(free);
  if (!totalMiB || usedMiB > totalMiB || freeMiB > totalMiB) throw new Error('Mémoire NVML incohérente');
  return { totalMiB, usedMiB, freeMiB, computeMiBByPid };
}
