/**
 * `--no-auth` is documented as "loopback development only", yet a non-loopback
 * bind without authentication used to start with a mere warning. Anonymous
 * callers then hold the `admin` scope on the network-reachable A2A surface
 * (`/api/a2a/tasks/send` drives the model with every `fleetSafe` tool, private
 * session history included). The server must refuse that combination before
 * opening any socket, unless the operator opts in explicitly.
 */
import { removeTmpDirStrict } from '../helpers/tmp.js';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { resetDatabaseManager } from '../../src/database/database-manager.js';

const OPT_IN = 'CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

type StartOutcome =
  | { started: Awaited<ReturnType<(typeof import('../../src/server/index.js'))['startServer']>> }
  | { error: Error & { code?: string } };

async function attemptStart(config: Record<string, unknown>): Promise<StartOutcome> {
  const { startServer } = await import('../../src/server/index.js');
  try {
    const started = await startServer({
      websocketEnabled: false,
      logging: false,
      rateLimit: false,
      cors: false,
      ...config,
    });
    return { started };
  } catch (error) {
    return { error: error as Error & { code?: string } };
  }
}

async function closeIfStarted(outcome: StartOutcome): Promise<void> {
  if ('started' in outcome) {
    const { stopServer } = await import('../../src/server/index.js');
    await stopServer(outcome.started.server);
  }
}

describe('unauthenticated network bind is refused', () => {
  let tmpHome: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ['CODEBUDDY_HOME', 'JWT_SECRET', OPT_IN]) saved[key] = process.env[key];
    delete process.env[OPT_IN];
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codebuddy-noauth-bind-'));
    process.env.CODEBUDDY_HOME = tmpHome;
    resetDatabaseManager();
  });

  afterEach(() => {
    resetDatabaseManager();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeTmpDirStrict(tmpHome);
  });

  it.each(['0.0.0.0', '::', ''])(
    'rejects host %j without authentication before listening',
    async (host) => {
      const port = await freePort();
      const outcome = await attemptStart({ port, host, authEnabled: false });
      await closeIfStarted(outcome);

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.error.code).toBe('SERVER_UNAUTHENTICATED_NETWORK_BIND');
      expect(outcome.error.message).toContain(OPT_IN);
      expect(outcome.error.message).toContain('--host 127.0.0.1');
      // Nothing was left listening on that port.
      expect(await canBind(port, '127.0.0.1')).toBe(true);
    }
  );

  it.each(['1', 'yes', 'TRUE', ' true'])('ignores the non-exact opt-in value %j', async (value) => {
    process.env[OPT_IN] = value;
    const outcome = await attemptStart({ port: 0, host: '0.0.0.0', authEnabled: false });
    await closeIfStarted(outcome);
    expect('error' in outcome && outcome.error.code).toBe('SERVER_UNAUTHENTICATED_NETWORK_BIND');
  });

  it('starts with a loud warning when the operator opts in with exactly "true"', async () => {
    process.env[OPT_IN] = 'true';
    const { logger } = await import('../../src/utils/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const outcome = await attemptStart({ port: 0, host: '0.0.0.0', authEnabled: false });
    try {
      expect('started' in outcome).toBe(true);
      if ('started' in outcome) expect(outcome.started.server.listening).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('SERVER_UNAUTHENTICATED_NETWORK_BIND')
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(OPT_IN));
    } finally {
      await closeIfStarted(outcome);
      warnSpy.mockRestore();
    }
  });

  it('keeps loopback without authentication working (witness)', async () => {
    const outcome = await attemptStart({ port: 0, host: '127.0.0.1', authEnabled: false });
    try {
      expect('started' in outcome).toBe(true);
    } finally {
      await closeIfStarted(outcome);
    }
  });

  it('keeps a network bind with authentication working (witness)', async () => {
    process.env.JWT_SECRET = 'test-jwt-secret-for-network-bind';
    const outcome = await attemptStart({ port: 0, host: '0.0.0.0', authEnabled: true });
    try {
      expect('started' in outcome).toBe(true);
    } finally {
      await closeIfStarted(outcome);
    }
  });
});
