import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { makePDF } from '../../helpers/pdf-fixture.js';
const agentPath = new URL('../../../src/agent/specialized/pdf-agent.ts', import.meta.url).href;
// Budget of ONE search, counted once the agent is loaded. Each case used to
// spawn tsx and import the agent inside these 4 s: under load that start-up
// alone took 3.7–4.7 s, so the five cases timed out without any regex running.
const SEARCH_BUDGET_MS = 4000;
const server = `import { PDFAgent } from ${JSON.stringify(agentPath)};
  import { createInterface } from 'node:readline';
  const agent = new PDFAgent(); await agent.initialize();
  console.log('READY');
  for await (const line of createInterface({ input: process.stdin })) {
    const { file, pattern } = JSON.parse(line);
    const result = await agent.execute({ action: 'search', inputFiles: [file], params: { pattern } });
    console.log(JSON.stringify({ reply: result }));
  }
  await agent.cleanup();`;
let child: ChildProcessWithoutNullStreams;
let stderr = '';
const pending: string[] = [];
let wake: (() => void) | undefined;
let exited = false;
// The shared process is stopped when a search overruns: later cases must say so
// instead of reporting their own timeout.
let stoppedAfter: string | undefined;

function nextLine(budgetMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const take = (): void => {
      clearTimeout(timer);
      wake = undefined;
      resolve(pending.shift() ?? null);
    };
    const timer = setTimeout(() => { wake = undefined; resolve(null); }, budgetMs);
    if (pending.length > 0 || exited) take();
    else wake = take;
  });
}

beforeAll(async () => {
  child = spawn(process.execPath, ['--max-old-space-size=384', '--import', 'tsx', '--input-type=module', '-e', server]);
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    pending.push(...lines.filter((line) => line.trim()));
    wake?.();
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.once('exit', () => { exited = true; wake?.(); });
  for (;;) {
    const line = await nextLine(30_000);
    if (line === null) throw new Error(`PDF agent did not start\n${stderr.slice(-800)}`);
    if (line === 'READY') return;
  }
});

afterAll(async () => {
  if (exited || stoppedAfter !== undefined) return;
  const done = new Promise<number | null>((resolve) => child.once('exit', resolve));
  child.stdin.end();
  expect(await done, stderr.slice(-800)).toBe(0);
});

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-regex-')); fs.writeFileSync(path.join(dir, 'document.pdf'), makePDF()); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const pattern of ['^', '$', '.*', 'a*', '(?=.)']) {
  it(`returns from empty-width regex ${pattern}`, async () => {
    if (stoppedAfter !== undefined) throw new Error(`PDF agent process was stopped after search ${stoppedAfter} overran`);
    expect(exited, `PDF agent process already exited\n${stderr.slice(-800)}`).toBe(false);
    child.stdin.write(`${JSON.stringify({ file: path.join(dir, 'document.pdf'), pattern })}\n`);
    let result: { success: boolean; error?: string; data: { matchCount: number; matches: { page: number }[] } } | undefined;
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    while (!result) {
      const line = await nextLine(Math.max(0, deadline - Date.now()));
      if (line === null) {
        const died = exited;
        stoppedAfter = pattern;
        child.kill('SIGKILL');
        throw new Error(died
          ? `PDF agent process exited during search ${pattern}\n${stderr.slice(-800)}`
          : `search ${pattern} did not return within ${SEARCH_BUDGET_MS} ms (ETIMEDOUT)\n${stderr.slice(-800)}`);
      }
      if (line.startsWith('{"reply":')) result = (JSON.parse(line) as { reply: typeof result }).reply;
    }
    expect(result.success, result.error).toBe(true);
    expect(result.data.matchCount).toBeGreaterThan(0);
    expect(result.data.matchCount).toBeLessThanOrEqual(10000);
    expect(result.data.matches.some((match: { page: number }) => match.page === 2)).toBe(true);
  }, 10000);
}
