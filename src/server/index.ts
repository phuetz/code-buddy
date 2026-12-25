import '../security/local-network.js';
import { duckVoicePlayback } from '../sensory/voice-playback-duck.js';
import { resolveModelRole } from '../config/model-role-resolver.js';
import { createA2AJsonRpcRoutes } from './routes/a2a-jsonrpc.js';
/**
 * API Server
 *
 * Main entry point for the Code Buddy REST API and WebSocket server.
 *
 * Usage:
 *   npm run server
 *   # or
 *   codebuddy server --port 3000
 */

import crypto from 'crypto';
import os from 'os';
import { createRequire } from 'module';
import express, { Application } from 'express';
import cors from 'cors';
import { createServer, Server as HttpServer } from 'http';
import { createServer as createHttpsServer, Server as HttpsServer } from 'https';
import { startLoopbackListener, closeServerListeners } from './loopback-listener.js';
import { resolveServerTlsOptions } from './tls-config.js';
import { createDeviceAuthRoutes } from './routes/device-auth.js';
import { createDashboardLogin } from './auth/dashboard-login.js';

const _require = createRequire(import.meta.url);
let SERVER_VERSION = '0.0.0';
try {
  SERVER_VERSION = _require('../../package.json').version || SERVER_VERSION;
} catch {
  /* ignore */
}
import type { ServerConfig } from './types.js';
import { isOriginAllowed, DEFAULT_LOCALHOST_ORIGINS, namedLocalOrigins, originEntries } from './origin-check.js';
import { createAnonymousBrowserGuard } from './middleware/anonymous-browser-guard.js';
import { assertServerExposureAllowed, ALLOW_UNAUTHENTICATED_NETWORK_ENV } from './exposure-diagnostic.js';
import {
  createAuthMiddleware,
  requireLocalAnonymousAccess,
  requireScope,
  createRateLimitMiddleware,
  createLoggingMiddleware,
  createSecurityHeadersMiddleware,
  requestIdMiddleware,
  errorHandler,
  notFoundHandler,
} from './middleware/index.js';
import { requireReadOrWriteScope } from './middleware/resource-access.js';
import { OPEN_ROUTES, ownerGate } from './middleware/owner-gate.js';
import {
  chatRoutes,
  toolsRoutes,
  sessionsRoutes,
  memoryRoutes,
  lessonsRoutes,
  healthRoutes,
  metricsRoutes,
  createWorkflowApiRouter,
  createA2AProtocolRoutes,
  createACPRoutes,
  createK8sHealthAliases,
  createCanvasRouter,
  createDashboardRouter,
  createCloudTaskRoutes,
  createWebhookRoutes,
  createWebhookBodyParsers,
  createCognitionRoutes,
  mobileRoutes,
  mobilePwaRouter,
  isMobilePwaEnabled,
  runsRoutes,
} from './routes/index.js';
import {
  setupWebSocket,
  closeAllConnections,
  getConnectionStats,
  wireCognitionBridge,
} from './websocket/index.js';
import { setupDesktopWebSocket, closeDesktopWebSocket } from './websocket/desktop-handler.js';
import { wireLocationBridge } from './websocket/location-bridge.js';
import { getPeerMethodHandler } from './websocket/peer-rpc.js';
import { fleetHttpDescribeForScopes } from '../fleet/fleet-http-surface.js';
import { startFleetHeartbeat, stopFleetHeartbeat } from '../fleet/heartbeat-broadcaster.js';
import { startAutonomousTick, stopAutonomousTick } from '../fleet/autonomous-tick-broadcaster.js';
import { startApiHeartbeatMonitor, stopApiHeartbeatMonitor } from './heartbeat-monitor.js';
import { wireCompactionBridge, unwireCompactionBridge } from '../fleet/compaction-bridge.js';
import { wirePeerChatBridge, unwirePeerChatBridge } from '../fleet/peer-chat-bridge.js';
import { wirePeerSessionBridge, unwirePeerSessionBridge } from '../fleet/peer-session-bridge.js';
import { wirePeerToolBridge, unwirePeerToolBridge } from '../fleet/peer-tool-bridge.js';
import { wirePeerCkgBridge, unwirePeerCkgBridge } from '../fleet/peer-ckg-bridge.js';
import { wireRucheBridge, unwireRucheBridge } from '../fleet/ruche/bridge.js';
import {
  wirePeerMissionExchangeBridge,
  unwirePeerMissionExchangeBridge,
} from '../fleet/peer-mission-exchange-bridge.js';
import { unwireMobileConfirmationBridge } from './websocket/confirmation-bridge.js';
import { createAlexaQuestionsRouter } from './routes/alexa-questions.js';
import { closeSharedQuestionHub } from './questions/runtime.js';
import { logger } from '../utils/logger.js';
import { initMetrics, getMetrics as _getMetrics } from '../metrics/index.js';
import { CSRFProtection } from '../security/csrf-protection.js';
import { initializeDatabase } from '../database/database-manager.js';
import type { InboundMessage } from '../channels/index.js';
import { beginChannelBoot } from '../channels/channel-boot-state.js';
import { SERVER_CONFIG, TIMEOUT_CONFIG, LIMIT_CONFIG } from '../config/constants.js';
import { listServerModels } from './agent-adapter.js';
import {
  CognitiveHub,
  createInternalCognitivePrincipal,
} from '../cognition/cognitive-hub.js';
import {
  InProcessCognitivePort,
  type CognitivePort,
} from '../cognition/cognitive-port.js';

// Lazy import to avoid circular dependency: channels/index.ts re-exports
// TelegramChannel/DiscordChannel which import BaseChannel from channels/index.ts
// before it's fully initialized.
let _getPeerRouter: typeof import('../channels/peer-routing.js').getPeerRouter;
async function getPeerRouter() {
  if (!_getPeerRouter) {
    const mod = await import('../channels/peer-routing.js');
    _getPeerRouter = mod.getPeerRouter;
  }
  return _getPeerRouter();
}

/**
 * Generate a secure random secret for development use only
 * In production, JWT_SECRET environment variable MUST be set
 */
function getJwtSecret(authEnabled: boolean): string {
  if (process.env.JWT_SECRET) {
    return process.env.JWT_SECRET;
  }

  if (!authEnabled) {
    return '';
  }

  // In production, require explicit JWT_SECRET
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'SECURITY ERROR: JWT_SECRET environment variable must be set in production. ' +
        "Generate one with: node -e \"console.log(require('crypto').randomBytes(64).toString('hex'))\""
    );
  }

  // Development only: generate ephemeral secret (warning: tokens won't persist across restarts)
  logger.warn(
    'No JWT_SECRET set. Using ephemeral secret for development. ' +
      'Set JWT_SECRET environment variable for production use.'
  );
  return crypto.randomBytes(64).toString('hex');
}

export function getServerBaseUrl(server: HttpServer, config: ServerConfig): string {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const publicHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const host =
    publicHost.includes(':') && !publicHost.startsWith('[') ? `[${publicHost}]` : publicHost;
  // Report https:// when the server was constructed with TLS so the logged URL
  // isn't a lie. Default (plain http.Server) stays http://.
  const scheme = server instanceof HttpsServer ? 'https' : 'http';
  return `${scheme}://${host}:${port}`;
}

// Default configuration
const DEFAULT_CONFIG: ServerConfig = {
  port: parseInt(process.env.PORT || String(SERVER_CONFIG.DEFAULT_PORT), 10),
  host: process.env.HOST || SERVER_CONFIG.DEFAULT_HOST,
  cors: true,
  // Secure-by-default: localhost only. Server-to-server callers (e.g. the fleet hub)
  // ignore CORS, so this does not affect the mesh; set CORS_ORIGINS (or '*') to widen.
  corsOrigins: process.env.CORS_ORIGINS?.split(',') || DEFAULT_LOCALHOST_ORIGINS,
  rateLimit: true,
  rateLimitMax: parseInt(
    process.env.RATE_LIMIT_MAX || String(LIMIT_CONFIG.DEFAULT_RATE_LIMIT_MAX),
    10
  ),
  rateLimitWindow: parseInt(
    process.env.RATE_LIMIT_WINDOW || String(TIMEOUT_CONFIG.DEFAULT_RATE_LIMIT_WINDOW),
    10
  ),
  authEnabled:
    process.env.NODE_ENV === 'production'
      ? true // Auth is always enabled in production (fail-closed)
      : process.env.AUTH_ENABLED !== 'false',
  jwtSecret: process.env.JWT_SECRET || '',
  jwtExpiration: process.env.JWT_EXPIRATION || SERVER_CONFIG.DEFAULT_JWT_EXPIRATION,
  websocketEnabled: process.env.WS_ENABLED !== 'false',
  channelIntakeEnabled: process.env.CODEBUDDY_SERVER_CHANNEL_INTAKE === 'true',
  logging: process.env.LOGGING !== 'false',
  maxRequestSize: process.env.MAX_REQUEST_SIZE || SERVER_CONFIG.DEFAULT_MAX_REQUEST_SIZE,
  // Security headers: enabled by default, can be disabled via SECURITY_HEADERS=false
  securityHeaders: {
    enabled: process.env.SECURITY_HEADERS !== 'false',
    enableCSP: true,
    enableHSTS: process.env.NODE_ENV === 'production',
    frameOptions: 'DENY',
    referrerPolicy: 'strict-origin-when-cross-origin',
  },
};

function getFirstQueryValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === 'string' ? first : undefined;
  }
  return undefined;
}

function wantsStatusReport(query: Record<string, unknown>): boolean {
  const format = getFirstQueryValue(query.format)?.toLowerCase();
  const report = getFirstQueryValue(query.report)?.toLowerCase();
  return format === 'report' || report === '1' || report === 'true' || report === 'yes';
}

/**
 * Express `trust proxy` value from `CODEBUDDY_TRUSTED_PROXIES` (csv of
 * addresses/subnets, or Express keywords such as `loopback`). Unset or empty
 * ⇒ `false`: `req.ip` is the socket address and `X-Forwarded-For` is ignored.
 */
export function resolveTrustProxySetting(raw: string | undefined): false | string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : false;
}

/**
 * Create and configure the Express application
 */
function createApp(
  config: ServerConfig,
  cognitiveHub: CognitiveHub,
  resolveListenPort: () => number = () => config.port,
): Application {
  const app = express();

  // Trust proxy ONLY when the operator lists the proxies. Trusting one hop
  // unconditionally let any direct client pick its own `X-Forwarded-For`, and
  // thus a fresh rate-limit bucket per request (req.ip is the rate-limit key).
  app.set('trust proxy', resolveTrustProxySetting(process.env.CODEBUDDY_TRUSTED_PROXIES));
  app.set('authEnabled', config.authEnabled);
  app.set('localOrigins', namedLocalOrigins(config));
  app.set('jwtSecret', config.jwtSecret);

  // Request ID middleware
  app.use(requestIdMiddleware);

  // Security headers middleware (CSP, X-Frame-Options, HSTS, etc.)
  app.use(createSecurityHeadersMiddleware(config));

  // Logging middleware
  if (config.logging) {
    app.use(createLoggingMiddleware(config));
  }

  // No authentication: every loopback request is an anonymous admin, so a web
  // page in the operator's browser must not reach it (audit 2026-10-21, n° 6).
  if (!config.authEnabled) {
    app.use(createAnonymousBrowserGuard({ bindHost: config.host, corsOrigins: config.corsOrigins }));
  }

  // CORS
  if (config.cors) {
    const allowedOrigins = originEntries(config.corsOrigins ?? DEFAULT_LOCALHOST_ORIGINS);
    const isWildcard = allowedOrigins.includes('*');
    app.use(
      cors({
        // Function form so wildcard-port patterns (e.g. http://localhost:*) match and
        // non-browser clients (no Origin header) are allowed. '*' keeps legacy open behavior.
        origin: isWildcard
          ? true
          : (origin, cb) => cb(null, !origin || isOriginAllowed(origin, allowedOrigins)),
        credentials: !isWildcard,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
          'Content-Type',
          'Authorization',
          'X-API-Key',
          'X-Request-ID',
          'X-CSRF-Token',
        ],
      })
    );
  }

  // Separate opt-in peer bearer auth, bounded parser and rate limit; existing REST/JWT routes unchanged.
  if (process.env.CODEBUDDY_A2A_PEERS) {
    app.use(createA2AJsonRpcRoutes({ publicUrl: process.env.CODEBUDDY_A2A_PUBLIC_URL ?? `http://127.0.0.1:${config.port}/a2a/v1` }));
  }

  if (process.env.CODEBUDDY_ALEXA_QUESTIONS === 'true') {
    app.use('/api/alexa/questions', createAlexaQuestionsRouter());
  }

  // Body parsing
  app.use('/api/webhooks', ...createWebhookBodyParsers(config.maxRequestSize));
  app.use(express.json({ limit: config.maxRequestSize }));
  app.use(express.urlencoded({ extended: true, limit: config.maxRequestSize }));

  // Rate limiting
  if (config.rateLimit) {
    app.use(createRateLimitMiddleware(config));
  }

  // Health routes (no auth required)
  app.use('/api/health', healthRoutes);

  // Kubernetes-standard health aliases (no auth required)
  app.use(createK8sHealthAliases());

  // Metrics routes (no auth required for monitoring)
  app.use('/api/metrics', metricsRoutes);

  // Also expose at /metrics for Prometheus compatibility
  app.use('/metrics', metricsRoutes);

  // Mobile remote-supervision routes (custom pairing-token auth)
  app.use('/api/mobile', mobileRoutes);

  // PWA shell (HTML/CSS/JS/manifest/SW) is public; /api and /ws still require JWT.
  // Opt-in: without CODEBUDDY_MOBILE_PWA=true the route is absent (404).
  if (isMobilePwaEnabled()) {
    app.use('/__codebuddy__/mobile', mobilePwaRouter);
  } else {
    app.use('/__codebuddy__/mobile', (_req, res) => {
      res.status(404).end();
    });
  }

  // Android pairs with a local code and proves key possession before JWT auth.
  app.use('/api/auth/device', createDeviceAuthRoutes(config.jwtSecret));

  // The optional login is only available on an explicitly loopback-bound server.
  const dashboardLogin = config.authEnabled && config.host === '127.0.0.1' && process.env.CODEBUDDY_DASHBOARD_LOGIN === 'true'
    ? createDashboardLogin(app, resolveListenPort) : undefined;
  app.set('dashboardLogin', dashboardLogin);

  // Authentication (applied after public health/metrics/mobile endpoints)
  app.use(createAuthMiddleware(config, dashboardLogin?.authenticate));

  // Everything below is the owner's, once one is configured, except the entries listed in owner-gate.ts.
  app.use(ownerGate(OPEN_ROUTES, (req) => req.auth ?? {}));

  // A2A routes (auth-based, exempt from CSRF) — must be mounted BEFORE CSRF middleware
  app.use('/api/a2a', createA2AProtocolRoutes());

  // In --no-auth mode, only the deliberately constrained A2A surface remains
  // network-reachable. All general agent/session/tool/workflow routes below are
  // direct-loopback only; otherwise remote chat could invoke tools indirectly.
  app.use(requireLocalAnonymousAccess);

  // Read-only Fleet diagnostics for the CLI. These HTTP wrappers expose the
  // same server state and peer description as the Gateway WebSocket methods.
  app.get('/api/fleet/status', (_req, res) => {
    res.json({
      status: 'ok',
      connections: getConnectionStats(),
    });
  });

  app.get('/api/fleet/describe', async (req, res) => {
    const describe = getPeerMethodHandler('peer.describe');
    if (!describe) {
      res.status(503).json({ error: 'Fleet peer description is unavailable' });
      return;
    }
    try {
      const description = await describe({}, {
        connectionId: 'http-fleet-cli',
        scopes: req.auth?.scopes ?? [],
        traceId: `http-fleet-${Date.now().toString(36)}`,
        depth: 0,
      });
      res.json(fleetHttpDescribeForScopes(
        description && typeof description === 'object'
          ? description as Record<string, unknown>
          : { description },
        req.auth?.scopes,
      ));
    } catch (error) {
      res.status(503).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // CSRF protection for state-changing endpoints (POST/PUT/DELETE)
  // Applied AFTER A2A routes so they are never touched by CSRF middleware
  if (config.authEnabled && process.env.CSRF_PROTECTION !== 'false') {
    const csrfProtection = new CSRFProtection({
      secure: process.env.NODE_ENV === 'production',
    });

    // Provide CSRF token endpoint
    app.get('/api/csrf-token', (req, res) => {
      const sessionId = (req as unknown as Record<string, unknown>).sessionId as string | undefined;
      const token = csrfProtection.generateToken(sessionId);
      res.json({ token: token.token });
    });

    // Apply CSRF middleware for state-changing requests (now applied after A2A)
    app.use(csrfProtection.middleware() as express.RequestHandler);
  }

  // API routes
  app.use('/api/chat', chatRoutes);
  app.use('/api/tools', toolsRoutes);
  app.use('/api/sessions', sessionsRoutes);
  app.use('/api/memory', memoryRoutes);
  app.use('/api/lessons', lessonsRoutes);
  app.use('/api/cognition', createCognitionRoutes(cognitiveHub));
  // Workflows, ACP tasks and cloud tasks start work: same scope as POST /api/tools/:name/execute.
  const workAccess = requireReadOrWriteScope(['read', 'tools', 'tools:execute'], ['tools:execute']);
  app.use('/api/workflows', requireReadOrWriteScope(['read', 'tools', 'tools:execute'], ['tools:execute'], ['/validate']), createWorkflowApiRouter());
  app.use('/api/acp', workAccess, createACPRoutes());
  app.use('/api/cloud/tasks', requireScope('tools:execute'), createCloudTaskRoutes());
  app.use('/api/webhooks', createWebhookRoutes());
  app.use('/api', runsRoutes);

  // OpenAI-compatible alias
  app.use('/v1/chat', chatRoutes);
  app.get('/v1/models', requireScope('chat'), (_req, res) => {
    res.json({
      object: 'list',
      data: listServerModels(),
    });
  });

  // Peer routing stats endpoint
  app.get('/api/routing/stats', async (_req, res) => {
    try {
      const router = await getPeerRouter();
      res.json(router.getStats());
    } catch (error) {
      logger.error('GET /api/routing/stats failed', { error: String(error) });
      res.status(500).json({ error: 'Peer router unavailable' });
    }
  });

  // Peer route resolution endpoint (for testing/debugging)
  app.post('/api/routing/resolve', requireScope('admin'), async (req, res) => {
    const message = req.body.message as InboundMessage | undefined;
    const accountId = req.body.accountId as string | undefined;

    if (!message) {
      res.status(400).json({ error: 'message is required in request body' });
      return;
    }

    try {
      const router = await getPeerRouter();
      const resolved = router.resolve(message, accountId);
      res.json({ resolved });
    } catch (error) {
      logger.error('POST /api/routing/resolve failed', { error: String(error) });
      res.status(500).json({ error: 'Peer router unavailable' });
    }
  });

  // Daemon status endpoint
  app.get('/api/daemon/status', async (req, res) => {
    const report = wantsStatusReport(req.query as Record<string, unknown>);
    try {
      const { getDaemonManager } = await import('../daemon/index.js');
      const manager = getDaemonManager();
      const status = await manager.status();
      if (report) {
        const { buildDaemonStatusReport } = await import('../daemon/status-reports.js');
        res.json(buildDaemonStatusReport(status));
        return;
      }
      res.json(status);
    } catch (_error) {
      const status = { running: false, services: [], restartCount: 0 };
      if (report) {
        const { buildDaemonStatusReport } = await import('../daemon/status-reports.js');
        res.json(buildDaemonStatusReport(status));
        return;
      }
      res.json(status);
    }
  });

  // Daemon health endpoint
  app.get('/api/daemon/health', async (_req, res) => {
    try {
      const { getHealthMonitor } = await import('../daemon/index.js');
      const monitor = getHealthMonitor();
      res.json(monitor.getHealthSummary());
    } catch (_error) {
      res.json({ status: 'unknown', uptime: 0, memory: { percentage: 0, rss: 0 }, services: [] });
    }
  });

  // Cron jobs endpoints
  app.get('/api/cron/jobs', async (_req, res) => {
    try {
      const { getCronScheduler } = await import('../scheduler/cron-scheduler.js');
      const scheduler = getCronScheduler();
      await scheduler.loadFromDisk();
      const jobs = scheduler.listJobs();
      res.json({ jobs, stats: scheduler.getStats() });
    } catch (_error) {
      res.json({ jobs: [], stats: {} });
    }
  });

  app.post('/api/cron/jobs/:id/trigger', requireScope('admin'), async (req, res) => {
    try {
      const { getCronScheduler, isReliableCronEnv } = await import('../scheduler/cron-scheduler.js');
      const scheduler = getCronScheduler();
      await scheduler.loadFromDisk();
      const reliableCron = isReliableCronEnv();
      if (reliableCron) {
        // CODEBUDDY_CRON_RELIABLE: run through a real executor, never a fake success.
        // Register before attach: a script trigger can chain to a message job,
        // and a later timer in this process uses the same bridge.
        await import('../daemon/register-cron-agent.js');
        const { attachReliableCronExecutor } = await import('../daemon/reliable-cron.js');
        await attachReliableCronExecutor(scheduler, { bridge: { notepadDir: scheduler.notepadDir } });
      }
      let jobId = String(req.params.id || '');
      if (reliableCron && jobId && !scheduler.getJob(jobId)) {
        // Same id resolution as `buddy cron run` and the cronjob tool: exact id,
        // else a unique prefix; an ambiguous prefix is an explicit conflict.
        const matches = scheduler.listJobs().filter((j) => j.id.startsWith(jobId));
        if (matches.length > 1) {
          res.status(409).json({ error: `Job id prefix "${jobId}" is ambiguous (${matches.length} matches)` });
          return;
        }
        if (matches.length === 1) jobId = matches[0]!.id;
      }
      const triggered = scheduler.getJob(jobId);
      // A daemon that already attached CronAgentBridge (default mode, with an
      // API key or the learning loop) did not pass through the reliable branch.
      if (!reliableCron && scheduler.hasTaskExecutor() && triggered) {
        await import('../daemon/register-cron-agent.js');
      }
      const run = await scheduler.runJobNow(jobId);
      if (run) {
        res.json({ success: reliableCron ? run.status !== 'error' : true, run });
      } else {
        res.status(404).json({ error: 'Job not found' });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Notification preferences endpoints
  app.get('/api/notifications/preferences', async (_req, res) => {
    try {
      const { getNotificationManager } = await import('../agent/proactive/index.js');
      const manager = getNotificationManager();
      res.json(manager.getPreferences());
    } catch (_error) {
      res.json({});
    }
  });

  app.post('/api/notifications/preferences', requireScope('admin'), async (req, res) => {
    try {
      if (!req.body || typeof req.body !== 'object') {
        res.status(400).json({ error: 'Request body must be a JSON object' });
        return;
      }
      const { getNotificationManager } = await import('../agent/proactive/index.js');
      const manager = getNotificationManager();
      manager.setPreferences(req.body);
      res.json(manager.getPreferences());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Webhook endpoints
  app.get('/api/webhooks', async (_req, res) => {
    try {
      const { WebhookManager } = await import('../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      res.json(mgr.list());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/webhooks', requireScope('admin'), async (req, res) => {
    try {
      const { name, agentMessage, secret } = req.body;
      if (!name || typeof name !== 'string' || !agentMessage || typeof agentMessage !== 'string') {
        res.status(400).json({ error: 'name (string) and agentMessage (string) are required' });
        return;
      }
      if (name.length > 256 || agentMessage.length > 4096) {
        res.status(400).json({ error: 'name max 256 chars, agentMessage max 4096 chars' });
        return;
      }
      const { WebhookManager } = await import('../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      const hook = mgr.register(name, agentMessage, secret);
      res.status(201).json(hook);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/webhooks/:id', requireScope('admin'), async (req, res) => {
    try {
      const { WebhookManager } = await import('../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      if (mgr.remove(String(req.params.id || ''))) {
        res.json({ success: true });
      } else {
        res.status(404).json({ error: 'Webhook not found' });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/webhooks/:id/trigger', requireScope('admin'), async (req, res) => {
    try {
      const { WebhookManager } = await import('../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      const signature = req.headers['x-webhook-signature'] as string | undefined;
      const result = mgr.processPayload(String(req.params.id || ''), req.body, signature);
      if ('error' in result) {
        const status = result.error === 'Webhook not found' ? 404 : 400;
        res.status(status).json(result);
      } else {
        res.json(result);
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Heartbeat endpoints
  app.get('/api/heartbeat/status', async (req, res) => {
    const report = wantsStatusReport(req.query as Record<string, unknown>);
    try {
      const { getHeartbeatEngine } = await import('../daemon/heartbeat.js');
      const engine = getHeartbeatEngine();
      const status = engine.getStatus();
      if (report) {
        const { buildHeartbeatStatusReport } = await import('../daemon/status-reports.js');
        res.json(buildHeartbeatStatusReport(status, engine.getConfig()));
        return;
      }
      res.json(status);
    } catch (_error) {
      const status = {
        running: false,
        enabled: false,
        lastRunTime: null,
        nextRunTime: null,
        consecutiveSuppressions: 0,
        totalTicks: 0,
        totalSuppressions: 0,
        lastResult: null,
      };
      if (report) {
        const { buildHeartbeatStatusReport } = await import('../daemon/status-reports.js');
        res.json(buildHeartbeatStatusReport(status, {
          intervalMs: 0,
          activeHoursStart: 0,
          activeHoursEnd: 0,
          timezone: 'unknown',
          heartbeatFilePath: '',
          suppressionKeyword: 'HEARTBEAT_OK',
          maxConsecutiveSuppressions: 0,
          enabled: false,
        }));
        return;
      }
      res.json({ running: false, enabled: false, totalTicks: 0 });
    }
  });

  app.post('/api/heartbeat/start', requireScope('admin'), async (_req, res) => {
    try {
      const { getHeartbeatEngine } = await import('../daemon/heartbeat.js');
      const engine = getHeartbeatEngine();
      engine.start();
      res.json({ success: true, status: engine.getStatus() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/heartbeat/stop', requireScope('admin'), async (_req, res) => {
    try {
      const { getHeartbeatEngine } = await import('../daemon/heartbeat.js');
      const engine = getHeartbeatEngine();
      engine.stop();
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/heartbeat/tick', requireScope('admin'), async (_req, res) => {
    try {
      const { getHeartbeatEngine } = await import('../daemon/heartbeat.js');
      const engine = getHeartbeatEngine();
      const result = await engine.tick();
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Skills Hub endpoints
  app.get('/api/hub/search', async (req, res) => {
    try {
      const { getSkillsHub } = await import('../skills/hub.js');
      const hub = getSkillsHub();
      const query = (req.query.q as string) || '';
      const tags = req.query.tags ? (req.query.tags as string).split(',') : undefined;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : undefined;
      const result = await hub.search(query, { tags, limit });
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/hub/installed', async (_req, res) => {
    try {
      const { getSkillsHub } = await import('../skills/hub.js');
      const hub = getSkillsHub();
      res.json(hub.list());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/hub/install', requireScope('admin'), async (req, res) => {
    try {
      const { name, version } = req.body;
      if (!name || typeof name !== 'string') {
        res.status(400).json({ error: 'name (string) is required' });
        return;
      }
      if (version && typeof version !== 'string') {
        res.status(400).json({ error: 'version must be a string' });
        return;
      }
      const { getSkillsHub } = await import('../skills/hub.js');
      const hub = getSkillsHub();
      const installed = await hub.install(name, version);
      res.json(installed);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/hub/:name', requireScope('admin'), async (req, res) => {
    try {
      const { getSkillsHub } = await import('../skills/hub.js');
      const hub = getSkillsHub();
      const removed = await hub.uninstall(String(req.params.name || ''));
      if (removed) {
        res.json({ success: true });
      } else {
        res.status(404).json({ error: 'Skill not found' });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Identity endpoints
  app.get('/api/identity', async (_req, res) => {
    try {
      const { getIdentityManager } = await import('../identity/identity-manager.js');
      const mgr = getIdentityManager();
      await mgr.load(process.cwd());
      res.json(mgr.getAll());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/identity/prompt', async (_req, res) => {
    try {
      const { getIdentityManager } = await import('../identity/identity-manager.js');
      const mgr = getIdentityManager();
      await mgr.load(process.cwd());
      res.json({ prompt: mgr.getPromptInjection() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put('/api/identity/:name', requireScope('admin'), async (req, res) => {
    try {
      const { content } = req.body;
      if (!content || typeof content !== 'string') {
        res.status(400).json({ error: 'content (string) is required' });
        return;
      }
      if (content.length > 65536) {
        res.status(400).json({ error: 'content exceeds maximum length (64KB)' });
        return;
      }
      const { getIdentityManager } = await import('../identity/identity-manager.js');
      const mgr = getIdentityManager();
      await mgr.load(process.cwd());
      await mgr.set(String(req.params.name || ''), content);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Group security endpoints
  app.get('/api/groups/status', async (_req, res) => {
    try {
      const { getGroupSecurity } = await import('../channels/group-security.js');
      const mgr = getGroupSecurity();
      res.json(mgr.getStats());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/groups/list', async (_req, res) => {
    try {
      const { getGroupSecurity } = await import('../channels/group-security.js');
      const mgr = getGroupSecurity();
      res.json(mgr.listGroups());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/groups/block', requireScope('admin'), async (req, res) => {
    try {
      const { userId } = req.body;
      if (!userId || typeof userId !== 'string') {
        res.status(400).json({ error: 'userId (string) is required' });
        return;
      }
      const { getGroupSecurity } = await import('../channels/group-security.js');
      const mgr = getGroupSecurity();
      mgr.addToBlocklist(userId);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/groups/block/:userId', requireScope('admin'), async (req, res) => {
    try {
      const { getGroupSecurity } = await import('../channels/group-security.js');
      const mgr = getGroupSecurity();
      if (mgr.removeFromBlocklist(String(req.params.userId || ''))) {
        res.json({ success: true });
      } else {
        res.status(404).json({ error: 'User not in blocklist' });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Auth profile endpoints
  app.get('/api/auth-profiles', async (_req, res) => {
    try {
      const { getAuthProfileManager } = await import('../auth/profile-manager.js');
      const mgr = getAuthProfileManager();
      res.json(mgr.getStatus());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/auth-profiles', requireScope('admin'), async (req, res) => {
    try {
      const profile = req.body;
      if (!profile || typeof profile !== 'object') {
        res.status(400).json({ error: 'Request body must be a JSON object' });
        return;
      }
      if (
        !profile.id ||
        typeof profile.id !== 'string' ||
        !profile.provider ||
        typeof profile.provider !== 'string'
      ) {
        res.status(400).json({ error: 'id (string) and provider (string) are required' });
        return;
      }
      const { getAuthProfileManager } = await import('../auth/profile-manager.js');
      const mgr = getAuthProfileManager();
      mgr.addProfile({
        type: 'api-key',
        credentials: {},
        priority: 0,
        metadata: {},
        ...profile,
      });
      res.status(201).json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/auth-profiles/:id', requireScope('admin'), async (req, res) => {
    try {
      const { getAuthProfileManager } = await import('../auth/profile-manager.js');
      const mgr = getAuthProfileManager();
      if (mgr.removeProfile(String(req.params.id || ''))) {
        res.json({ success: true });
      } else {
        res.status(404).json({ error: 'Profile not found' });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/auth-profiles/reset', requireScope('admin'), async (_req, res) => {
    try {
      const { getAuthProfileManager } = await import('../auth/profile-manager.js');
      const mgr = getAuthProfileManager();
      mgr.clearCooldowns();
      res.json({ success: true, profiles: mgr.getStatus() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Root endpoint
  app.get('/', (_req, res) => {
    res.json({
      name: 'Code Buddy API',
      version: SERVER_VERSION,
      docs: '/api/docs',
      health: '/api/health',
      metrics: '/api/metrics',
      cloud: '/api/cloud/tasks',
      dashboard: '/__codebuddy__/dashboard/',
      metricsDashboard: '/api/metrics/dashboard',
    });
  });

  // API docs placeholder
  app.get('/api/docs', (req, res) => {
    res.json({
      openapi: '3.0.0',
      info: {
        title: 'Code Buddy API',
        version: SERVER_VERSION,
        description: 'REST API for Code Buddy AI agent',
      },
      servers: [
        {
          url: `http://${config.host}:${resolveListenPort()}`,
          description: 'Local server',
        },
      ],
      paths: {
        '/api/health': {
          get: { summary: 'Health check', tags: ['Health'] },
        },
        '/api/metrics': {
          get: { summary: 'Prometheus-compatible metrics', tags: ['Metrics'] },
        },
        '/api/metrics/json': {
          get: { summary: 'JSON format metrics', tags: ['Metrics'] },
        },
        '/api/metrics/dashboard': {
          get: { summary: 'HTML metrics dashboard', tags: ['Metrics'] },
        },
        '/api/metrics/snapshot': {
          get: { summary: 'Current metrics snapshot', tags: ['Metrics'] },
        },
        '/api/metrics/history': {
          get: { summary: 'Historical metrics data', tags: ['Metrics'] },
        },
        '/api/chat': {
          post: {
            summary: 'Send chat message',
            tags: ['Chat'],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['messages'],
                    properties: {
                      messages: { type: 'array', items: { type: 'object' } },
                      sessionId: {
                        type: 'string',
                        maxLength: 512,
                        description: 'Logical conversation shared by REST chat and tool calls.',
                      },
                      stream: { type: 'boolean' },
                    },
                  },
                },
              },
            },
          },
        },
        '/api/chat/completions': {
          post: {
            summary: 'OpenAI-compatible chat completions',
            tags: ['Chat'],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['messages'],
                    properties: {
                      messages: { type: 'array', items: { type: 'object' } },
                      session_id: {
                        type: 'string',
                        maxLength: 512,
                        description: 'OpenAI-style logical conversation identifier.',
                      },
                      sessionId: {
                        type: 'string',
                        maxLength: 512,
                        description: 'Code Buddy alias for session_id.',
                      },
                      stream: { type: 'boolean' },
                    },
                  },
                },
              },
            },
          },
        },
        '/api/tools': {
          get: { summary: 'List available tools', tags: ['Tools'] },
        },
        '/api/tools/{name}/execute': {
          post: {
            summary: 'Execute a tool',
            tags: ['Tools'],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      parameters: { type: 'object' },
                      confirmed: { type: 'boolean' },
                      sessionId: {
                        type: 'string',
                        maxLength: 512,
                        description: 'Logical conversation shared with REST chat.',
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/api/tools/batch': {
          post: {
            summary: 'Execute a sequence of tools in one logical conversation',
            tags: ['Tools'],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['tools'],
                    properties: {
                      tools: { type: 'array', maxItems: 10, items: { type: 'object' } },
                      sessionId: {
                        type: 'string',
                        maxLength: 512,
                        description: 'Logical conversation shared with REST chat.',
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/api/sessions': {
          get: { summary: 'List sessions', tags: ['Sessions'] },
          post: { summary: 'Create session', tags: ['Sessions'] },
        },
        '/api/memory': {
          get: { summary: 'List memory entries', tags: ['Memory'] },
          post: { summary: 'Create memory entry', tags: ['Memory'] },
        },
        '/api/workflows': {
          get: { summary: 'List all workflows', tags: ['Workflows'] },
          post: { summary: 'Create a workflow', tags: ['Workflows'] },
        },
        '/api/workflows/{id}': {
          get: { summary: 'Get workflow details', tags: ['Workflows'] },
          put: { summary: 'Update a workflow', tags: ['Workflows'] },
          delete: { summary: 'Delete a workflow', tags: ['Workflows'] },
        },
        '/api/workflows/{id}/run': {
          post: { summary: 'Execute a workflow', tags: ['Workflows'] },
        },
        '/api/workflows/{id}/status': {
          get: { summary: 'Get execution status', tags: ['Workflows'] },
        },
        '/api/workflows/validate': {
          post: { summary: 'Validate a workflow DAG (cycles, missing deps)', tags: ['Workflows'] },
        },
        '/api/workflows/{id}/optimize': {
          get: { summary: 'Run AFlow optimization on a workflow', tags: ['Workflows'] },
        },
        '/api/acp/send': {
          post: { summary: 'Send a message to an agent', tags: ['ACP'] },
        },
        '/api/acp/agents': {
          get: { summary: 'List available agents', tags: ['ACP'] },
        },
        '/api/acp/request': {
          post: { summary: 'Submit a task to an agent', tags: ['ACP'] },
        },
        '/api/acp/tasks/{id}': {
          get: { summary: 'Get task status', tags: ['ACP'] },
        },
        '/api/acp/tasks/{id}/yield': {
          post: { summary: 'Yield (pause) a task', tags: ['ACP'] },
        },
        '/api/acp/tasks/{id}/resume': {
          post: { summary: 'Resume a yielded task', tags: ['ACP'] },
        },
        '/api/acp/sessions': {
          get: { summary: 'List named sessions', tags: ['ACP'] },
          post: { summary: 'Create a named session', tags: ['ACP'] },
        },
        '/api/acp/sessions/{name}': {
          get: { summary: 'Get session with tasks', tags: ['ACP'] },
          delete: { summary: 'Delete a session', tags: ['ACP'] },
        },
        '/api/cloud/tasks': {
          get: { summary: 'List cloud background tasks', tags: ['Cloud'] },
          post: { summary: 'Submit a new cloud background task', tags: ['Cloud'] },
        },
        '/api/cloud/tasks/{id}': {
          get: { summary: 'Get cloud task status and result', tags: ['Cloud'] },
          delete: { summary: 'Delete a cloud task record', tags: ['Cloud'] },
        },
        '/api/cloud/tasks/{id}/stream': {
          get: { summary: 'SSE stream of cloud task progress', tags: ['Cloud'] },
        },
        '/api/cloud/tasks/{id}/cancel': {
          post: { summary: 'Cancel a running cloud task', tags: ['Cloud'] },
        },
        '/api/cloud/tasks/{id}/logs': {
          get: { summary: 'Get cloud task execution logs', tags: ['Cloud'] },
        },
      },
    });
  });

  // Canvas / A2UI (documented at /__codebuddy__/canvas/:id and /__codebuddy__/a2ui/)
  // Pushed pages run on this origin, next to the dashboard: writing needs the execute scope.
  app.use(['/__codebuddy__/canvas', '/__codebuddy__/a2ui'],
    requireReadOrWriteScope(['read', 'chat', 'tools', 'tools:execute'], ['tools:execute']));
  app.use('/__codebuddy__', createCanvasRouter());

  // Dashboard SPA
  app.use('/__codebuddy__/dashboard', createDashboardRouter());
  if (app.get('dashboardLogin')) app.use('/dashboard', createDashboardRouter());

  // 404 handler
  app.use(notFoundHandler);

  // Error handler
  app.use(errorHandler);

  return app;
}

/** Guards the sensory layer against double-wiring on a second in-process start. */
let sensoryWired = false;
/** Teardown fns for the sensory layer (bridge close, listener unsubscribes, scheduler stop). */
let sensoryTeardown: Array<() => void | Promise<void>> = [];

/**
 * Start the server
 */
export async function startServer(userConfig: Partial<ServerConfig> = {}): Promise<{
  app: Application;
  server: HttpServer;
  config: ServerConfig;
  /** Main-process-only authority; never serialize this through HTTP or IPC. */
  cognitionPort: CognitivePort;
}> {
  const mergedConfig = { ...DEFAULT_CONFIG, ...userConfig };
  const config: ServerConfig = {
    ...mergedConfig,
    jwtSecret: userConfig.jwtSecret ?? getJwtSecret(mergedConfig.authEnabled),
  };
  // Before any side effect or socket: an unauthenticated non-loopback bind is
  // refused unless the operator opted in explicitly.
  const exposure = assertServerExposureAllowed(config);
  if (process.env.CODEBUDDY_VOICE_REACHY === 'true' && config.host !== '127.0.0.1') {
    throw new Error('CODEBUDDY_VOICE_REACHY exige un serveur sur 127.0.0.1');
  }

  try {
    await initializeDatabase();
    logger.debug('Database initialized for API server');
  } catch (error) {
    logger.warn('Database initialization failed; API server will start with degraded health', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Initialize metrics collector
  initMetrics({
    consoleExport: process.env.METRICS_CONSOLE === 'true',
    fileExport: process.env.METRICS_FILE === 'true',
    filePath: process.env.METRICS_PATH,
    exportInterval: parseInt(
      process.env.METRICS_INTERVAL || String(TIMEOUT_CONFIG.DEFAULT_METRICS_INTERVAL),
      10
    ),
  });

  // Initialize Prometheus exporter for advanced analytics metrics
  try {
    const { getPrometheusExporter, createMetricsCollector } =
      await import('../analytics/prometheus-exporter.js');
    const promExporter = getPrometheusExporter({
      prefix: 'codebuddy_',
      defaultLabels: { service: 'codebuddy-server' },
    });
    createMetricsCollector(promExporter);
    logger.debug('Prometheus exporter initialized');
  } catch {
    /* prometheus exporter optional */
  }

  const cognitiveHub = new CognitiveHub();
  const cognitionPort = new InProcessCognitivePort(
    cognitiveHub,
    createInternalCognitivePrincipal('embedded-cowork'),
  );
  const advertisedPort = { current: config.port };
  const app = createApp(config, cognitiveHub, () => advertisedPort.current);
  // Optional TLS: serve the API (including /api/mobile) over HTTPS when
  // CODEBUDDY_HTTPS / CODEBUDDY_MOBILE_TLS is set so the mobile-supervision
  // endpoint can be exposed off-device securely. Default (no env) is plain HTTP,
  // byte-for-byte unchanged. resolveServerTlsOptions() throws (never silently
  // downgrades) if TLS is requested but cannot be satisfied. The https.Server
  // surface (listen/address/on('upgrade')/close) matches http.Server at runtime,
  // so we keep the `HttpServer` type to avoid widening downstream signatures.
  const tlsOptions = resolveServerTlsOptions();
  const server: HttpServer = tlsOptions
    ? (createHttpsServer(tlsOptions, app) as unknown as HttpServer)
    : createServer(app);
  (server as unknown as { _cognitiveHub?: CognitiveHub })._cognitiveHub = cognitiveHub;
  (server as unknown as { _cognitionPort?: InProcessCognitivePort })._cognitionPort = cognitionPort;

  const startChannelBridge = async (baseUrl: string): Promise<void> => {
    // Durable deliveries wait for this boot before judging a channel missing.
    const channelBootDone = beginChannelBoot();
    try {
      const { getChannelManager } = await import('../channels/index.js');
      const { loadChannelConfig, instantiateChannel } =
        await import('../commands/handlers/channel-handlers.js');
      const { startChannelA2ABridge } = await import('./channel-a2a-bridge.js');

      const manager = getChannelManager();
      const cfg = loadChannelConfig();
      let startedChannels = 0;
      if (!cfg || cfg.channels.length === 0) {
        logger.info(
          '[channel-a2a-bridge] no .codebuddy/channels.json found, skipping channel boot'
        );
      } else {
        for (const chCfg of cfg.channels) {
          if (!chCfg.enabled) continue;
          try {
            const channel = await instantiateChannel(chCfg);
            if (channel) {
              manager.registerChannel(channel);
              await channel.connect();
              startedChannels++;
              logger.info(`[channel-a2a-bridge] ${chCfg.type} channel started`);
            }
          } catch (err) {
            logger.warn(`[channel-a2a-bridge] ${chCfg.type} failed to start`, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      channelBootDone();

      // Without a running channel there is nothing to bridge: do not attach a
      // reply handler nor announce a hub model unrelated to the user's provider.
      if (startedChannels === 0) {
        if (cfg && cfg.channels.length > 0) {
          logger.info('[channel-a2a-bridge] no channel started, bridge not started');
        }
        return;
      }

      const bridge = startChannelA2ABridge({
        hubBaseUrl: baseUrl,
        channelManager: manager,
        defaultSkill: process.env.A2A_BRIDGE_DEFAULT_SKILL || 'ollama-qwen3-4b',
        defaultModel: resolveModelRole('a2a', { provider: 'ollama', explicit: process.env.A2A_BRIDGE_DEFAULT_MODEL }).model,
        defaultAgent: process.env.A2A_BRIDGE_DEFAULT_AGENT,
      });
      // Stash on the http server for graceful shutdown.
      (server as unknown as { _channelA2ABridge?: { stop: () => void } })._channelA2ABridge =
        bridge;
    } catch (err) {
      logger.warn('[channel-a2a-bridge] init failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      channelBootDone();
    }
  };

  // Setup WebSocket if enabled
  if (config.websocketEnabled) {
    await setupWebSocket(server, config);
    const unwireCognition = wireCognitionBridge(cognitiveHub);
    (server as unknown as { _unwireCognition?: () => void })._unwireCognition =
      unwireCognition;
    logger.info('WebSocket server enabled at /ws');
    logger.info('Cognitive bus enabled at /ws (bounded, scoped, resumable)');
    if (process.env.CODEBUDDY_LOCATION_SHARING === 'true') {
      (server as unknown as { _unwireLocation?: () => void })._unwireLocation =
        wireLocationBridge();
      logger.info('Phone location sharing enabled at /ws (bmp.location.*, memory only)');
    }
    // Dedicated desktop (Cowork) endpoint for the conversational core only
    // (chat / sessions / live stream events). Speaks the Cowork ClientEvent
    // /ServerEvent protocol, auth at handshake (JWT), origin-hardened. Mounted
    // additively via a prepended `upgrade` listener so /ws stays untouched.
    await setupDesktopWebSocket(server, config);
    logger.info(`Desktop WebSocket endpoint enabled at /desktop`);
    // Phase (d).9 — start the fleet presence beacon. Periodic
    // fleet:peer:heartbeat events let remote FleetListener clients flag
    // a peer as stale when they stop arriving. Idempotent + unref'd.
    startFleetHeartbeat();
    // Hermes-style autonomous tick daemon. Wakes the proven
    // `fleet-tick-handler.runFleetTick()` (Phase (d).18) as an
    // in-process timer when `CODEBUDDY_FLEET_REPO_PATH` is set —
    // otherwise it logs `daemon inactive` and stays opt-in.
    startAutonomousTick({
      repoPath: process.env.CODEBUDDY_FLEET_REPO_PATH,
      host:
        process.env.CODEBUDDY_FLEET_HOSTNAME ||
        process.env.CODEBUDDY_FLEET_MACHINE_LABEL ||
        os.hostname(),
      intervalMs: Number(process.env.CODEBUDDY_FLEET_TICK_INTERVAL_MS) || undefined,
    });
    // /api/health apiHeartbeat — periodically pings the configured LLM
    // base URL so the dashboard shows a live latency + reachability
    // status instead of `lastCheck: null`.
    startApiHeartbeatMonitor();
    // Phase (d).10 — bridge SmartCompactionEngine lifecycle events to
    // fleet:peer:compacting:* so remote Claudes know when this peer is
    // briefly indisposed by a summarization pass.
    wireCompactionBridge();
    // Phase (d).23 — peer.tool.invoke read-only bridge. No factory
    // needed: the bridge wraps standalone executors and runs gates
    // (allowlist + fleetSafe + workspace root) per invocation.
    wirePeerToolBridge();
    // CB2 INNOV-4 — pull-only CKG federation. The method remains registered
    // when disabled so callers receive CKG_SYNC_NOT_ENABLED; its handler gates
    // before touching the ledger.
    wirePeerCkgBridge();
    wireRucheBridge();
    wirePeerMissionExchangeBridge();
    // Phase (d).16a — auto-detect the peer.chat client from env
    // (priority order: ollama > grok > anthropic > gemini > openai).
    // When no key is detected, peer.chat still wires but answers
    // CLIENT_UNAVAILABLE. The providerInfo is surfaced via peer.describe
    // so remote Claudes know what they're talking to.
    (async () => {
      try {
        const { createPeerChatClientFromEnv, createPeerChatClientForProvider } =
          await import('../fleet/peer-chat-client-factory.js');
        const factory = createPeerChatClientFromEnv();
        if (factory) {
          wirePeerChatBridge(
            () => factory.client,
            factory.info,
            (provider, model) => createPeerChatClientForProvider(provider, model),
          );
          await wirePeerSessionBridge(
            () => factory.client,
            factory.info,
            (provider, model) => createPeerChatClientForProvider(provider, model),
          );
          logger.info(
            `[fleet] peer.chat wired: ${factory.info.provider} (${factory.info.model}${factory.info.isLocal ? ', local' : ''})`
          );
        } else {
          wirePeerChatBridge(
            () => null,
            null,
            (provider, model) => createPeerChatClientForProvider(provider, model),
          );
          await wirePeerSessionBridge(
            () => null,
            null,
            (provider, model) => createPeerChatClientForProvider(provider, model),
          );
          logger.info(
            '[fleet] peer.chat wired without provider — set GOOGLE_API_KEY / GROK_API_KEY / ... or OLLAMA_HOST to activate'
          );
        }
      } catch (err) {
        logger.warn('[fleet] peer.chat factory failed, falling back to null client', {
          error: err instanceof Error ? err.message : String(err),
        });
        wirePeerChatBridge(() => null);
        await wirePeerSessionBridge(() => null);
      }
    })().catch(() => {
      /* unhandled-rejection guard */
    });
  }

  return new Promise((resolve, reject) => {
    server.listen(config.port, config.host, async () => {
      const bound = server.address();
      if (bound && typeof bound === 'object') advertisedPort.current = bound.port;
      if (config.daemonHeartbeatControl) {
        try {
          const { startHeartbeatControl } = await import('../daemon/heartbeat-control.js');
          const heartbeat = await startHeartbeatControl('daemon');
          server.once('close', () => {
            void heartbeat.close().catch(() => logger.warn('Could not clear daemon heartbeat control.'));
          });
        } catch (error) {
          logger.warn('Daemon heartbeat control unavailable', { error: String(error) });
        }
      }
      if (process.env.CODEBUDDY_SERVER_LOOPBACK_ALSO === 'true') {
        await startLoopbackListener(server, app, config.host, tlsOptions);
      }
      const baseUrl = getServerBaseUrl(server, config);

      logger.info(`API Server started on ${baseUrl}`);
      logger.info(`Health: ${baseUrl}/api/health`);
      logger.info(`Metrics: ${baseUrl}/api/metrics`);
      logger.info(`Dashboard: ${baseUrl}/__codebuddy__/dashboard/`);
      const dashboardTicket = app.get('dashboardLogin')?.link();
      if (dashboardTicket) process.stdout.write(`Dashboard login: ${baseUrl}/__codebuddy__/dashboard-login#token=${dashboardTicket}\n`);
      logger.info(`Metrics Dashboard: ${baseUrl}/api/metrics/dashboard`);
      logger.info(`Docs: ${baseUrl}/api/docs`);
      logger.info(`WebSocket: ${config.websocketEnabled ? 'Enabled (/ws)' : 'Disabled'}`);
      // Non-blocking: warn once when the Ollama model the server will use is not installed.
      void (async () => {
        try {
          const { serverOllamaStartupWarning } = await import('./ollama-model-startup-warning.js');
          const warning = await serverOllamaStartupWarning();
          if (warning) logger.warn(warning);
        } catch {
          // A diagnostic must never break startup.
        }
      })();
      let alexaVoiceWired = false;
      // Fleet rooms (opt-in): persistent signed messages between members. Wired
      // after listen so auth audiences use the port actually bound.
      if (config.websocketEnabled && process.env.CODEBUDDY_FLEET_ROOMS === 'true') {
        try {
          const address = server.address();
          const port = address && typeof address === 'object' ? address.port : config.port;
          const { startFleetRooms } = await import('../fleet/rooms/room-server.js');
          (server as unknown as { _fleetRooms?: { stop: () => void } })._fleetRooms =
            startFleetRooms({ port });
        } catch (error) {
          logger.warn('[fleet-rooms] not enabled', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // Sensory nervous-system bridge (opt-in): ingress for the Rust buddy-sense
      // daemon → internal event bus → reactions. Loopback-only.
      if (process.env.CODEBUDDY_SENSORY === 'true' && !sensoryWired) {
        sensoryWired = true; // wire once per process (a 2nd start would double listeners + re-bind the port)
        try {
          const { startSensoryBridge } = await import('../sensory/sensory-bridge.js');
          const { shouldWireSpeechReaction, wireSensoryReactions } = await import('../sensory/reactions.js');
          const { getHeartbeatScheduler } = await import('../sensory/heartbeat-scheduler.js');
          const sensoryBridgeHandle = startSensoryBridge();
          sensoryTeardown.push(() => sensoryBridgeHandle.close());
          await sensoryBridgeHandle.ready;
          if (process.env.CODEBUDDY_VOICE_CONVERSATION === 'true') {
            if (!process.env.CODEBUDDY_SENSORY_TOKEN) throw new Error('Conversation requires CODEBUDDY_SENSORY_TOKEN');
            const { startResidentConversation } = await import('../sensory/resident-conversation.js');
            const conversation = await startResidentConversation();
            sensoryTeardown.push(conversation.stop);
            await conversation.ready;
            alexaVoiceWired = true;
          } else {
          const unwireReactions = wireSensoryReactions();
          const { wireSensoryWorkspace } = await import('../cognition/sensory-workspace.js');
          const embodiedCognition = wireSensoryWorkspace({
            workspace: cognitiveHub.workspace,
            mesh: cognitiveHub.mesh,
          });
          const { CognitiveContextProjector } = await import('../cognition/context-renderer.js');
          const cognitiveContextProjector = new CognitiveContextProjector(
            embodiedCognition.workspace,
          );
          sensoryTeardown.push(
            unwireReactions,
            () => embodiedCognition.close(),
          );
          logger.info(
            'Embodied cognition: Enabled in shadow mode (bounded workspace + parallel specialist mailboxes)',
          );
          if (config.websocketEnabled && process.env.CODEBUDDY_AVATAR_BRIDGE !== 'false') {
            const [{ wireAvatarGatewayBridge }, { broadcast }] = await Promise.all([
              import('../avatar/avatar-gateway-bridge.js'),
              import('./websocket/handler.js'),
            ]);
            const unsubscribeAvatar = wireAvatarGatewayBridge(broadcast);
            sensoryTeardown.push(unsubscribeAvatar);
            logger.info(
              'Avatar performance bridge: Enabled (Gateway avatar:event, scope avatar:read)'
            );
          }
          // Vision reaction (opt-in) — vision/motion → bounded local VLM description.
          // Requires a shared token: a frame can trigger the webcam, so refuse to
          // wire it on an unauthenticated bridge.
          const sensoryToken = process.env.CODEBUDDY_SENSORY_TOKEN;
          // One shared response decider for the whole sensory session: the vision
          // arrival greeting opens the engagement window (markEngaged) that the
          // speech reaction's gate reads, so a greeted visitor's natural reply is
          // treated as addressed — no wake-word needed. Without this shared wiring
          // the greeting played but never opened a conversation.
          const { createResponseDecider, resolveSensoryResponsePolicy } = await import(
            '../sensory/respond-decider.js'
          );
          const responsePolicy = resolveSensoryResponsePolicy();
          for (const warning of responsePolicy.warnings) {
            logger.warn(`[respond-policy] ${warning}`);
          }
          const responseDecider = createResponseDecider({ chimeIn: responsePolicy.chimeIn });
          const { setVoiceResponseDecider } = await import('../sensory/voice-loop.js');
          setVoiceResponseDecider(responseDecider);
          sensoryTeardown.push(() => setVoiceResponseDecider(undefined));
          {
            const { shouldWireVisionReaction, wireVisionReaction } = await import('../sensory/vision-reaction.js');
            if (shouldWireVisionReaction({ camera: process.env.CODEBUDDY_SENSORY_CAMERA, token: sensoryToken })) {
              sensoryTeardown.push(wireVisionReaction());
              logger.info('Sensory vision reaction: Enabled (vision/motion → camera_analyze)');
            } else if (process.env.CODEBUDDY_SENSORY_CAMERA === 'true') {
              logger.warn('Sensory vision reaction NOT enabled: set CODEBUDDY_SENSORY_TOKEN to allow camera triggering.');
            }
            // Semantic vision events (person_entered/lost, drowsy) from the vision sidecar.
            if (shouldWireVisionReaction({ camera: process.env.CODEBUDDY_SENSORY_CAMERA, token: sensoryToken })) {
              const { wireSemanticVisionReaction } = await import('../sensory/semantic-vision-reaction.js');
              // The SHARED instance: a private one would record the face in an object nobody can read.
              const { getFaceIdentityState } = await import('../sensory/face-identity-state.js');
              const faceIdentityState = getFaceIdentityState();
              sensoryTeardown.push(
                wireSemanticVisionReaction({
                  onEngage: () => responseDecider.markEngaged('arrival'),
                  onIdentityChange: (recognizedUserPresent: boolean) => {
                    faceIdentityState.setRecognized(recognizedUserPresent);
                  },
                }),
              );
              logger.info('Sensory semantic-vision reaction: Enabled (person/drowsy → alert + greet→engage + identity tracking)');
            }
            // Event→action rules engine (a camera event triggers code) — opt-in + token-gated,
            // since rules can run shell. Safety lives in sensory-action-executor (env-only context,
            // destructive-block). Off unless CODEBUDDY_SENSORY_RULES=true AND a token is set.
            if (process.env.CODEBUDDY_SENSORY_RULES === 'true' && sensoryToken) {
              const { wireSensoryRules } = await import('../sensory/sensory-rules-engine.js');
              sensoryTeardown.push(wireSensoryRules());
              logger.info('Sensory rules engine: Enabled (event → shell/webhook/alert/agent)');
            } else if (process.env.CODEBUDDY_SENSORY_RULES === 'true') {
              logger.warn('Sensory rules NOT enabled: set CODEBUDDY_SENSORY_TOKEN (rules can run shell).');
            }
          }
          // Screen reaction (opt-in) — also token-gated (an injected analyzer could capture the desktop).
          if (process.env.CODEBUDDY_SENSORY_SCREEN === 'true') {
            if (sensoryToken) {
              const { wireScreenReaction } = await import('../sensory/screen-reaction.js');
              sensoryTeardown.push(wireScreenReaction());
              logger.info('Sensory screen reaction: Enabled (screen/change → percept)');
            } else {
              logger.warn('Sensory screen reaction NOT enabled: set CODEBUDDY_SENSORY_TOKEN.');
            }
          }
          // Perceptive pair (opt-in) — existing screen text/keyframes → one
          // conductor-arbitrated local voice suggestion. No capture, agent turn,
          // edit or remote notification is performed.
          if (process.env.CODEBUDDY_SENSORY_ERRORWATCH === 'true') {
            const { wireErrorWatchReaction } = await import(
              '../sensory/error-watch-reaction.js'
            );
            sensoryTeardown.push(wireErrorWatchReaction());
            logger.info(
              'Sensory error watch: Enabled (screen error → local voice suggestion)',
            );
          }
          // Speech reaction (opt-in) — speech_end → STT → 'hearing' percept (+ onHeard hook).
          // With CODEBUDDY_SENSORY_SPEAK=true the loop closes: STT → think (local $0) → speak (Piper).
          if (
            shouldWireSpeechReaction({
              speech: process.env.CODEBUDDY_SENSORY_SPEECH,
              token: sensoryToken,
            })
          ) {
            const { wireSpeechReaction } = await import('../sensory/speech-reaction.js');
            if (process.env.CODEBUDDY_SENSORY_SPEAK === 'true') {
              const {
                makeVoiceReply,
                playCachedConversationCue,
                describeVoiceReadiness,
                prewarmVoiceModel,
                prewarmVoiceRuntime,
                resolveVoiceModel,
              } = await import('../sensory/voice-loop.js');
              const readiness = describeVoiceReadiness();
              // Fail LOUD: a wired-but-silent robot looks broken. Name what to set.
              for (const w of readiness.warnings) logger.warn(`[voice] ${w}`);
              const { registerDefaultVoiceSpecialists, isLoopbackCognitiveRoute } = await import(
                '../cognition/voice-specialists.js'
              );
              void resolveVoiceModel('Bonjour Lisa', {
                  forceFastLane: true,
                })
                .then((specialistRoute) => {
                  const registration = registerDefaultVoiceSpecialists(
                    embodiedCognition.mesh,
                    specialistRoute,
                    {
                      enabled: process.env.CODEBUDDY_COGNITIVE_SPECIALISTS !== 'false',
                      maxActivationsPerHour: Number(
                        process.env.CODEBUDDY_COGNITIVE_SPECIALIST_MAX_PER_HOUR ?? 30,
                      ),
                    },
                  );
                  logger.info(
                    `[cognition] voice specialists ${registration.enabled ? 'enabled' : 'disabled'} ` +
                      `reason=${registration.reason} models=${specialistRoute.model} ` +
                      `ids=${registration.specialistIds.join(',') || 'none'}`,
                  );
                })
                .catch((error) => {
                  logger.warn(
                    `[cognition] voice specialists unavailable: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                });
              const acquireCognitiveContext: NonNullable<
                import('../sensory/voice-loop.js').VoiceStepOptions['acquireCognitiveContext']
              > = (route, heard) => {
                const privacyClearance = route.baseURL && isLoopbackCognitiveRoute(route.baseURL)
                  ? 'local-only' as const
                  : 'cloud-ok' as const;
                const lease = cognitiveContextProjector.begin({
                  consumerId: 'voice:resident',
                  privacyClearance,
                  query: heard,
                  maxItems: 4,
                  maxChars: 1_200,
                });
                return lease.leaseId ? lease : null;
              };
              // Pay the real cold costs (route probe, Ollama model load, common Piper clips)
              // before somebody speaks. All work is background and never delays server readiness.
              const prewarmFactLane = async (): Promise<void> => {
                const factModel = process.env.CODEBUDDY_SENSORY_SPEAK_FACT_MODEL?.trim();
                if (!factModel) return;
                const route = await resolveVoiceModel('Pourquoi le ciel est-il bleu ?');
                const result = await prewarmVoiceModel({ route });
                logger.info(
                  `[voice] factual model warm: model=${result.model} ` +
                    `${result.warmed ? `${result.durationMs}ms` : result.reason || 'skipped'}`
                );
              };
              void prewarmVoiceRuntime()
                .then(async (result) => {
                  logger.info(
                    `[voice] runtime warm: model=${result.route.model} ` +
                      `route=${result.routeMs}ms ollama=${result.model.warmed ? `${result.model.durationMs}ms` : result.model.reason || 'skipped'} ` +
                      `tts=${result.tts.cached}/${result.tts.attempted} (${result.tts.durationMs}ms)`
                  );
                  await prewarmFactLane();
                })
                .catch((err) => {
                  logger.warn(
                    `[voice] runtime prewarm failed: ${err instanceof Error ? err.message : String(err)}`
                  );
                });
              const refreshValue = Number(process.env.CODEBUDDY_VOICE_MODEL_REFRESH_MS);
              const modelRefreshMs =
                Number.isFinite(refreshValue) && refreshValue >= 0 ? refreshValue : 15 * 60_000;
              if (
                process.env.CODEBUDDY_VOICE_MODEL_PREWARM !== 'false' &&
                modelRefreshMs > 0
              ) {
                const keepWarmTimer = setInterval(() => {
                  void prewarmVoiceModel()
                    .then(() => prewarmFactLane())
                    .catch(() => undefined);
                }, modelRefreshMs);
                keepWarmTimer.unref();
                sensoryTeardown.push(() => clearInterval(keepWarmTimer));
              }
              // Build the richer relationship graph before the first user turn. The cache remains
              // latency-bounded if startup warming has not completed when somebody speaks.
              if (process.env.CODEBUDDY_COMPANION_RELATIONAL === 'true') {
                void import('../companion/relational-context.js')
                  .then((m) => m.prewarmVoiceRelationalContext())
                  .catch(() => undefined);
              }
              // ACT (opt-in): a spoken command drives a REAL agent turn (can edit/run) under a
              // permission posture. Default off → today's chatty companion reply.
              // Both paths use the hybrid for conversational MEMORY + persona warmth + phatic
              // short-circuit. With ACT on, a real question/command escalates to a GROUNDED agent
              // turn (reads/searches under the posture). With ACT off, ordinary dialogue stays on
              // the fast warm lane while Lisa can still inspect herself in read-only plan mode.
              const { makeHybridReply, classifyLisaIntrospection } = await import(
                '../sensory/hybrid-reply.js'
              );
              const { getCrossChannelConversationBridge } = await import(
                '../conversation/cross-channel-bridge.js'
              );
              const {
                createCanonicalVoiceReplySpeaker,
                speakCanonicalVoiceInitiative,
              } = await import('../conversation/voice-continuity.js');
              const conversationBridge = getCrossChannelConversationBridge();
              // Resolve activity on every turn. The voice process may start
              // before Telegram/Cowork publishes the rendezvous event.
              const sharedHistory = () =>
                conversationBridge.isActive() ? conversationBridge.history() : [];
              let replyFn;
              if (readiness.act) {
                // Grounded turn can take a few seconds → speak a short ack first so a real
                // question isn't met with silence. Optional repo cwd so it grounds on real files.
                const { sayNow } = await import('../sensory/voice-loop.js');
                const speakCwd = process.env.CODEBUDDY_SENSORY_SPEAK_CWD;
                replyFn = makeHybridReply({
                  permissionMode: (readiness.permissionMode as
                    | 'default'
                    | 'plan'
                    | 'acceptEdits'
                    | 'dontAsk'
                    | 'bypassPermissions') || 'default',
                  ...(speakCwd ? { cwd: speakCwd } : {}),
                  sharedHistory,
                  acquireCognitiveContext,
                  ack: async (_transcript, opts) => {
                    await sayNow("D'accord, je regarde ça.", {
                      signal: opts?.signal,
                      phoneDelivery: 'never',
                    });
                  },
                });
              } else {
                const { sayNow } = await import('../sensory/voice-loop.js');
                const speakCwd = process.env.CODEBUDDY_SENSORY_SPEAK_CWD;
                replyFn = makeHybridReply({
                  permissionMode: 'plan',
                  ...(speakCwd ? { cwd: speakCwd } : {}),
                  classify: (heard) => classifyLisaIntrospection(heard) !== null,
                  sharedHistory,
                  acquireCognitiveContext,
                  ack: async (_transcript, opts) => {
                    await sayNow("D'accord, je regarde ça.", {
                      signal: opts?.signal,
                      phoneDelivery: 'never',
                    });
                  },
                });
              }
              let latestVoiceTiming: import('../sensory/voice-loop.js').VoiceReplyTiming | undefined;
              const reply = makeVoiceReply({
                replyFn,
                onConversationTurn: async (turn) => {
                  await conversationBridge.recordVoiceTurn(turn);
                },
                onCorrelatedConversationTurn: (turn) => {
                  if (turn.role === 'assistant') {
                    embodiedCognition.mesh.publish({
                      kind: 'result',
                      producerId: 'voice:dialogue',
                      correlationId: turn.turnId ?? `voice-assistant:${Date.now()}`,
                      salience: 0.8,
                      confidence: 1,
                      privacy: 'local-only',
                      provenance: { source: 'voice-loop' },
                      ttlMs: 5 * 60_000,
                      payload: { role: turn.role, content: turn.content, surface: 'voice' },
                    });
                  }
                },
                onTiming: (timing) => {
                  latestVoiceTiming = timing;
                },
              });
              // Human-like response policy: contextual/addressed always install the shared
              // decider. Only contextual permits the optional high-bar chime-in judge; addressed
              // keeps deterministic address/greeting/continuity only. `always` is the explicit
              // unfiltered push-to-talk/test escape hatch resolved and warned at startup above.

              // Reminder requests heard by the room microphone require a fresh reply from an
              // authenticated owner channel before any store mutation.
              // `reply` is a VoiceReplyHandler (callable + `.interrupt()`); the wrappers below
              // replace it with plain handlers, so type onHeard by the call contract they share.
              let onHeard: (
                t: string,
                context?: import('../sensory/voice-entrainment.js').VoiceTurnContext,
              ) => Promise<void> = reply;
              let reminderShortcut: ((t: string) => boolean) | undefined;
              let maisonShortcut: ((t: string) => boolean) | undefined;
              if (process.env.CODEBUDDY_REMINDERS === 'true') {
                const rem = await import('../companion/reminders.js');
                const { sayNow } = await import('../sensory/voice-loop.js');
                const { reminderVoiceCoordinator } = await import('../companion/reminder-voice-auth.js');
                const { resolveCompanionIdentity } = await import('../companion/companion-identity.js');
                const { sendTelegramAlert } = await import('../sensory/alert.js');
                const { getActivePersonaVoiceAsync } = await import('../personas/persona-manager.js');
                reminderShortcut = (t: string) =>
                  rem.matchAck(t, Date.now()) !== null ||
                  rem.isSnoozeCommand(t, Date.now()) ||
                  rem.isUndoCommand(t, Date.now()) ||
                  rem.isReminderVoiceCommand(t) ||
                  rem.parseVoiceReminder(t) !== null;
                onHeard = async (t, context) => {
                  const sayCanonical = createCanonicalVoiceReplySpeaker(
                    t,
                    (content) => sayNow(content, { phoneDelivery: 'never' }),
                    conversationBridge,
                  );
                  const robotName = process.env.CODEBUDDY_ROBOT_NAME?.trim()
                    || (await getActivePersonaVoiceAsync()).robotName?.trim()
                    || 'Buddy';
                  if (await reminderVoiceCoordinator.handleVoice(t, {
                    identity: resolveCompanionIdentity({ channel: 'voice', isVoicePresence: true }),
                    robotName,
                    speak: async (line) => { await sayCanonical(line); },
                    notifyOwner: sendTelegramAlert,
                  })) return;
                  await reply(t, context);
                };
              }

              // Maison shortcuts are deterministic, but their state changes require an
              // identified owner. A spoken robot name grants only `present`, not ownership.
              {
                const maison = await import('../companion/maison-voice-actions.js');
                const { sayNow } = await import('../sensory/voice-loop.js');
                maisonShortcut = maison.isMaisonVoiceCommand;
                const inner = onHeard;
                onHeard = async (t, context) => {
                  if (!maisonShortcut?.(t)) {
                    await inner(t, context);
                    return;
                  }
                  const { resolveCompanionIdentity } = await import('../companion/companion-identity.js');
                  const identity = resolveCompanionIdentity({
                    channel: 'voice',
                    isVoicePresence: true,
                    robotNamed: await responseDecider.isAddressed(t),
                    env: process.env,
                  });
                  const sayCanonical = createCanonicalVoiceReplySpeaker(
                    t,
                    (content) => sayNow(content, { phoneDelivery: 'never' }),
                    conversationBridge,
                  );
                  if (await maison.handleMaisonVoiceCommand(t, { identity, speak: sayCanonical })) return;
                  await inner(t, context);
                };
              }

              // Event follow-ups (opt-in): when the user mentions a dated future event IN a real
              // conversation with Lisa, capture it and confirm aloud so a mis-hear is corrected on
              // the spot; the presence loop later asks how it went. Capture runs AFTER the reply and
              // fire-and-forget so it never adds reply latency, and is skipped for reminder commands
              // (those are handled above and would otherwise double as a "future event").
              if (process.env.CODEBUDDY_COMPANION_EVENT_FOLLOWUPS === 'true') {
                const ef = await import('../companion/event-followups.js');
                const { sayNow } = await import('../sensory/voice-loop.js');
                const extractor = ef.makeLLMEventExtractor();
                const inner = onHeard;
                onHeard = async (t, context) => {
                  // Start prospective extraction on its own cognitive lane while
                  // the canonical response is generated and spoken. The result
                  // may propose a later initiative, but never owns this turn's mouth.
                  const capturePromise = reminderShortcut?.(t) || maisonShortcut?.(t)
                    ? null
                    : ef.captureEventFollowUp(t, Date.now(), { extractor })
                        .then((captured) => ({ captured, error: undefined }))
                        .catch((error: unknown) => ({ captured: null, error }));
                  await inner(t, context);
                  if (!capturePromise) return;
                  void capturePromise
                    .then(async ({ captured, error }) => {
                      if (error) {
                        logger.warn(
                          `[event-followup] capture failed: ${
                            error instanceof Error ? error.message : String(error)
                          }`,
                        );
                        return;
                      }
                      if (captured) {
                        const confirmation = ef.confirmationLine(captured, Date.now());
                        await speakCanonicalVoiceInitiative(
                          confirmation,
                          (content) => sayNow(content, { phoneDelivery: 'never' }),
                          conversationBridge,
                        );
                        logger.info(`[event-followup] captured "${captured.event}" → due ${new Date(captured.dueAt).toISOString()}`);
                      }
                    });
                };
                logger.info('Event follow-ups: Enabled (CODEBUDDY_COMPANION_EVENT_FOLLOWUPS) — capture dated events from conversation, ask how they went');
              }

              const wireOpts: Parameters<typeof wireSpeechReaction>[0] = {
                onHeard,
                onRecognizedTurn: ({ turnId, text }) => {
                  embodiedCognition.mesh.publish({
                    kind: 'utterance',
                    producerId: 'voice:hearing',
                    correlationId: turnId,
                    salience: 0.9,
                    confidence: 0.9,
                    privacy: 'local-only',
                    provenance: { source: 'recognized-voice-turn' },
                    ttlMs: 5 * 60_000,
                    payload: { role: 'user', content: text, surface: 'voice' },
                  });
                },
                // The Rust VAD publishes this before endpointing/STT. Prepare
                // the grounded standby during the user's own speaking time;
                // the transcript gate below remains the only authority to talk.
                onSpeechStart: () => replyFn.prewarm(),
                // One local offline partial may retarget the prepared model and
                // MCP set. It is never published, remembered, or treated as a
                // committed request; only transcript_final can enter cognition.
                onSpeechPartial: ({ text }) => replyFn.prewarm(text),
                onBargeInCandidate: () => duckVoicePlayback(true),
                onBargeInCancel: () => duckVoicePlayback(false),
                onBargeInStart: (_payload, interruptedTurnId) => {
                  duckVoicePlayback(false);
                  reply.interrupt(interruptedTurnId);
                  if (interruptedTurnId) {
                    embodiedCognition.mesh.cancelCorrelation(interruptedTurnId);
                  }
                },
                onBargeIn: (_text, interruptedTurnId) => {
                  duckVoicePlayback(false);
                  reply.interrupt(interruptedTurnId);
                  if (interruptedTurnId) {
                    embodiedCognition.mesh.cancelCorrelation(interruptedTurnId);
                  }
                },
                getResponseTiming: () => {
                  const timing = latestVoiceTiming;
                  latestVoiceTiming = undefined;
                  return timing;
                },
                getAttentionSnapshot: () => responseDecider.snapshot(),
                isAddressed: (text) => responseDecider.isAddressed(text),
              };
              if (
                process.env.CODEBUDDY_SENSORY_BACKCHANNEL === 'true'
                || process.env.CODEBUDDY_SENSORY_REPAIR === 'true'
              ) {
                wireOpts.onConversationCue = playCachedConversationCue;
              }
              if (responsePolicy.gateEnabled) {
                // Reuse the session decider shared with the vision greeting above, so a
                // person-arrival greeting's open engagement window carries into this gate.
                // No bypass remains: Maison requests (#237) and every reminder action,
                // acks and snoozes included (#249), must pass the address gate first.
                wireOpts.shouldRespond = (t) => responseDecider.decide(t);
              }
              sensoryTeardown.push(wireSpeechReaction(wireOpts));
              alexaVoiceWired = readiness.speakReady;
              sensoryTeardown.push(() => replyFn.dispose());
              sensoryTeardown.push(() => conversationBridge.flush());
              const gateLabel = responsePolicy.policy === 'always'
                ? 'always-respond[unfiltered:test-or-push-to-talk-only]'
                : responsePolicy.policy === 'contextual'
                  ? responsePolicy.chimeIn
                    ? 'gate[contextual+chime-in]'
                    : 'gate[contextual]'
                  : 'gate[addressed:no-chime-in]';
              logger.info(
                `Sensory speech reaction: Enabled (speech_end → STT → ${
                  gateLabel
                } → ${readiness.act ? `agent[${readiness.permissionMode}]` : `think[${readiness.model}]+introspection[plan]`} → speak` +
                  `${readiness.speakReady ? `[${readiness.voice}]` : ' — SILENT until CODEBUDDY_TTS_VOICE is set'})`,
              );
              if (conversationBridge.isActive() && conversationBridge.config.target) {
                logger.info(
                  `Conversation bridge: voice ↔ ${conversationBridge.config.target.channel} (configured target, thread ${conversationBridge.config.conversationId})`
                );
              }
            } else {
              sensoryTeardown.push(wireSpeechReaction());
              logger.info('Sensory speech reaction: Enabled (speech_end → STT → percept)');
            }
          } else if (process.env.CODEBUDDY_SENSORY_SPEECH === 'true') {
            logger.warn(
              'Sensory speech reaction NOT enabled: set CODEBUDDY_SENSORY_TOKEN (speech can trigger an agent turn).',
            );
          }
          // Privacy: camera/screen descriptions land in percepts.jsonl — warn if not encrypted at rest.
          if (
            (process.env.CODEBUDDY_SENSORY_CAMERA === 'true' || process.env.CODEBUDDY_SENSORY_SCREEN === 'true') &&
            !process.env.CODEBUDDY_COMPANION_ENCRYPTION_KEY &&
            !process.env.CODEBUDDY_MEMORY_KEY
          ) {
            logger.warn('Sensory camera/screen percepts are written UNENCRYPTED — set CODEBUDDY_COMPANION_ENCRYPTION_KEY to encrypt scene/screen descriptions at rest.');
          }
          // Heartbeat pacemaker — heartbeats trigger periodic processing (every N beats).
          const heart = getHeartbeatScheduler();
          const everyBeats = Math.max(1, Number(process.env.CODEBUDDY_HEARTBEAT_EVERY ?? 10));
          heart.register({
            name: 'pacemaker-tick',
            everyBeats,
            handler: (ctx) => logger.info(`[heartbeat] pacemaker tick — beat ${ctx.beat} (load ${ctx.load1 ?? '?'})`),
          });
          const configuredCognitionEvery = Number(
            process.env.CODEBUDDY_COGNITION_METRICS_EVERY ?? 30,
          );
          const cognitionEvery = Number.isFinite(configuredCognitionEvery)
            ? Math.max(10, Math.floor(configuredCognitionEvery))
            : 30;
          heart.register({
            name: 'cognitive-observability',
            everyBeats: cognitionEvery,
            handler: () => {
              const workspaceMetrics = embodiedCognition.workspace.metrics();
              const specialistMetrics = embodiedCognition.mesh.metrics();
              const queued = specialistMetrics.reduce((sum, metric) => sum + metric.queued, 0);
              const active = specialistMetrics.reduce((sum, metric) => sum + metric.active, 0);
              const dropped = specialistMetrics.reduce((sum, metric) => sum + metric.dropped, 0);
              const privacyRejected = specialistMetrics.reduce(
                (sum, metric) => sum + metric.privacyRejected,
                0,
              );
              logger.info(
                `[cognition] workspace=${workspaceMetrics.size} world=${embodiedCognition.snapshotWorld().length} ` +
                  `queued=${queued} active=${active} dropped=${dropped} ` +
                  `privacyRejected=${privacyRejected}`,
              );
            },
          });
          // Dreaming — consolidate short-term sensory memory every N beats.
          const dreamEvery = Math.max(1, Number(process.env.CODEBUDDY_DREAM_EVERY ?? 30));
          heart.register({
            name: 'dreaming',
            everyBeats: dreamEvery,
            handler: async () => {
              const { runDreamingPass } = await import('../sensory/dreaming.js');
              await runDreamingPass();
            },
          });
          // System vitals (opt-in) — turn the EXISTING system monitors into heartbeat-paced
          // percepts on the bus (resource_threshold / disk_low / fleet_saturated / process_runaway),
          // so declarative rules replace busy-loop monitoring. The scheduler's inFlight lock means
          // one sample per beat, never a loop. Default OFF => byte-identical behavior.
          if (process.env.CODEBUDDY_SYSTEM_VITALS === 'true') {
            const vitalsEvery = Math.max(1, Number(process.env.CODEBUDDY_SYSTEM_VITALS_EVERY ?? 30));
            heart.register({
              name: 'system-vitals',
              everyBeats: vitalsEvery,
              handler: async () => {
                const { runSystemVitalsPass } = await import('../sensory/system-vitals-emitter.js');
                await runSystemVitalsPass();
              },
            });
            sensoryTeardown.push(() => heart.unregister('system-vitals'));
            logger.info(`System vitals: Enabled (CODEBUDDY_SYSTEM_VITALS) - heartbeat-paced resource percepts every ${vitalsEvery} beats`);
          }
          // Lisa selfie cache refill (opt-in) — one image per beat when ComfyUI is
          // reachable and load is low. Default OFF ⇒ byte-identical. Tests inject a
          // fake generator; this path never busy-loops if the generator is down.
          if (process.env.CODEBUDDY_LISA_SELFIE_REFILL === 'true') {
            const refillEvery = Math.max(1, Number(process.env.CODEBUDDY_LISA_SELFIE_REFILL_EVERY ?? 40));
            heart.register({
              name: 'lisa-selfie-refill',
              everyBeats: refillEvery,
              handler: async (ctx) => {
                const { runLisaSelfieRefillPass } = await import('../companion/lisa-selfie-refill.js');
                await runLisaSelfieRefillPass({
                  ...(typeof ctx.load1 === 'number' ? { load1: () => ctx.load1 as number } : {}),
                });
              },
            });
            sensoryTeardown.push(() => heart.unregister('lisa-selfie-refill'));
            logger.info(`Lisa selfie refill: Enabled (CODEBUDDY_LISA_SELFIE_REFILL) - at most one image every ${refillEvery} beats`);
          }
          // Schedule ticks (opt-in) — emit a `time/tick` percept each pass so rules can fire at a
          // time of day (match.kind:'tick' + between/filters on hhmm) with no busy loop. The
          // heartbeat is the clock. Default OFF => byte-identical behavior.
          if (process.env.CODEBUDDY_SCHEDULE_TICKS === 'true') {
            const ticksEvery = Math.max(1, Number(process.env.CODEBUDDY_SCHEDULE_TICKS_EVERY ?? 20));
            heart.register({
              name: 'schedule-ticks',
              everyBeats: ticksEvery,
              handler: async () => {
                const { runSchedulePass } = await import('../sensory/schedule-emitter.js');
                runSchedulePass();
              },
            });
            sensoryTeardown.push(() => heart.unregister('schedule-ticks'));
            logger.info(`Schedule ticks: Enabled (CODEBUDDY_SCHEDULE_TICKS) - time/tick percept every ${ticksEvery} beats`);
          }
          // Domain-event bridge (opt-in) — re-emit the agent's internal domain events
          // (fleet:activity, agent:loop_detected, cost:*, context:pre_compact) as sensory
          // percepts, so ONE rule grammar covers physical perception AND inner life. Anti-loop:
          // it never subscribes to sensory:perception. Default OFF => byte-identical behavior.
          if (process.env.CODEBUDDY_DOMAIN_EVENTS === 'true') {
            const { wireDomainEventBridge } = await import('../sensory/domain-event-bridge.js');
            sensoryTeardown.push(wireDomainEventBridge());
            logger.info('Domain-event bridge: Enabled (CODEBUDDY_DOMAIN_EVENTS) - domain events -> sensory:perception');
          }
          // Episodic journal (opt-in) — consolidate the heard DIALOGUE into "what we talked about"
          // so the arrival opener / follow-ups can reference it. Distinct from dreaming (sensor stats).
          if (process.env.CODEBUDDY_EPISODE_JOURNAL === 'true') {
            const episodeEvery = Math.max(1, Number(process.env.CODEBUDDY_EPISODE_EVERY ?? 40));
            heart.register({
              name: 'episodic-journal',
              everyBeats: episodeEvery,
              handler: async () => {
                const { runEpisodeConsolidation } = await import('../sensory/episodic-journal.js');
                const { getCrossChannelConversationBridge } = await import(
                  '../conversation/cross-channel-bridge.js'
                );
                await runEpisodeConsolidation({
                  readConversation: async (limit) => {
                    const bridge = getCrossChannelConversationBridge();
                    if (process.env.CODEBUDDY_DREAM_CURATION === 'true') {
                      return bridge
                        .snapshot()
                        .slice(-Math.max(0, limit))
                        .map(({ role, content, timestamp }) => ({
                          role,
                          content,
                          timestamp,
                        }));
                    }
                    return bridge.history(limit);
                  },
                });
              },
            });
            logger.info(`Episodic journal: Enabled (CODEBUDDY_EPISODE_JOURNAL) — dialogue consolidation every ${episodeEvery} beats`);
          }
          // Inner life (opt-in) — every N beats Lisa "spends a moment" (a digital-authentic vignette
          // + her own small mood drift), surfaced via relational memory so a reply can reference what
          // she did while he was away. Gives her an interior without ever claiming a human life.
          if (process.env.CODEBUDDY_COMPANION_INNER_LIFE === 'true') {
            const innerLifeEvery = Math.max(1, Number(process.env.CODEBUDDY_INNER_LIFE_EVERY ?? 50));
            heart.register({
              name: 'inner-life',
              everyBeats: innerLifeEvery,
              handler: async () => {
                const { runInnerLifeTick } = await import('../companion/inner-life.js');
                await runInnerLifeTick();
                // A fresh vignette/mood should be visible to the next spoken turn.
                try {
                  const { invalidateVoiceRelationalContext } = await import(
                    '../companion/relational-context.js'
                  );
                  invalidateVoiceRelationalContext();
                } catch {
                  /* best-effort refresh */
                }
              },
            });
            logger.info(`Inner life: Enabled (CODEBUDDY_COMPANION_INNER_LIFE) — a moment to herself every ${innerLifeEvery} beats`);
          }
          // Voice-assistant improvement loop (opt-in, MySoulmate-inspired) — reflect on recent
          // dialogue and adapt over time: learned reply-guidance + bounded trait drift (behavioral
          // mode; never auto-accepts personal facts — those stay pending for `buddy assistant improve --apply`).
          if (process.env.CODEBUDDY_VOICE_IMPROVE === 'true') {
            const improveEvery = Math.max(1, Number(process.env.CODEBUDDY_VOICE_IMPROVE_EVERY ?? 60));
            heart.register({
              name: 'voice-improvement',
              everyBeats: improveEvery,
              handler: async () => {
                const { runVoiceImprovementCycle } = await import('../companion/voice-improvement-loop.js');
                await runVoiceImprovementCycle({ mode: 'behavioral' });
              },
            });
            logger.info(`Voice improvement loop: Enabled (CODEBUDDY_VOICE_IMPROVE) — reflect + adapt every ${improveEvery} beats (behavioral; facts stay pending)`);
          }
          // Deterministic conversation-quality loop — evaluates complete user/Lisa exchanges,
          // stores aggregate metrics only, and applies a reversible guidance line only after the
          // same weakness recurs. This has no model/API cost and is enabled by default.
          if (process.env.CODEBUDDY_CONVERSATION_EVAL !== 'false') {
            const configuredEvery = Number(process.env.CODEBUDDY_CONVERSATION_EVAL_EVERY ?? 30);
            const evaluationEvery = Number.isFinite(configuredEvery)
              ? Math.max(5, Math.floor(configuredEvery))
              : 30;
            const configuredStreak = Number(
              process.env.CODEBUDDY_CONVERSATION_EVAL_MIN_STREAK ?? 2
            );
            const minIssueStreak = Number.isFinite(configuredStreak)
              ? Math.max(2, Math.min(5, Math.floor(configuredStreak)))
              : 2;
            const configuredCooldown = Number(
              process.env.CODEBUDDY_CONVERSATION_EVAL_COOLDOWN_MS ?? 6 * 60 * 60_000
            );
            const guidanceCooldownMs = Number.isFinite(configuredCooldown)
              ? Math.max(60_000, configuredCooldown)
              : 6 * 60 * 60_000;
            heart.register({
              name: 'conversation-quality',
              everyBeats: evaluationEvery,
              handler: async () => {
                const { runConversationImprovementCycle } = await import(
                  '../companion/conversation-improvement-loop.js'
                );
                await runConversationImprovementCycle({
                  mode: 'behavioral',
                  minIssueStreak,
                  guidanceCooldownMs,
                });
              },
            });
            logger.info(
              `Conversation quality: Enabled — aggregate evaluation every ${evaluationEvery} beats (adapt after ${minIssueStreak} recurring cycle(s))`
            );
          }
          // Fresh-context warmer — structured evidence, not canned LLM prose. It runs on wall
          // clock time so a changing sensory heartbeat cannot make news unexpectedly stale.
          if (process.env.CODEBUDDY_PREFETCH !== 'false') {
            const configuredInterval = Number(
              process.env.CODEBUDDY_PREFETCH_INTERVAL_MS ?? 15 * 60_000
            );
            const prefetchIntervalMs = Number.isFinite(configuredInterval)
              ? Math.max(60_000, configuredInterval)
              : 15 * 60_000;
            const runPrefetch = async (): Promise<void> => {
              const { runPrefetchCycle } = await import('../companion/prefetch-engine.js');
              await runPrefetchCycle();
            };
            void runPrefetch(); // warm the cache immediately, don't wait for the first beat
            const prefetchTimer = setInterval(() => void runPrefetch(), prefetchIntervalMs);
            prefetchTimer.unref();
            sensoryTeardown.push(() => clearInterval(prefetchTimer));
            logger.info(
              `Fresh context: Enabled — structured refresh every ${Math.round(prefetchIntervalMs / 60_000)} minute(s)`
            );
          }
          // Jokes top-up (opt-in) — generate a few fresh jokes in the background so Lisa's humour
          // stays varied. The curated list already works instantly WITHOUT this.
          if (process.env.CODEBUDDY_JOKES_TOPUP === 'true') {
            const jokesEvery = Math.max(1, Number(process.env.CODEBUDDY_JOKES_TOPUP_EVERY ?? 200));
            heart.register({
              name: 'jokes-topup',
              everyBeats: jokesEvery,
              handler: async () => {
                const { refreshJokePool } = await import('../companion/jokes.js');
                await refreshJokePool();
              },
            });
            logger.info(`Jokes top-up: Enabled (CODEBUDDY_JOKES_TOPUP) — fresh jokes every ${jokesEvery} beats`);
          }
          heart.start();
          sensoryTeardown.push(() => heart.stop());
          // TS pacemaker (opt-in) — emits the same vital/heartbeat percept when
          // buddy-sense is absent. Auto-disables on a real beat; re-arms after
          // silence. Default OFF => no timer, byte-identical.
          if (process.env.CODEBUDDY_HEARTBEAT_FALLBACK === 'true') {
            const { startHeartbeatFallback } = await import('../sensory/heartbeat-fallback.js');
            const fallback = startHeartbeatFallback();
            sensoryTeardown.push(() => fallback.stop());
            logger.info('Heartbeat fallback: Enabled (CODEBUDDY_HEARTBEAT_FALLBACK) - TS pacemaker until buddy-sense beats');
          }
          {
            const { wireSensoryStatusSnapshot } = await import('../sensory/sensory-status.js');
            sensoryTeardown.push(
              wireSensoryStatusSnapshot({
                treatments: heart.list().map((t) => ({ name: t.name, everyBeats: t.everyBeats })),
              }),
            );
          }
          logger.info(`Sensory bridge: Enabled (buddy-sense → event bus; heartbeat treatments every ${everyBeats} beats)`);
          }
        } catch (err) {
          logger.warn(`Sensory bridge failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Alexa receiver stays append-only. This opt-in consumer also works without the microphone.
      if (process.env.CODEBUDDY_ALEXA_INBOX === 'true') {
        try {
          const { createAlexaConversation } = await import('../sensory/alexa-conversation.js');
          const { startAlexaInbox } = await import('../sensory/alexa-inbox.js');
          const conversation = await createAlexaConversation(() => alexaVoiceWired);
          try {
            const stop = await startAlexaInbox(conversation.respond);
            sensoryTeardown.push(async () => { await stop(); conversation.dispose(); });
          } catch (error) { conversation.dispose(); throw error; }
          logger.info('[alexa-inbox] enabled');
        } catch {
          logger.warn('[alexa-inbox] not armed; configuration unavailable');
        }
      }
      // Persistent named cooking timers are user-requested alerts, not
      // spontaneous companion speech. They reuse this server lifecycle and are
      // enabled by default; set CODEBUDDY_COOKING_TIMERS=false to disable.
      if (process.env.CODEBUDDY_COOKING_TIMERS !== 'false') {
        try {
          const { wireCookingTimerRunner } = await import('../companion/cooking-timer-runner.js');
          sensoryTeardown.push(wireCookingTimerRunner());
          logger.info('Cooking timers: Enabled — persistent named alerts, explicit acknowledgement');
        } catch (err) {
          logger.warn(`Cooking timers failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Reminders (opt-in, independent of the sensory daemon so Telegram delivery works without a
      // mic/camera): a tick loop announces due reminders (voice + Telegram) and escalates a missed
      // dose to Telegram. Voice acknowledgement ("c'est fait") is wired in the speech block above.
      if (process.env.CODEBUDDY_REMINDERS === 'true') {
        try {
          const { wireReminderRunner } = await import('../companion/reminder-runner.js');
          sensoryTeardown.push(wireReminderRunner());
          logger.info(
            'Reminders: Enabled (CODEBUDDY_REMINDERS) — due reminders announced (voice + Telegram); no-ack → re-nag then Telegram',
          );
        } catch (err) {
          logger.warn(`Reminders failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Companion presence (opt-in): the conductor that occasionally says one small warm thing when
      // the moment warrants (check-in / debrief / encouragement / break) and is otherwise silent.
      // Hard-gated (quiet hours, presence-aware, hourly cap) — see presence-loop.ts.
      if (process.env.CODEBUDDY_COMPANION_PRESENCE === 'true') {
        try {
          const { wirePresenceLoop } = await import('../companion/presence-loop.js');
          sensoryTeardown.push(wirePresenceLoop());
          logger.info('Companion presence: Enabled (CODEBUDDY_COMPANION_PRESENCE) — gentle proactive presence, default-silent');
        } catch (err) {
          logger.warn(`Companion presence failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Companion proactive (opt-in): Lisa reaches out FIRST — morning/evening, after an absence, on
      // a tenure milestone or a due follow-up — INDEPENDENT of the camera (Telegram voice note when
      // away, spoken when present). Priority-scored, single winner, 12h cooldown. See proactive-engine.ts.
      if (process.env.CODEBUDDY_COMPANION_PROACTIVE === 'true') {
        try {
          const { wireProactiveLoop } = await import('../companion/proactive-engine.js');
          sensoryTeardown.push(wireProactiveLoop());
          logger.info('Companion proactive: Enabled (CODEBUDDY_COMPANION_PROACTIVE) — reaches out first, camera-independent (spoken/Telegram)');
        } catch (err) {
          logger.warn(`Companion proactive failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Companion idle (opt-in): when ALONE, it does useful safe work ($0, read-only/reversible) and
      // leaves reviewable artifacts in the idle log — never acts on your repos/prod. See idle-loop.ts.
      if (process.env.CODEBUDDY_COMPANION_IDLE === 'true') {
        try {
          const { wireIdleLoop } = await import('../companion/idle-loop.js');
          sensoryTeardown.push(wireIdleLoop());
          logger.info('Companion idle: Enabled (CODEBUDDY_COMPANION_IDLE) — alone-only useful work, $0, artifacts only');
        } catch (err) {
          logger.warn(`Companion idle failed to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      logger.info(`Auth: ${config.authEnabled ? 'Enabled' : 'Disabled'}`);
      if (exposure.unsafe) {
        logger.warn(
          `${exposure.message} Started only because ${ALLOW_UNAUTHENTICATED_NETWORK_ENV}=true.`,
        );
      } else if (exposure.networkExposed) {
        logger.warn(
          `Server is bound to ${config.host} (non-loopback) and is reachable from the network. ` +
            `Auth is ${config.authEnabled ? 'ENABLED' : 'DISABLED'}; CORS origins: ${[config.corsOrigins ?? []].flat().join(', ') || '(none)'}. ` +
            `Bind to localhost with HOST=127.0.0.1 if remote access is not intended.`,
        );
      }
      logger.info(
        `Rate Limit: ${config.rateLimit ? `${config.rateLimitMax} req/${config.rateLimitWindow / 1000}s` : 'Disabled'}`
      );
      logger.info(
        `Security Headers: ${config.securityHeaders?.enabled !== false ? 'Enabled (CSP, X-Frame-Options, HSTS, etc.)' : 'Disabled'}`
      );

      const inboundAutonomy = process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true';
      // Intake owns both channel startup and inbound replies when enabled.
      // Running the A2A bridge as well would create a second adapter/poller
      // and attach another reply handler to the same ChannelManager.
      if (config.websocketEnabled && !config.channelIntakeEnabled && !inboundAutonomy) {
        // Channel -> A2A bridge needs the actual bound port when callers use
        // port 0 for ephemeral smoke/integration servers.
        startChannelBridge(baseUrl).catch(() => {
          /* unhandled-rejection guard */
        });
      }

      // Inbound channel intake (GAP-7): start enabled channels + wire the AI
      // receiver loop so two-way messaging works without `buddy channels start`.
      // Opt-in via CODEBUDDY_SERVER_CHANNEL_INTAKE to avoid surprise connections.
      if (config.channelIntakeEnabled || inboundAutonomy) {
        const intakeBootDone = beginChannelBoot();
        try {
          const { startConfiguredChannels } =
            await import('../commands/handlers/channel-handlers.js');
          const result = await startConfiguredChannels();
          if (result.noConfig) {
            logger.info('Channel intake: enabled but no channels.json found — nothing started');
          } else {
            logger.info(
              `Channel intake: started ${result.registered.length} channel(s)` +
                `${result.registered.length ? ` (${result.registered.join(', ')})` : ''}` +
                `${result.skipped.length ? `; skipped disabled: ${result.skipped.join(', ')}` : ''}` +
                `${result.failed.length ? `; failed: ${result.failed.map((f) => f.type).join(', ')}` : ''}`
            );
          }
        } catch (err) {
          logger.error('Channel intake failed to start', err as Error);
        } finally {
          intakeBootDone();
        }
      }

      // Log peer routing stats
      try {
        const peerRouter = await getPeerRouter();
        const routeStats = peerRouter.getStats();
        logger.info(
          `Peer Routing: ${routeStats.totalRoutes} routes (${routeStats.activeRoutes} active)`
        );
      } catch {
        logger.info('Peer Routing: not initialized');
      }

      if (process.env.CODEBUDDY_VOICE_REACHY === 'true') {
        try {
          const { startReachyProcess } = await import('../sensory/reachy-process.js');
          sensoryTeardown.push(await startReachyProcess(baseUrl));
        } catch (error) {
          await stopServer(server);
          reject(error);
          return;
        }
      }
      resolve({ app, server, config, cognitionPort });
    });

    server.on('error', reject);
  });
}

/**
 * Stop the server gracefully
 */
export async function stopServer(server: HttpServer): Promise<void> {
  if (process.env.CODEBUDDY_ALEXA_QUESTIONS === 'true') {
    unwireMobileConfirmationBridge();
    await closeSharedQuestionHub();
  }
  // Tear down the sensory layer (WS bridge, bus listeners, heartbeat scheduler) so
  // an in-process restart doesn't leak listeners or EADDRINUSE the bridge port.
  for (const teardown of sensoryTeardown.splice(0)) {
    try {
      await teardown();
    } catch {
      /* never throw on shutdown */
    }
  }
  sensoryWired = false;
  const cognitiveHub = (server as unknown as { _cognitiveHub?: CognitiveHub })._cognitiveHub;
  const cognitionPort = (server as unknown as { _cognitionPort?: InProcessCognitivePort })
    ._cognitionPort;
  cognitionPort?.close();
  cognitiveHub?.close();
  if (process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true') {
    const { stopInboundChannelTurns } = await import('../commands/handlers/channel-handlers.js');
    const { getChannelManager } = await import('../channels/index.js');
    await stopInboundChannelTurns();
    await getChannelManager().shutdown();
  }
  return new Promise((resolve, reject) => {
    // Phase (d).9 — cancel the heartbeat timer so it doesn't keep
    // emitting against a half-shut server. Idempotent.
    stopFleetHeartbeat();
    // Stop the autonomous tick daemon (no-op when never started).
    stopAutonomousTick();
    stopApiHeartbeatMonitor();
    // Phase (d).10 — detach the compaction-event bridge so the
    // SmartCompactionEngine doesn't retain dangling listener refs.
    unwireCompactionBridge();
    // Phase (d).15 — un-register peer.chat method.
    unwirePeerChatBridge();
    // Phase (d).20 — un-register peer.chat-session.* methods.
    unwirePeerSessionBridge();
    // Phase (d).23 — un-register peer.tool.invoke + .stream.
    unwirePeerToolBridge();
    unwirePeerCkgBridge();
    unwireRucheBridge();
    unwirePeerMissionExchangeBridge();
    unwireMobileConfirmationBridge();

    const unwireCognition = (server as unknown as { _unwireCognition?: () => void })
      ._unwireCognition;
    unwireCognition?.();
    (server as unknown as { _unwireLocation?: () => void })._unwireLocation?.();
    (server as unknown as { _fleetRooms?: { stop: () => void } })._fleetRooms?.stop();

    // Detach the channel-A2A bridge handler + shut down the
    // ChannelManager so polling loops (Telegram, Discord, ...) stop.
    const bridgeStop = (server as unknown as { _channelA2ABridge?: { stop: () => void } })
      ._channelA2ABridge;
    if (bridgeStop) {
      try {
        bridgeStop.stop();
      } catch {
        /* ignore */
      }
    }
    if (process.env.CODEBUDDY_INBOUND_AUTONOMY !== 'true') void (async () => {
      try {
        const { getChannelManager } = await import('../channels/index.js');
        await getChannelManager().shutdown();
      } catch {
        /* shutdown is best-effort */
      }
    })();

    // Close WebSocket connections
    closeAllConnections();
    // Tear down the desktop endpoint (detaches its upgrade listener + closes sockets).
    closeDesktopWebSocket();

    // Close HTTP server
    closeServerListeners(server, (err) => {
      if (err) {
        reject(err);
      } else {
        logger.info('Server stopped');
        resolve();
      }
    });
  });
}

/**
 * Get server stats
 */
export function getServerStats(server: HttpServer): {
  connections: ReturnType<typeof getConnectionStats>;
  listening: boolean;
} {
  return {
    connections: getConnectionStats(),
    listening: server.listening,
  };
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  startServer().catch((error) => {
    logger.error('Failed to start server', error as Error);
    process.exit(1);
  });
}

export { DEFAULT_CONFIG };
export type { ServerConfig };
