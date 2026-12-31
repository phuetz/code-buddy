import { assertHostLaunch } from '../security/imported-skill-host.js';

/** The SDK spawns on start(), potentially long after transport construction.
 * Keep the original instance and its event handlers, including on reconnect. */
export function guardStdioStart<T extends { start(): Promise<void> }>(transport: T): T {
  const startStdio = transport.start;
  transport.start = async () => {
    assertHostLaunch();
    return startStdio.call(transport);
  };
  return transport;
}
