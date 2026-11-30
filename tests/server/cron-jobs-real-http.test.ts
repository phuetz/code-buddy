import { removeTmpDirStrict } from '../helpers/tmp.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { resetDatabaseManager } from '../../src/database/database-manager.js';

describe('cron jobs HTTP routes', () => {
  let tmpHome: string;
  let tmpCron: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.CODEBUDDY_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codebuddy-cron-http-home-'));
    tmpCron = fs.mkdtempSync(path.join(os.tmpdir(), 'codebuddy-cron-http-store-'));
    process.env.CODEBUDDY_HOME = tmpHome;
    resetDatabaseManager();
  });

  afterEach(async () => {
    const { resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();
    resetDatabaseManager();
    if (previousHome === undefined) {
      delete process.env.CODEBUDDY_HOME;
    } else {
      process.env.CODEBUDDY_HOME = previousHome;
    }
    removeTmpDirStrict(tmpHome);
    removeTmpDirStrict(tmpCron);
  });

  it('loads persisted cron jobs before listing or triggering them over real HTTP', async () => {
    const {
      CronScheduler,
      getCronScheduler,
      resetCronScheduler,
    } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();

    const cronConfig = {
      persistPath: path.join(tmpCron, 'jobs.json'),
      historyPath: path.join(tmpCron, 'runs'),
    };
    const writer = new CronScheduler(cronConfig);
    const job = await writer.addJob({
      name: 'real-http-cron',
      type: 'every',
      schedule: { every: 60_000 },
      task: { type: 'message', message: 'hello from persisted cron' },
    });

    getCronScheduler(cronConfig);

    const { startServer, stopServer } = await import('../../src/server/index.js');
    const started = await startServer({
      port: 0,
      host: '127.0.0.1',
      authEnabled: false,
      websocketEnabled: false,
      logging: false,
      rateLimit: false,
      cors: false,
    });

    try {
      const address = started.server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const listResponse = await fetch(`${baseUrl}/api/cron/jobs`);
      const listBody = await listResponse.json() as {
        jobs?: Array<{ id?: string; name?: string }>;
        stats?: { totalJobs?: number };
      };
      expect(listResponse.status).toBe(200);
      expect(listBody.jobs).toHaveLength(1);
      expect(listBody.jobs?.[0]?.id).toBe(job.id);
      expect(listBody.jobs?.[0]?.name).toBe('real-http-cron');
      expect(listBody.stats?.totalJobs).toBe(1);

      const triggerResponse = await fetch(`${baseUrl}/api/cron/jobs/${job.id}/trigger`, {
        method: 'POST',
      });
      const triggerBody = await triggerResponse.json() as {
        success?: boolean;
        run?: { jobId?: string; status?: string; result?: unknown };
      };
      expect(triggerResponse.status).toBe(200);
      expect(triggerBody.success).toBe(true);
      expect(triggerBody.run?.jobId).toBe(job.id);
      expect(triggerBody.run?.status).toBe('success');
    } finally {
      await stopServer(started.server);
    }
  });

  it('CODEBUDDY_CRON_RELIABLE: trigger resolves a unique id prefix, rejects an ambiguous one (409); unset keeps 404', async () => {
    const { CronScheduler, getCronScheduler, resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();
    const cronConfig = { persistPath: path.join(tmpCron, 'jobs.json'), historyPath: path.join(tmpCron, 'runs') };
    const witness = path.join(tmpCron, 'witness.txt');
    const writer = new CronScheduler(cronConfig);
    // 17 jobs over 16 hex digits: at least two ids share their first character.
    const ids: string[] = [];
    for (let i = 0; i < 17; i++) {
      const job = await writer.addJob({
        name: `prefix-${i}`, type: 'at', schedule: { at: '2035-01-01T00:00:00Z' },
        task: {
          type: 'script',
          command: {
            executable: 'node',
            args: ['-e', `require('fs').appendFileSync(${JSON.stringify(witness)}, '${i}\\n')`],
            timeoutMs: 20_000,
          },
        },
      });
      ids.push(job.id);
    }
    const byFirst = new Map<string, string[]>();
    for (const id of ids) byFirst.set(id[0]!, [...(byFirst.get(id[0]!) ?? []), id]);
    const ambiguous = [...byFirst.entries()].find(([, group]) => group.length > 1)![0];
    const target = ids[0]!;
    const uniquePrefix = target.slice(0, 8);
    expect(ids.filter((id) => id.startsWith(uniquePrefix))).toHaveLength(1);

    getCronScheduler(cronConfig);
    const { startServer, stopServer } = await import('../../src/server/index.js');
    const started = await startServer({
      port: 0, host: '127.0.0.1', authEnabled: false, websocketEnabled: false,
      logging: false, rateLimit: false, cors: false,
    });
    const trigger = async (id: string) => {
      const address = started.server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/api/cron/jobs/${id}/trigger`, { method: 'POST' });
      return { status: response.status, body: await response.json() as { success?: boolean; error?: string; run?: { jobId?: string; status?: string } } };
    };

    try {
      // Unset: historical behaviour, a prefix is not found.
      const legacy = await trigger(uniquePrefix);
      expect(legacy.status).toBe(404);
      expect(legacy.body.error).toBe('Job not found');

      vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
      const unique = await trigger(uniquePrefix);
      expect(unique.status).toBe(200);
      expect(unique.body.success, unique.body.error).toBe(true);
      expect(unique.body.run?.jobId).toBe(target);
      expect(fs.readFileSync(witness, 'utf8')).toBe('0\n');

      const conflict = await trigger(ambiguous);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toMatch(new RegExp(`prefix "${ambiguous}" is ambiguous \\(\\d+ matches\\)`));

      const unknown = await trigger('zzzz');
      expect(unknown.status).toBe(404);
      expect(fs.readFileSync(witness, 'utf8')).toBe('0\n');
    } finally {
      vi.unstubAllEnvs();
      await stopServer(started.server);
    }
  });
});
