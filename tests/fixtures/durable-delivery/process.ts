import { DurableDeliveryStore, durableDeliveryId } from '../../../src/daemon/durable-delivery-store.js';
import { DurableDeliveryWorker } from '../../../src/daemon/durable-delivery-worker.js';

const [directory, action] = process.argv.slice(2);
if (!directory || !action) throw new Error('directory and action required');
const store = new DurableDeliveryStore(directory);
const item = { runId: 'crash-run', target: 'fixture', messageIndex: 0, payload: 'body', authorization: 'cron-config' };
if (action === 'pending-crash' || action === 'sending-crash') {
  store.accept([item]);
  if (action === 'sending-crash') { store.acquireWorker(); store.claim(0); }
  process.kill(process.pid, 'SIGKILL');
} else if (action === 'resume') {
  store.acquireWorker();
  const recovered = store.recoverSending();
  const claimed = store.claim(0);
  process.stdout.write(JSON.stringify({ recovered, claimed }));
  store.close();
} else if (action === 'hold') {
  store.acquireWorker();
  process.stdout.write('locked\n');
  // Keep the native SQLite handle reachable until the parent closes stdin or
  // terminates this fixture, even if V8 runs a collection under test load.
  process.stdin.on('end', () => store.close());
  process.stdin.resume();
} else if (action === 'try-lock') {
  store.acquireWorker();
  store.close();
} else if (action === 'http-before' || action === 'http-inflight' || action === 'http-resume') {
  const url = process.argv[4];
  if (!url) throw new Error('URL required');
  const body = JSON.stringify({ jobId: 'crash-job', jobName: 'fixture', output: 'body', timestamp: '2020-01-01T00:00:00.000Z' });
  if (action !== 'http-resume') store.accept([{ ...item, target: url, payload: body }]);
  if (action === 'http-before') process.kill(process.pid, 'SIGKILL');
  store.acquireWorker();
  store.recoverSending();
  const worker = new DurableDeliveryWorker(store, {
    enabled: () => true,
    authorize: async () => true,
    send: async (obligation) => {
      const response = await fetch(obligation.target, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: obligation.payload,
      });
      return { success: response.ok, status: response.status };
    },
  });
  await worker.processOne();
  process.stdout.write(JSON.stringify(store.get(durableDeliveryId(item.runId, url, 0))));
  store.close();
} else {
  throw new Error('unknown action');
}
