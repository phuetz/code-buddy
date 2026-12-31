/**
 * `buddy --yolo -p …` wrote `"level": "yolo"` / `"enabled": true` to
 * `<cwd>/.codebuddy/autonomy.json`, and the agent arms YOLO whenever that
 * file says so: the NEXT run in the same directory, without any flag, ran in
 * YOLO (auto-approval, 400 rounds). A one-shot flag must not leave autonomy
 * armed. `/yolo on` keeps its persistent behaviour.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AutonomyManager } from '../../src/utils/autonomy-manager.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Fixture repositories are the operator's own (audit 2026-10-21, finding 1).
trustProjectFixtures();

async function startTextProvider(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST' || !/chat\/completions/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-yolo', object: 'chat.completion', created: 1, model: 'qa-mock-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      void body;
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return { port: address.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe('--yolo is armed for one run only', () => {
  it('does not persist YOLO in the project autonomy config', async () => {
    const provider = await startTextProvider();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-yolo-home-'));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-yolo-work-'));
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR'),
    );
    try {
      let stdout = '';
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [
          '--import', 'tsx',
          path.resolve('src/index.ts'),
          '--directory', work,
          '--yolo',
          '--prompt', 'say ok',
          '--api-key', 'test-key',
          '--base-url', `http://127.0.0.1:${provider.port}/v1`,
          '--model', 'qa-mock-model',
          '--no-self-heal', '--ephemeral', '--quiet',
          '--output-format', 'json',
        ], {
          cwd: process.cwd(),
          env: { ...env, CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_HEADLESS: 'true', LOG_LEVEL: 'error', NO_COLOR: '1', HOME: home, USERPROFILE: home },
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        const timer = setTimeout(() => child.kill('SIGKILL'), 80_000);
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('close', () => { clearTimeout(timer); resolve(); });
      });
      // The run really happened (and went through the CLI's --yolo handling).
      expect((JSON.parse(stdout) as { result?: string }).result).toBe('ok');
      const configPath = path.join(work, '.codebuddy', 'autonomy.json');
      const saved = fs.existsSync(configPath)
        ? JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { level?: string; yolo?: { enabled?: boolean } }
        : {};
      expect(saved.level).not.toBe('yolo');
      expect(saved.yolo?.enabled ?? false).toBe(false);
    } finally {
      await provider.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 120_000);

  describe('autonomy manager', () => {
    let work: string;

    beforeEach(() => {
      work = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-yolo-unit-'));
      vi.spyOn(process, 'cwd').mockReturnValue(work);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    it('arms a non-persistent YOLO for this process only', () => {
      const current = new AutonomyManager();
      current.enableYOLO(false, { persist: false });
      current.updateYOLOConfig({ maxAutoEdits: 50 });
      expect(current.isYOLOEnabled()).toBe(true);
      // The next run reads the project config again.
      expect(new AutonomyManager().isYOLOEnabled()).toBe(false);
    });

    it('keeps /yolo on persistent', () => {
      new AutonomyManager().enableYOLO(false);
      expect(new AutonomyManager().isYOLOEnabled()).toBe(true);
    });
  });
});
