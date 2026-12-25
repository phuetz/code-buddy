// @vitest-environment node
import { createHmac } from 'node:crypto';
import { connect } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { navPortCandidates } from '../src/main/nav-server-bind';

vi.setConfig({ testTimeout: 30000 });
const logs = vi.hoisted(() => vi.fn());
vi.mock('../src/main/utils/logger', () => ({ log: logs, logWarn: logs, logError: logs }));
const profile = mkdtempSync(join(tmpdir(), 'nav-test-'));
const state = { activeSessionId: 'test', sessionCount: 2 };
const getWindow = vi.fn(() => ({
  isDestroyed: () => false,
  webContents: { executeJavaScript: async () => JSON.stringify(state) },
}) as never);
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function watchOutputs() {
  const spies = (['log', 'error', 'warn', 'info', 'debug', 'trace', 'dir'] as const)
    .map(key => vi.spyOn(console, key).mockImplementation(() => {}));
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return (token: string) => [logs, ...spies, stdout, stderr].some(spy =>
    spy.mock.calls.some(args => args.some(arg =>
      (Buffer.isBuffer(arg) ? arg.toString() : inspect(arg, { depth: null, maxStringLength: null })).includes(token)
    ))
  );
}

async function launch(dir = profile) {
  vi.resetModules();
  const nav = await import('../src/main/nav-server');
  stops.push(nav.stopNavServer);
  const before = logs.mock.calls.length;
  nav.startNavServer(getWindow, dir);
  await vi.waitFor(() => expect(logs.mock.calls.slice(before).some(([s]) => s.includes('Listening'))).toBe(true), { timeout: 12000 });
  const line = logs.mock.calls.filter(([s]) => s.includes('Listening')).at(-1)![0];
  const port = Number(line.split(':').at(-1));

  const file = join(dir, 'nav-status-' + port + '.json');
  const url = 'http://127.0.0.1:' + port + '/status';
  const request = (token: string) => fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  return { port, file, url, request, stop: nav.stopNavServer };
}
async function client(dir: string, port: number) {
  return (await promisify(execFile)(process.execPath, ['scripts/nav-status.mjs', dir, String(port)], {
    encoding: 'utf8',
  })).stdout;
}
it('rejects missing and wrong credentials before window access and preserves request checks', async () => {
  const { url, request } = await launch();
  expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  expect((await fetch(url, { headers: { Origin: 'https://example.org' } })).status).toBe(403);
  for (const reply of [await fetch(url), await request('0'.repeat(64))]) {
    expect(reply.status).toBe(401);
    expect(Object.keys(await reply.json()).sort()).toEqual(['error', 'ok']);
  }
  expect(getWindow).not.toHaveBeenCalled();
});
it('rotates on restart, preserves state and keeps credentials out of logs', async () => {
  const leaked = watchOutputs();
  const first = await launch();
  const { token, port } = JSON.parse(readFileSync(first.file, 'utf8'));
  expect(port).toBe(first.port);
  if (process.platform !== 'win32') expect(statSync(first.file).mode & 0o777).toBe(0o600);
  if (process.platform === 'win32') {
    const { windowsPowerShell } = await import('../src/main/nav-credentials');
    const { stdout } = await promisify(execFile)(windowsPowerShell(process.env), ['-NoProfile', '-Command', `
      $acl = Get-Acl -LiteralPath $env:NAV_TEST_PATH
      $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference -eq [Security.Principal.WindowsIdentity]::GetCurrent().User
    `], { env: { ...process.env, NAV_TEST_PATH: first.file } });
    expect(stdout.trim()).toBe('True');
  }
  expect(JSON.parse(await client(profile, port))).toEqual({ ok: true, page: 'session', ...state });
  first.stop();
  const second = await launch();
  expect(second.port).toBe(port);
  expect((await second.request(token)).status).toBe(401);
  expect(leaked(token)).toBe(false);
  expect(leaked(JSON.parse(readFileSync(second.file, 'utf8')).token)).toBe(false);
});
it('keeps independent instances on occupied ports', async () => {
  const a = await launch();
  const b = await launch();
  expect(b.port).toBeGreaterThan(a.port);
  const ta = JSON.parse(readFileSync(a.file, 'utf8')).token;
  const tb = JSON.parse(readFileSync(b.file, 'utf8')).token;
  expect((await b.request(ta)).status).toBe(401);
  expect((await a.request(ta)).status).toBe(200);
  a.stop();
  expect((await b.request(tb)).status).toBe(200);
});
it('reports missing and damaged files without echoing content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nav-client-'));
  await expect(client(dir, 19888)).rejects.toThrow(/État Cowork indisponible/);
  writeFileSync(join(dir, 'nav-status-19888.json'), '{broken', { mode: 0o600 });
  await expect(client(dir, 19888)).rejects.toThrow(/État Cowork indisponible/);
});
it.skipIf(process.platform === 'win32')('does not follow a symbolic link', async () => {
  const target = join(profile, 'canary');
  writeFileSync(target, 'unchanged');
  const dir = mkdtempSync(join(tmpdir(), 'nav-links-'));
  for (const port of navPortCandidates()) symlinkSync(target, join(dir, 'nav-status-' + port + '.json'));
  await expect(client(dir, 19888)).rejects.toThrow(/État Cowork indisponible/);
  const nav = await import('../src/main/nav-server');
  stops.push(nav.stopNavServer);
  nav.startNavServer(getWindow, dir);
  await vi.waitFor(() => expect(logs).toHaveBeenCalled());
  await vi.waitFor(() => expect(navPortCandidates().some(port => statSync(join(dir, 'nav-status-' + port + '.json')).size > 10)).toBe(true));
  expect(readFileSync(target, 'utf8')).toBe('unchanged');
});

it('withholds credentials from a different service on a stale port', async () => {
  const instance = await launch();
  instance.stop();
  let requests = 0;
  let receivedBearer = false;
  const replacement = createServer((req, res) => {
    requests++;
    receivedBearer ||= !!req.headers.authorization;
    res.writeHead(401);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    replacement.once('error', reject);
    replacement.listen(instance.port, '127.0.0.1', resolve);
  });
  try {
    await expect(client(profile, instance.port)).rejects.toThrow(/État Cowork indisponible/);
    expect(requests).toBe(1);
    expect(receivedBearer).toBe(false);
  } finally {
    replacement.close();
  }
});

it('rejects duplicate Authorization fields before window access', async () => {
  const { port, file } = await launch();
  const { token } = JSON.parse(readFileSync(file, 'utf8'));
  const status = await new Promise<number>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        'GET /status HTTP/1.1', 'Host: 127.0.0.1', 'Connection: close',
        'Authorization: Bearer ' + token, 'aUtHoRiZaTiOn: Bearer invalid', '', '',
      ].join('\r\n'));
    });
    let response = '';
    socket.on('data', chunk => { response += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve(Number(response.split(' ')[1])));
  });
  expect(status).toBe(401);
  expect(getWindow).not.toHaveBeenCalled();
});

it('binds the proof to the Cowork status protocol', async () => {
  const { url, file } = await launch();
  const { token } = JSON.parse(readFileSync(file, 'utf8'));
  const nonce = 'a'.repeat(64);
  const reply = await fetch(url, { headers: { 'X-Nav-Challenge': nonce } });
  const expected = createHmac('sha256', token).update('cowork/status/v1:' + nonce).digest('hex');
  expect(reply.status).toBe(401);
  expect(reply.headers.get('x-nav-proof') === expected).toBe(true);
});

it('rejects a proof with a non-hex suffix before sending credentials', async () => {
  const { port, file, stop } = await launch();
  const { token } = JSON.parse(readFileSync(file, 'utf8'));
  stop();
  let received = false;
  let domain = '';
  const responder = createServer((req, res) => {
    received ||= !!req.headers.authorization;
    const proof = createHmac('sha256', token).update(domain + req.headers['x-nav-challenge']).digest('hex');
    res.writeHead(401, { 'X-Nav-Proof': proof + '!' });
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    responder.once('error', reject);
    responder.listen(port, '127.0.0.1', resolve);
  });
  try {
    for (domain of ['', 'cowork/status/v1:']) {
      await expect(client(profile, port)).rejects.toThrow(/État Cowork indisponible/);
    }
    expect(received).toBe(false);
  } finally {
    responder.close();
  }
});

it('fails the smoke check until the renderer bridge is ready', async () => {
  const { port, file, request } = await launch();
  const { token } = JSON.parse(readFileSync(file, 'utf8'));
  const pending = {
    isDestroyed: () => false,
    webContents: { executeJavaScript: async () => '{}' },
  } as never;
  getWindow.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
  const response = await request(token);
  await expect(client(profile, port)).rejects.toThrow(/État Cowork indisponible/);
  expect(response.status).toBe(503);
  expect(JSON.parse(await client(profile, port))).toEqual({ ok: true, page: 'session', ...state });
});

it('yields the event loop during credential publication, including the Windows ACL', async () => {
  const { publishNavCredentials } = await import('../src/main/nav-credentials');
  const dir = mkdtempSync(join(tmpdir(), 'nav-loop-'));
  let turns = 0;
  let previous = performance.now();
  let longest = 0;
  function tick() {
    const now = performance.now();
    longest = Math.max(longest, now - previous);
    previous = now;
    turns++;
  }
  const timer = setInterval(tick, 20);
  let immediate = false;
  setImmediate(() => { immediate = true; });
  try {
    await publishNavCredentials(dir, 19888, '0'.repeat(64));
    if (process.platform === 'win32') {
      tick();
      expect(turns).toBeGreaterThan(1);
      expect(longest).toBeLessThan(500);
    }
    expect(immediate).toBe(true);
  } finally {
    clearInterval(timer);
  }
});

it('cancels a delayed publication before restart on the same port', async () => {
  vi.resetModules();
  const credentials = await import('../src/main/nav-credentials');
  const original = credentials.publishNavCredentials;
  let release!: () => void;
  let entered!: (port: number) => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bound = new Promise<number>(resolve => { entered = resolve; });
  const delayed = vi.spyOn(credentials, 'publishNavCredentials').mockImplementationOnce(async (...args) => {
    entered(args[1]);
    await gate;
    return original(...args);
  });
  const dir = mkdtempSync(join(tmpdir(), 'nav-race-'));
  const nav = await import('../src/main/nav-server');
  stops.push(nav.stopNavServer);
  nav.startNavServer(getWindow, dir);
  const port = await bound;
  const first = delayed.mock.results[0]!.value;
  const reply = await new Promise<{ status: number | undefined; proof: boolean }>((resolve, reject) => {
    get({ host: '127.0.0.1', port, path: '/status', agent: false,
      headers: { 'X-Nav-Challenge': 'a'.repeat(64) } }, res => {
      res.resume();
      resolve({ status: res.statusCode, proof: !!res.headers['x-nav-proof'] });
    }).on('error', reject);
  });
  nav.stopNavServer();
  nav.startNavServer(getWindow, dir);
  const file = join(dir, 'nav-status-' + port + '.json');
  try {
    await vi.waitFor(() => expect(statSync(file).size).toBeGreaterThan(0), { timeout: 12000 });
  } finally {
    release();
    await first;
  }
  expect(JSON.parse(readFileSync(file, 'utf8')).token === delayed.mock.calls[1]![2]).toBe(true);
  expect(reply.status).toBe(401);
  expect(reply.proof).toBe(false);
  expect(logs.mock.calls.filter(([s]) => s.includes('Listening')).length).toBe(1);
});

it.skipIf(process.platform === 'win32')('explains why a group-writable profile cannot publish credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nav-group-'));
  chmodSync(dir, 0o775);
  const { url } = await launch(dir);
  const reply = await fetch(url, { headers: { 'X-Nav-Challenge': 'a'.repeat(64) } });
  expect(reply.status).toBe(401);
  expect(reply.headers.has('x-nav-proof')).toBe(false);
  expect(logs.mock.calls.some(([s]) => s.includes('unsafe profile'))).toBe(true);
  expect(readdirSync(dir)).toHaveLength(0);
});

it('closes status, retires only its own staging file and logs a safe reason on rename failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nav-failure-'));
  for (const port of navPortCandidates()) mkdirSync(join(dir, 'nav-status-' + port + '.json'));
  const other = join(dir, 'nav-status-19888.json.' + 'b'.repeat(32));
  writeFileSync(other, 'other');
  vi.resetModules();
  const credentials = await import('../src/main/nav-credentials');
  const attempt = vi.spyOn(credentials, 'publishNavCredentials');
  const nav = await import('../src/main/nav-server');
  stops.push(nav.stopNavServer);
  const leaked = watchOutputs();
  nav.startNavServer(getWindow, dir);
  await vi.waitFor(() => expect(logs.mock.calls.some(([s]) => s.includes('Listening'))).toBe(true),
    { timeout: 12000 });
  const [, port, token] = attempt.mock.calls[0]!;
  const reply = await fetch('http://127.0.0.1:' + port + '/status', {
    headers: { Authorization: 'Bearer ' + token },
  });
  expect(leaked(token)).toBe(false);
  expect(readFileSync(other, 'utf8')).toBe('other');
  expect(readdirSync(dir).filter(name => name.includes('.json.')).length).toBe(1);
  expect(reply.status).toBe(401);
  expect(getWindow).not.toHaveBeenCalled();
  expect(logs.mock.calls.some(([s]) => s.includes('rename'))).toBe(true);
});

it('resolves a fully qualified Windows root before starting PowerShell', async () => {
  const { windowsPowerShell } = await import('../src/main/nav-credentials');
  const tail = '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  expect(windowsPowerShell({ SystemRoot: 'C:\\Windows', WINDIR: 'D:\\Win' })).toBe('C:\\Windows' + tail);
  expect(windowsPowerShell({ WINDIR: 'D:\\Win' })).toBe('D:\\Win' + tail);
  expect(() => windowsPowerShell({ SystemRoot: 'C:relative' })).toThrow();
  expect(() => windowsPowerShell({ WINDIR: '\\Windows' })).toThrow();
});

it('retires a partially written staging file after a disk error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nav-partial-'));
  vi.resetModules();
  vi.doMock('node:fs', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs')>();
    return {
      ...fs,
      writeFileSync(fd: number, data: string) {
        fs.writeFileSync(fd, data.slice(0, -4));
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    };
  });
  try {
    const { publishNavCredentials } = await import('../src/main/nav-credentials');
    await expect(publishNavCredentials(dir, 19888, '0'.repeat(64))).rejects.toThrow('write');
    expect(readdirSync(dir)).toHaveLength(0);
  } finally {
    vi.doUnmock('node:fs');
    vi.resetModules();
  }
});

it.runIf(process.platform === 'win32')('retires the empty staging file when Windows ACL setup fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nav-acl-'));
  const { publishNavCredentials } = await import('../src/main/nav-credentials');
  vi.stubEnv('SystemRoot', 'relative');
  try {
    await expect(publishNavCredentials(dir, 19888, '0'.repeat(64))).rejects.toThrow('Windows ACL');
    expect(readdirSync(dir)).toHaveLength(0);
  } finally {
    vi.unstubAllEnvs();
  }
});
