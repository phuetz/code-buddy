/**
 * Banc Hermes 20/10, v18-01-buddy-1 : « I will proceed to fix the median
 * function in stats.py… » puis fin du tour sans aucun appel d'outil. En -p,
 * une demande de code dont la réponse annonce une modification non faite
 * reçoit une seule relance ; une réponse qui ne promet rien n'en reçoit pas.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';
import { CLI_DEADLINE_MS, CLI_TEST_TIMEOUT_MS, inOwnProcessGroup, killCliGroup } from '../helpers/cli-process.js';

const repo = path.resolve('.');

async function run(firstReply: string): Promise<{ requests: string[]; workspace: string; root: string; stdout: string }> {
  const root = makeTmpDir('announced-intent-', repoScratchRoot(repo));
  const home = path.join(root, 'home'); const workspace = path.join(root, 'project');
  fs.mkdirSync(home); fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'stats.py'), 'def median(values):\n    return values[0]\n');
  const requests: string[] = []; let main = 0;
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    if (!req.url?.includes('/chat/completions')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
    const text = Buffer.concat(parts).toString();
    const body = JSON.parse(text) as { tools?: unknown[] };
    let delta: Record<string, unknown> = { role: 'assistant', content: 'Done.' };
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      requests.push(text); main++;
      if (main === 1) delta = { role: 'assistant', content: firstReply };
      if (main === 2) delta = { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'str_replace_editor', arguments: JSON.stringify({ command: 'str_replace', path: 'stats.py', old_str: 'return values[0]', new_str: 'return sorted(values)[len(values) // 2]' }) } }] };
      if (main === 3) delta = { role: 'assistant', content: 'stats.py fixed.' };
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'i', model: 'qwen/qwen3-coder', choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('port');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_PROVIDER: 'grok', CODEBUDDY_DISABLE_MCP: 'true',
    CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'error',
    CODEBUDDY_SESSIONS_DIR: path.join(home, '.codebuddy/sessions'), CODEBUDDY_RUNS_DIR: path.join(home, '.codebuddy/runs') };
  delete env.FORCE_COLOR;
  const child = spawn(process.execPath, [path.join(repo, 'node_modules/tsx/dist/cli.mjs'), path.join(repo, 'src/index.ts'),
    '-p', 'Corrige le bug de median dans stats.py.', '--api-key', 'fixture', '--base-url', `http://127.0.0.1:${address.port}/v1`,
    '--model', 'qwen/qwen3-coder', '--permission-mode', 'acceptEdits', '--max-tool-rounds', '6',
    '--no-self-heal', '--no-cache', '--output-format', 'json'], inOwnProcessGroup({ cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] }));
  const deadline = setTimeout(() => killCliGroup(child), CLI_DEADLINE_MS);
  let stdout = ''; child.stdout?.on('data', d => { stdout += String(d); }); child.stderr?.on('data', d => { stdout += String(d); });
  await once(child, 'exit'); clearTimeout(deadline); killCliGroup(child);
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  return { requests, workspace, root, stdout };
}

describe('announced but unperformed code change in -p', () => {
  it('asks once to perform the announced change', async () => {
    const r = await run('I will proceed to fix the `median` function in `stats.py` based on the provided test cases.');
    try {
      expect(r.requests.length, r.stdout).toBe(3);
      expect(r.requests[1]).toContain('no file was changed');
      expect(fs.readFileSync(path.join(r.workspace, 'stats.py'), 'utf8')).toContain('sorted(values)');
    } finally { removeTestDir(r.root); }
  }, CLI_TEST_TIMEOUT_MS);

  it('does not nudge an answer that promises nothing', async () => {
    const r = await run('stats.py already returns the median; nothing to change.');
    try {
      expect(r.requests.length, r.stdout).toBe(1);
    } finally { removeTestDir(r.root); }
  }, CLI_TEST_TIMEOUT_MS);
});
