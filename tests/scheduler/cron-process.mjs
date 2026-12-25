import { CronScheduler } from '../../src/scheduler/cron-scheduler.ts';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const [file, op, id] = process.argv.slice(2);
const cron = new CronScheduler({ persistPath: file, historyPath: file + '.runs', tickIntervalMs: 30 });
await cron.loadFromDisk();
if (op === 'cli') {
  const { Command } = await import('commander');
  const { registerCronCommands } = await import('../../src/commands/cron-cli/index.ts');
  const { getCronScheduler } = await import('../../src/scheduler/cron-scheduler.ts');
  getCronScheduler({ persistPath: file, historyPath: file + '.runs' });
  const program = new Command().exitOverride();
  registerCronCommands(program);
  await program.parseAsync(['cron', 'add', id, '--every', '3600000', '--message', 'sample'], { from: 'user' });
} else if (op === 'add') {
  writeFileSync(file + '.ready-' + id, '');
  await cron.addJob({ name: id, type: 'every', schedule: { every: 3600000 }, task: { type: 'message' } });
} else if (op === 'edit') {
  await cron.updateJob(id, { name: 'edited', schedule: { every: 7200000 } });
  await cron.pauseJob(id);
} else if (op === 'remove') {
  await cron.removeJob(id);
} else if (op === 'resume') {
  await cron.resumeJob(id);
} else if (op === 'abandon') {
  const { tryCronLock } = await import('../../src/scheduler/cron-lock.ts');
  if (!tryCronLock(file)) throw new Error('expected free lock');
} else if (op === 'daemon') {
  await cron.start(async job => {
    appendFileSync(file + '.calls', job.id + '\n');
    await sleep(200);
  });
  writeFileSync(file + '.' + id, '');
  for (let i = 0; i < 250 && !existsSync(file + '.done'); i++) await sleep(20);
  await cron.stop();
}

async function hold() {
  writeFileSync(file + '.holding', '');
  await sleep(30000);
}
if (op === 'hold-write') {
  const { promises } = await import('node:fs');
  const rename = promises.rename;
  promises.rename = async (from, to) => {
    if (to === file) await hold();
    return rename(from, to);
  };
  await cron.addJob({ name: 'interrupted', type: 'every', schedule: { every: 60000 }, task: { type: 'message' } });
} else if (op === 'hold-run') {
  await cron.start(hold);
}
