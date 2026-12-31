import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { HttpProbeTool } from '../../src/tools/http-probe-tool.js';

vi.mock('node:http', () => ({
  default: {
    get(url: URL, _options: unknown, receive: (response: Readable) => void) {
      receive(Object.assign(Readable.from(['hello']), {
        statusCode: url.pathname === '/missing' ? 404 : 200,
        headers: { 'content-type': 'text/plain', 'set-cookie': 'private-cookie', 'x-debug': 'private-header' },
      }));
      return { on: vi.fn() };
    },
  },
}));

it('shows only allowlisted HTTP metadata, including in data', async () => {
  const result = await new HttpProbeTool().execute({ url: 'http://127.0.0.1/' });
  expect(result.data).toMatchObject({ headers: { 'content-type': 'text/plain' } });
  expect(JSON.stringify(result.data)).not.toContain('private-cookie');
  expect(result.output).toContain('content-type: text/plain');
  expect(result.output).not.toContain('private-');
});

it('returns the filtered HTTP failure on the error channel', async () => {
  const result = await new HttpProbeTool().execute({ url: 'http://127.0.0.1/missing' });
  expect(result.error).toContain('HTTP 404');
  expect(result.error).not.toContain('private-');
});

it('protects the structured HTTP response as well as the observation', async () => {
  const result = await new HttpProbeTool().execute({ url: 'http://sample:marker@127.0.0.1/?key=marker' });
  expect(result.success).toBe(true);
  expect(JSON.stringify(result.data)).not.toMatch(/marker|private-/);
});

it('filters assignments in the returned HTTP path', async () => {
  const result = await new HttpProbeTool().execute({ url: 'http://127.0.0.1/details/token=fixture-marker' });
  expect(result.success).toBe(true);
  expect(result.data).toMatchObject({ url: 'http://127.0.0.1/details/token=[REDACTED]' });
  expect(JSON.stringify(result)).not.toContain('fixture-marker');
});
