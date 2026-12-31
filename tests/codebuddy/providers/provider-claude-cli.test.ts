import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeCliProvider } from '../../../src/codebuddy/providers/provider-claude-cli.js';
import { classifyFailoverKind } from '../../../src/codebuddy/provider-failover-kind.js';

const messages = [{ role: 'user' as const, content: 'CONFIDENTIAL_PROMPT' }];
const success = { type: 'result', subtype: 'success', is_error: false, result: 'Bonjour',
  usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } };
const delta = (text: string) => ({ type: 'stream_event', event: {
  type: 'content_block_delta', delta: { type: 'text_delta', text },
} });

function fixture(options: { chunks?: (string | Buffer)[]; code?: number | null; error?: string; hang?: boolean } = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null as string | null,
    kill: vi.fn((signal: string) => {
      setImmediate(() => { child.signalCode = signal; child.stdout.end(); child.emit('close', null); });
      return true;
    }),
  });
  let stdin = '';
  child.stdin.on('data', (data) => { stdin += data.toString(); });
  const spawn = vi.fn(() => {
    setImmediate(() => {
      if (options.error) { child.emit('error', Object.assign(new Error(options.error), { code: options.error })); return; }
      for (const part of options.chunks ?? [JSON.stringify(success)]) child.stdout.write(part);
      child.stdout.end();
      if (!options.hang) setImmediate(() => { child.exitCode = options.code ?? 0; child.emit('close', child.exitCode); });
    });
    return child;
  });
  const provider = new ClaudeCliProvider({ spawn: spawn as unknown as typeof import('node:child_process').spawn, requestTimeoutMs: 3000 });
  return { provider, child, spawn, stdin: () => stdin };
}
async function stream(provider: ClaudeCliProvider) {
  const chunks = [];
  for await (const chunk of provider.chatStream(messages)) chunks.push(chunk);
  return chunks;
}
const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e) + '\n');

describe('ClaudeCliProvider', () => {
  it('uses stdin and closes it, disables all execution surfaces, does not pin a model', async () => {
    const f = fixture();
    const response = await f.provider.chat(messages, [{ type: 'function', function: { name: 'edit', description: 'edit', parameters: {} } }]);
    expect(response.choices[0]?.message.content).toBe('Bonjour');
    expect(response.choices[0]?.message.tool_calls).toBeUndefined();
    expect(response.usage).toEqual({ prompt_tokens: 15, completion_tokens: 2, total_tokens: 17, cached_tokens: 5 });
    const call = f.spawn.mock.calls[0] as unknown as [string, string[], { shell: boolean; env: NodeJS.ProcessEnv }];
    expect(call[0]).toBe('claude');
    expect(call[1]).toEqual(expect.arrayContaining(['-p', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']));
    expect(call[1]).not.toContain('--model');
    expect(call[1].join(' ')).not.toContain('CONFIDENTIAL_PROMPT');
    expect(call[1]).not.toContain('--dangerously-skip-permissions');
    expect(call[2].shell).toBe(false);
    expect(f.stdin()).toContain('CONFIDENTIAL_PROMPT');
    expect(f.child.stdin.writableEnded).toBe(true);
  });

  it('removes parent API credentials and provider switches, leaves OAuth to the CLI', async () => {
    const f = fixture();
    const provider = new ClaudeCliProvider({ spawn: f.spawn as unknown as typeof import('node:child_process').spawn,
      extraEnv: { ANTHROPIC_API_KEY: 'API_SECRET', ANTHROPIC_AUTH_TOKEN: 'SECRET', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: 'OAUTH_SECRET' } });
    await provider.chat(messages);
    const call = f.spawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(call[1].join(' ')).not.toContain('SECRET');
    expect(call[2].env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(call[2].env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(call[2].env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(call[2].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('OAUTH_SECRET');
  });

  it('does not leak unrelated parent or extraEnv secrets to the CLI', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'parent-openai-marker');
    vi.stubEnv('JWT_SECRET', 'parent-jwt-marker');
    vi.stubEnv('CUSTOM_SERVICE_CREDENTIAL', 'parent-custom-marker');
    try {
      const f = fixture();
      const provider = new ClaudeCliProvider({
        spawn: f.spawn as unknown as typeof import('node:child_process').spawn,
        extraEnv: {
          HOME: '/isolated/home', PATH: '/launch/path', USERPROFILE: 'C:\\isolated',
          SystemRoot: 'C:\\Windows', TEMP: '/isolated/tmp', LANG: 'fr_FR.UTF-8',
          CLAUDE_CONFIG_DIR: '/isolated/claude', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-marker',
          OPENAI_API_KEY: 'extra-openai-marker', JWT_SECRET: 'extra-jwt-marker',
          AWS_SECRET_ACCESS_KEY: 'aws-marker', GITHUB_TOKEN: 'github-marker',
          DATABASE_URL: 'db-marker', CUSTOM_SERVICE_CREDENTIAL: 'extra-custom-marker',
        },
      });
      await provider.chat(messages);
      const call = f.spawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
      const leaked = ['OPENAI_API_KEY', 'JWT_SECRET', 'CUSTOM_SERVICE_CREDENTIAL',
        'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'DATABASE_URL'].filter((key) => key in call[2].env);
      expect(leaked).toEqual([]);
      expect(call[2].env).toMatchObject({ HOME: '/isolated/home', PATH: '/launch/path',
        SystemRoot: 'C:\\Windows', TEMP: '/isolated/tmp', LANG: 'fr_FR.UTF-8',
        CLAUDE_CONFIG_DIR: '/isolated/claude', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-marker' });
      expect(call[1].join(' ')).not.toContain('marker');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('honors binary path, model updates and per-call override without hardcoded model names', async () => {
    const f = fixture();
    const provider = new ClaudeCliProvider({ binaryPath: '/path with spaces/claude', model: 'claude-cli/custom-model', spawn: f.spawn as unknown as typeof import('node:child_process').spawn });
    provider.setModel('claude-cli/another-model');
    await provider.chat(messages, [], { model: 'claude-cli/per-call-model' });
    const call = f.spawn.mock.calls[0] as unknown as [string, string[]];
    expect(call[0]).toBe('/path with spaces/claude');
    expect(call[1].slice(-2)).toEqual(['--model', 'per-call-model']);
  });

  it('streams UTF-8 partial deltas once, ignores assistant snapshots and reasoning', async () => {
    const bytes = Buffer.from(lines({ type: 'system', subtype: 'init' }, delta('Bon'), delta('été'),
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'private' } } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Bonété' }] } }, success).join(''));
    const split = bytes.indexOf(Buffer.from('é')) + 1;
    const f = fixture({ chunks: [bytes.subarray(0, split), bytes.subarray(split)] });
    const chunks = await stream(f.provider);
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe('Bonété');
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks.at(-1)?.usage?.total_tokens).toBe(17);
    const args = (f.spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args).toContain('--include-partial-messages');
    expect(args).toContain('--verbose');
  });

  it('supports a CLI stream without partial messages, including an unterminated final line', async () => {
    const f = fixture({ chunks: [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Bonjour' }] } }) + '\n', JSON.stringify(success)] });
    const chunks = await stream(f.provider);
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe('Bonjour');
  });

  for (const streaming of [false, true]) {
    const run = (provider: ClaudeCliProvider) => streaming ? stream(provider) : provider.chat(messages);
    it(`classifies missing binary as unreachable (${streaming})`, async () => {
      const f = fixture({ error: 'ENOENT' });
      const error = await run(f.provider).catch((e: unknown) => e);
      expect(String(error)).toContain('binary not found');
      expect(classifyFailoverKind(error)).toMatchObject({ kind: 'unreachable', shouldFailover: true });
    });
    it(`rejects malformed JSON (${streaming})`, async () => {
      const f = fixture({ chunks: ['not json\n'] });
      await expect(run(f.provider)).rejects.toThrow('malformed JSON');
    });
    it(`rejects a zero-exit incomplete result (${streaming})`, async () => {
      const f = fixture({ chunks: streaming ? lines({ type: 'system' }) : ['{}'] });
      await expect(run(f.provider)).rejects.toThrow('missing terminal result');
    });
    for (const code of [0, 1]) {
      it(`maps subscription exhaustion to fallback (${streaming}, exit ${code})`, async () => {
        const result = { ...success, is_error: true, result: "You've hit your limit · resets 9pm" };
        const f = fixture({ chunks: streaming ? lines(result) : [JSON.stringify(result)], code });
        const error = await run(f.provider).catch((e: unknown) => e);
        expect(classifyFailoverKind(error)).toMatchObject({ kind: 'quota_exhausted', shouldFailover: true });
      });
      it(`does not fail over on missing login (${streaming}, exit ${code})`, async () => {
        const result = { ...success, is_error: true, result: 'Not logged in · Please run /login' };
        const f = fixture({ chunks: streaming ? lines(result) : [JSON.stringify(result)], code });
        const error = await run(f.provider).catch((e: unknown) => e);
        expect(classifyFailoverKind(error)).toMatchObject({ kind: 'auth', shouldFailover: false });
      });
    }
    it(`times out even when stdout has ended, escalates SIGTERM (${streaming})`, async () => {
      // A real process: only a child that has a pid can ignore SIGTERM and need SIGKILL.
      const output = (streaming ? lines(success) : [JSON.stringify(success)]).join('');
      const child = nodeSpawn(process.execPath, ['-e', `process.on('SIGTERM', () => {});
        require('fs').writeSync(1, ${JSON.stringify(output)}); require('fs').closeSync(1);
        process.stderr.write('ready'); setInterval(() => {}, 1000);`], { stdio: ['pipe', 'pipe', 'pipe'] });
      const kill = vi.spyOn(child, 'kill');
      try {
        await once(child.stderr, 'data');
        const provider = new ClaudeCliProvider({ spawn: (() => child) as unknown as typeof nodeSpawn, requestTimeoutMs: 20 });
        const error = await run(provider).catch((e: unknown) => e);
        expect(String(error)).toContain('timeout after 20ms');
        expect(classifyFailoverKind(error).kind).toBe('unreachable');
        if (process.platform !== 'win32') {
          expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
          expect(child.signalCode).toBe('SIGKILL');
        }
      } finally { child.kill('SIGKILL'); }
    });
  }

  it('cancels through EOF-to-close and keeps abort out of failover', async () => {
    const f = fixture({ hang: true });
    const controller = new AbortController();
    const run = f.provider.chat(messages, [], { signal: controller.signal });
    setImmediate(() => controller.abort());
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM');
  });
  it('pre-aborted requests never spawn', async () => {
    const f = fixture();
    await expect(f.provider.chat(messages, [], { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.spawn).not.toHaveBeenCalled();
  });
  it('kills an unfinished stream when the consumer stops', async () => {
    const f = fixture({ chunks: lines(delta('prefix')), hang: true });
    for await (const _chunk of f.provider.chatStream(messages)) break;
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM');
  });
  it('fails visibly after partial output and never emits a successful stop', async () => {
    const f = fixture({ chunks: lines(delta('prefix'), { ...success, is_error: true, result: 'usage limit reached' }), hang: true });
    const chunks = [];
    await expect((async () => {
      for await (const c of f.provider.chatStream(messages)) chunks.push(c);
    })()).rejects.toThrow('usage limit');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.choices[0]?.finish_reason).toBeNull();
  });
  it('rejects native tool calls rather than implying they ran in Code Buddy', async () => {
    const f = fixture({ chunks: lines({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }, success) });
    await expect(stream(f.provider)).rejects.toThrow('unexpected native tool');
  });
  it('rejects a native tool block before it can stream arguments', async () => {
    const f = fixture({ chunks: lines({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Bash' } } }, success) });
    await expect(stream(f.provider)).rejects.toThrow('unexpected native tool');
  });
  it('bounds stdout without needing a newline', async () => {
    const f = fixture({ chunks: ['x'.repeat(10 * 1024 * 1024 + 1)], hang: true });
    await expect(stream(f.provider)).rejects.toThrow('stdout exceeded');
    expect(f.child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

it('waits for exit after abort even if the pipes close first', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { child, provider } = fixture({ hang: true });
  Object.defineProperty(child, 'pid', { value: 12345 });
  child.kill.mockImplementation(() => true);
  const controller = new AbortController();
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const pending = provider.chat(messages, [], { signal: controller.signal });
    let returned = false;
    const outcome = pending.catch(error => { returned = true; return error; });
    controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    expect.soft(returned).toBe(false);
    child.emit('exit', null, 'SIGTERM');
    expect(await outcome).toMatchObject({ name: 'AbortError' });
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});
