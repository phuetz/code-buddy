/**
 * `buddy server` takes its port from `--port`, else `PORT`, else 3000. An
 * EMPTY `PORT` (`PORT= buddy server`, a blank line in an env file) must mean
 * "unset", as the server's own default does (`process.env.PORT || 3000`):
 * `options.port ?? process.env.PORT ?? '3000'` kept '' and the CLI refused
 * to start with "--port must be an integer".
 */
import { describe, it, expect } from 'vitest';
import { parseListenPort, resolveListenPortSource } from '../../src/cli/listen-port.js';

describe('buddy server port source', () => {
  it.each([
    [undefined, undefined, '3000'],
    [undefined, '', '3000'],
    [undefined, '   ', '3000'],
    [undefined, '4100', '4100'],
    ['5000', '4100', '5000'],
    ['5000', undefined, '5000'],
  ])('--port=%s PORT=%j → %s', (optionPort, envPort, expected) => {
    expect(resolveListenPortSource(optionPort, envPort)).toBe(expected);
    expect(() => parseListenPort(resolveListenPortSource(optionPort, envPort))).not.toThrow();
  });

  it('still rejects an invalid --port', () => {
    expect(() => parseListenPort(resolveListenPortSource('abc', '4100'))).toThrow(/--port/);
  });
});
