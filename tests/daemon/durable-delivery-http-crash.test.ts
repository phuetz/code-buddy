import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const fixture = resolve('tests/fixtures/durable-delivery/process.ts');
const start = (dir: string, action: string, url: string) => spawn(process.execPath,
  ['--import', 'tsx', fixture, dir, action, url], { env: process.env });

async function done(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  let output = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', chunk => { output += String(chunk); });
  const [code, signal] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
  return { code, signal, output };
}

describe.skipIf(process.platform === 'win32')('loopback delivery crash fixture (POSIX signals)', () => {
  it.each(['before', 'inflight'] as const)('replays after crash %s with the same identity and bytes', async phase => {
    const requests: Array<{ contentType: string | undefined; body: string }> = [];
    let firstResponse: ServerResponse | undefined;
    let notifyRequest: (() => void) | undefined;
    const arrived = new Promise<void>(resolveRequest => { notifyRequest = resolveRequest; });
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += String(chunk); });
      req.on('end', () => {
        requests.push({ contentType: req.headers['content-type'], body });
        if (phase === 'inflight' && requests.length === 1) {
          firstResponse = res;
          notifyRequest?.();
        } else { res.writeHead(200); res.end('ok'); }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected loopback port');
    const url = `http://127.0.0.1:${address.port}/fixture`;
    const dir = mkdtempSync(join(process.env.HOME!, 'http-crash-'));
    const children: ChildProcess[] = [];
    try {
      const first = start(dir, phase === 'before' ? 'http-before' : 'http-inflight', url);
      children.push(first);
      const firstDone = done(first);
      if (phase === 'inflight') {
        await Promise.race([arrived, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no HTTP request')), 10_000).unref())]);
        first.kill('SIGKILL');
      }
      expect((await firstDone).signal).toBe('SIGKILL');
      firstResponse?.end();
      const second = start(dir, 'http-resume', url);
      children.push(second);
      const result = await done(second);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{64}$/), state: 'sent', attempts: phase === 'before' ? 1 : 2 });
      expect(requests).toHaveLength(phase === 'before' ? 1 : 2);
      expect(requests[0]).toEqual({ contentType: 'application/json', body: JSON.stringify({
        jobId: 'crash-job', jobName: 'fixture', output: 'body', timestamp: '2020-01-01T00:00:00.000Z',
      }) });
      if (phase === 'inflight') expect(requests[1]).toEqual(requests[0]);
      if (process.env.DURABLE_DELIVERY_QA_TRACE) {
        appendFileSync(process.env.DURABLE_DELIVERY_QA_TRACE,
          `${JSON.stringify({ phase, firstSignal: 'SIGKILL', requests, resumed: JSON.parse(result.output) })}\n`);
      }
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      server.closeAllConnections();
      await new Promise<void>((resolveClose, reject) => server.close(err => err ? reject(err) : resolveClose()));
    }
  }, 20_000);
});
