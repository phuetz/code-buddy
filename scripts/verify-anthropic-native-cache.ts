/** Offline CLI proof. Usage: HOME=<isolated> node --import tsx scripts/verify-anthropic-native-cache.ts <artifacts> */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { createHash } from 'node:crypto';

const script = fileURLToPath(import.meta.url);
const root = resolve(dirname(script), '..');
const expected = 'CACHE_NATIVE_FIXTURE_20261016';
const model = 'claude-sonnet-5-5';

if (process.env.CODEBUDDY_NATIVE_CACHE_PROBE === 'transport') {
  // This process is only the isolated child launched below. No socket may leave it.
  net.Socket.prototype.connect = function () { throw new Error('Offline Anthropic probe: socket denied'); };
  let calls = 0;
  const directory = process.env.CODEBUDDY_NATIVE_CACHE_PROBE_DIR!;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (!['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/chat/completions'].includes(target)) {
      throw new Error(`Offline probe refused fetch: ${new URL(target).origin}`);
    }
    const raw = String(init?.body);
    const body = JSON.parse(raw);
    const native = target.endsWith('/messages');
    const turn = ++calls;
    writeFileSync(join(directory, `request-${turn}.json`), JSON.stringify({ synthetic: true, target, raw, body }, null, 2));
    const resultText = native
      ? body.messages.flatMap((m: { content: unknown }) => Array.isArray(m.content) ? m.content : []).filter((b: { type: string }) => b.type === 'tool_result')
      : body.messages.filter((m: { role: string }) => m.role === 'tool');
    if (turn > 1) assert.ok(JSON.stringify(resultText).includes(expected), 'The real view_file result must contain the fixture');
    const content = turn === 1
      ? [{ type: 'thinking', thinking: '', signature: 'synthetic-signature-no-server-validation' },
        { type: 'tool_use', id: 'toolu_probe', name: 'view_file', input: { path: join(process.cwd(), 'preuve.txt') } }]
      : [{ type: 'text', text: `PREUVE_OK ${expected}` }];
    const usage = { input_tokens: 20, output_tokens: 8, cache_creation_input_tokens: turn === 1 ? 1200 : 50,
      cache_read_input_tokens: turn === 1 ? 0 : 1200,
      cache_creation: { ephemeral_5m_input_tokens: turn === 1 ? 1200 : 50, ephemeral_1h_input_tokens: 0 } };
    writeFileSync(join(directory, `response-${turn}.json`), JSON.stringify({ synthetic: true, content, usage }, null, 2));
    if (native) {
      const message = { id: `msg_probe_${turn}`, model, role: 'assistant', type: 'message', content,
        stop_reason: turn === 1 ? 'tool_use' : 'end_turn', stop_sequence: null, usage };
      if (!body.stream) return new Response(JSON.stringify(message), { headers: { 'content-type': 'application/json', 'request-id': `req_probe_${turn}` } });
      const events = [{ type: 'message_start', message: { ...message, content: [], stop_reason: null } },
        ...content.flatMap((block, index) => [{ type: 'content_block_start', index, content_block: block }, { type: 'content_block_stop', index }]),
        { type: 'message_delta', delta: { stop_reason: message.stop_reason }, usage }, { type: 'message_stop' }];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream', 'request-id': `req_probe_${turn}` } });
    }
    const message = turn === 1 ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'toolu_probe', type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: join(process.cwd(), 'preuve.txt') }) } }] } : { role: 'assistant', content: `PREUVE_OK ${expected}` };
    const response = { id: `compat_${turn}`, model, object: body.stream ? 'chat.completion.chunk' : 'chat.completion', created: 1,
      choices: [{ index: 0, ...(body.stream ? { delta: message } : { message }), finish_reason: turn === 1 ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1220, completion_tokens: 8, total_tokens: 1228 } };
    return new Response(body.stream ? `data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n` : JSON.stringify(response), { headers: { 'content-type': body.stream ? 'text/event-stream' : 'application/json' } });
  };
} else {
  const artifacts = process.argv[2];
  assert.ok(artifacts, 'Pass an artifacts directory');
  assert.ok(process.env.HOME?.includes('cb-anthropic-natif'), 'Use the isolated mission HOME');
  mkdirSync(join(root, '_qa'), { recursive: true });
  const work = mkdtempSync(join(root, '_qa', 'anthropic-cli-'));
  const temporary = join(work, 'tmp');
  mkdirSync(temporary);
  mkdirSync(resolve(artifacts), { recursive: true });
  try {
    writeFileSync(join(work, 'preuve.txt'), `${expected}\n`);
    writeFileSync(join(work, 'CODEBUDDY.md'), 'Contexte synthétique de QA : lis le fichier demandé, puis cite son contenu.\n');
    const summary = [];
    for (const mode of ['compat', 'native']) {
      const directory = resolve(artifacts, mode);
      mkdirSync(directory, { recursive: true });
      const args = ['--import', join(root, 'node_modules/tsx/dist/loader.mjs'), '--import', pathToFileURL(script).href,
        join(root, 'src/index.ts'), '-p', 'Lis preuve.txt avec view_file puis donne son contenu.',
        '--output-format', 'json', '--model', model, '--base-url', 'https://api.anthropic.com/v1',
        '--allowed-tools', 'view_file', '--max-tool-rounds', '3'];
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.HOME,
        TMPDIR: temporary, LANG: 'C.UTF-8',
        ANTHROPIC_API_KEY: 'offline-placeholder', CODEBUDDY_PROVIDER: 'anthropic', CODEBUDDY_MAX_TOKENS: '1024',
        CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_ANTHROPIC_NATIVE: mode === 'native' ? 'true' : 'false',
        CODEBUDDY_NATIVE_CACHE_PROBE: 'transport', CODEBUDDY_NATIVE_CACHE_PROBE_DIR: directory,
        CACHE_TRACE: 'true', CODEBUDDY_PROVIDER_FALLBACK: 'false',
      };
      writeFileSync(join(directory, 'command.json'), JSON.stringify({ command: process.execPath, args, cwd: work,
        environment: { ...env, ANTHROPIC_API_KEY: 'offline-placeholder (synthetic)' } }, null, 2));
      const run = spawnSync(process.execPath, args, { cwd: work, env, encoding: 'utf8', timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
      writeFileSync(join(directory, 'stdout.txt'), run.stdout ?? '');
      writeFileSync(join(directory, 'stderr.txt'), run.stderr ?? '');
      assert.equal(run.status, 0, `${mode}: ${run.error?.message ?? run.stderr?.slice(-1200)}`);
      assert.ok(run.stdout.includes(`PREUVE_OK ${expected}`), `${mode}: missing real final output`);
      const requests = readdirSync(directory).filter(f => /^request-\d+\.json$/.test(f)).sort().map(f => JSON.parse(readFileSync(join(directory, f), 'utf8')));
      assert.equal(requests.length, 2, `${mode}: expected tool call and continuation`);
      let prefixSha256: string | null = null;
      let prefixBytes: number | null = null;
      if (mode === 'native') {
        assert.equal(requests[0].target, 'https://api.anthropic.com/v1/messages');
        const prefix = (raw: string): string => {
          const marker = /"cache_control"\s*:\s*\{\s*"type"\s*:\s*"ephemeral"\s*\}/.exec(raw);
          assert.ok(marker, 'Explicit cache boundary in serialized SDK body');
          return raw.slice(0, marker.index + marker[0].length);
        };
        const left = prefix(requests[0].raw);
        assert.equal(left, prefix(requests[1].raw), 'Byte-identical tools + stable system prefix');
        assert.ok(left.includes('"tools":'));
        assert.ok(left.includes('"system":'));
        assert.deepEqual(requests[1].body.messages.slice(0, requests[0].body.messages.length), requests[0].body.messages);
        prefixSha256 = createHash('sha256').update(left).digest('hex');
        prefixBytes = Buffer.byteLength(left);
      }
      summary.push({ mode, actualCli: true, actualTool: 'view_file', syntheticProvider: true, requests: requests.length,
        status: run.status, prefixSha256, prefixBytes });
    }
    writeFileSync(resolve(artifacts, 'verification.json'), JSON.stringify(summary, null, 2));
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
