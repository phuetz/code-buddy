import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect } from 'vitest';
import * as pty from 'node-pty';

// `npm run validate` gives the product it has just built. Without it, a developer tests the sources.
const cliEntry = resolve(process.env.CODEBUDDY_TEST_CLI_ENTRY ?? 'src/cli-boot.ts');
const fromSource = cliEntry.endsWith('.ts');
const loader = fromSource ? ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href] : [];

describe(`first-hour real terminal lifecycle (${fromSource ? 'sources' : 'built product'})`, () => {
  it('renders a prompt, logs the active provider, leaves TOOLS.md absent, and exits on Ctrl+C', async () => {
    const root = await mkdtemp(join(tmpdir(), 'first-hour-pty-'));
    const home = join(root, 'home');
    const project = join(root, 'project');
    await mkdir(join(home, '.codebuddy'), { recursive: true });
    await mkdir(project);
    const server = createServer((req, res) => {
      req.resume();
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'qwen3:4b-instruct' }] }));
      else if (req.url === '/api/show') res.end(JSON.stringify({ model_info: { 'qwen3.context_length': 32768 } }));
      else res.end(JSON.stringify({ models: [] }));
    });
    await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server port');
    await writeFile(join(home, '.codebuddy/user-settings.json'), JSON.stringify({ provider: 'ollama', baseURL: `http://127.0.0.1:${address.port}/v1`, defaultModel: 'qwen3:4b-instruct' }));
    let output = '';
    let exited = false;
    let exitCode: number | undefined;
    const terminal = pty.spawn(process.execPath, [...loader, cliEntry], {
      name: 'xterm-256color', cols: 100, rows: 35, cwd: project,
      env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
        TMPDIR: root, TEMP: root, TMP: root, PATH: process.env.PATH!, TERM: 'xterm-256color', CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_TELEMETRY_ENABLED: 'false',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}) },
    });
    terminal.onData(data => { output += data; });
    const exit = new Promise<void>(accept => terminal.onExit(event => { exited = true; exitCode = event.exitCode; accept(); }));
    const waitFor = async (predicate: () => boolean, ms: number): Promise<boolean> => {
      const end = Date.now() + ms;
      while (!predicate() && Date.now() < end && !exited) await new Promise(accept => setTimeout(accept, 50));
      return predicate();
    };
    try {
      expect(await waitFor(() => output.includes('Describe a task') && output.includes('Enter send'), process.platform === 'win32' ? 45_000 : 20_000), output.slice(-3000)).toBe(true);
      const logsDir = join(home, '.codebuddy/logs');
      let logs: string[] = [];
      for (let i = 0; i < 50; i++) {
        try {
          const dates = (await readdir(logsDir)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date));
          for (const date of dates) {
            for (const name of await readdir(join(logsDir, date))) {
              if (name.endsWith('.json')) logs.push(await readFile(join(logsDir, date, name), 'utf8'));
            }
          }
        } catch { /* initial asynchronous logger not flushed yet */ }
        if (logs.length) break;
        await new Promise(accept => setTimeout(accept, 50));
      }
      terminal.write('\x03');
      const cleanExit = await waitFor(() => exited, 12_000);
      expect.soft(cleanExit, 'Ctrl+C must end the process, not only the Ink render').toBe(true);
      if (!exited) { terminal.kill(); await exit; }
      expect.soft(exitCode).toBe(0);
      logs = [];
      for (const date of (await readdir(logsDir)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date))) for (const name of await readdir(join(logsDir, date))) {
        if (name.endsWith('.json')) logs.push(await readFile(join(logsDir, date, name), 'utf8'));
      }
      expect.soft(logs.some(log => JSON.parse(log).metadata?.provider === 'ollama'), logs.join('\n')).toBe(true);
      const files = await readdir(join(project, '.codebuddy')).catch(() => []);
      expect.soft(files).not.toContain('TOOLS.md');
    } finally {
      if (!exited) { terminal.kill(); await exit; }
      await new Promise<void>(accept => server.close(() => accept()));
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, process.platform === 'win32' ? 75_000 : 45_000);
});
