import { createServer } from 'node:http';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createLoggingMiddleware, getRecentRequests } from '../../src/server/middleware/logging.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { logger } from '../../src/utils/logger.js';

describe('journalisation du chemin HTTP', () => {
  it.each(['/', '/api/health'])('conserve le chemin reçu avec un routeur monté sur %s', async (mountPath) => {
    const app = express();
    app.use(createLoggingMiddleware({ ...DEFAULT_SERVER_CONFIG, logging: true }));
    const router = express.Router();
    router.get('/', (_req, res) => res.json({ ok: true }));
    app.use(mountPath, router);
    const server = createServer(app);
    const log = vi.spyOn(logger, 'info').mockImplementation(() => {});

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Adresse TCP attendue');
      const response = await fetch(`http://127.0.0.1:${address.port}${mountPath}?probe=qa`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect({
        log: log.mock.calls.map(([line]) => String(line)).join('\n'),
        recentPath: getRecentRequests(1)[0]?.path,
      }).toEqual({
        log: expect.stringMatching(new RegExp(`GET\\s+${mountPath}\\s`)),
        recentPath: mountPath,
      });
    } finally {
      try {
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
          });
        }
      } finally {
        log.mockRestore();
      }
    }
  });
});
