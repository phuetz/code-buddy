import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyCliProvider } from '../../../src/codebuddy/providers/provider-agy-cli.js';

// The executable shebang, ps and catchable signals require POSIX.
describe.skipIf(process.platform === 'win32')('AGY with a real child', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agy-process-')); });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function advisor(script: string) {
    const binaryPath = join(dir, 'advisor.cjs');
    writeFileSync(binaryPath, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
    return new AgyCliProvider({ binaryPath, model: 'fixture', defaultMaxTokens: 64 });
  }

  it.each(['chat', 'chatStream'] as const)('does not launch a pre-aborted %s', async (method) => {
    const marker = join(dir, 'started');
    const provider = advisor(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started'); console.log('ok');`);
    const opts = { signal: AbortSignal.abort() };
    const call = method === 'chat' ? provider.chat([], undefined, opts)
      : provider.chatStream([], undefined, opts).next();
    await expect(call).rejects.toThrow(/abort/i);
    expect(existsSync(marker)).toBe(false);
  });

  it('passes the effective timeout to the child', async () => {
    const result = await advisor("process.stdout.write(process.argv.at(-1))").chat([], undefined, { timeoutMs: 600001 });
    expect(result.choices[0]?.message.content).toBe('600001ms');
  });

  it('filters unrelated parent variables', async () => {
    vi.stubEnv('AUDIT_COULEUR', 'bleu');
    const result = await advisor("console.log(process.env.AUDIT_COULEUR ?? 'absent')").chat([]);
    expect(result.choices[0]?.message.content).toBe('absent');
  });

  it('decodes a character split across pipe writes', async () => {
    const provider = advisor('process.stdout.write(Buffer.from([195])); setTimeout(() => process.stdout.write(Buffer.from([169])), 120);');
    let text = '';
    for await (const chunk of provider.chatStream([])) text += chunk.choices[0]?.delta.content ?? '';
    expect(text).toBe('é');
  });

  it('reaps a child that ignores SIGTERM before returning from abort', async () => {
    const provider = advisor("process.on('SIGTERM', () => {}); console.log(process.pid); setTimeout(() => process.exit(0), 7500);");
    const controller = new AbortController();
    const stream = provider.chatStream([], undefined, { signal: controller.signal });
    const ready = await stream.next();
    const pid = Number(ready.value?.choices[0]?.delta.content);
    expect(pid).toBeGreaterThan(0);
    const start = Date.now();
    controller.abort();
    await expect(stream.next()).rejects.toThrow(/aborted/);
    const elapsed = Date.now() - start;
    const ps = spawnSync('ps', ['-p', String(pid), '-o', 'pid=']);
    console.info(`abort pid=${pid} elapsed_ms=${elapsed} ps_status=${ps.status} ps_stdout=${JSON.stringify(ps.stdout.toString())}`);
    expect(ps.status).toBe(1);
    expect(elapsed).toBeLessThan(6500);
  }, 12000);
});
