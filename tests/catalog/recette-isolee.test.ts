import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/catalog/recette-isolee.mjs');
const roots: string[] = [];
const servers: http.Server[] = [];
const sandboxAvailable = process.platform === 'linux' && spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/', 'true']).status === 0;
// A low port needs uid 0 and CAP_NET_BIND_SERVICE inside the sandbox (unprivileged user namespaces).
const LOW_PORT_SANDBOX = ['--unshare-user', '--uid', '0', '--gid', '0', '--cap-add', 'CAP_NET_BIND_SERVICE', '--cap-add', 'CAP_SETFCAP', '--unshare-net'];
// Creating the namespace is not enough: AppArmor on Ubuntu 24.04 allows it, then withholds the capability.
const lowPortAvailable = sandboxAvailable && spawnSync('bwrap', [...LOW_PORT_SANDBOX, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--',
  process.execPath, '-e', "require('node:net').createServer().listen(80, '127.0.0.1', () => process.exit(0)).on('error', () => process.exit(1))"]).status === 0;

/** The sandbox puts its own empty /tmp over the one of the host: a recipe kept there would show through it. */
const base = /^\/tmp(\/|$)/.test(tmpdir()) ? '/var/tmp' : tmpdir();

function workspace(): string {
  const root = mkdtempSync(path.join(base, 'recette-isolee-'));
  roots.push(root);
  return root;
}

/** Asynchronous so that host services started by the test keep answering during the run. */
function recette(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function hostService(body: string): Promise<number> {
  const server = http.createServer((_request, response) => response.end(body));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const PROBE = `Promise.all(process.argv.slice(1).map(async (url) => {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); console.log(url + ' ' + r.status + ' ' + await r.text()); }
  catch (e) { console.log(url + ' injoignable ' + (e.cause?.code ?? e.name)); }
}));`;

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Checked before the sandbox: these run on every platform.
describe('isolated catalog recipe service choice', () => {
  it('refuses a service outside loopback, without an explicit port, with another protocol, and a missing service choice', async () => {
    const dir = path.join(workspace(), 'r');
    const command = ['--', process.execPath, '-e', '0'];
    expect((await recette(['--dir', dir, '--service', 'http://example.com:11434', ...command])).status).toBe(2);
    expect((await recette(['--dir', dir, '--service', 'http://127.0.0.1', ...command])).status).toBe(2);
    expect((await recette(['--dir', dir, '--service', 'ftp://127.0.0.1:8081', ...command])).status).toBe(2);
    expect((await recette(['--dir', dir, ...command])).status).toBe(2);
  });

  it('refuses port 0, a port above 65535 and credentials in the service address', async () => {
    const dir = path.join(workspace(), 'r');
    const command = ['--', process.execPath, '-e', '0'];
    for (const service of ['http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://jeton@127.0.0.1:8080', 'http://a:b@[::1]:8080']) {
      const run = await recette(['--dir', dir, '--service', service, ...command]);
      expect(run.status, service).toBe(2);
    }
  });

  it('accepts the explicit default ports 80 and 443 as a loopback service', async () => {
    for (const service of ['http://127.0.0.1:80', 'https://127.0.0.1:443', 'http://localhost:80/v1', 'http://[::1]:443']) {
      const run = await recette(['--dir', path.join(workspace(), 'r'), '--service', service, '--', process.execPath, '-e', '0']);
      expect(run.stderr, service).not.toContain('hors loopback ou sans port explicite');
      expect(run.status, `${service}\n${run.stderr}`).not.toBe(2);
    }
  });
});

/** Prints what the command can do: its uid and capabilities, binding a low port, reaching the service, writing /etc. */
const LOW_PORT_PROBE = `const fs = require('node:fs'); const net = require('node:net');
console.log('uid=' + process.getuid());
console.log('capeff=' + /CapEff:\\s*(\\w+)/.exec(fs.readFileSync('/proc/self/status', 'utf8'))[1]);
try { fs.writeFileSync('/etc/recette-port-bas', 'x'); console.log('etc=ecrit'); } catch (e) { console.log('etc=' + e.code); }
const server = net.createServer();
server.on('error', (e) => { console.log('bind81=' + e.code); reach(); });
server.listen(81, '127.0.0.1', () => { console.log('bind81=ok'); server.close(); reach(); });
function reach() {
  fetch(process.argv[1], { signal: AbortSignal.timeout(3000) })
    .then(async (r) => console.log('service=' + r.status + ' ' + await r.text()))
    .catch((e) => console.log('service=injoignable ' + (e.cause?.code ?? e.name)));
}`;

describe.skipIf(!lowPortAvailable)('isolated catalog recipe on a low port', () => {
  it('serves port 80 in the sandbox and runs the command under the operator uid without any capability', async () => {
    const dir = path.join(workspace(), 'r');
    const trace = path.join(dir, '..', 'port-bas.txt');
    // No host service on port 80 here: the bridge in the sandbox answers, the host side finds nothing.
    const run = await recette(['--dir', dir, '--service', 'http://127.0.0.1:80', '--trace', trace, '--',
      process.execPath, '-e', LOW_PORT_PROBE, 'http://127.0.0.1:80/']);
    expect(run.status, run.stderr).toBe(0);
    const operator = process.getuid?.() || 65534;
    expect(run.stdout).toContain(`uid=${operator}`);
    expect(run.stdout).toContain('capeff=0000000000000000');
    expect(run.stdout).toMatch(/etc=E(ROFS|ACCES|PERM)/);
    expect(run.stdout).toContain('bind81=EACCES');
    expect(run.stdout).not.toContain('SERVICE');
    const report = JSON.parse(readFileSync(`${trace}.recette.json`, 'utf8')) as { service: string; env: Record<string, string>; sandbox: { lowPort?: { port: number; command: { uid: number } } } };
    expect(report.service).toBe('http://127.0.0.1:80');
    expect(report.env.OPENAI_BASE_URL).toBe('http://127.0.0.1:80/v1');
    expect(report.sandbox.lowPort?.port).toBe(80);
    expect(report.sandbox.lowPort?.command.uid).toBe(operator);
  });

  it('stops with code 4 without running the command when a sandbox of the low port cannot be built', async () => {
    const root = workspace();
    // Outer sandbox: user namespaces are disabled around the recipe.
    const outer = await new Promise<number | null>((resolve) => {
      spawn('bwrap', ['--unshare-user', '--disable-userns', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', root, root, '--',
        process.execPath, SCRIPT, '--dir', path.join(root, 'r'), '--service', 'http://127.0.0.1:80', '--expect', 'X', '--',
        '/bin/sh', '-c', `touch ${path.join(root, 'externe')}`]).on('close', resolve);
    });
    expect(outer).toBe(4);
    expect(existsSync(path.join(root, 'externe'))).toBe(false);
    // Nested sandbox: the bridge is asked to mount a missing directory.
    const nested = spawnSync(process.execPath, [SCRIPT, '--pont-interne', path.join(root, 'absent.sock'), '127.0.0.1', '0',
      '--abaisser', JSON.stringify({ uid: 1000, gid: 1000, binds: [path.join(root, 'absent')], chdir: '/' }), '--',
      '/bin/sh', '-c', `touch ${path.join(root, 'imbrique')}`], { encoding: 'utf8' });
    expect(nested.status, nested.stderr).toBe(4);
    expect(nested.stderr).toContain('commande non exécutée');
    expect(existsSync(path.join(root, 'imbrique'))).toBe(false);
  });

  it('reaches a service listening on port 80, from inside a test namespace that can bind it', async () => {
    const root = workspace();
    // Harness namespace: uid 0 there may listen on port 80 for the test service, then run the recipe.
    const harness = `const http = require('node:http'); const { spawn } = require('node:child_process');
const [script, dir, probe] = process.argv.slice(1);
const server = http.createServer((_q, r) => r.end('SERVICE-PORT-80'));
server.listen(80, '127.0.0.1', () => {
  const child = spawn(process.execPath, [script, '--dir', dir, '--service', 'http://127.0.0.1:80', '--expect', 'service=200 SERVICE-PORT-80', '--',
    process.execPath, '-e', probe, 'http://127.0.0.1:80/'], { stdio: 'inherit' });
  child.on('exit', (code) => { server.close(); process.exit(code ?? 2); });
});`;
    const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn('bwrap', [...LOW_PORT_SANDBOX, '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', root, root, '--',
        process.execPath, '-e', harness, SCRIPT, path.join(root, 'r'), LOW_PORT_PROBE]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('service=200 SERVICE-PORT-80');
    expect(run.stdout).not.toContain('uid=0\n');
    expect(run.stdout).toContain('capeff=0000000000000000');
    expect(run.stdout).toContain('bind81=EACCES');
  });
});

// A bwrap that answers --version, then fails to create its namespace before running anything (ENOSPC, as with user namespaces exhausted).
const FAILING_BWRAP = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.0-faux"; exit 0; fi
echo "bwrap: Creating new namespace failed: No space left on device" >&2
exit 1
`;

describe.skipIf(process.platform !== 'linux')('isolated catalog recipe when the sandbox cannot start the command', () => {
  it.each(['none', 'haut', 'http://127.0.0.1:80'])('stops with code 4, says the command was not executed and writes no trace (service %s)', async (choice) => {
    const root = workspace();
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'bwrap'), FAILING_BWRAP, { mode: 0o755 });
    const service = choice === 'haut' ? `http://127.0.0.1:${await hostService('SERVICE')}` : choice;
    const trace = path.join(root, 'trace.txt');
    const run = await recette(['--dir', path.join(root, 'r'), '--service', service, '--trace', trace, '--expect', 'X', '--',
      '/bin/sh', '-c', `touch ${path.join(root, 'lance')}`], { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` });
    expect(run.status, run.stderr).toBe(4);
    expect(run.stderr).toContain('No space left on device');
    expect(run.stderr).toContain('commande non exécutée');
    expect(existsSync(trace)).toBe(false);
    expect(existsSync(`${trace}.recette.json`)).toBe(false);
    expect(existsSync(path.join(root, 'lance'))).toBe(false);
  });
});

describe.skipIf(!sandboxAvailable)('isolated catalog recipe', () => {
  it('stops Git at the recipe parent, drops the user bus and keeps HOME and TMPDIR inside the recipe', async () => {
    const root = workspace();
    expect(spawnSync('git', ['init', '-q', root]).status).toBe(0);
    const dir = path.join(root, 'recette');
    const trace = path.join(root, 'env.txt');
    const run = await recette(['--dir', dir, '--service', 'none', '--trace', trace, '--expect', 'CODEBUDDY_RECETTE_ISOLEE=1', '--',
      process.execPath, '-e', `const r=require('node:child_process').spawnSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'});
console.log('git=' + r.status);
console.log('bus=' + require('node:fs').existsSync('/run/user/' + process.getuid() + '/bus'));
for (const k of ['HOME','TMPDIR','OLLAMA_HOST','DOCKER_HOST','DBUS_SESSION_BUS_ADDRESS','CODEBUDDY_RECETTE_ISOLEE']) console.log(k + '=' + (process.env[k] ?? 'absent'));`]);
    expect(run.status).toBe(0);
    const out = readFileSync(trace, 'utf8');
    expect(out).toContain('git=128');
    expect(out).toContain('bus=false');
    expect(out).toContain(`HOME=${path.join(dir, 'home')}`);
    expect(out).toContain(`TMPDIR=${path.join(dir, 'tmp')}`);
    expect(out).toContain('OLLAMA_HOST=http://127.0.0.1:9');
    expect(out).toContain('DBUS_SESSION_BUS_ADDRESS=absent');
    expect(out).toMatch(/DOCKER_HOST=unix:\/\/.*docker-absent\.sock/);
    const report = JSON.parse(readFileSync(`${trace}.recette.json`, 'utf8')) as { exitCode: number; missing: string[]; stdoutSha256: string; sandbox: { network: string } };
    expect(report.exitCode).toBe(0);
    expect(report.missing).toEqual([]);
    expect(report.stdoutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.sandbox.network).toBe('unshared');
  });

  it('stops with code 4 and writes no trace when user namespaces are disabled around the recipe', async () => {
    const root = workspace();
    const trace = path.join(root, 'trace.txt');
    const code = await new Promise<number | null>((resolve) => {
      spawn('bwrap', ['--unshare-user', '--disable-userns', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', root, root, '--',
        process.execPath, SCRIPT, '--dir', path.join(root, 'r'), '--service', 'none', '--trace', trace, '--expect', 'X', '--',
        '/bin/sh', '-c', `touch ${path.join(root, 'lance')}`]).on('close', resolve);
    });
    expect(code).toBe(4);
    expect(existsSync(trace)).toBe(false);
    expect(existsSync(path.join(root, 'lance'))).toBe(false);
  });

  it('exits 3 when an expected effect is absent from the output', async () => {
    const run = await recette(['--dir', path.join(workspace(), 'r'), '--service', 'none', '--expect', 'EFFET-ABSENT', '--',
      process.execPath, '-e', 'console.log("autre sortie")']);
    expect(run.status).toBe(3);
    expect(run.stderr).toContain('"missing":["EFFET-ABSENT"]');
  });

  it('reaches no host port with none, and only the chosen loopback service otherwise', async () => {
    const chosen = await hostService('SERVICE-CHOISI');
    const neighbour = await hostService('SERVICE-VOISIN');
    const urls = [`http://127.0.0.1:${chosen}`, `http://127.0.0.1:${neighbour}`];
    const none = await recette(['--dir', path.join(workspace(), 'none'), '--service', 'none', '--', process.execPath, '-e', PROBE, ...urls]);
    expect(none.status).toBe(0);
    expect(none.stdout).toContain(`${urls[0]} injoignable`);
    expect(none.stdout).toContain(`${urls[1]} injoignable`);
    const picked = await recette(['--dir', path.join(workspace(), 'picked'), '--service', urls[0]!, '--expect', `${urls[0]}/v1`, '--',
      process.execPath, '-e', `console.log(process.env.OPENAI_BASE_URL); ${PROBE}`, ...urls]);
    expect(picked.status).toBe(0);
    expect(picked.stdout).toContain(`${urls[0]} 200 SERVICE-CHOISI`);
    expect(picked.stdout).toContain(`${urls[1]} injoignable`);
    expect(picked.stdout).not.toContain('SERVICE-VOISIN');
  });

  it('shows the command errors and gives the command an empty /dev/shm and /tmp', async () => {
    const run = await recette(['--dir', path.join(workspace(), 'r'), '--service', 'none', '--', process.execPath, '-e',
      `const fs=require('node:fs'); console.log('shm=' + fs.readdirSync('/dev/shm').length + ' tmp=' + fs.readdirSync('/tmp').length); console.error('ERREUR-VISIBLE'); process.exit(5);`]);
    expect(run.status).toBe(5);
    expect(run.stdout).toContain('shm=0 tmp=0');
    expect(run.stderr).toContain('ERREUR-VISIBLE');
  });

  it('keeps writes inside the recipe directory', async () => {
    const root = workspace();
    const outside = path.join(root, 'hors-recette.txt');
    const run = await recette(['--dir', path.join(root, 'r'), '--service', 'none', '--', process.execPath, '-e',
      `const fs=require('node:fs'); fs.writeFileSync('dedans.txt','ok'); try { fs.writeFileSync(${JSON.stringify(outside)},'x'); console.log('ecrit'); } catch (e) { console.log('refuse ' + e.code); }`]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/refuse E(ROFS|ACCES|PERM)/);
    expect(existsSync(outside)).toBe(false);
    expect(readFileSync(path.join(root, 'r', 'dedans.txt'), 'utf8')).toBe('ok');
  });
});
