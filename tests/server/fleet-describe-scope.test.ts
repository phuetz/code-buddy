/**
 * GET /api/fleet/describe must follow the caller scope.
 * A chat or listen token must not receive the host, pid, method list,
 * provider, or model catalogue. peer:invoke and admin still do.
 */
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FLEET_DESCRIBE_FULL_SCOPES,
  FLEET_DESCRIBE_WITHHELD_FIELDS,
} from '../../src/fleet/fleet-http-surface.js';
import { createUserToken } from '../../src/server/auth/jwt.js';
import type { ApiScope } from '../../src/server/types.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const JWT_SECRET = 'fleet-describe-scope-test-secret-32b';

const WITHHELD = [
  'hostname',
  'pid',
  'methods',
  'peerChatProvider',
  'capabilities',
  'maxDepth',
  'httpMethods',
  'wsOnlyMethods',
  'wsOnlyHttpPaths',
] as const;

describe('fleet describe scope constants', () => {
  it('names the scopes and the withheld fields', () => {
    expect([...FLEET_DESCRIBE_FULL_SCOPES]).toEqual(['peer:invoke', 'admin']);
    for (const field of WITHHELD) {
      expect(FLEET_DESCRIBE_WITHHELD_FIELDS).toContain(field);
    }
  });
});

describe('GET /api/fleet/describe caller scope', () => {
  let tmpDir: string;
  let cwdBefore: string;
  let server: HttpServer;
  let baseUrl: string;

  function token(scopes: ApiScope[]): string {
    return createUserToken('fleet-describe-scope-user', scopes, JWT_SECRET, '1h');
  }

  beforeEach(async () => {
    cwdBefore = process.cwd();
    tmpDir = makeTmpDir('fleet-describe-scope-', path.join(cwdBefore, 'tmp'));
    process.chdir(tmpDir);
    const { startServer } = await import('../../src/server/index.js');
    const started = await startServer({
      port: 0,
      host: '127.0.0.1',
      authEnabled: true,
      websocketEnabled: false,
      logging: false,
      rateLimit: false,
      cors: false,
      jwtSecret: JWT_SECRET,
    });
    server = started.server;
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    const { stopServer } = await import('../../src/server/index.js');
    await stopServer(server);
    process.chdir(cwdBefore);
    removeTmpDir(tmpDir);
  });

  async function describeAs(bearer: string | undefined): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = {};
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const response = await fetch(`${baseUrl}/api/fleet/describe`, { headers });
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
  }

  it('refuses a request without a token', async () => {
    const result = await describeAs(undefined);
    expect(result.status).toBe(401);
  });

  it('hides the catalogue from a chat token', async () => {
    const result = await describeAs(token(['chat']));
    expect(result.status).toBe(200);
    for (const field of WITHHELD) {
      expect(result.body, field).not.toHaveProperty(field);
    }
  });

  it('hides the catalogue from a fleet listen token', async () => {
    const result = await describeAs(token(['fleet:listen']));
    expect(result.status).toBe(200);
    expect(result.body).not.toHaveProperty('hostname');
    expect(result.body).not.toHaveProperty('methods');
  });

  it('returns the catalogue to peer:invoke and admin', async () => {
    for (const scopes of [['peer:invoke'], ['admin']] as ApiScope[][]) {
      const result = await describeAs(token(scopes));
      expect(result.status, scopes.join(',')).toBe(200);
      expect(result.body.hostname, scopes.join(',')).toEqual(expect.any(String));
      expect(result.body.methods, scopes.join(',')).toEqual(expect.any(Array));
      expect(result.body.httpMethods).toEqual(['peer.describe']);
    }
  });
});
