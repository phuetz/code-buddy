import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// Use a fresh loader: the Vitest worker may have imported the SDKs already.
it.each(['opt-out', 'default', 'opt-in'])('loads only the requested SDKs in a headless turn (%s)', mode => {
  const cwd = mkdtempSync(join(homedir(), 'project-'));
  const profile = mkdtempSync(join(homedir(), 'profile-'));
  const docs = join(cwd, '.codebuddy', 'docs');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'example.md'), '# Example\n\nExample text.');
  if (mode !== 'default') {
    writeFileSync(join(cwd, '.codebuddy', 'settings.json'), JSON.stringify({ telemetry: { enabled: true } }));
  }
  const script = `
    import fs from 'node:fs';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    const loaded = new Set();
    let pages = 0;
    registerHooks({ resolve(id, context, next) {
      if (['@sentry/node', '@opentelemetry/sdk-node', 'playwright-core'].some(pkg => id === pkg || id.startsWith(pkg + '/'))) loaded.add(id);
      return next(id, context);
    } });
    const read = fs.readFileSync;
    fs.readFileSync = function (file, ...args) {
      if (String(file).endsWith('example.md')) pages++;
      return read.call(this, file, ...args);
    };
    syncBuiltinESMExports();
    process.on('exit', () => console.error('MEASURES', JSON.stringify({ loaded: [...loaded], pages, dnt: process.env.DO_NOT_TRACK })));
    process.chdir(process.argv[1]);
    process.argv = [process.execPath, 'buddy', '--ephemeral', '-p', 'Read the project', '--output-format', 'json'];
    globalThis.fetch = async () => { throw new Error('offline'); };
    await import('./src/security/operator-env-capture.ts');
    const { CodeBuddyClient } = await import('./src/codebuddy/client.ts');
    CodeBuddyClient.prototype.chatStream = async function* () {
      yield { choices: [{ index: 0, delta: { content: 'TEST_OK' }, finish_reason: 'stop' }] };
    };
    await import('./src/cli-boot.ts');
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, cwd], {
    encoding: 'utf8',
    timeout: 50_000,
    killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH, HOME: homedir(), USERPROFILE: homedir(), CODEBUDDY_HOME: profile,
      TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(),
      CODEBUDDY_TRUST_PROJECT: 'true', DO_NOT_TRACK: mode === 'opt-out' ? '1' : undefined,
      SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH,
      APPDATA: process.env.APPDATA, LOCALAPPDATA: join(homedir(), 'AppData', 'Local'),
      OPENAI_API_KEY: 'simulation', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
    },
  });
  if (child.error) throw child.error;
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toContain('TEST_OK');
  const measures = JSON.parse(/MEASURES (.+)/.exec(child.stderr)![1]!);
  expect.soft(measures.dnt).toBe(mode === 'opt-out' ? '1' : undefined);
  if (mode === 'opt-in') {
    expect(measures.loaded).toEqual(expect.arrayContaining(['@sentry/node', '@opentelemetry/sdk-node']));
    expect(measures.loaded).not.toContain('playwright-core');
  } else expect.soft(measures.loaded).toEqual([]);
  expect(measures.pages).toBe(1);
}, 60_000);
