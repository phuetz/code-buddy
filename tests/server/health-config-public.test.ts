/**
 * GET /api/health/config is mounted before auth. It must not publish
 * autonomy or secret-presence flags.
 */
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import health, { HEALTH_CONFIG_WITHHELD_FIELDS } from '../../src/server/routes/health.js';

describe('GET /api/health/config public body', () => {
  let server: Server;
  let base: string;
  const previous = {
    YOLO_MODE: process.env.YOLO_MODE,
    MAX_COST: process.env.MAX_COST,
    MORPH_API_KEY: process.env.MORPH_API_KEY,
  };

  beforeAll(async () => {
    process.env.YOLO_MODE = 'true';
    process.env.MAX_COST = '42';
    process.env.MORPH_API_KEY = 'fixture-not-a-secret';
    const app = express();
    app.use('/api/health', health);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('omits yoloMode, maxCost and morphEnabled', async () => {
    const response = await fetch(`${base}/api/health/config`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(typeof body.model).toBe('string');
    expect([...HEALTH_CONFIG_WITHHELD_FIELDS]).toEqual(['yoloMode', 'maxCost', 'morphEnabled']);
    const text = JSON.stringify(body);
    for (const field of HEALTH_CONFIG_WITHHELD_FIELDS) {
      expect(text, field).not.toContain(field);
    }
    expect(text).not.toContain('42');
    expect(text).not.toContain('fixture-not-a-secret');
  });
});
