/**
 * Daemon and Trigger CLI commands
 *
 * Extracted from index.ts for modularity.
 */

import type { Command } from 'commander';
import { buildDaemonStatusReport } from '../../daemon/status-reports.js';
import { logger } from '../../utils/logger.js';
import { reportDaemonStartupFailure } from '../../daemon/startup-ipc.js';
import { PrivateOutputError } from '../../security/private-output.js';
import { isSecretBoundaryEnabled } from '../../security/runtime-secrets.js';
import { GracefulShutdownManager } from '../../utils/graceful-shutdown.js';
import { isServiceReliabilityEnabled } from '../../daemon/service-reliability.js';

export { buildDaemonStatusReport };

function signalDetachedReady(): void {
  if (process.env.CODEBUDDY_DAEMON === 'true' && process.connected && process.send) {
    process.send({ type: 'codebuddy-daemon-ready' });
  }
}

type RestartGuardHandle = import('../../daemon/restart-loop-guard.js').RestartLoopGuard;

/**
 * Opt-in restart-loop guard (T4.1): refuse with 78 before touching the PID
 * file or the port, so `RestartPreventExitStatus=78` stops systemd. Returns
 * `'refused'` after asking the process to exit, the guard when it is enabled
 * and this start was recorded, `null` when it is disabled.
 */
async function acquireRestartGuard(): Promise<RestartGuardHandle | null | 'refused'> {
  const { isRestartGuardEnabled, RestartLoopGuard } = await import('../../daemon/restart-loop-guard.js');
  if (!isRestartGuardEnabled()) return null;
  const restartGuard = new RestartLoopGuard();
  const decision = restartGuard.check();
  if (!decision.allowed) {
    const diagnostic = `Restart loop detected: ${decision.recentUnstableStarts} unstable daemon starts in the last ${restartGuard.windowMinutes} minutes. Refusing to start (exit ${decision.exitCode}). Fix the cause, then delete ${decision.historyPath} (or wait for the window to pass) and restart the service.`;
    await reportDaemonStartupFailure('restart-loop', diagnostic);
    console.error(
      `Restart loop detected: ${decision.recentUnstableStarts} unstable daemon starts in the last ` +
        `${restartGuard.windowMinutes} minutes. Refusing to start (exit ${decision.exitCode}). ` +
        `Fix the cause, then delete ${decision.historyPath} (or wait for the window to pass) ` +
        'and restart the service.',
    );
    process.exit(decision.exitCode);
    return 'refused';
  }
  return restartGuard;
}

/**
 * `daemon __run__` under CODEBUDDY_SERVICE_RELIABILITY: READY=1 once the PID,
 * the server and the cron are up; any of them failing refuses the start;
 * SIGTERM gives a bounded, clean exit. The reliable service owns its stop
 * sequence, so the restart guard is driven here rather than through the
 * global shutdown manager: armed once the whole boot succeeded, released only
 * by a clean stop (exit 0).
 */
async function runReliableDaemon(options: { port: string }): Promise<void> {
  const restartGuard = await acquireRestartGuard();
  if (restartGuard === 'refused') return;
  const { runDaemonService } = await import('../../daemon/daemon-service.js');
  const code = await runDaemonService({
    port: parseInt(options.port),
    onReady: signalDetachedReady,
    onBootFailure: async (error: unknown) => reportDaemonStartupFailure(error instanceof PrivateOutputError ? 'private-storage' : 'other', error instanceof PrivateOutputError ? error.message : undefined),
    startCron: async () => {
      const cron = await wireDaemonCron();
      // Whole boot is up: once it has stayed up long enough, the history is reset.
      restartGuard?.armStableTimer();
      return cron;
    },
  });
  if (code === 0) restartGuard?.markGracefulStop();
  process.exit(code);
}

async function drainWithDeadline(task: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([task, new Promise<void>((resolve) => {
      timer = setTimeout(() => { logger.warn('Daemon drain exceeded deadline', { timeoutMs }); resolve(); }, timeoutMs);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function runForegroundDaemon(options: { port: string }): Promise<void> {
  const shutdown = GracefulShutdownManager.getInstance();

  const restartGuard = await acquireRestartGuard();
  if (restartGuard === 'refused') return;
  if (restartGuard) {
    shutdown.registerHandler({
      name: 'daemon-restart-guard',
      priority: 100,
      handler: () => restartGuard.markGracefulStop(),
    });
  }

  const { getDaemonManager } = await import("../../daemon/index.js");
  const manager = getDaemonManager({ port: parseInt(options.port) });
  try {
    await manager.start(false); // foreground mode (writes PID file)
  } catch (error) {
    // Typically "Daemon already running": the PID file belongs to another
    // process, so there is nothing of ours to clean up.
    console.error('Failed to start daemon:', error instanceof Error ? error.message : error);
    await reportDaemonStartupFailure('other');
    process.exit(1);
    return;
  }
  const managedRuntime = isSecretBoundaryEnabled()
    || process.env.CODEBUDDY_INBOUND_AUTONOMY === 'true'
    || process.env.CODEBUDDY_DURABLE_DELIVERY === 'true'
    || (process.env.CODEBUDDY_CRON_RELIABLE !== undefined
      && (await import('../../scheduler/cron-scheduler.js')).isReliableCronEnv());
  shutdown.registerHandler({ name: 'daemon-pid', priority: managedRuntime ? -200 : 100, handler: () => manager.releaseCurrentPid() });
  let daemonServer: Awaited<ReturnType<typeof import('../../server/index.js').startServer>> | undefined;

  // Start the API server to keep the daemon alive
  try {
    const { startServer } = await import("../../server/index.js");
    daemonServer = await startServer({
      port: parseInt(options.port),
      // This daemon has no HTTP authentication. Keep it on the local host;
      // remote clients must use `buddy server` with authentication.
      host: '127.0.0.1',
      authEnabled: false,
      daemonHeartbeatControl: true,
    });
  } catch (error) {
    console.error('Daemon server failed:', error instanceof Error ? error.message : error);
    await manager.releaseCurrentPid().catch((cleanupError: unknown) => {
      console.error('Daemon PID cleanup failed:', cleanupError);
    });
    shutdown.unregisterHandler('daemon-pid');
    await reportDaemonStartupFailure('other');
    process.exit(1);
    return;
  }
  let daemonCron: Awaited<ReturnType<typeof wireDaemonCron>>;
  if (managedRuntime) {
    shutdown.registerHandler({
      name: 'daemon-runtime', priority: 110,
      handler: async () => {
        const { getCronScheduler } = await import('../../scheduler/cron-scheduler.js');
        const { stopServer } = await import('../../server/index.js');
        // ShutdownManager bounds this drain by its global 30-second deadline.
        try {
          if (daemonCron) await daemonCron.stop();
          else await drainWithDeadline(getCronScheduler().stop(), 15000);
        }
        finally { if (daemonServer) await drainWithDeadline(stopServer(daemonServer.server), 10000); }
      },
    });
  }
  // Server is up: once it has stayed up long enough, the history is reset.
  restartGuard?.armStableTimer();

  try {
    daemonCron = await wireDaemonCron();
  } catch (err) {
    // Refuse startup without leaving an active HTTP port or a stale PID.
    try {
      const { stopServer } = await import('../../server/index.js');
      if (daemonServer) await drainWithDeadline(stopServer(daemonServer.server), 10000);
    } catch (cleanupError) {
      logger.error('[reliable-cron] server cleanup failed', { error: String(cleanupError) });
    }
    shutdown.unregisterHandler('daemon-runtime');
    await manager.releaseCurrentPid().catch((cleanupError: unknown) => {
      logger.error('[reliable-cron] PID cleanup failed', { error: String(cleanupError) });
    });
    shutdown.unregisterHandler('daemon-pid');
    await reportDaemonStartupFailure(err instanceof PrivateOutputError ? 'private-storage' : 'other', err instanceof PrivateOutputError ? err.message : undefined);
    process.exit(err instanceof PrivateOutputError ? 78 : 1);
    return;
  }
  signalDetachedReady();
}

/** The `--port` value as a number; exits with a message before anything is touched. */
async function requireDaemonPort(value: string): Promise<number> {
  const { isValidDaemonPort, invalidDaemonPortMessage } = await import('../../daemon/daemon-manager.js');
  const port = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!isValidDaemonPort(port)) {
    console.error(invalidDaemonPortMessage(value));
    process.exit(1);
  }
  return port;
}

/**
 * Register daemon subcommands on the given program
 */
export function registerDaemonCommands(program: Command): void {
  const daemonCommand = program
    .command("daemon")
    .description("Manage the Code Buddy daemon (background process)");

  daemonCommand
    .command("start")
    .description("Start the daemon")
    .option("--detach", "run daemon in background", true)
    .option("--port <port>", "server port", "3000")
    .option("--foreground", "run in foreground (for service managers)")
    .option("--install-daemon", "install as system service (launchd/systemd/Task Scheduler)")
    .action(async (options) => {
      const port = await requireDaemonPort(options.port);
      if (options.installDaemon) {
        const { getServiceInstaller } = await import("../../daemon/service-installer.js");
        const installer = getServiceInstaller({ port });
        const result = await installer.install();
        for (const warning of result.warnings ?? []) console.warn(`Warning: ${warning}`);
        if (result.success) {
          console.log(`Service installed (${result.platform})`);
          console.log(`  Path: ${result.servicePath}`);
          if (result.instructions) console.log(`  ${result.instructions}`);
        } else {
          console.error(`Failed to install service: ${result.error}`);
          process.exit(1);
        }
        return;
      }

      if (options.foreground) {
        await runForegroundDaemon(options);
        return;
      }

      const { getDaemonManager } = await import("../../daemon/index.js");
      const manager = getDaemonManager({ port });
      try {
        await manager.start(options.foreground ? false : options.detach);
        const status = await manager.status();
        console.log(`Daemon started (PID: ${status.pid})`);
      } catch (error) {
        console.error(`Failed to start daemon: ${error instanceof Error ? error.message : error}`);
        const { DaemonStartupError } = await import('../../daemon/daemon-manager.js');
        process.exit(error instanceof DaemonStartupError ? error.exitCode : 1);
      }
    });

  daemonCommand
    .command("stop")
    .description("Stop the daemon")
    .action(async () => {
      const { getDaemonManager } = await import("../../daemon/index.js");
      const manager = getDaemonManager();
      try {
        await manager.stop();
        console.log("Daemon stopped");
      } catch (error) {
        console.error(`Failed to stop daemon: ${error instanceof Error ? error.message : error}`);
        process.exit(1);
      }
    });

  daemonCommand
    .command("restart")
    .description("Restart the daemon")
    .option("--port <port>", "server port (default: the running daemon's port)")
    .action(async (options: { port?: string }) => {
      const port = options.port === undefined ? undefined : await requireDaemonPort(options.port);
      const { getDaemonManager } = await import("../../daemon/index.js");
      const manager = getDaemonManager();
      try {
        await manager.restart(port === undefined ? {} : { port });
        console.log("Daemon restarted");
      } catch (error) {
        console.error(`Failed to restart daemon: ${error instanceof Error ? error.message : error}`);
        process.exit(1);
      }
    });

  daemonCommand
    .command("status")
    .description("Show daemon status")
    .option('--json', 'output JSON')
    .action(async (options: { json?: boolean }) => {
      const { getDaemonManager } = await import("../../daemon/index.js");
      const manager = getDaemonManager();
      const status = await manager.status();
      if (options.json) {
        console.log(JSON.stringify(buildDaemonStatusReport(status), null, 2));
        return;
      }
      if (status.running) {
        console.log(`Daemon: RUNNING (PID: ${status.pid})`);
        if (status.uptime) {
          console.log(`Uptime: ${Math.round(status.uptime / 1000)}s`);
        }
        if (status.services.length > 0) {
          console.log("Services:");
          for (const svc of status.services) {
            console.log(`  ${svc.running ? "+" : "-"} ${svc.name}`);
          }
        }
      } else {
        console.log("Daemon: STOPPED");
      }
    });

  daemonCommand
    .command("logs")
    .description("Show daemon logs")
    .option("-n, --lines <count>", "number of lines", "50")
    .action(async (options) => {
      const { getDaemonManager } = await import("../../daemon/index.js");
      const manager = getDaemonManager();
      const logs = await manager.logs(parseInt(options.lines));
      console.log(logs);
    });

  // Hidden command used by daemon manager to fork the daemon process
  daemonCommand
    .command("__run__", { hidden: true })
    .option("--port <port>", "server port", "3000")
    .action(async (options: { port: string }) => {
      if (isServiceReliabilityEnabled()) {
        await runReliableDaemon(options);
        return;
      }
      await runForegroundDaemon(options);
    });
}

/**
 * Shared cron wiring for both daemon paths. Reconciliation 2026-10-31:
 * a requested reliable cron is mandatory even without service reliability.
 * Reject so each lifecycle can clean up and exit (78 for private output, 1 otherwise).
 * Returns a stop handle when this wiring started the scheduler.
 */
async function wireDaemonCron(): Promise<{ stop: () => Promise<void> } | undefined> {
  let schedulerStarted = false;

  // CODEBUDDY_CRON_RELIABLE (docs/cron-fiable.md): the scheduler always
  // starts and gets a provider-agnostic executor. Unset ⇒ legacy wiring below.
  const reliableCron =
    process.env.CODEBUDDY_CRON_RELIABLE !== undefined &&
    (await import('../../scheduler/cron-scheduler.js')).isReliableCronEnv();
  // Both daemon paths call this only after startServer(). Resume obligations
  // before new cron executions, retaining the channel-boot barrier from 4a.
  let durableWorker: { stop(): Promise<void> } | undefined;
  if (process.env.CODEBUDDY_DURABLE_DELIVERY === 'true') {
    try {
      durableWorker = (await import('../../daemon/durable-cron-delivery.js')).startDurableCronWorker();
    } catch (error) {
      logger.error('Durable delivery worker could not be loaded; obligations stay queued', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (reliableCron) {
    try {
      const { getCronScheduler } = await import('../../scheduler/cron-scheduler.js');
      await import('../../daemon/register-cron-agent.js');
      const { attachReliableCronExecutor } = await import('../../daemon/reliable-cron.js');
      const { RunStore } = await import('../../observability/run-store.js');
      const scheduler = getCronScheduler();
      await attachReliableCronExecutor(scheduler, {
        bridge: { notepadDir: scheduler.notepadDir, runStore: RunStore.getInstance() },
      });
      await scheduler.start();
      schedulerStarted = true;
      logger.info(`[reliable-cron] cron scheduler started (${scheduler.getStats().totalJobs} job(s))`);
    } catch (err) {
      logger.error('[reliable-cron] failed to start the cron scheduler', {
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        if (durableWorker) await drainWithDeadline(durableWorker.stop(), 2000);
      } catch (cleanupError) {
        logger.error('Durable delivery worker cleanup failed', { error: String(cleanupError) });
      }
      throw err;
    }
  }

  // Wire CronAgentBridge so cron jobs execute through the AI agent
  try {
    const { findCronEndpoint } = await import('../../daemon/cron-endpoint.js');
    if (!reliableCron && findCronEndpoint()) {
      await import('../../daemon/register-cron-agent.js');
      const { getCronAgentBridge } = await import('../../daemon/cron-agent-bridge.js');
      const { getCronScheduler } = await import('../../scheduler/cron-scheduler.js');
      const { RunStore } = await import('../../observability/run-store.js');
      const scheduler = getCronScheduler();
      const bridge = getCronAgentBridge({
        apiKey: '',
        resolveProvider: findCronEndpoint,
        maxToolRounds: 20,
        jobTimeoutMs: 300000,
        notepadDir: scheduler.notepadDir,
        // Scheduled executions become first-class run records + artifacts.
        runStore: RunStore.getInstance(),
      });
      scheduler.setTaskExecutor(bridge.createTaskExecutor());
    }
  } catch { /* cron-agent bridge optional */ }

  // Optionally run the Hermes-style self-improvement loop 24/7 on this machine.
  // The cycle runs as a bounded subprocess (no provider call at the cron layer),
  // so it needs no API key and a crash cannot take down the daemon.
  try {
    const { isLearningDaemonEnabled, registerLearningCronJob } = await import(
      '../../daemon/learning-cron-job.js'
    );
    if (isLearningDaemonEnabled()) {
      const { getCronScheduler } = await import('../../scheduler/cron-scheduler.js');
      const scheduler = getCronScheduler();
      // Reliable mode already attached a provider-agnostic executor: keep it.
      if (!reliableCron) try {
        await import('../../daemon/register-cron-agent.js');
        const { getCronAgentBridge } = await import('../../daemon/cron-agent-bridge.js');
        const { RunStore } = await import('../../observability/run-store.js');
        const { findCronEndpoint } = await import('../../daemon/cron-endpoint.js');
        const bridge = getCronAgentBridge({
          apiKey: '',
          resolveProvider: findCronEndpoint,
          maxToolRounds: 20,
          jobTimeoutMs: 600000,
          notepadDir: scheduler.notepadDir,
          runStore: RunStore.getInstance(),
        });
        scheduler.setTaskExecutor(bridge.createTaskExecutor());
      } catch {
        /* executor optional; a previously-wired executor still applies */
      }
      await registerLearningCronJob({ scheduler });
      await scheduler.start();
      schedulerStarted = true;
      logger.info('[learning-daemon] self-improvement loop active');
    }
  } catch (err) {
    logger.debug('[learning-daemon] failed to start learning loop', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (!schedulerStarted && !durableWorker) return undefined;
  return {
    stop: async () => {
      try {
        if (schedulerStarted) {
          const { getCronScheduler } = await import('../../scheduler/cron-scheduler.js');
          await drainWithDeadline(getCronScheduler().stop(), 15000);
        }
      } finally {
        if (durableWorker) await drainWithDeadline(durableWorker.stop(), 2000);
      }
    },
  };
}

/**
 * Register trigger subcommands on the given program
 */
export function registerTriggerCommands(program: Command): void {
  const triggerCommand = program
    .command("trigger")
    .description("Manage event triggers for automated agent responses");

  triggerCommand
    .command("list")
    .description("List all triggers")
    .action(async () => {
      const { getEventTriggerManager } = await import("../../agent/observer/index.js");
      const { TriggerRegistry } = await import("../../agent/observer/trigger-registry.js");
      const manager = getEventTriggerManager();
      const registry = new TriggerRegistry(manager);
      await registry.load();
      const triggers = manager.listTriggers();
      if (triggers.length === 0) {
        console.log("No event triggers saved.");
        console.log("Use 'buddy trigger add-webhook' and 'buddy trigger list-webhooks' for HTTP events.");
      } else {
        console.log("Saved event triggers (not run: no Code Buddy process evaluates them):");
        for (const t of triggers) {
          const status = t.enabled ? "+" : "-";
          console.log(`  ${status} [${t.id.slice(0, 8)}] ${t.name} (${t.type}: ${t.condition})`);
        }
      }
    });

  // Kept so that existing scripts get an explanation: the event triggers this
  // created were saved, and no Code Buddy process ever evaluated them.
  triggerCommand
    .command("add <spec>")
    .description("Unavailable: event triggers are not run (use add-webhook)")
    .action(() => {
      console.error('Not created: no Code Buddy process runs event triggers (file_change, screen_change, time, webhook).');
      console.error("For HTTP events handled by 'buddy server' or 'buddy daemon', use 'buddy trigger add-webhook'.");
      console.error("Triggers saved by an earlier version: 'buddy trigger list' and 'buddy trigger remove <id>'.");
      process.exit(1);
    });

  triggerCommand
    .command("remove <id>")
    .description("Remove a trigger by ID")
    .action(async (id: string) => {
      const { getEventTriggerManager } = await import("../../agent/observer/index.js");
      const { TriggerRegistry } = await import("../../agent/observer/trigger-registry.js");
      const manager = getEventTriggerManager();
      const registry = new TriggerRegistry(manager);
      await registry.load();

      const triggers = manager.listTriggers();
      const match = triggers.find(t => t.id.startsWith(id));
      if (match) {
        await registry.delete(match.id);
        console.log(`Trigger removed: ${match.id.slice(0, 8)}`);
        return;
      }

      const { getWebhookTriggerManager } = await import("../../triggers/webhook-trigger.js");
      const webhooks = getWebhookTriggerManager();
      await webhooks.load();
      const webhook = webhooks.listTriggers().find(t => t.id.startsWith(id));
      if (webhook) {
        webhooks.removeTrigger(webhook.id);
        await webhooks.save();
        console.log(`Webhook trigger removed: ${webhook.id.slice(0, 8)}`);
        return;
      }
      console.error(`Trigger not found: ${id}`);
      process.exit(1);
    });

  // Webhook trigger subcommands
  triggerCommand
    .command("add-webhook")
    .description("Add a webhook trigger (GitHub, GitLab, Slack, Linear, PagerDuty, generic)")
    .requiredOption("--source <source>", "Webhook source (github, gitlab, slack, linear, pagerduty, generic)")
    .requiredOption("--events <events>", "Comma-separated event list (e.g. pull_request.opened,issues.created)")
    .requiredOption("--action <action>", "Prompt template with {{event}} variables")
    .option("--secret <secret>", "Webhook secret for signature verification")
    .option("--name <name>", "Trigger name")
    .option("--filter <filter>", "Comma-separated key=value filters (e.g. label=bug,repo=my-repo)")
    .action(async (opts: { source: string; events: string; action: string; secret?: string; name?: string; filter?: string }) => {
      const { getWebhookTriggerManager } = await import("../../triggers/webhook-trigger.js");
      const manager = getWebhookTriggerManager();
      await manager.load();

      const events = opts.events.split(",").map(e => e.trim()).filter(Boolean);
      const filters: Record<string, string> = {};
      if (opts.filter) {
        for (const part of opts.filter.split(",")) {
          const [k, v] = part.split("=");
          if (k && v) filters[k.trim()] = v.trim();
        }
      }

      const config = {
        id: "",
        name: opts.name || `${opts.source} webhook (${events.join(", ")})`,
        source: opts.source as 'github' | 'gitlab' | 'slack' | 'linear' | 'pagerduty' | 'generic',
        events,
        action: opts.action,
        secret: opts.secret,
        enabled: true,
        filters: Object.keys(filters).length > 0 ? filters : undefined,
        createdAt: "",
        fireCount: 0,
      };

      manager.addTrigger(config);
      await manager.save();

      console.log(`Webhook trigger created: ${config.id.slice(0, 8)}`);
      console.log(`  Source: ${config.source}`);
      console.log(`  Events: ${config.events.join(", ")}`);
      console.log(`  Action: ${config.action}`);
      console.log(`  Webhook URL: POST /api/webhooks/${config.source}`);
    });

  triggerCommand
    .command("list-webhooks")
    .description("List webhook triggers")
    .action(async () => {
      const { getWebhookTriggerManager } = await import("../../triggers/webhook-trigger.js");
      const manager = getWebhookTriggerManager();
      await manager.load();

      const triggers = manager.listTriggers();
      if (triggers.length === 0) {
        console.log("No webhook triggers configured.");
        console.log("Use 'codebuddy trigger add-webhook' to create one.");
      } else {
        console.log(`Webhook Triggers (${triggers.length}):\n`);
        for (const t of triggers) {
          const status = t.enabled ? "+" : "-";
          const lastFired = t.lastFiredAt
            ? `last: ${new Date(t.lastFiredAt).toLocaleString()}`
            : "never fired";
          console.log(`  ${status} [${t.id.slice(0, 8)}] ${t.name}`);
          console.log(`    Source: ${t.source} | Events: ${t.events.join(", ")}`);
          console.log(`    Fired: ${t.fireCount}x (${lastFired})`);
          console.log(`    Action: ${t.action.slice(0, 80)}${t.action.length > 80 ? "..." : ""}`);
        }
      }
    });

  triggerCommand
    .command("test <id>")
    .description("Test a webhook trigger with sample data")
    .option("--sample-event <json>", "Sample event JSON")
    .action(async (id: string, opts: { sampleEvent?: string }) => {
      const { getWebhookTriggerManager } = await import("../../triggers/webhook-trigger.js");
      const manager = getWebhookTriggerManager();
      await manager.load();

      const triggers = manager.listTriggers();
      const match = triggers.find(t => t.id === id || t.id.startsWith(id));
      if (!match) {
        console.error(`Webhook trigger not found: ${id}`);
        process.exit(1);
      }

      // Use the slash command handler's sample event builder
      const { handleTrigger } = await import("../handlers/trigger-handlers.js");
      const testArgs = ['test', match.id];
      if (opts.sampleEvent) {
        testArgs.push('--sample-event', opts.sampleEvent);
      }
      const result = await handleTrigger(testArgs);
      if (result.entry) {
        console.log(result.entry.content);
      }
    });
}
