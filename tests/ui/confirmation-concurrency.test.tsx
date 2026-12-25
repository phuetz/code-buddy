import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { expect, it, vi } from 'vitest';
import App from '../../src/ui/app.js';
import type { Agent } from '../../src/agent/index.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 50));

it('renders A then B in the real Ink adapter and denies B on unmount', async () => {
  const service = ConfirmationService.getInstance();
  const originalTTY = process.stdin.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  vi.stubEnv('CODEBUDDY_HEADLESS', 'false');
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  let output = '';
  stdout.on('data', chunk => { output += chunk.toString(); });
  const view = render(<App agent={{} as Agent} />, {
    stdin: stdin as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await tick();
    const a = service.requestConfirmation({ operation: 'edit', filename: 'A-proof.txt', forcePrompt: true });
    const b = service.requestConfirmation({ operation: 'edit', filename: 'B-proof.txt', forcePrompt: true });
    await tick();
    expect(output).toContain('A-proof.txt');
    expect(output).not.toContain('B-proof.txt');
    stdin.write('\r');
    await tick();
    expect((await a).confirmed).toBe(true);
    expect(output).toContain('B-proof.txt');
    view.unmount();
    await tick();
    expect((await b).confirmed).toBe(false);
  } finally {
    view.unmount();
    service.dispose();
    vi.unstubAllEnvs();
    Object.defineProperty(process.stdin, 'isTTY', { value: originalTTY, configurable: true });
  }
});
