import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceNodeManager } from '../../src/nodes/device-node.js';
import { LinuxCommands } from '../../src/nodes/platform-commands.js';
import type { DeviceTransport } from '../../src/nodes/transports/base-transport.js';
import { LocalTransport } from '../../src/nodes/transports/local-transport.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const roots: string[] = [];
function fixtureRoot() {
  const root = makeTmpDir('devices-review-');
  roots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(root);
  }
});

function addTransport(manager: DeviceNodeManager, type: DeviceTransport['type'] = 'ssh') {
  const transport = {
    type,
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    execute: vi.fn(async () => ({ exitCode: 0, stdout: 'Linux', stderr: '' })),
    getCapabilities: vi.fn(async (): ReturnType<DeviceTransport['getCapabilities']> => ['system_run', 'screenshot']),
    isConnected: vi.fn(() => true),
    uploadFile: vi.fn(async (_local: string, _remote: string) => {}),
    downloadFile: vi.fn(async (_remote: string, _local: string) => {}),
  };
  vi.spyOn(manager as unknown as { createTransport(): Promise<DeviceTransport> }, 'createTransport').mockResolvedValue(transport);
  return transport;
}

it('keeps an unsuccessful pairing out of memory and the persistent list', async () => {
  const store = path.join(fixtureRoot(), 'devices.json');
  mkdirSync(store);
  const manager = new DeviceNodeManager(store);
  const transport = addTransport(manager);

  await expect(manager.pairDevice('fixture', 'QA', 'ssh')).rejects.toThrow(/device store/i);
  expect(transport.disconnect).toHaveBeenCalledOnce();
  expect(manager.listDevices()).toEqual([]);
});

it('copies a remote capture before returning the local path', async () => {
  const root = fixtureRoot();
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('TEMP', root);
  vi.stubEnv('TMP', root);
  const manager = new DeviceNodeManager(path.join(root, 'devices.json'));
  const transport = addTransport(manager);
  const remoteFixture = path.join(root, 'remote-fixture');
  writeFileSync(remoteFixture, 'remote frame');
  transport.downloadFile.mockImplementation(async (remote, local) => {
    expect(remote).toMatch(/^\/tmp\/screenshot-.*\.png$/);
    expect(existsSync(local)).toBe(false);
    copyFileSync(remoteFixture, local);
  });
  await manager.pairDevice('fixture', 'QA', 'ssh');

  const local = await manager.screenshot('fixture');
  expect(local && readFileSync(local, 'utf8')).toBe('remote frame');
  expect(transport.downloadFile).toHaveBeenCalledOnce();
  transport.downloadFile.mockRejectedValueOnce(new Error('transfer failed'));
  await expect(manager.screenshot('fixture')).resolves.toBeNull();
});

it('collects an Android screenshot from the device shell temporary directory', async () => {
  const root = fixtureRoot();
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('TEMP', root);
  vi.stubEnv('TMP', root);
  const manager = new DeviceNodeManager(path.join(root, 'devices.json'));
  const transport = addTransport(manager, 'adb');
  await manager.pairDevice('phone', 'fixture phone', 'adb');
  transport.execute.mockResolvedValueOnce({ exitCode: 0, stdout: '/shell/tmp', stderr: '' });
  transport.downloadFile.mockImplementation(async (remote, local) => {
    expect(remote).toMatch(/^\/shell\/tmp\/screenshot-phone-.*\.png$/);
    writeFileSync(local, 'android frame');
  });

  const file = await manager.screenshot('phone');
  expect(file && readFileSync(file, 'utf8')).toBe('android frame');
  expect(transport.execute).toHaveBeenNthCalledWith(1, 'printf "%s" "$TMPDIR"');
  expect(transport.execute).toHaveBeenNthCalledWith(2, expect.stringContaining("screencap -p '/shell/tmp/"));

  transport.execute.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' });
  await expect(manager.screenshot('phone')).resolves.toBeNull();
  expect(transport.downloadFile).toHaveBeenCalledOnce();
});

it('rechecks the stored pairing after a pending connection', async () => {
  const store = path.join(fixtureRoot(), 'devices.json');
  const setup = new DeviceNodeManager(store);
  addTransport(setup);
  await setup.pairDevice('fixture', 'QA', 'ssh');

  const manager = new DeviceNodeManager(store);
  const transport = addTransport(manager);
  let release!: () => void;
  transport.connect.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const running = manager.systemRun('fixture', 'printf fixture');
  await vi.waitFor(() => expect(transport.connect).toHaveBeenCalledOnce());
  const removed = new DeviceNodeManager(store).unpairDevice('fixture');
  release();

  expect(removed).toBe(true);
  await expect(running).resolves.toBeNull();
  expect(transport.execute).not.toHaveBeenCalled();
});

it('drops camera capture claims when reading an existing Android pairing', () => {
  const store = path.join(fixtureRoot(), 'devices.json');
  writeFileSync(store, JSON.stringify({
    version: 1,
    devices: [{
      id: 'legacy', name: 'legacy', paired: true, transportType: 'adb', type: 'android', lastSeen: 1,
      capabilities: ['camera', 'camera_snap', 'screenshot', 'system_run'],
    }],
  }));

  expect(new DeviceNodeManager(store).getDevice('legacy')?.capabilities).toEqual(['screenshot', 'system_run']);
});

it('keeps capture fallbacks and uses the selected X11 display for recordings', () => {
  expect(LinuxCommands.screenshot('frame.png')).toMatch(/scrot.*\|\|.*import -window root frame.png/);
  expect(LinuxCommands.screenRecord('clip.mp4', 2)).toContain('-i "$DISPLAY"');
});

it.skipIf(process.platform === 'win32').each(['timeout', 'disconnect'])(
  'terminates a descendant that ignores SIGTERM on %s', async reason => {
    const root = fixtureRoot();
    const script = path.join(root, 'child.cjs');
    const ready = path.join(root, 'ready');
    const late = path.join(root, 'late');
    writeFileSync(script, `
      const { writeFileSync } = require('node:fs');
      process.on('SIGTERM', () => {});
      writeFileSync(${JSON.stringify(ready)}, 'ready');
      setTimeout(() => writeFileSync(${JSON.stringify(late)}, 'escaped'), 1800);
    `);
    const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    const transport = new LocalTransport();
    await transport.connect();
    const command = `${quote(process.execPath)} ${quote(script)} & trap 'exit 143' TERM; wait`;
    const execution = transport.execute(command, { timeout: reason === 'timeout' ? 1000 : 5000 });
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
      if (reason === 'disconnect') await transport.disconnect();
      const result = await execution;
      expect(result.exitCode).toBe(reason === 'timeout' ? 124 : 130);
      await new Promise(resolve => setTimeout(resolve, 1900));
      expect(existsSync(late)).toBe(false);
    } finally {
      await transport.disconnect();
    }
  },
  12_000,
);
