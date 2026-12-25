import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import type { Socket } from 'node:net';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';
import { readJsonAtomicSyncReadOnly, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { getHeartbeatEngine, type HeartbeatTickResult } from './heartbeat.js';
import { buildHeartbeatStatusReport, type HeartbeatStatusReport } from './status-reports.js';

type Role = 'daemon' | 'standalone';
type Action = 'status' | 'start' | 'stop' | 'tick';

interface Owner {
  schemaVersion: 1;
  pid: number;
  port: number;
  instance: string;
  key: string;
}

interface Reply {
  daemon: { pid: number; role: Role };
  report: HeartbeatStatusReport;
  tick?: Pick<HeartbeatTickResult, 'skipped' | 'skipReason' | 'suppressed' | 'agentResponse' | 'error'>;
}

const NONCE = /^[0-9a-f]{32}$/;
const MAC = /^[0-9a-f]{64}$/;
const SIGNATURE_HEADER = 'x-codebuddy-heartbeat-signature';
const ROUTE_PREFIX = '/_codebuddy/heartbeat/v1/';

export function validHeartbeatInterval(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

function ownerFile(role: Role): string {
  return getCodeBuddyProfilePath('daemon', 'heartbeat', role, 'auth.json');
}

function isOwner(value: unknown): value is Owner | null {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  const owner = value as Partial<Owner>;
  return owner.schemaVersion === 1 && Number.isSafeInteger(owner.pid) && (owner.pid ?? 0) > 0
    && typeof owner.port === 'number' && Number.isInteger(owner.port) && owner.port >= 1 && owner.port <= 65535
    && typeof owner.instance === 'string' && NONCE.test(owner.instance)
    && typeof owner.key === 'string' && MAC.test(owner.key);
}

function readOwner(file: string): Owner | null {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 ||
      (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
    throw new Error('Heartbeat control requires a private owner record.');
  }
  const parsed = readJsonAtomicSyncReadOnly(file, isOwner);
  if (parsed.status === 'missing') return null;
  if (parsed.status !== 'ok') throw new Error('Invalid heartbeat owner record.');
  return parsed.value;
}

function sign(owner: Owner, text: string): string {
  return createHmac('sha256', owner.key).update(text).digest('hex');
}

function matches(expected: string, value: string | string[] | undefined): boolean {
  return typeof value === 'string' && MAC.test(value)
    && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(value, 'hex'));
}

function exchange(
  owner: Owner, role: Role, agent: Agent, action: Action, interval?: number, verified?: Socket,
): Promise<{ reply: Reply; socket: Socket } | null> {
  const nonce = randomBytes(16).toString('hex');
  const route = ROUTE_PREFIX + action + (interval === undefined ? '' : `?interval=${interval}`);
  return new Promise((resolve, reject) => {
    let connected = false;
    let socket: Socket | undefined;
    const req = request({
      host: '127.0.0.1',
      port: owner.port,
      method: action === 'status' ? 'GET' : 'POST',
      path: route,
      agent,
      signal: AbortSignal.timeout(action === 'tick' ? 180_000 : 5_000),
      headers: {
        'x-codebuddy-heartbeat-nonce': nonce,
        [SIGNATURE_HEADER]: sign(owner, `request\n${nonce}\n${route}`),
      },
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 65_536) req.destroy(new Error('Invalid heartbeat control response.'));
      });
      response.once('error', reject);
      response.once('end', () => {
        try {
          if (response.statusCode !== 200 ||
              !matches(sign(owner, `response\n${nonce}\n${body}`), response.headers[SIGNATURE_HEADER])) {
            throw new Error('Heartbeat control could not verify the process identity.');
          }
          const reply = JSON.parse(body) as Reply;
          if (!socket || reply.daemon?.pid !== owner.pid || reply.daemon.role !== role ||
              reply.report?.kind !== 'codebuddy_heartbeat_status') {
            throw new Error('Heartbeat control reply does not match the owner record.');
          }
          resolve({ reply, socket });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.once('socket', assigned => {
      if (verified && assigned !== verified) {
        req.destroy(new Error('The verified heartbeat connection closed. Retry the command.'));
        return;
      }
      socket = assigned;
      connected = !assigned.connecting;
      if (!connected) assigned.once('connect', () => { connected = true; });
      req.end();
    });
    req.once('error', (error: NodeJS.ErrnoException) => {
      // Fallback is safe only when the request never reached a peer.
      if (!verified && !connected && error.code === 'ECONNREFUSED') resolve(null);
      else reject(error);
    });
  });
}

async function send(owner: Owner, role: Role, action: Action, interval?: number): Promise<Reply | null> {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    // A recycled port might point at another service. Authenticate it before
    // sending a command, and send that command only on the verified socket.
    const probe = await exchange(owner, role, agent, 'status');
    if (!probe || action === 'status') return probe?.reply ?? null;
    return (await exchange(owner, role, agent, action, interval, probe.socket))?.reply ?? null;
  } finally {
    agent.destroy();
  }
}
export async function requestHeartbeat(action: Action, interval?: number): Promise<Reply | null> {
  // Keep using an existing standalone engine if the general daemon came up later.
  for (const role of ['standalone', 'daemon'] as const) {
    const owner = readOwner(ownerFile(role));
    const reply = owner && await send(owner, role, action, interval);
    if (reply) return reply;
  }
  return null;
}

export async function startHeartbeatControl(
  role: Role,
  interval?: number,
): Promise<{ close(): Promise<void>; report: HeartbeatStatusReport }> {
  const file = ownerFile(role);
  const previous = readOwner(file);
  if (previous && await send(previous, role, 'status')) {
    throw new Error(`The ${role} heartbeat control is already running.`);
  }
  if (interval !== undefined && !validHeartbeatInterval(interval)) throw new Error('Invalid heartbeat interval.');

  const engine = getHeartbeatEngine();
  const owner: Owner = {
    schemaVersion: 1, pid: process.pid, port: 0,
    instance: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex'),
  };
  const report = () => buildHeartbeatStatusReport(engine.getStatus(), engine.getConfig());
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    if (engine.isRunning()) engine.stop();
    closing = new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }).finally(() => {
      withFileLockSync(file, () => {
        if (readOwner(file)?.instance === owner.instance) writeJsonAtomicSync(file, null, { mode: 0o600 });
      });
    });
    return closing;
  }

  const server = createServer((req, res) => {
    const route = req.url ?? '';
    const nonce = req.headers['x-codebuddy-heartbeat-nonce'];
    const method = route === ROUTE_PREFIX + 'status' ? 'GET' : 'POST';
    if (req.method !== method || typeof nonce !== 'string' || !NONCE.test(nonce) ||
        !matches(sign(owner, `request\n${nonce}\n${route}`), req.headers[SIGNATURE_HEADER])) {
      res.writeHead(403).end();
      return;
    }
    const command = route.startsWith(ROUTE_PREFIX)
      ? /^(status|start|stop|tick)(?:\?interval=(\d+))?$/.exec(route.slice(ROUTE_PREFIX.length))
      : null;
    const action = command?.[1];
    const delay = command?.[2] === undefined ? undefined : Number(command[2]);
    if (!action || (delay !== undefined && (action !== 'start' || !validHeartbeatInterval(delay)))) {
      res.writeHead(400).end();
      return;
    }
    void (async () => {
      let tick: Reply['tick'];
      if (action === 'start') {
        if (delay !== undefined) engine.updateConfig({ intervalMs: delay });
        engine.start();
      } else if (action === 'stop') {
        engine.stop();
        if (role === 'standalone') {
          res.once('close', () => {
            void close().catch(() => logger.warn('Could not clear the standalone heartbeat owner record.'));
          });
        }
      } else if (action === 'tick') {
        const { skipped, skipReason, suppressed, agentResponse, error } = await engine.tick();
        tick = { skipped, skipReason, suppressed, agentResponse, error };
      }
      const body = JSON.stringify({ daemon: { pid: owner.pid, role }, report: report(), tick } satisfies Reply);
      res.writeHead(200, {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: sign(owner, `response\n${nonce}\n${body}`),
      }).end(body);
    })().catch(() => res.writeHead(500).end());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local heartbeat control address.');
    owner.port = address.port;
    withFileLockSync(file, () => {
      if (readOwner(file)?.instance !== previous?.instance) {
        throw new Error('The heartbeat owner changed during startup. Retry the command.');
      }
      writeJsonAtomicSync(file, owner, { mode: 0o600 });
    });
    if (role === 'standalone') {
      engine.updateConfig({ disposeSkillsAfterReview: true });
      if (interval !== undefined) engine.updateConfig({ intervalMs: interval });
      engine.start();
    }
    return { close, report: report() };
  } catch (error) {
    server.close();
    throw error;
  }
}
