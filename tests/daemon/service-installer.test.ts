/**
 * ServiceInstaller.control() — start/stop/restart of the installed service.
 *
 * homedir() is redirected to a temp dir so the "installed" check reads a unit
 * file we own, and execSync is mocked so no real systemctl/launchctl runs.
 */
import * as fs from 'fs/promises';
import * as path from 'path';

const realOs = await vi.importActual<typeof import('os')>('os');
const tmpHome = await fs.mkdtemp(path.join(realOs.tmpdir(), 'svc-installer-test-'));

const currentPlatform = { value: 'linux' };
const execSyncMock = jest.fn().mockReturnValue('');

// Partial mock: systemctl/launchctl never run, but systemd-analyze can.
jest.mock('child_process', async () => ({
  ...(await vi.importActual<typeof import('child_process')>('child_process')),
  execSync: (...args: unknown[]) => execSyncMock(...args),
}));

jest.mock('os', () => ({
  homedir: () => tmpHome,
  platform: () => currentPlatform.value,
  tmpdir: () => realOs.tmpdir(),
}));

const { ServiceInstaller, RELIABLE_SYSTEMD_LIMITS } = await import('../../src/daemon/service-installer.js');
const { spawnSync } = await vi.importActual<typeof import('child_process')>('child_process');

const hasSystemdAnalyze = spawnSync('systemd-analyze', ['--version'], { env: { PATH: process.env.PATH ?? '' } }).status === 0;
const lingerOn = async () => ({ status: 'enabled' as const, instruction: 'If desired, an administrator can run: loginctl enable-linger 1000' });
const reliableDeps = { assertNotifyBinary: async () => {}, diagnoseLinger: lingerOn };
const systemctlCalls = () => execSyncMock.mock.calls.map((c) => String(c[0])).filter((c) => c.includes('systemctl'));

describe('ServiceInstaller.control (linux/systemd)', () => {
  const serviceName = 'cb-test-autonomy';
  const unitPath = path.join(tmpHome, '.config', 'systemd', 'user', `${serviceName}.service`);

  beforeEach(() => {
    execSyncMock.mockClear();
    execSyncMock.mockReturnValue('');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('adds a bounded restart window only when opted in', async () => {
    const installer = new ServiceInstaller({ serviceName, execPath: '/bin/true' });
    vi.stubEnv('CODEBUDDY_SYSTEMD_RESTART_LIMIT', 'true');
    expect((await installer.install()).success).toBe(true);
    const enabled = await fs.readFile(unitPath, 'utf8');
    expect(enabled).toContain('After=network.target\nStartLimitIntervalSec=60\nStartLimitBurst=5\n\n[Service]');
    vi.stubEnv('CODEBUDDY_SYSTEMD_RESTART_LIMIT', '');
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', '');
    expect((await installer.install()).success).toBe(true);
    const disabled = await fs.readFile(unitPath, 'utf8');
    expect(disabled).toBe(`[Unit]\nDescription=Code Buddy AI assistant daemon service\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=/bin/true daemon start --foreground\nWorkingDirectory=${tmpHome}\nRestart=on-failure\nRestartSec=5\nRestartPreventExitStatus=78\n\n\n[Install]\nWantedBy=default.target\n`);
  });

  it('writes the restart-loop guard switch only when opted in, always preventing restart on 78', async () => {
    const installer = new ServiceInstaller({ serviceName, execPath: '/bin/true' });
    vi.stubEnv('CODEBUDDY_SYSTEMD_RESTART_LIMIT', '');
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', 'true');
    expect((await installer.install()).success).toBe(true);
    const enabled = await fs.readFile(unitPath, 'utf8');
    expect(enabled).toBe(`[Unit]\nDescription=Code Buddy AI assistant daemon service\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=/bin/true daemon start --foreground\nWorkingDirectory=${tmpHome}\nRestart=on-failure\nRestartSec=5\nRestartPreventExitStatus=78\nEnvironment=CODEBUDDY_DAEMON_RESTART_GUARD=true\n\n\n[Install]\nWantedBy=default.target\n`);
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', 'false');
    expect((await installer.install()).success).toBe(true);
    const disabled = await fs.readFile(unitPath, 'utf8');
    expect(disabled).toContain('RestartPreventExitStatus=78');
    expect(disabled).not.toContain('CODEBUDDY_DAEMON_RESTART_GUARD');
  });

  it('enables linger only when explicitly requested', async () => {
    const installer = new ServiceInstaller({ serviceName, execPath: '/bin/true' });
    vi.stubEnv('CODEBUDDY_SYSTEMD_LINGER', '');
    expect((await installer.install()).success).toBe(true);
    expect(execSyncMock).not.toHaveBeenCalledWith('loginctl enable-linger', expect.anything());
    execSyncMock.mockClear();
    vi.stubEnv('CODEBUDDY_SYSTEMD_LINGER', 'true');
    expect((await installer.install()).success).toBe(true);
    expect(execSyncMock).toHaveBeenCalledWith('loginctl enable-linger', expect.anything());
  });

  it('reports linger failure and does not start the service', async () => {
    vi.stubEnv('CODEBUDDY_SYSTEMD_LINGER', 'true');
    execSyncMock.mockImplementation((cmd: unknown) => {
      if (cmd === 'loginctl enable-linger') throw new Error('linger denied');
      return '';
    });
    const result = await new ServiceInstaller({ serviceName, execPath: '/bin/true' }).install();
    expect(result.success).toBe(false);
    expect(result.error).toContain('linger denied');
    expect(execSyncMock.mock.calls.some((c) => String(c[0]).includes('systemctl --user start'))).toBe(false);
  });

  it('reports failure when systemctl cannot enable the written unit', async () => {
    execSyncMock.mockImplementation((cmd: unknown) => {
      if (String(cmd).includes('systemctl --user enable')) throw new Error('enable failed');
      return '';
    });
    const result = await new ServiceInstaller({ serviceName, execPath: '/bin/true' }).install();
    expect(result.success).toBe(false);
    expect(result.error).toContain('enable failed');
    expect(result.servicePath).toBe(unitPath);
  });

  it('writes the historical unit byte for byte without the option', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'no');
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy', env: { QA: 'yes' } }).install();
      expect(result.success).toBe(true);
      expect(result.warnings).toBeUndefined();
      expect(await fs.readFile(unitPath, 'utf8')).toBe(`[Unit]
Description=Code Buddy AI assistant daemon service
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/buddy daemon start --foreground
WorkingDirectory=${tmpHome}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=78
Environment="QA=yes"

[Install]
WantedBy=default.target
`);
    } finally { vi.unstubAllEnvs(); }
  });

  it('writes a Type=notify unit that runs the daemon itself under the option', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', ' 1 ');
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy', env: { QA: 'yes' }, port: 3917 }, reliableDeps).install();
      expect(result).toMatchObject({ success: true, servicePath: unitPath });
      expect(result.warnings).toBeUndefined();
      expect(await fs.readFile(unitPath, 'utf8')).toBe(`[Unit]
Description=Code Buddy AI assistant daemon service
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=notify
NotifyAccess=all
ExecStart=/usr/bin/buddy daemon __run__ --port 3917
WorkingDirectory=${tmpHome}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=78
TimeoutStartSec=60
TimeoutStopSec=20
WatchdogSec=30
KillMode=control-group
Environment="QA=yes"
Environment="CODEBUDDY_SERVICE_RELIABILITY=true"

[Install]
WantedBy=default.target
`);
      expect(RELIABLE_SYSTEMD_LIMITS).toEqual({ timeoutStartSec: 60, watchdogSec: 30, timeoutStopSec: 20, startLimitIntervalSec: 60, startLimitBurst: 5 });
    } finally { vi.unstubAllEnvs(); }
  });

  it('composes the reliable unit with the restart-loop guard, restart limit and linger opt-ins', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', 'true');
    vi.stubEnv('CODEBUDDY_SYSTEMD_RESTART_LIMIT', 'true');
    vi.stubEnv('CODEBUDDY_SYSTEMD_LINGER', 'true');
    const diagnoseLinger = vi.fn(lingerOn);
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy', port: 3917 }, { ...reliableDeps, diagnoseLinger }).install();
      expect(result).toMatchObject({ success: true, servicePath: unitPath });
      // The guard switch and exit code 78 reach the notify unit; the restart
      // window is not duplicated (the reliable unit already carries 60 s / 5).
      expect(await fs.readFile(unitPath, 'utf8')).toBe(`[Unit]
Description=Code Buddy AI assistant daemon service
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=notify
NotifyAccess=all
ExecStart=/usr/bin/buddy daemon __run__ --port 3917
WorkingDirectory=${tmpHome}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=78
TimeoutStartSec=60
TimeoutStopSec=20
WatchdogSec=30
KillMode=control-group
Environment=CODEBUDDY_DAEMON_RESTART_GUARD=true
Environment="CODEBUDDY_SERVICE_RELIABILITY=true"

[Install]
WantedBy=default.target
`);
      // Explicit linger opt-in runs first, then the read-only diagnosis.
      const commands = execSyncMock.mock.calls.map((c) => String(c[0]));
      expect(commands.indexOf('loginctl enable-linger')).toBeGreaterThanOrEqual(0);
      expect(commands.indexOf('loginctl enable-linger')).toBeLessThan(commands.indexOf('systemctl --user daemon-reload'));
      expect(diagnoseLinger).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['false', 'true'])('always prevents reliable service restart on 78 exactly once (guard=%s)', async (guard) => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', guard);
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy' }, reliableDeps).install();
      expect(result.success).toBe(true);
      const unit = await fs.readFile(unitPath, 'utf8');
      expect(unit.match(/^RestartPreventExitStatus=78$/gm)).toHaveLength(1);
      expect(unit.includes('Environment=CODEBUDDY_DAEMON_RESTART_GUARD=true')).toBe(guard === 'true');
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps explicit args (autonomy) in the reliable unit', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    try {
      await new ServiceInstaller({ serviceName, execPath: '/usr/bin/node', args: ['/opt/cb/index.js', 'autonomy', 'run', '--watch'] }, reliableDeps).install();
      expect(await fs.readFile(unitPath, 'utf8')).toContain('\nExecStart=/usr/bin/node /opt/cb/index.js autonomy run --watch\n');
    } finally { vi.unstubAllEnvs(); }
  });

  it('refuses the reliable unit without systemd-notify, before writing or calling systemctl', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    await fs.rm(unitPath, { force: true });
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy' }, {
        ...reliableDeps,
        assertNotifyBinary: async () => { throw new Error('CODEBUDDY_SERVICE_RELIABILITY refused: systemd-notify is unavailable (ENOENT)'); },
      }).install();
      expect(result).toMatchObject({ success: false, servicePath: unitPath });
      expect(result.error).toContain('systemd-notify is unavailable');
      await expect(fs.access(unitPath)).rejects.toThrow();
      expect(systemctlCalls()).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('reports inactive linger with the command to run, and never enables it', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy' }, {
        ...reliableDeps,
        diagnoseLinger: async () => ({ status: 'disabled', instruction: 'If desired, an administrator can run: loginctl enable-linger 1000' }),
      }).install();
      expect(result.success).toBe(true);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings![0]).toContain('Linger is disabled');
      expect(result.warnings![0]).toContain('loginctl enable-linger 1000');
      const calls = execSyncMock.mock.calls.map((c) => String(c[0]));
      expect(calls.some((c) => c.includes('loginctl'))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps the linger warning when systemctl fails', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    execSyncMock.mockImplementation((cmd: unknown) => {
      if (String(cmd).includes('systemctl --user start')) throw new Error('start failed');
      return '';
    });
    try {
      const result = await new ServiceInstaller({ serviceName, execPath: '/usr/bin/buddy' }, {
        ...reliableDeps,
        diagnoseLinger: async () => ({ status: 'unknown', instruction: 'Check linger with loginctl show-user.' }),
      }).install();
      expect(result.success).toBe(false);
      expect(result.warnings?.[0]).toContain('Linger is unknown');
    } finally { vi.unstubAllEnvs(); }
  });

  it.skipIf(!hasSystemdAnalyze)('passes systemd-analyze verify on the unit install() actually wrote', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    try {
      await new ServiceInstaller({ serviceName, execPath: process.execPath, args: ['/opt/cb/index.js', 'autonomy', 'run', '--watch'], env: { QA: 'yes' } }, reliableDeps).install();
      const runtimeDir = await fs.mkdtemp(path.join(tmpHome, 'runtime-'));
      const verify = spawnSync('systemd-analyze', ['--user', 'verify', unitPath], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: tmpHome, XDG_RUNTIME_DIR: runtimeDir },
      });
      // systemd-analyze exits 0 on an unknown key: it only warns, naming the file.
      const aboutUnit = `${verify.stdout}\n${verify.stderr}`.split('\n').filter((line) => line.includes(serviceName));
      expect({ status: verify.status, aboutUnit }, verify.error?.message ?? verify.stderr).toEqual({ status: 0, aboutUnit: [] });
    } finally { vi.unstubAllEnvs(); }
  });

  it('fails closed when the service is not installed', async () => {
    const installer = new ServiceInstaller({ serviceName: 'cb-never-installed' });
    const result = await installer.control('start');
    expect(result.success).toBe(false);
    expect(result.error).toContain('not installed');
    // No service-manager command may run for an uninstalled service.
    const calls = execSyncMock.mock.calls.map((c) => String(c[0]));
    expect(calls.some((c) => c.includes('systemctl --user start'))).toBe(false);
  });

  describe('with an installed unit', () => {
    beforeEach(async () => {
      await fs.mkdir(path.dirname(unitPath), { recursive: true });
      await fs.writeFile(unitPath, '[Unit]\nDescription=test\n', 'utf8');
    });

    afterEach(async () => {
      await fs.rm(unitPath, { force: true });
    });

    it.each(['start', 'stop', 'restart'] as const)('runs systemctl --user %s', async (action) => {
      const installer = new ServiceInstaller({ serviceName });
      const result = await installer.control(action);
      expect(result).toMatchObject({ success: true, action, platform: 'linux' });
      const calls = execSyncMock.mock.calls.map((c) => String(c[0]));
      expect(calls).toContain(`systemctl --user ${action} ${serviceName}.service`);
    });

    it('surfaces the systemctl error on failure', async () => {
      execSyncMock.mockImplementation((cmd: unknown) => {
        if (String(cmd).includes('systemctl --user restart')) {
          throw new Error('Failed to restart unit');
        }
        return '';
      });
      const installer = new ServiceInstaller({ serviceName });
      const result = await installer.control('restart');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to restart unit');
    });

    it('status reports installed and parses is-active output', async () => {
      execSyncMock.mockImplementation((cmd: unknown) =>
        String(cmd).includes('is-active') ? 'active\n' : ''
      );
      const installer = new ServiceInstaller({ serviceName });
      const status = await installer.status();
      expect(status).toEqual({ installed: true, running: true, platform: 'linux' });
    });
  });
});


describe('ServiceInstaller secret boundary environment', () => {
  const serviceName = 'cb-secret-boundary-qa';
  const unitPath = path.join(tmpHome, '.config', 'systemd', 'user', `${serviceName}.service`);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  it('propagates the exact opt-in to the installed unit and keeps other values byte-identical', async () => {
    const units: string[] = [];
    for (const flag of ['', 'false', 'invalid', 'true']) {
      vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', flag);
      const result = await new ServiceInstaller({ serviceName, execPath: '/bin/true' }).install();
      expect(result.success).toBe(true);
      units.push(await fs.readFile(unitPath, 'utf8'));
    }
    expect(units[0]).toBe(units[1]); expect(units[0]).toBe(units[2]);
    expect(units[3]).toContain('Environment="CODEBUDDY_SECRET_BOUNDARY=true"');
    expect(units[3]!.replace('Environment="CODEBUDDY_SECRET_BOUNDARY=true"', '')).toBe(units[0]);
  });
  it('preserves explicit operator environment configuration', async () => {
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    await new ServiceInstaller({ serviceName, execPath: '/bin/true', env: { CODEBUDDY_SECRET_BOUNDARY: 'false' } }).install();
    expect(await fs.readFile(unitPath, 'utf8')).toContain('Environment="CODEBUDDY_SECRET_BOUNDARY=false"');
  });
});

it.skipIf(process.platform === 'win32')('launchd arrête la relance pour 78 et relance les autres échecs', async () => {
  vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', 'true');
  const installer = new ServiceInstaller({ serviceName: 'cb-launchd-test', execPath: '/bin/true' });
  await (installer as unknown as { installLaunchd(): Promise<unknown> }).installLaunchd();
  const plist = await fs.readFile(path.join(tmpHome, 'Library', 'LaunchAgents', 'cb-launchd-test.plist'), 'utf8');
  expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
  const command = plist.match(/<string>("\$@" .*?)<\/string>/)?.[1]?.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  expect(command).toBeDefined();
  const { spawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  for (const [input, expected] of [[78, 0], [1, 1], [0, 0]]) {
    expect(spawnSync('/bin/sh', ['-c', command!, 'wrapper', '/bin/sh', '-c', `exit ${input}`]).status).toBe(expected);
  }
  vi.unstubAllEnvs();
});

describe('Grok service opt-ins', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('carries reliable cron and inbound autonomy into the installed service', async () => {
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', '1');
    vi.stubEnv('CODEBUDDY_INBOUND_AUTONOMY', 'true');
    const serviceName = 'qa-grok-env';
    await new ServiceInstaller({ serviceName, execPath: '/bin/true' }).install();
    const unit = await fs.readFile(path.join(tmpHome, '.config/systemd/user', serviceName + '.service'), 'utf8');
    expect(unit).toContain('Environment="CODEBUDDY_CRON_RELIABLE=1"');
    expect(unit).toContain('Environment="CODEBUDDY_INBOUND_AUTONOMY=true"');
  });
  it('prevents restart of a private bootstrap refusal without a separate guard switch', async () => {
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', '');
    const serviceName = 'qa-grok-private';
    await new ServiceInstaller({ serviceName, execPath: '/bin/true' }).install();
    const unit = await fs.readFile(path.join(tmpHome, '.config/systemd/user', serviceName + '.service'), 'utf8');
    expect(unit).toContain('RestartPreventExitStatus=78');
  });
});


describe('Grok launchd permanent refusal', () => {
  afterEach(() => { currentPlatform.value = 'linux'; vi.unstubAllEnvs(); });
  it('uses failure-only keepalive and maps EX_CONFIG without a restart loop', async () => {
    currentPlatform.value = 'darwin';
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    await new ServiceInstaller({ serviceName: 'qa-launchd', execPath: '/bin/true' }).install();
    const plist = await fs.readFile(path.join(tmpHome, 'Library/LaunchAgents/qa-launchd.plist'), 'utf8');
    expect(plist).toContain('<key>SuccessfulExit</key>');
    expect(plist).toContain('if [ "$status" -eq 78 ]; then exit 0; fi');
    expect(plist).toContain('kill -TERM "$child"');
    expect(plist).toContain('<string>/bin/sh</string>');
  });
});

// Integration matrix: the boundary and guard must compose without duplicate keys.
describe('train autonomie — composition des unités', () => {
  afterEach(() => { currentPlatform.value = 'linux'; vi.unstubAllEnvs(); });
  const cases = [
    { name: 'sans option', env: {}, guard: false },
    { name: 'garde redémarrage', env: {}, guard: true },
    { name: 'frontière privée de config', env: { CODEBUDDY_SECRET_BOUNDARY: 'true' }, guard: false },
    { name: 'cron fiable de config', env: { CODEBUDDY_CRON_RELIABLE: '1' }, guard: false },
  ];
  for (const reliable of [false, true]) {
    it.each(cases)(`garde 78 unique, unité ${reliable ? 'fiable' : 'historique'} : $name`, async ({ env, guard }) => {
      vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', reliable ? 'true' : 'false');
      vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', guard ? 'true' : 'false');
      vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'false');
      vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'false');
      const serviceName = 'qa-train-matrix';
      const result = await new ServiceInstaller({ serviceName, execPath: '/bin/true', env }, reliableDeps).install();
      expect(result.success).toBe(true);
      const unit = await fs.readFile(path.join(tmpHome, '.config/systemd/user', serviceName + '.service'), 'utf8');
      expect(unit.match(/^RestartPreventExitStatus=78$/gm)).toHaveLength(1);
    });
  }
  it.each(cases)('launchd traduit 78 seulement avec une option : $name', async ({ env, guard, name }) => {
    currentPlatform.value = 'darwin';
    vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', guard ? 'true' : 'false');
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'false');
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'false');
    const serviceName = 'qa-launchd-matrix';
    await new ServiceInstaller({ serviceName, execPath: '/bin/true', args: ['a&b<c>d'], env }).install();
    const plist = await fs.readFile(path.join(tmpHome, 'Library/LaunchAgents', serviceName + '.plist'), 'utf8');
    const active = name !== 'sans option';
    expect(plist.includes('<key>SuccessfulExit</key>')).toBe(active);
    expect(plist.includes('if [ "$status" -eq 78 ]; then exit 0; fi')).toBe(active);
    expect(plist).toContain('a&amp;b&lt;c&gt;d');
    if (active) {
      expect(plist).toContain('&amp; child=$!;');
      expect(plist).toContain('2&gt;/dev/null');
    }
  });
});
