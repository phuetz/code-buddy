import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const enqueue = vi.hoisted(() =>
  vi.fn(() => ({ runId: 'webhook_test', acceptedAt: '2026-12-05T00:00:00.000Z' })),
);

vi.mock('../../src/server/webhook-agent-queue.js', () => ({ enqueueWebhookAgentRun: enqueue }));

import { startServer, stopServer } from '../../src/server/index.js';
import { getWebhookTriggerManager } from '../../src/triggers/webhook-trigger.js';

const SECRET = 'fixture-webhook-secret';
const persisted = path.join(os.homedir(), '.codebuddy', 'triggers', 'webhooks.json');

describe('webhook trigger delivery through the real server', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    const manager = getWebhookTriggerManager();
    manager.addTrigger({
      id: 'delivery-fixture',
      name: 'delivery fixture',
      source: 'github',
      events: ['issues.opened'],
      action: 'Title: {{event.title}}',
      secret: SECRET,
      enabled: true,
      createdAt: '',
      fireCount: 0,
    });
    await manager.save();
    ({ server } = await startServer({
      port: 0,
      host: '127.0.0.1',
      authEnabled: false,
      websocketEnabled: false,
    }));
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/webhooks/github`;
  }, 60_000);

  afterAll(async () => {
    await stopServer(server);
    fs.rmSync(persisted, { force: true });
  });

  function deliver(body: string, secret = SECRET): Promise<Response> {
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-hub-signature-256': signature,
      },
      body,
    });
  }

  const stored = () => JSON.parse(fs.readFileSync(persisted, 'utf8'))[0];

  it('accepts a valid signature computed over the bytes actually sent', async () => {
    const response = await deliver('{ "action": "opened",\n  "issue": { "title": "caf\\u00e9" } }');
    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Title: café' }));
  });

  it('refuses a signature made with another secret', async () => {
    const response = await deliver('{"action":"opened","issue":{"title":"x"}}', 'wrong');
    expect(response.status).toBe(400);
  });

  it('persists the fire count of every accepted delivery', async () => {
    const before = stored().fireCount;
    const responses = await Promise.all(
      [1, 2, 3].map((n) => deliver(`{"action":"opened","issue":{"title":"${n}"}}`)),
    );
    expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
    expect(stored().fireCount).toBe(before + 3);
    expect(stored().lastFiredAt).toEqual(expect.any(String));
  });
});
