import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { initTracing, traceHeadlessRun } from '../../src/observability/tracing.js';

it('finishes a prompt when the collector accepts the export but never replies', async () => {
  let received = false;
  const server = createServer(request => {
    received = request.url === '/v1/traces';
    request.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('OTEL_EXPORTER_OTLP_TIMEOUT', undefined);
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_TIMEOUT', undefined);
    vi.stubEnv('OTEL_LOGS_EXPORTER', 'none');
    vi.stubEnv('OTEL_METRICS_EXPORTER', 'none');
    await initTracing({ headless: true });
    const start = performance.now();
    expect(await traceHeadlessRun(async () => 3)).toBe(3);
    expect(received).toBe(true);
    expect(performance.now() - start).toBeLessThan(5000);
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
