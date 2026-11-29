import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { initTracing, traceHeadlessRun } from '../../src/observability/tracing.js';

it('exports the headless span before returning the prompt exit status', async () => {
  const posts: Array<{ method?: string; path?: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    posts.push({ method: request.method, path: request.url, body: Buffer.concat(chunks).toString() });
    response.setHeader('Content-Type', 'application/json');
    response.end('{}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const argv = process.argv;
  const privateArgument = 'private prompt fixture';
  try {
    process.argv = [...argv, '--prompt', privateArgument];
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('OTEL_LOGS_EXPORTER', 'none');
    vi.stubEnv('OTEL_METRICS_EXPORTER', 'none');
    vi.stubEnv('OTEL_NODE_RESOURCE_DETECTORS', 'all');
    await initTracing();
    expect(await traceHeadlessRun(async () => 2)).toBe(2);
    expect(posts).toContainEqual(expect.objectContaining({
      method: 'POST', path: '/v1/traces', body: expect.stringContaining('codebuddy.cli.prompt'),
    }));
    expect(posts.every(post => !post.body.includes(privateArgument))).toBe(true);
  } finally {
    process.argv = argv;
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
