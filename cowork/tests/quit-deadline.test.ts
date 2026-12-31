import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { expect, it } from 'vitest';

const source = stripTypeScriptTypes(readFileSync(new URL('../src/main/quit-deadline.ts', import.meta.url), 'utf8'))
  .replace(/^import .*logger'.*$/m, 'const logErrorSync = (...args) => console.log(...args);');

/** The real function, in a real process: only the logger is replaced. */
async function run(body: string) {
  const started = Date.now();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${source}\n${body}`],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (data) => { output += String(data); });
  const [code, signal] = await once(child, 'close');
  return { code, signal, output, ms: Date.now() - started };
}

it('leaves alone a process that ends by itself', async () => {
  const result = await run('boundQuit(() => process.exit(7), undefined, 2000);');
  expect(result).toMatchObject({ code: 0, output: '' });
});

it('names what is still active, then leaves', async () => {
  const result = await run('setInterval(() => {}, 1000); boundQuit(() => process.exit(7), undefined, 500);');
  expect(result.code).toBe(7);
  expect(result.output).toContain('Timeout');
});

// Known limit: a blocked main thread is not covered. Nothing outside may signal a bare process number.
it('sends no signal from outside, even while the main thread is blocked', async () => {
  const result = await run(`boundQuit(() => {}, undefined, 300);
    setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end); process.exit(3); }, 50);`);
  expect(result).toMatchObject({ code: 3, signal: null });
}, 20_000);
