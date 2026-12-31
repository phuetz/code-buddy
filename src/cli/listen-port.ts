/**
 * Validate `--port` before the HTTP server tries to listen.
 * Node's Server.listen(NaN) / listen(-1) throws a RangeError stack; we want
 * the received value and the accepted range instead.
 */

export const LISTEN_PORT_MIN = 1;
export const LISTEN_PORT_MAX = 65535;

/**
 * `--port`, else a non-empty `PORT`, else 3000. An empty `PORT` means unset,
 * as in the server's own default (`process.env.PORT || 3000`).
 */
export function resolveListenPortSource(optionPort: unknown, envPort: string | undefined): string {
  if (optionPort !== undefined && optionPort !== null) return String(optionPort);
  return envPort !== undefined && envPort.trim() !== '' ? envPort : '3000';
}

export function parseListenPort(value: string): number {
  const trimmed = value.trim();
  const range = `${LISTEN_PORT_MIN}–${LISTEN_PORT_MAX}`;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--port must be an integer between ${range} (received ${JSON.stringify(value)})`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < LISTEN_PORT_MIN || port > LISTEN_PORT_MAX) {
    throw new Error(`--port must be an integer between ${range} (received ${JSON.stringify(value)})`);
  }
  return port;
}
