import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { CLI_TEST_TIMEOUT_MS, runCliWithFileOutput } from '../helpers/cli-process.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

it('persists the headless fallback title when the local title provider fails', async () => {
  const root = makeTmpDir('headless-title-');
  const home = path.join(root, 'home');
  const profile = path.join(home, '.codebuddy');
  const project = path.join(root, 'project');
  mkdirSync(profile, { recursive: true });
  mkdirSync(project);
  const prompt = 'fix the prototype.\n  Then write a short note.';
  const titleRequests: unknown[] = [];
  const relay = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.url === '/api/chat') {
      titleRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'headless-title-fixture',
      object: 'chat.completion',
      model: 'qa-mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Tour terminé.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      relay.once('error', reject);
      relay.listen(0, '127.0.0.1', resolve);
    });
    const address = relay.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    writeFileSync(path.join(profile, 'local-subtasks.json'), JSON.stringify({ baseUrl, timeoutMs: 2000 }));
    const repo = path.resolve('.');
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key))),
      HOME: home,
      USERPROFILE: home,
      CODEBUDDY_LOCAL_SUBTASKS: 'true',
      CODEBUDDY_PROVIDER: 'grok',
      CODEBUDDY_PROVIDER_FALLBACK: 'false',
      CODEBUDDY_DISABLE_MCP: 'true',
      CODEBUDDY_CKG_ENGINE: 'ts',
      CODEBUDDY_SESSIONS_DIR: path.join(profile, 'sessions'),
      CODEBUDDY_RUNS_DIR: path.join(profile, 'runs'),
      LOG_LEVEL: 'error',
    };
    delete env.CODEBUDDY_HOME;
    const run = await runCliWithFileOutput([
      '--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href,
      path.join(repo, 'src/index.ts'), '--prompt', prompt, '--api-key', 'fixture',
      '--base-url', `${baseUrl}/v1`, '--model', 'qa-mock-model', '--max-tool-rounds', '1',
      '--no-self-heal', '--disabled-tools', '*', '--output-format', 'json',
    ], { cwd: project, env, outputDir: root });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(titleRequests).toContainEqual(expect.objectContaining({
      messages: expect.arrayContaining([expect.objectContaining({ role: 'user', content: prompt })]),
    }));
    const sessions = path.join(profile, 'sessions');
    const files = readdirSync(sessions).filter(file => file.endsWith('.json'));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(sessions, files[0]!), 'utf8'))).toMatchObject({
      name: 'fix the prototype. Then write a short note.',
    });
  } finally {
    relay.closeAllConnections();
    await new Promise<void>(resolve => relay.close(() => resolve()));
    if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(root);
  }
}, CLI_TEST_TIMEOUT_MS);
