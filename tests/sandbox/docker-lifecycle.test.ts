import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('child_process', async (importOriginal) => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  const { dockerCli } = await import('../helpers/docker-cli.js');
  return { ...cp, ...dockerCli(cp) };
});

// Each CLI invocation shares the daemon's state on disk. A request accepted
// before the launcher dies can still complete after the first lookup misses.
const docker = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
process.chdir(process.env.FAKE_DOCKER);
const [op, ...args] = process.argv.slice(2);
const target = args.at(-1);
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const write = fs.writeFileSync;
const missing = () => { console.error('No such container'); process.exit(1); };
fs.appendFileSync('calls', [op, ...args].join(' ') + '\n');
if (op === 'run') {
  setTimeout(() => process.exit(1), 8000).unref();
  const name = args[args.indexOf('--name') + 1];
  const id = require('node:crypto').randomBytes(32).toString('hex');
  const owner = args.find(a => a.startsWith('codebuddy.owner='))?.split('=')[1];
  if (target === 'offline') {
    console.error('docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
    process.exit(125);
  }
  write(id, name);
  write(name + '.meta', id + ' ' + (target === 'collision' ? 'foreign' : owner));
  write(name + '.mode', target);
  if (['late', 'unconfirmed', 'lateExit'].includes(target)) {
    write(name, 'pending');
    if (target !== 'late') console.log('ready');
  }
  else if (target === 'normal') { write(name, 'removed'); console.log('ok'); process.exit(0); }
  else {
    write(name, target === 'running' ? 'running' : 'created');
    if (['failure', 'unknown', 'inspectOnce125'].includes(target)) { console.error('start failed'); process.exit(125); }
    console.log('ready');
  }
  setInterval(() => { if (read(name) === 'removed') process.exit(0); }, 10);
} else {
  const byId = /^[a-f0-9]{64}$/.test(target);
  if (op === 'rm' && !byId) { console.error('refuse rm by name'); process.exit(2); }
  const name = byId ? read(target) : target;
  const mode = read(name + '.mode');
  if (op === 'inspect') {
    if (mode === 'unknown' || !mode) process.exit(2);
    if (mode === 'inspectHang') { setInterval(() => {}, 1000); return; }
    if (mode === 'inspectOnce' || mode === 'inspectOnce125') {
      write(name + '.mode', 'ok');
      process.exit(2);
    }
    if (mode === 'malformed') { write(name + '.mode', 'ok'); console.log('partial'); return; }
  }
  const state = read(name);
  if (state === 'pending') {
    const since = name + '.since';
    if (!read(since)) write(since, String(Date.now()));
    if (read(name + '.mode') === 'unconfirmed' || Date.now() - Number(read(since)) < 1200) missing();
    write(name, 'created');
  }
  if (!state || state === 'removed') missing();
  if (op === 'inspect') {
    if (!args.includes('{{.Id}} {{index .Config.Labels "codebuddy.owner"}} {{.Name}}')) process.exit(2);
    const actual = read(name + '.mode') === 'wrongName' ? 'different' : name;
    console.log(read(name + '.meta') + ' /' + actual);
  }
  else if (op === 'kill' && state === 'running') write(name, 'removed');
  else if (op === 'rm' && args[0] === '-f' && args.length === 2) {
    if (mode === 'transient') { write(name + '.mode', 'ok'); process.exit(2); }
    if (mode === 'slowClose') { write(name, 'removed'); setTimeout(() => process.exit(0), 350); }
    else if (mode === 'hang') { setTimeout(() => process.exit(2), 7000); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
    else if (mode === 'denied') process.exit(2);
    else if (mode === 'race') { write(name, 'removed'); missing(); }
    else write(name, 'removed');
  } else process.exit(1);
}
`;

describe('Docker container lifecycle', () => {
  let dir: string;
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  beforeEach(() => {
    dir = makeTmpDir('docker-life-');
    writeFileSync(join(dir, 'docker.cjs'), docker);
    vi.stubEnv('FAKE_DOCKER', dir);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    const calls = existsSync(join(dir, 'calls')) ? read('calls') : '';
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeTestDir(dir);
    for (const call of calls.match(/^rm .*/gm) ?? []) expect(call).toMatch(/^rm -f [a-f0-9]{64}$/);
  });

  it('does not launch Docker for a pre-aborted request', async () => {
    const box = new DockerSandbox();
    const signal = AbortSignal.abort();
    expect(await box.execute('created', { signal })).toMatchObject({ exitCode: 130 });
    expect(existsSync(join(dir, 'calls'))).toBe(false);
  });

  it.each([false, true])('rechecks late creation on timeout, streaming=%s', async (streaming) => {
    const box = new DockerSandbox({ timeout: 1500 });
    const result = streaming
      ? (await box.executeStreaming('late').next()).value
      : await box.execute('late');
    if (typeof result === 'string') throw Error('unexpected output');
    expect(result.error).toMatch(/timed out/);
    expect(read(result.containerId!)).toBe('removed');
    const id = read(result.containerId! + '.meta').split(' ')[0];
    expect(read('calls')).toContain(`rm -f ${id}\n`);
  });

  it.each(['created', 'running', 'race', 'collision', 'denied', 'hang'])(
    'aborts %s',
    async (mode) => {
      const box = new DockerSandbox({ timeout: 6000 });
      const controller = new AbortController();
      const pending = box.execute(mode, { signal: controller.signal });
      const name = box.getActive()[0]!;
      await vi.waitFor(() => expect(read(name)).toMatch(/created|running/), { timeout: 3000 });
      const start = Date.now();
      controller.abort();
      expect(await pending).toMatchObject({ exitCode: 130, error: 'Command aborted by user' });
      expect(Date.now() - start).toBeLessThan(3500);
      if (mode === 'denied' || mode === 'hang') {
        expect(logger.warn).not.toHaveBeenCalled();
        expect(read('calls')).toContain('rm -f ');
        writeFileSync(join(dir, name + '.mode'), 'recovered');
        expect(await box.prune()).toBe(1);
        expect(read(name)).toBe('removed');
      } else if (mode === 'collision') {
        expect(read(name)).toBe('created');
        expect(read('calls')).not.toContain('rm -f ');
      } else {
        expect(read(name)).toBe('removed');
        expect(logger.warn).not.toHaveBeenCalled();
      }
    }
  );

  it('isolates overlapping calls and refuses unrelated names', async () => {
    const box = new DockerSandbox();
    const a = box.execute('created');
    const b = box.execute('running');
    const [first, second] = box.getActive();
    await vi.waitFor(() => expect([read(first!), read(second!)]).toEqual(['created', 'running']), {
      timeout: 3000,
    });
    expect(await box.kill('codebuddy-sandbox-unrelated')).toBe(false);
    expect(await box.kill(first!)).toBe(true);
    expect(read(first!)).toBe('removed');
    expect(read(second!)).toBe('running');
    await box.dispose();
    await Promise.all([a, b]);
    expect(read(second!)).toBe('removed');
    expect(read('calls')).not.toContain('unrelated');
  });

  it('cleans up a failed start and leaves normal auto-removal alone', async () => {
    const box = new DockerSandbox();
    const ok = await box.execute('normal');
    expect(ok).toMatchObject({ exitCode: 0, output: 'ok\n' });
    expect(read('calls').trim().split('\n')).toHaveLength(1);
    const failed = await box.execute('failure');
    expect(failed).toMatchObject({ exitCode: 125, error: 'start failed\n' });
    expect(read(failed.containerId!)).toBe('removed');
  });

  it('cleans up when the streaming consumer returns', async () => {
    const box = new DockerSandbox();
    let name = '';
    for await (const chunk of box.executeStreaming('created')) {
      name = box.getActive()[0]!;
      expect(chunk).toContain('ready');
      break;
    }
    expect(box.getActive()).toEqual([]);
    expectRemoved(name);
  });

  function expectRemoved(name: string) {
    expect(read(name)).toBe('removed');
    const id = read(name + '.meta').split(' ')[0];
    expect(read('calls')).toContain(`rm -f ${id}\n`);
  }

  function child(script: string) {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--input-type=module',
        '-e',
        `
      // This separate process has no Vitest module registry.
      import cp from 'node:child_process';
      import { registerHooks, syncBuiltinESMExports } from 'node:module';
      import { existsSync } from 'node:fs';
      // Resolve the repository's .js specifiers against the live TypeScript
      // sources without a tsx cache (service accounts can lack os.userInfo).
      const src = new URL('./src/', import.meta.url).href;
      registerHooks({
        resolve(specifier, context, next) {
          if (context.parentURL?.startsWith(src) && specifier.startsWith('.') && specifier.endsWith('.js')) {
            const ts = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
            if (existsSync(ts)) return next(ts.href, context);
          }
          return next(specifier, context);
        },
      });
      import { dockerCli } from './tests/helpers/docker-cli.ts';
      Object.assign(cp, dockerCli(cp));
      syncBuiltinESMExports();
      const { DockerSandbox } = await import('./src/sandbox/docker-sandbox.ts');
      const { logger } = await import('./src/utils/logger.ts');
      import { readFileSync, writeFileSync } from 'node:fs';
      const path = file => process.env.FAKE_DOCKER + '/' + file;
      const read = file => readFileSync(path(file), 'utf8');
      logger.warn = message => console.error('WARN', message);
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const box = new DockerSandbox();
      const start = async mode => {
        await box.executeStreaming(mode).next();
        const name = box.getActive().at(-1);
        console.log(name);
        return name;
      };
      ${script}
    `,
      ],
      { encoding: 'utf8', timeout: 8500, killSignal: 'SIGKILL' }
    );
    expect(result.error, result.stderr).toBeUndefined();
    return result;
  }

  // On Windows process.kill terminates the child directly. It cannot deliver
  // a catchable POSIX signal or report its default signal disposition.
  const signalReason = 'process.kill on Windows cannot deliver a catchable POSIX signal';
  it.for(['exit', 'SIGINT', 'SIGTERM'])('guards ownership and terminates on %s', (event, ctx) => {
    if (event !== 'exit' && process.platform === 'win32') ctx.skip(signalReason);
    const result = child(`
      await start('created');
      await new DockerSandbox().executeStreaming('collision').next();
      await new DockerSandbox().executeStreaming('wrongName').next();
      setTimeout(() => process.exit(91), 4000);
      if ('${event}' === 'exit') process.exit(0);
      else process.kill(process.pid, '${event}');
    `);
    const [own, foreign, different] = [...read('calls').matchAll(/--name (\S+)/g)].map(
      (m) => m[1]!
    );
    expectRemoved(own!);
    expect(read(foreign!)).toBe('created');
    expect(read(different!)).toBe('created');
    expect(read('calls').match(/^rm .*/gm)).toHaveLength(1);
    if (event === 'exit') expect(result.status).toBe(0);
    else expect(result.signal).toBe(event);
  });

  it.for(['SIGINT', 'SIGTERM'])('stays armed alongside another %s listener', (event, ctx) => {
    if (process.platform === 'win32') ctx.skip(signalReason);
    const result = child(`
      let calls = 0;
      process.on('${event}', () => calls++);
      new DockerSandbox();
      setTimeout(() => process.exit(92), 3000);
      for (let i = 1; i <= 2; i++) {
        const name = await start('created');
        const stopped = new Promise(resolve => box.once('container:stopped', resolve));
        process.kill(process.pid, '${event}');
        await stopped;
        if (calls !== i || read(name) !== 'removed' || process.listenerCount('${event}') !== 2)
          process.exit(93);
      }
      process.exit(42);
    `);
    expect(result.status, result.stderr).toBe(42);
  });

  it('waits for late creation on exit', () => {
    const result = child("await start('lateExit'); process.exit(0)");
    expect(result.status).toBe(0);
    expectRemoved(result.stdout.trim());
  });

  it('retains an unconfirmed interruption for exit', () => {
    const result = child(`
      const name = await start('unconfirmed');
      const before = Date.now();
      if (await box.kill(name) || Date.now() - before < 1900) process.exit(94);
      writeFileSync(path(name), 'created');
      process.exit(0);
    `);
    expect(result.status).toBe(0);
    expectRemoved(result.stdout.trim());
  });

  it.each(['transient', 'inspectOnce', 'malformed'])('retries %s during exit itself', (mode) => {
    const result = child("await start('" + mode + "'); process.exit(0)");
    expect(result.status).toBe(0);
    expectRemoved(result.stdout.trim());
    expect(result.stderr).not.toContain('WARN');
    expect(read('calls').match(/^inspect /gm)).toHaveLength(2);
  });

  it.for([
    ['exit', 'hang'],
    ['SIGINT', 'inspectHang'],
    ['SIGTERM', 'hang'],
  ])('shares the deadline on %s despite %s', ([event, mode], ctx) => {
    if (event !== 'exit' && process.platform === 'win32') ctx.skip(signalReason);
    const result = child(`
      await start('${mode}');
      await start('created');
      console.log(Date.now());
      if ('${event}' === 'exit') process.exit(0);
      else process.kill(process.pid, '${event}');
    `);
    const [blocked, other, before] = result.stdout.trim().split('\n');
    expectRemoved(other!);
    expect(read(blocked!)).toBe('created');
    expect(result.stderr.match(/WARN.*/g)).toEqual([expect.stringMatching(/timed out/)]);
    expect(Date.now() - Number(before)).toBeGreaterThanOrEqual(2900);
    expect(Date.now() - Number(before)).toBeLessThan(3600);
    expect(
      read('calls').match(new RegExp('inspect .*' + blocked, 'g'))!.length
    ).toBeGreaterThanOrEqual(4);
    if (event === 'exit') expect(result.status).toBe(0);
    else expect(result.signal).toBe(event);
  });

  it('accepts absence at exit after removal but before the client closes', () => {
    const result = child(`
      const name = await start('slowClose');
      void box.kill(name);
      for (let i = 0; i < 100 && read(name) !== 'removed'; i++) await sleep(10);
      if (read(name) !== 'removed' || !box.getActive().includes(name)) process.exit(97);
      process.exit(0);
    `);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('WARN');
    expectRemoved(result.stdout.trim());
    expect(read('calls').match(/^inspect /gm)).toHaveLength(2);
  });

  it('reports the final cause separately for each remaining container', () => {
    const result = child("await start('denied'); await start('unconfirmed'); process.exit(0)");
    const [denied, unknown] = result.stdout.trim().split('\n');
    expect(result.status).toBe(0);
    expect(result.stderr.match(/WARN/g)).toHaveLength(2);
    expect(result.stderr).toContain(denied + ': rm failed on exit');
    expect(result.stderr).toContain(unknown + ': creation not confirmed on exit');
  });

  it.each(['transient', 'inspectOnce'])('recovers %s before kill resolves', async (mode) => {
    const box = new DockerSandbox();
    await box.executeStreaming(mode).next();
    const name = box.getActive()[0]!;
    const before = Date.now();
    expect(await box.kill(name)).toBe(true);
    expect(Date.now() - before).toBeGreaterThanOrEqual(90);
    expectRemoved(name);
    expect(read('calls').match(/^inspect /gm)).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('retries inspection after a failed start without changing the result', async () => {
    const result = await new DockerSandbox().execute('inspectOnce125');
    expect(result).toMatchObject({ exitCode: 125, error: 'start failed\n' });
    expectRemoved(result.containerId!);
  });

  it('distinguishes a daemon connection failure from an ambiguous 125', () => {
    const result = child(`
      const offline = await box.execute('offline');
      const unknown = await box.execute('unknown');
      if (offline.exitCode !== 125 || unknown.exitCode !== 125) process.exit(96);
      console.log(offline.containerId, unknown.containerId);
      writeFileSync(path(unknown.containerId + '.mode'), 'ok');
      process.exit(0);
    `);
    const [offline, unknown] = result.stdout.trim().split(' ');
    expect(result.status).toBe(0);
    expectRemoved(unknown!);
    expect(result.stderr).not.toContain('WARN');
    expect(read('calls').match(new RegExp('inspect .*' + offline, 'g')) ?? []).toHaveLength(0);
  });

  it.each(['cleanup', 'command'])('recovers after a failed deferred retry via %s', (action) => {
    const result = child(`
      const name = await start('denied');
      await box.kill(name);
      const calls = () => read('calls').match(/^rm .*/gm).length;
      const before = calls();
      if (await box.prune() || calls() !== before + 1) process.exit(94);
      writeFileSync(path(name + '.mode'), 'ok');
      if (await box.prune() || calls() !== before + 1) process.exit(95);
      await sleep(600);
      if ('${action}' === 'cleanup') await new DockerSandbox().cleanup();
      else await new DockerSandbox().execute('normal');
      for (let i = 0; i < 100 && read(name) !== 'removed'; i++) await sleep(10);
      if (read(name) !== 'removed') process.exit(96);
      process.exit(0);
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('WARN');
    expectRemoved(result.stdout.trim());
  });

  it('bounds spaced retries and still tries exhausted entries on exit', () => {
    const result = child(`
      const name = await start('denied');
      await box.kill(name);
      const calls = () => read('calls').match(/^rm .*/gm).length;
      const before = calls();
      for (let i = 0; i < 4; i++) {
        await Promise.all([box.prune(), box.prune()]);
        await sleep(600);
      }
      if (calls() !== before + 3) process.exit(97);
      writeFileSync(path(name + '.mode'), 'ok');
      process.exit(0);
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('WARN');
    expectRemoved(result.stdout.trim());
  });

  it('does not make the next command wait for a blocked retry', () => {
    const result = child(`
      const name = await start('denied');
      await box.kill(name);
      writeFileSync(path(name + '.mode'), 'hang');
      const before = Date.now();
      await new DockerSandbox().execute('normal');
      if (Date.now() - before > 1000) process.exit(96);
      await sleep(2200);
      writeFileSync(path(name + '.mode'), 'ok');
      process.exit(0);
    `);
    expect(result.status).toBe(0);
    expectRemoved(result.stdout.trim());
  });

  it('refuses a different id on retry even with the same name and owner', async () => {
    const box = new DockerSandbox();
    await box.executeStreaming('denied').next();
    const name = box.getActive()[0]!;
    await box.kill(name);
    const replacement = 'b'.repeat(64);
    writeFileSync(join(dir, replacement), name);
    writeFileSync(
      join(dir, name + '.meta'),
      replacement + ' ' + read(name + '.meta').split(' ')[1]
    );
    writeFileSync(join(dir, name + '.mode'), 'ok');
    expect(await box.prune()).toBe(0);
    expect(read('calls')).not.toContain(`rm -f ${replacement}`);
    expect(read(name)).toBe('created');
  });

  it.each(['removed', 'race'])('excludes absence from prune count (%s)', async (mode) => {
    const box = new DockerSandbox();
    await box.executeStreaming('denied').next();
    const name = box.getActive()[0]!;
    await box.kill(name);
    writeFileSync(join(dir, mode === 'race' ? name + '.mode' : name), mode);
    expect(await box.prune()).toBe(0);
    expect(read(name)).toBe('removed');
  });
});
