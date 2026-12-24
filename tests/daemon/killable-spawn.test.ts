import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processGroupAlive, spawnKillable } from '../../src/daemon/killable-spawn.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

/** Running process; a zombie (terminated, awaiting its reaper) does not count. */
function alive(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      const state = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0];
      return state !== undefined && state !== 'Z' && state !== 'X';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Does the process group still have a running member? On Linux, scans /proc for a member
 * whose state is neither Z nor X: kill(-pgid, 0) also succeeds while killed members wait
 * to be reaped, and under load the reaper (often a subreaper) can lag well past resolve
 * (G3, reproduced with a 0.8 s delayed subreaper). Elsewhere, kill(-pgid, 0). Both use a
 * bounded wait — far below the 30 s sleeps, so a group that really survived still fails.
 */
async function groupHasRunningMember(pgid: number): Promise<boolean> {
  const running = process.platform === 'linux' ? linuxGroupRunning : processGroupAlive;
  const deadline = Date.now() + 2_000;
  while (running(pgid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return running(pgid);
}

function linuxGroupRunning(pgid: number): boolean {
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let fields: string[] | undefined;
    try {
      // comm (champ 2) peut contenir ') ' : couper après la DERNIÈRE parenthèse fermante.
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    } catch {
      continue; // exited between readdir and read
    }
    const state = fields?.[0];
    if (Number(fields?.[2]) === pgid && state !== 'Z' && state !== 'X') return true;
  }
  return false;
}

/**
 * PIDs still running after a short bounded wait. A killed process closes its pipes (which is
 * what settles spawnKillable) a few milliseconds before the kernel marks it Z, so an immediate
 * read of /proc can still see it running under load. The 2 s bound stays far below the 30 s
 * sleeps: a process that really survived still fails.
 */
async function survivors(pids: number[]): Promise<number[]> {
  const deadline = Date.now() + 2_000;
  while (pids.some(alive) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return pids.filter(alive);
}

async function readPids(file: string, count: number): Promise<number[]> {
  for (let i = 0; i < 200; i += 1) {
    const pids = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean).map(Number) : [];
    if (pids.length >= count) return pids;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`pids not written to ${file}`);
}

// POSIX process groups: the reason the module exists (Windows uses child.kill only).
describe.skipIf(process.platform === 'win32')('spawnKillable', () => {
  let dir: string;
  const spawned: number[] = [];

  beforeEach(() => { dir = makeTmpDir('killable-spawn-'); });
  afterEach(() => {
    // Safety net for a failing assertion: only the PIDs this test recorded.
    for (const pid of spawned.splice(0)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    removeTestDir(dir);
  });

  const base = () => ({ cwd: dir, env: process.env, timeoutMs: 30_000, maxBuffer: 1024 });

  it('returns status and output like spawnSync', async () => {
    const res = await spawnKillable('sh', ['-c', 'echo hi; echo err >&2; exit 3'], base());
    expect(res).toMatchObject({ status: 3, stdout: 'hi\n', stderr: 'err\n', aborted: false, timedOut: false });
    expect(res.error).toBeUndefined();
  });

  it('keeps only the tail of a large output', async () => {
    const res = await spawnKillable('sh', ['-c', 'i=0; while [ $i -lt 500 ]; do echo line$i; i=$((i+1)); done'], { ...base(), maxBuffer: 20 });
    expect(res.stdout.length).toBe(20);
    expect(res.stdout.endsWith('line499\n')).toBe(true);
  });

  it('abort kills the whole process tree', async () => {
    const pidFile = path.join(dir, 'pids');
    const controller = new AbortController();
    const result = spawnKillable('sh', ['-c', `sleep 30 & echo $! > ${pidFile}; echo $$ >> ${pidFile}; wait`], { ...base(), signal: controller.signal });
    const pids = await readPids(pidFile, 2);
    spawned.push(...pids);
    expect(pids.every(alive)).toBe(true);
    const started = Date.now();
    controller.abort();
    const res = await result;
    expect(res.aborted).toBe(true);
    expect(res.error?.message).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await survivors(pids)).toEqual([]);
    expect(await groupHasRunningMember(res.pid)).toBe(false);
  });

  it('escalates to SIGKILL when the tree ignores SIGTERM', async () => {
    const pidFile = path.join(dir, 'pids');
    const controller = new AbortController();
    const result = spawnKillable('sh', ['-c', `trap '' TERM; sleep 30 & echo $! > ${pidFile}; echo $$ >> ${pidFile}; wait`], {
      ...base(), signal: controller.signal, killGraceMs: 200,
    });
    const pids = await readPids(pidFile, 2);
    spawned.push(...pids);
    controller.abort();
    const res = await result;
    expect(res.aborted).toBe(true);
    expect(await survivors(pids)).toEqual([]);
  });

  it('reaps background jobs left by a turn that exited normally', async () => {
    const pidFile = path.join(dir, 'pids');
    const res = await spawnKillable('sh', ['-c', `sleep 30 & echo $! > ${pidFile}; exit 0`], { ...base(), killGraceMs: 200 });
    const pids = await readPids(pidFile, 1);
    spawned.push(...pids);
    expect(res.status).toBe(0);
    expect(res.aborted).toBe(false);
    expect(await survivors(pids)).toEqual([]);
  });

  it('times out and kills the tree', async () => {
    const res = await spawnKillable('sh', ['-c', 'sleep 30'], { ...base(), timeoutMs: 200, killGraceMs: 200 });
    expect(res.timedOut).toBe(true);
    expect((res.error as NodeJS.ErrnoException).code).toBe('ETIMEDOUT');
    expect(await groupHasRunningMember(res.pid)).toBe(false);
  });

  it('does not start a child once the stop was requested', async () => {
    const controller = new AbortController();
    controller.abort();
    const marker = path.join(dir, 'ran');
    const res = await spawnKillable('sh', ['-c', `touch ${marker}`], { ...base(), signal: controller.signal });
    expect(res).toMatchObject({ aborted: true, pid: 0, status: null });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('reports a missing binary', async () => {
    const res = await spawnKillable(path.join(dir, 'missing-binary'), [], base());
    expect((res.error as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(res.status).toBeNull();
  });
});
