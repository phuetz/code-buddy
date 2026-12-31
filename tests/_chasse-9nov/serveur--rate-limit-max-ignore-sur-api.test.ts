/**
 * Chasse aux bogues 2026-11-09 — zone serveur.
 *
 * Défaut affirmé : RATE_LIMIT_MAX / RATE_LIMIT_WINDOW (config.rateLimitMax /
 * config.rateLimitWindow) n'ont aucun effet sur /api/*, parce que
 * createRateLimitMiddleware fusionne DEFAULT_ROUTE_LIMITS, dont l'entrée '/api/'
 * est figée à LIMIT_CONFIG.DEFAULT_RATE_LIMIT_MAX (100). La configuration
 * opérateur ne sert qu'en repli quand aucun préfixe ne correspond.
 *
 * Ce test affirme le comportement CORRECT (documenté dans docs/deployment.md et
 * annoncé par la bannière de démarrage) : avec rateLimitMax = 2, la troisième
 * requête /api/* d'une même IP reçoit 429 et X-RateLimit-Limit vaut 2.
 */
import { describe, expect, it } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { createRateLimitMiddleware } from '../../src/server/middleware/rate-limit.js';
import type { ServerConfig } from '../../src/server/types.js';

interface Outcome {
  status: number;
  limitHeader: string | undefined;
}

function makeConfig(): ServerConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    cors: false,
    corsOrigins: [],
    rateLimit: true,
    rateLimitMax: 2,
    rateLimitWindow: 60_000,
    authEnabled: false,
    jwtSecret: '',
    jwtExpiration: '1h',
    websocketEnabled: false,
    logging: false,
  } as ServerConfig;
}

function callOnce(
  middleware: ReturnType<typeof createRateLimitMiddleware>,
  reqPath: string,
  ip: string
): Outcome {
  const headers = new Map<string, string>();
  let status = 0;
  const req = { path: reqPath, ip, socket: { remoteAddress: ip } } as unknown as Request;
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    status = 200;
  };
  middleware(req, res, next);
  return { status, limitHeader: headers.get('x-ratelimit-limit') };
}

function callFourTimes(reqPath: string, ip: string): Outcome[] {
  const middleware = createRateLimitMiddleware(makeConfig());
  return [0, 1, 2, 3].map(() => callOnce(middleware, reqPath, ip));
}

describe('rate limit : RATE_LIMIT_MAX doit gouverner /api/*', () => {
  it('témoin : une route sans préfixe connu suit déjà rateLimitMax', () => {
    const outcomes = callFourTimes('/metrics', '203.0.113.71');
    expect(outcomes.map((o) => o.status)).toEqual([200, 200, 429, 429]);
    expect(outcomes[0]?.limitHeader).toBe('2');
  });

  it('avec rateLimitMax = 2, la troisième requête /api/chat reçoit 429', () => {
    const outcomes = callFourTimes('/api/chat', '203.0.113.72');
    expect(outcomes.map((o) => o.status)).toEqual([200, 200, 429, 429]);
    expect(outcomes[0]?.limitHeader).toBe('2');
  });
});
