import { runWindowsCommandSync, stopTimedOutChild } from '../../src/utils/child-timeout.js';
import { once } from 'node:events';
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runScriptCommand } from '../../src/scheduler/script-runner.js';
import { evaluateCronPreCheck } from '../../src/scheduler/pre-check-runner.js';
import { checkIntent } from '../../src/intents/intent-checker.js';
import { executeCode } from '../../src/tools/execute-code-runner.js';
import { buildResearchScriptJobArtifact } from '../../src/agent/research-script-job-artifact.js';
import { materializeResearchScriptJobArtifact } from '../../src/agent/research-script-job-materializer.js';
import { runMaterializedResearchScriptJob } from '../../src/agent/research-script-job-runner.js';
import { ByteRoverMemoryProvider } from '../../src/memory/adapters/cli-memory-adapters.js';
import { makeTmpDir, removeTestDirAsync, removeTmpDir } from '../helpers/tmp.js';

it.skipIf(process.platform !== 'win32').each(['cron', 'precheck', 'intent', 'code', 'research', 'memory', 'cronShell', 'precheckShell', 'codeShell', 'researchShell'])(
  '%s stops its Windows descendants before returning on timeout', async kind => {
    const dir = makeTmpDir('fixture-timeout-');
    try {
      const fixture = path.join(dir, 'parent.cjs');
      const marker = path.join(dir, 'child.pid');
      fs.writeFileSync(fixture, [
        "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 3200)'], {stdio:'inherit', windowsHide:true})",
        "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", String(child.pid))",
      ].join(';'));
      const timeoutMs = 1000;
      const command = kind.endsWith('Shell')
        ? { executable: process.env.ComSpec!, args: ['/d', '/c', 'node', fixture] }
        : { executable: process.execPath, args: [fixture] };
      const allowedExecutables = [command.executable];
      const start = Date.now();
      if (kind.startsWith('cron')) {
        expect((await runScriptCommand({ ...command, timeoutMs, allowedExecutables })).timedOut).toBe(true);
      } else if (kind.startsWith('precheck')) {
        expect((await evaluateCronPreCheck({ type: 'command', command, timeoutMs, allowedExecutables })).reason).toMatch(/timed out/);
      } else if (kind === 'intent') {
        const result = await checkIntent({
          id: 'fixture', status: 'active', title: 'fixture', createdAt: new Date().toISOString(), body: '', files: [],
          criteria: [{ desc: 'fixture', cmd: 'node parent.cjs', expectExit: 0 }],
        }, { cwd: dir, timeoutMs });
        expect(result.results[0]?.timedOut).toBe(true);
      } else if (kind.startsWith('code')) {
        const result = await executeCode(kind === 'codeShell'
          ? { code: 'node $args[0]', language: 'shell', args: [fixture], timeoutMs }
          : { code: 'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[2]))', args: [fixture], timeoutMs }, { rootDir: dir });
        expect(result.timedOut).toBe(true);
      } else if (kind.startsWith('research')) {
        const job = buildResearchScriptJobArtifact({
          command: kind === 'researchShell'
            ? { executable: 'powershell.exe', args: ['-NoProfile', '-Command', 'node script.cjs'] } : undefined,
          id: 'fixture-local', title: 'fixture', goal: 'fixture', language: 'javascript', scriptFileName: 'script.cjs',
          inputContract: {}, outputContract: {}, sandboxPolicy: { network: 'disabled', provider: 'local', timeoutMs },
        });
        await materializeResearchScriptJobArtifact(job, { rootDir: dir, inputData: {}, scriptSource: fs.readFileSync(fixture, 'utf8') });
        expect((await runMaterializedResearchScriptJob(job, { rootDir: dir, timeoutMs, allowedExecutables: ['powershell.exe'] })).timedOut).toBe(true);
      } else {
        const brvPath = path.join(dir, 'fixture.cmd');
        fs.writeFileSync(brvPath, '@node parent.cjs');
        const provider = new ByteRoverMemoryProvider({ brvPath, cwd: dir });
        const schedule = globalThis.setTimeout;
        const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
          schedule(fn, ms === 30_000 ? timeoutMs : ms, ...args)) as typeof setTimeout);
        try { expect(await provider['query']('fixture')).toBe(''); }
        finally { timer.mockRestore(); }
      }
      const elapsed = Date.now() - start;
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect.soft(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(elapsed).toBeLessThan(2800);
    } finally { removeTmpDir(dir); }
  },
);

it.skipIf(process.platform !== 'win32').each(['async', 'sync'])('stops an orphaned Windows grandchild (%s)', async kind => {
  const dir = makeTmpDir('fixture-orphan-');
  const marker = path.join(dir, 'fixture.pid');
  const fixture = path.join(dir, 'fixture.cjs');
  const stop = path.join(dir, 'fixture-stop');
  const worker = path.join(dir, 'fixture-worker.cjs');
  fs.writeFileSync(worker, [
    'const stop = ' + JSON.stringify(stop),
    "setInterval(() => { if (require('node:fs').existsSync(stop)) process.exit(0) }, 50)",
    'setTimeout(() => process.exit(0), 6000)',
  ].join(';'));
  fs.writeFileSync(fixture, [
    "const child = require('node:child_process').spawn(process.execPath, [" + JSON.stringify(worker) + "], {detached:true, stdio:'inherit', windowsHide:true})",
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", JSON.stringify([process.pid,child.pid]))",
    'child.unref()',
  ].join(';'));
  try {
    const start = Date.now();
    const result = kind === 'async'
      ? await runScriptCommand({ executable: process.execPath, args: [fixture], timeoutMs: 800 })
      : runWindowsCommandSync(process.execPath, [fixture], { timeout: 800 });
    const pids = JSON.parse(fs.readFileSync(marker, 'utf8')) as number[];
    for (const pid of pids) {
      expect.soft(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
    console.log({ kind, pids, elapsed: Date.now() - start });
    expect(Date.now() - start).toBeLessThan(2200);
    if ('timedOut' in result) expect(result.timedOut).toBe(true);
    else expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
  } finally {
    if (fs.existsSync(marker)) {
      fs.writeFileSync(stop, 'stop');
      const pids = JSON.parse(fs.readFileSync(marker, 'utf8')) as number[];
      await vi.waitFor(() => {
        for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
      });
    }
    removeTmpDir(dir);
  }
});

it.skipIf(process.platform !== 'win32')('distinguishes launch errors, overflow, exit 1 and timeout with output', () => {
  const run = (code: string, maxBuffer?: number) => runWindowsCommandSync(process.execPath, ['-e', code], { timeout: 500, maxBuffer });
  expect(run('process.exitCode = 1')).toMatchObject({ status: 1 });
  expect.soft(runWindowsCommandSync('fixture-missing.exe', [], { timeout: 500 })).toMatchObject({
    status: null, error: { code: 'ENOENT' },
  });
  const result = run("console.log('fixture-tail'); setTimeout(()=>{}, 1500)");
  expect.soft(result.stdout).toContain('fixture-tail');
  expect.soft(result).toMatchObject({ status: null, error: { code: 'ETIMEDOUT' } });
  expect.soft(run("console.log('m'.repeat(5000))", 100)).toMatchObject({ status: null, error: { code: 'ENOBUFS' } });
});

it('sends the requested signal only to a still-owned POSIX group', async () => {
  const fake = new ChildProcess();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    Object.defineProperty(fake, 'pid', { value: 12345 });
    const pending = stopTimedOutChild(fake, true, 'SIGKILL');
    fake.emit('exit', null, 'SIGKILL');
    await pending;
    expect.soft(kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
    const reaped = new ChildProcess();
    Object.defineProperties(reaped, { pid: { value: 12346 }, exitCode: { value: 0 } });
    await stopTimedOutChild(reaped, true);
    expect(kill).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    try {
      const graceful = new ChildProcess();
      Object.defineProperty(graceful, 'pid', { value: 12347 });
      let returned = false;
      const pendingStop = stopTimedOutChild(graceful, true, 'SIGTERM', 250).then(() => { returned = true; });
      const second = stopTimedOutChild(graceful).then(() => { returned = true; });
      await Promise.resolve();
      expect.soft(returned).toBe(false);
      graceful.emit('exit', 0);
      graceful.emit('close', 0);
      await Promise.all([pendingStop, second]);
      vi.advanceTimersByTime(500);
      expect(kill).toHaveBeenCalledTimes(2);
      expect(kill).toHaveBeenLastCalledWith(-12347, 'SIGTERM');
    } finally { vi.useRealTimers(); }
  } finally { Object.defineProperty(process, 'platform', platform); vi.restoreAllMocks(); }
});

it.skipIf(process.platform !== 'win32').each(['missing', 'timeout', 'denied', 'throw', 'late refusal', 'sync refusal', 'sync throw', 'available'])(
  'runs each command once, including concurrent first use (guard %s)', async mode => {
    const dir = makeTmpDir('fixture job été ');
    vi.stubEnv('TEMP', dir);
    vi.stubEnv('TMP', dir);
    const native = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const builds: string[] = [];
    const blocked = () => { throw Object.assign(new Error('fixture-denied'), { code: 'EACCES' }); };
    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      ...native,
      execFileSync(file: string, args: string[], options: { cwd: string }) {
        if (file.endsWith('csc.exe')) {
          builds.push(options.cwd);
          if (mode === 'missing') file = path.join(dir, 'fixture-missing.exe');
          if (mode === 'timeout') throw Object.assign(new Error('fixture-timeout'), { code: 'ETIMEDOUT' });
        }
        if (mode === 'denied' && file.endsWith('guard.exe')) blocked();
        return native.execFileSync(file, args, options);
      },
      spawnSync(file: string, args: string[], options: import('node:child_process').SpawnSyncOptions) {
        if (['sync throw', 'throw', 'late refusal'].includes(mode) && file.endsWith('guard.exe')) blocked();
        if (mode === 'sync refusal' && file.endsWith('guard.exe')) {
          return { pid: 0, error: Object.assign(new Error('fixture-denied'), { code: 'EPERM' }) };
        }
        return native.spawnSync(file, args, options);
      },
      spawn(file: string, args: string[], options: import('node:child_process').SpawnOptions) {
        if (mode === 'throw' && file.endsWith('guard.exe')) blocked();
        if (mode === 'late refusal' && file.endsWith('guard.exe')) {
          const child = new ChildProcess();
          Object.defineProperty(child, 'spawnfile', { value: file });
          process.nextTick(() => child.emit('error', Object.assign(new Error('fixture-denied'), { code: 'EACCES' })));
          return child;
        }
        return native.spawn(file, args, options);
      },
    }));
    try {
      const { logger } = await import('../../src/utils/logger.js');
      const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const { spawnTimed, runWindowsCommandSync, stopTimedOutChild } = await import('../../src/utils/child-timeout.js');
      const record = path.join(dir, 'runs.txt');
      const args = ['avec espace', 'été "ici"', '', 'fin\\'];
      const code = [
        "require('node:fs').appendFileSync(process.argv[1], 'x')",
        "process.stderr.write('ready')",
        "process.stdin.once('data', data => { process.stdout.write(JSON.stringify([process.argv.slice(2),String(data)])); process.exitCode = 125 })",
      ].join(';');
      async function run() {
        const child = spawnTimed(process.execPath, ['-e', code, record, ...args], { windowsHide: true });
        if (!child.pid) throw (await once(child, 'error'))[0];
        const closed = once(child, 'close');
        let output = '';
        child.stdout.on('data', data => { output += data; });
        const [ready] = await once(child.stderr, 'data');
        child.stdin.end('entrée');
        expect(String(ready)).toBe('ready');
        expect((await closed)[0]).toBe(125);
        expect(JSON.parse(output)).toEqual([args, 'entrée']);
      }
      await Promise.all([run(), run()]);
      const sync = runWindowsCommandSync(process.execPath, ['-e', code, record, ...args], { timeout: 3000, input: 'entrée' });
      expect(sync.status).toBe(125);
      expect(JSON.parse(sync.stdout)).toEqual([args, 'entrée']);
      expect(fs.readFileSync(record, 'utf8')).toBe('xxx');
      expect(builds).toHaveLength(1);
      expect(warning).toHaveBeenCalledTimes(mode === 'available' ? 0 : 1);
      if (mode !== 'available') expect(fs.existsSync(builds[0]!)).toBe(false);

      const tree = [
        "const sub = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},4000)'], {stdio:'ignore',detached:true,windowsHide:true})",
        'console.log(sub.pid)',
      ].join(';');
      if (mode === 'missing') {
        const overflow = runWindowsCommandSync(process.execPath, ['-e', "console.log('x'.repeat(512))"], { timeout: 2000, maxBuffer: 8 });
        expect(overflow.error).toMatchObject({ code: 'ENOBUFS' });
        const timed = runWindowsCommandSync(process.execPath, ['-e', tree], { timeout: 800 });
        expect(timed.error).toMatchObject({ code: 'ETIMEDOUT' });
        expect(Number(timed.stdout)).toBeGreaterThan(0);
        expect(() => process.kill(Number(timed.stdout), 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      }
      const parent = spawnTimed(process.execPath, ['-e', tree], { windowsHide: true });
      const [pid] = await once(parent.stdout, 'data');
      await stopTimedOutChild(parent);
      for (const id of [parent.pid!, Number(pid)]) {
        expect(id).toBeGreaterThan(0);
        expect(() => process.kill(id, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.doUnmock('node:child_process');
      vi.resetModules();
      await removeTestDirAsync(dir);
    }
  }, 15000,
);

const windowsOnly = it.skipIf(process.platform !== 'win32');

windowsOnly.each(['async', 'sync'].flatMap(mode => ['cwd', 'length'].map(reason => ({ mode, reason }))))(
  'keeps the guard after caller errors ($mode, $reason)', async ({ mode, reason }) => {
    vi.resetModules();
    const { spawnTimed, runWindowsCommandSync } = await import('../../src/utils/child-timeout.js');
    const { windowsJobCommand } = await import('../../src/utils/windows-job.js');
    const dir = makeTmpDir('fixture-caller-');
    try {
      const guard = windowsJobCommand(process.execPath, [], {})?.command;
      expect(guard).toBeTruthy();
      const cwd = reason === 'cwd' ? path.join(dir, 'fixture-missing') : dir;
      const args = ['-e', '', reason === 'length' ? 'x'.repeat(33000) : ''];
      const code = reason === 'cwd' ? 'ENOENT' : expect.stringMatching(/^(ENAMETOOLONG|E2BIG)$/);
      if (mode === 'async') {
        const failed = async () => {
          const child = spawnTimed(process.execPath, args, { cwd });
          expect.soft(child.spawnfile).toBe(guard);
          await once(child, 'close');
        };
        await expect(failed()).rejects.toMatchObject({ code });
      } else {
        const result = runWindowsCommandSync(process.execPath, args, { timeout: 2000, cwd });
        expect(result.error).toMatchObject({ code });
      }
      const next = spawnTimed(process.execPath, ['-e', 'console.log("fixture-ready")']);
      expect.soft(next.spawnfile).toBe(guard);
      expect((await once(next, 'close'))[0]).toBe(0);
    } finally { removeTmpDir(dir); }
  },
);

// EACCES belongs to isLaunchRefusal, unlike E2BIG. Simulate only the OS
// boundary so a healthy standalone probe is exercised on every test host.
it.each(['async', 'sync'])('keeps the guard after caller errors (%s, EACCES)', async mode => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const guard = path.join('fixture', 'guard.exe');
  const denied = Object.assign(new Error('fixture caller refused'), { code: 'EACCES' });
  const disableGuard = vi.fn(() => { throw new Error('healthy guard disabled'); });
  const probe = vi.fn((file: string, args: string[]) => {
    if (!args.length && file === guard) return { pid: 1, status: 0 };
    return { pid: 0, error: denied };
  });
  vi.resetModules();
  vi.doMock('../../src/utils/windows-job.js', () => ({
    windowsJobCommand: () => ({ command: guard, args: ['fixture.exe'], options: {}, disableGuard }),
  }));
  vi.doMock('node:child_process', async () => ({
    ...await vi.importActual<typeof import('node:child_process')>('node:child_process'),
    spawnSync: probe,
    spawn: () => { throw denied; },
  }));
  try {
    const timed = await import('../../src/utils/child-timeout.js');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    if (mode === 'async') {
      expect(() => timed.spawnTimed('fixture.exe', [], { cwd: 'denied' })).toThrow(denied);
    } else {
      expect(timed.runWindowsCommandSync('fixture.exe', [], { cwd: 'denied', timeout: 500 }).error).toBe(denied);
    }
    expect(disableGuard).not.toHaveBeenCalled();
    expect(probe).toHaveBeenLastCalledWith(guard, [], expect.objectContaining({ cwd: path.dirname(guard) }));
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.doUnmock('node:child_process');
    vi.doUnmock('../../src/utils/windows-job.js');
    vi.resetModules();
  }
});

async function directCommand() {
  vi.resetModules();
  vi.doMock('../../src/utils/windows-job.js', () => ({ windowsJobCommand: () => undefined }));
  try { return (await import('../../src/utils/child-timeout.js')).runWindowsCommandSync; }
  finally {
    vi.doUnmock('../../src/utils/windows-job.js');
    vi.resetModules();
  }
}

// Node skips --import for eval workers. Use an ESM entry point just like
// the real worker, including when simulating an abrupt exit.
function workerModule(code: string): URL {
  const source = 'import { workerData } from "node:worker_threads";' + code;
  return new URL('data:text/javascript,' + encodeURIComponent(source));
}

it('reports an unreadable worker preload without waiting for the command deadline', async () => {
  const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
  vi.doMock('node:worker_threads', () => ({
    ...threads,
    Worker: class extends threads.Worker {
      constructor(url: URL, options: import('node:worker_threads').WorkerOptions) {
        super(url, { ...options, execArgv: ['--import', new URL('./missing-preload.js', url).href] });
      }
    },
  }));
  try {
    const run = await directCommand();
    const start = performance.now();
    const result = run(process.execPath, ['-e', 'void 0'], { timeout: 4000 });
    expect.soft(result).toMatchObject({ status: null, error: { code: 'EIO' } });
    expect(performance.now() - start).toBeLessThan(4000);
  } finally { vi.doUnmock('node:worker_threads'); vi.resetModules(); }
}, 12000);

it.each(['nonzero', 'timeout'])('stops a live Windows child by handle after taskkill %s', async mode => {
  const child = new ChildProcess();
  Object.defineProperty(child, 'pid', { value: 12345 });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const spawnSync = vi.fn().mockReturnValue(mode === 'nonzero' ? { pid: 123, status: 1 }
    : { pid: 123, status: null, error: Object.assign(new Error('late'), { code: 'ETIMEDOUT' }) });
  vi.resetModules();
  vi.doMock('node:child_process', async original => ({
    ...await original<typeof import('node:child_process')>(), spawnSync,
  }));
  try {
    const timed = await import('../../src/utils/child-timeout.js');
    vi.stubEnv('SystemRoot', 'C:/Windows');
    vi.stubEnv('ProgramW6432', 'C:/Programs');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const probe = vi.spyOn(process, 'kill').mockReturnValue(true);
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    const pending = timed.stopTimedOutChild(child);
    child.emit('close');
    await pending;
    expect(spawnSync).toHaveBeenCalledOnce();
    expect(spawnSync.mock.calls[0]![0]).toMatch(/taskkill\.exe$/);
    expect(probe.mock.calls).toEqual([[child.pid, 0], [child.pid, 0]]);
    expect(kill.mock.calls).toEqual([['SIGTERM']]);
    const confirmed = new ChildProcess();
    Object.defineProperty(confirmed, 'pid', { value: 12346 });
    const direct = vi.spyOn(confirmed, 'kill').mockReturnValue(true);
    spawnSync.mockReturnValueOnce({ pid: 124, status: 0 });
    const stopped = timed.stopTimedOutChild(confirmed);
    confirmed.emit('close');
    await stopped;
    expect(direct).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.doUnmock('node:child_process');
    vi.resetModules();
  }
});

it('keeps the final pipe data when the child exits between stop and close', async () => {
  const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
  vi.doMock('node:worker_threads', () => ({
    ...threads,
    Worker: class extends threads.Worker {
      constructor(_url: URL, options: import('node:worker_threads').WorkerOptions) {
        super(workerModule([
          'const {state,port} = workerData',
          'const error = {code:"ETIMEDOUT",message:"timeout"}',
          'port.postMessage({error, stdout:"start"})',
          'Atomics.store(state,0,2); Atomics.notify(state,0)',
          // Wait until the parent has observed that the PID slot is empty.
          'for (let i=0; i<200 && Atomics.load(state,1) === 0; i++) Atomics.wait(state,1,0,5)',
          'port.postMessage({error, stdout:"start-end", stderr:"tail"})',
          'Atomics.store(state,0,1); Atomics.notify(state,0)',
        ].join(';')), options);
      }
    },
  }));
  try {
    const run = await directCommand();
    expect(run('fixture.exe', [], { timeout: 2000 })).toMatchObject({
      stdout: 'start-end', stderr: 'tail', error: { code: 'ETIMEDOUT' },
    });
  } finally { vi.doUnmock('node:worker_threads'); vi.resetModules(); }
});

it.each(['already gone', 'gone before pwsh', 'nonzero', 'timeout', 'pwsh nonzero', 'confirmed', 'worker exited'])(
  'stops the Windows termination cascade on %s', async mode => {
    const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
    const pid = 123456;
    const spawnSync = vi.fn((file: string) => {
      if ((mode === 'pwsh nonzero' || mode === 'gone before pwsh') && file.endsWith('taskkill.exe')) {
        return { error: Object.assign(new Error('missing'), { code: 'ENOENT' }), status: null };
      }
      if (mode === 'timeout') return { pid: 123, error: Object.assign(new Error('late'), { code: 'ETIMEDOUT' }), status: null };
      return { pid: 123, status: mode === 'confirmed' ? 0 : 128 };
    });
    vi.stubEnv('SystemRoot', 'C:/Windows');
    vi.stubEnv('ProgramW6432', 'C:/Programs');
    vi.doMock('node:child_process', async original => ({
      ...await original<typeof import('node:child_process')>(), spawnSync,
    }));
    vi.doMock('node:worker_threads', () => ({
      ...threads,
      Worker: class extends threads.Worker {
        constructor(_url: URL, options: import('node:worker_threads').WorkerOptions) {
          const stopping = mode === 'confirmed' || mode === 'worker exited';
          super(workerModule([
            'const {state,port} = workerData',
            'Atomics.store(state, 1, ' + pid + ')',
            stopping ? 'port.postMessage({error:{code:"ETIMEDOUT",message:"timeout"}}); Atomics.store(state,0,2); Atomics.notify(state,0)' : '',
            mode === 'confirmed' ? 'setTimeout(()=>{}, 2000)' : 'process.exit(1)',
          ].join(';')), options);
        }
      },
    }));
    try {
      const run = await directCommand();
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        if (mode === 'already gone' || (mode === 'gone before pwsh' && spawnSync.mock.calls.length)) {
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        }
        return true;
      });
      const wait = vi.spyOn(Atomics, 'wait');
      const result = run('fixture.exe', [], { timeout: 2000 });
      expect(result.error).toMatchObject({ code: ['confirmed', 'worker exited'].includes(mode) ? 'ETIMEDOUT' : 'EIO' });
      expect(spawnSync).toHaveBeenCalledTimes(mode === 'already gone' ? 0 : mode === 'pwsh nonzero' ? 2 : 1);
      expect(kill).not.toHaveBeenCalledWith(pid, 'SIGKILL');
      if (mode === 'confirmed' || mode === 'worker exited') {
        expect(wait.mock.calls.some((args, index) => args[3] === 500 && wait.mock.results[index]?.value === 'timed-out')).toBe(false);
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.doUnmock('node:child_process');
      vi.doUnmock('node:worker_threads');
      vi.resetModules();
    }
  });

it.each(['missing module', 'crash with child', 'exit without reply'])(
  'wakes the synchronous caller on worker %s', async mode => {
    const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
    // Keep the handle in this test so even a failed assertion can reap the child.
    const child = mode === 'crash with child'
      ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true })
      : undefined;
    const exited = child && once(child, 'exit');
    vi.doMock('node:worker_threads', () => ({
      ...threads,
      Worker: class extends threads.Worker {
        constructor(url: URL, options: import('node:worker_threads').WorkerOptions) {
          if (mode === 'missing module') super(new URL('./fixture-missing.js', url), options);
          else super(workerModule(child
            ? "Atomics.store(workerData.state, 1, " + child.pid + "); throw Error('crash')"
            : 'process.exit(0)'), options);
        }
      },
    }));
    try {
      const run = await directCommand();
      const start = performance.now();
      const result = run(process.execPath, [], { timeout: 4000 });
      expect.soft(result).toMatchObject({ status: null, error: { code: 'EIO' } });
      expect(performance.now() - start).toBeLessThan(4000);
      if (child) {
        expect(result.pid).toBe(child.pid);
        await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 1500 });
      }
    } finally {
      vi.doUnmock('node:worker_threads');
      vi.resetModules();
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  }, 12000);

it('keeps a direct command timeout distinct from a worker failure', async () => {
  const run = await directCommand();
  const result = run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 150 });
  expect(result).toMatchObject({ status: null, error: { code: 'ETIMEDOUT' } });
  expect(result.pid).toBeGreaterThan(0);
});

it.each(['taskkill', 'pid'])('rejects a zero close after a successful deadline stop (%s)', async mode => {
  const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
  const stopped = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const stop = vi.fn(() => {
    Atomics.store(stopped, 0, 1);
    Atomics.notify(stopped, 0);
    Atomics.wait(stopped, 0, 1, 2000);
    return true as const;
  });
  vi.doMock('node:worker_threads', () => ({
    ...threads,
    Worker: class extends threads.Worker {
      constructor(_url: URL, options: import('node:worker_threads').WorkerOptions) {
        super(workerModule(`
          const { state, port, stopped } = workerData;
          Atomics.store(state, 1, 123);
          Atomics.wait(stopped, 0, 0, 10000);
          // The direct child returned zero, but stopping the tree cut its pipes.
          port.postMessage({ pid: 123, status: 0, signal: null, stdout: 'partial' });
          Atomics.store(state, 0, 1);
          Atomics.store(stopped, 0, 2);
          Atomics.notify(stopped, 0);
        `), { ...options, workerData: { ...options.workerData, stopped } });
      }
    },
  }));
  vi.stubEnv('SystemRoot', 'C:/Windows');
  vi.doMock('node:child_process', async original => ({
    ...await original<typeof import('node:child_process')>(),
    spawnSync: () => {
      if (mode === 'pid') return { status: null, error: { code: 'ENOENT' } };
      stop();
      return { pid: 456, status: 0 };
    },
  }));
  try {
    const run = await directCommand();
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => signal === 0 || stop());
    const result = run('fixture.exe', [], { timeout: 100 });
    expect(stop).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: null, stdout: 'partial', error: { code: 'ETIMEDOUT' } });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:worker_threads');
    vi.resetModules();
  }
}, 12_000);

it.each(['handle stop', 'clean exit', 'clean exit during stop'])('distinguishes a late reply at the parent deadline (%s)', async mode => {
  const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
  vi.doMock('node:worker_threads', () => ({
    ...threads,
    Worker: class extends threads.Worker {
      constructor(_url: URL, options: import('node:worker_threads').WorkerOptions) {
        super(workerModule(mode === 'clean exit' ? `
          const { state, port } = workerData;
          Atomics.store(state, 1, 0);
          port.postMessage({ pid: 123, status: 0, signal: null, stdout: 'ok' });
          // Pause between posting the close result and publishing completion.
          Atomics.wait(state, 0, 0, 10000);
        ` : `
          const { state, port } = workerData;
          Atomics.store(state, 1, 123);
          port.once('message', message => {
            if (message !== 'kill') return;
            port.postMessage(${mode === 'handle stop'
              ? "{ pid: 123, status: null, signal: 'SIGKILL', stdout: 'partial' }"
              : "{ pid: 123, status: 0, signal: null, stdout: 'ok' }"});
            Atomics.store(state, 0, 1);
            Atomics.notify(state, 0);
          });
        `), options);
      }
    },
  }));
  vi.stubEnv('SystemRoot', process.env.SystemRoot || 'C:/Windows');
  vi.doMock('node:child_process', async original => ({
    ...await original<typeof import('node:child_process')>(), spawnSync: () => ({ pid: 456, status: 1 }),
  }));
  try {
    const run = await directCommand();
    vi.spyOn(process, 'kill').mockReturnValue(true);
    const result = run('fixture.exe', [], { timeout: 100 });
    if (mode === 'handle stop') {
      expect(result).toMatchObject({ signal: 'SIGKILL', stdout: 'partial', error: { code: 'ETIMEDOUT' } });
    } else {
      expect(result).toMatchObject({ status: 0, signal: null, stdout: 'ok' });
      expect(result.error).toBeUndefined();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:worker_threads');
    vi.resetModules();
  }
}, 12_000);

it('uses the worker handle after a failed tree stop and only falls back to the PID if both tools are missing', async () => {
  const missing = { status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) };
  const spawnSync = vi.fn().mockReturnValueOnce({ pid: 123, status: 1 }).mockReturnValue(missing);
  vi.stubEnv('SystemRoot', 'C:/Windows');
  vi.stubEnv('ProgramW6432', 'C:/Programs');
  vi.doMock('node:child_process', async original => ({
    ...await original<typeof import('node:child_process')>(), spawnSync,
  }));
  try {
    const run = await directCommand();
    const kill = vi.spyOn(process, 'kill');
    for (const byHandle of [true, false]) {
      // The fixture exits on its own even if termination regresses.
      const result = run(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { timeout: 250 });
      expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
      expect(result.pid).toBeGreaterThan(0);
      expect(spawnSync.mock.calls.map(([bin]) => path.basename(bin))).toEqual(
        byHandle ? ['taskkill.exe'] : ['taskkill.exe', 'pwsh.exe']);
      expect(kill.mock.calls.some(([, signal]) => signal === 'SIGKILL')).toBe(!byHandle);
      expect(() => process.kill(result.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      spawnSync.mockClear();
      kill.mockClear();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.doUnmock('node:child_process');
    vi.resetModules();
  }
});

windowsOnly.each(['direct', 'guard'])('keeps a clean exit with unread stdin (%s)', async mode => {
  const run = mode === 'direct' ? await directCommand() : runWindowsCommandSync;
  const input = 'x'.repeat(4 * 1024 * 1024);
  const result = run(process.execPath, ['-e', 'process.stdout.write("fixture-summary")'], { input, timeout: 3000 });
  expect(result.error).toBeUndefined();
  expect(result).toMatchObject({ status: 0, stdout: 'fixture-summary', signal: null });
});

windowsOnly('reports ENOBUFS and both streams when a pipe outlives the parent', async () => {
  const run = await directCommand();
  const dir = makeTmpDir('fixture-pipe-');
  try {
    fs.writeFileSync(path.join(dir, 'holder.cjs'),
      'require("node:fs").writeFileSync("holder.pid", String(process.pid));' +
      'setTimeout(() => process.stdout.write("x".repeat(256)), 300); setTimeout(() => {}, 1600)');
    fs.writeFileSync(path.join(dir, 'parent.cmd'), [
      '@echo off', 'echo fixture-out', 'echo fixture-err 1>&2', 'start "" /b node holder.cjs',
    ].join('\r\n'));
    const result = run(process.env.ComSpec!, ['/d', '/c', 'parent.cmd'], { cwd: dir, timeout: 3000, maxBuffer: 32 });
    expect(result).toMatchObject({
      status: null, error: { code: 'ENOBUFS' }, stdout: 'fixture-out\r\n'.padEnd(32, 'x'), stderr: 'fixture-err \r\n',
    });
    expect(result.pid).toBeGreaterThan(0);
  } finally {
    const marker = path.join(dir, 'holder.pid');
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2400 });
    }
    await removeTestDirAsync(dir);
  }
});

windowsOnly('cancels a delayed Worker before it can launch a command', async () => {
  const threads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
  const dir = makeTmpDir('fixture-late-');
  const marker = path.join(dir, 'fixture.pid');
  const timeout = 800;
  const loaded = new Int32Array(new SharedArrayBuffer(4));
  vi.doMock('node:worker_threads', () => ({
    ...threads,
    Worker: class extends threads.Worker {
      constructor(url: URL, options: import('node:worker_threads').WorkerOptions) {
        const start = Date.now() + timeout + 2100;
        super(workerModule([
          'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ' + start + ' - Date.now())',
          'import(' + JSON.stringify(url.href) + ').then(() => Atomics.store(workerData.loaded, 0, 1))',
        ].join(';')), { ...options, workerData: { ...options.workerData, loaded } });
      }
    },
  }));
  try {
    const run = await directCommand();
    const code = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(()=>{},3000)";
    const result = run(process.execPath, ['-e', code, marker], { timeout });
    expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      expect.soft(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
    expect(Atomics.load(loaded, 0)).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    vi.doUnmock('node:worker_threads');
    vi.resetModules();
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      try { process.kill(pid); } catch { /* already stopped */ }
    }
    removeTmpDir(dir);
  }
}, 10000);

it('refuses an unsupervised Windows launch when the caller requires a job', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  vi.resetModules();
  vi.doMock('../../src/utils/windows-job.js', () => ({ windowsJobCommand: () => undefined }));
  const spawn = vi.fn();
  vi.doMock('node:child_process', async original => ({
    ...await original<typeof import('node:child_process')>(), spawn,
  }));
  try {
    const { spawnTimed } = await import('../../src/utils/child-timeout.js');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(() => spawnTimed('fixture.exe', [], {}, true)).toThrow(/job supervision unavailable/);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.doUnmock('node:child_process');
    vi.doUnmock('../../src/utils/windows-job.js');
    vi.resetModules();
  }
});

it('stops the live Windows guard by handle and leaves a reaped PID alone', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const guard = new ChildProcess();
  const external = vi.fn();
  const kill = vi.spyOn(guard, 'kill').mockImplementation(() => {
    guard.emit('close', null, 'SIGTERM');
    return true;
  });
  Object.defineProperty(guard, 'pid', { value: 12345 });
  vi.resetModules();
  vi.doMock('../../src/utils/windows-job.js', () => ({
    windowsJobCommand: () => ({ command: 'guard.exe', args: ['fixture.exe'], options: {} }),
  }));
  vi.doMock('node:child_process', async original => ({
    ...await original<typeof import('node:child_process')>(), spawn: () => guard, spawnSync: external,
  }));
  try {
    const timed = await import('../../src/utils/child-timeout.js');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const supervised = timed.spawnTimed('fixture.exe', [], {}, true);
    expect(supervised).toBe(guard);
    await timed.stopTimedOutChild(supervised);
    expect(kill).toHaveBeenCalledOnce();
    expect(external).not.toHaveBeenCalled();
    const reaped = new ChildProcess();
    Object.defineProperties(reaped, { pid: { value: 12345 }, exitCode: { value: 0 } });
    const stale = vi.spyOn(reaped, 'kill');
    await timed.stopTimedOutChild(reaped);
    expect(stale).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.doUnmock('node:child_process');
    vi.doUnmock('../../src/utils/windows-job.js');
    vi.restoreAllMocks();
    vi.resetModules();
  }
});

it('releases a child without a PID without scheduling escalation', async () => {
  vi.useFakeTimers();
  try {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    await stopTimedOutChild(child, false, 'SIGTERM', 100);
    vi.advanceTimersByTime(200);
    expect(kill).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});
