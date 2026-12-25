/**
 * `buddy acp` end to end: the real CLI (`src/index.ts acp`, full CodeBuddyAgent
 * engine) spawned as an editor would, spoken to over stdio JSON-RPC by a small
 * ACP client. The LLM is a scripted OpenAI-compatible server on 127.0.0.1, so
 * every turn is deterministic and nothing leaves the machine.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  isToolFollowUp,
  lastUserText,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../../helpers/fake-openai-server.js';
import { removeTestDir } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const STREAMED_ANSWER = 'Réponse diffusée en plusieurs morceaux pour le test.';
const TURN_TIMEOUT_MS = 60_000;

type JsonRpcMessage = {
  jsonrpc: string;
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
};

/** A minimal ACP client: spawns the agent and speaks newline-delimited JSON-RPC. */
class AcpTestClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly messages: JsonRpcMessage[] = [];
  readonly nonJsonLines: string[] = [];
  stderr = '';
  private buffer = '';
  private nextId = 1;
  private readonly waiters = new Map<number, (msg: JsonRpcMessage) => void>();
  private readonly listeners = new Set<(msg: JsonRpcMessage) => void>();
  onPermission: (params: any) => unknown = () => ({
    outcome: { outcome: 'selected', optionId: 'reject_once' },
  });
  /** Other agent→client requests (fs/*), answered with the returned result. */
  readonly clientMethods = new Map<string, (params: any) => unknown>();

  constructor(env: NodeJS.ProcessEnv, args: string[] = []) {
    this.child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'acp', ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.stdout.on('data', (chunk: string) => this.ingest(chunk));
  }

  private ingest(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        this.nonJsonLines.push(line);
        continue;
      }
      this.messages.push(msg);
      for (const listener of this.listeners) listener(msg);
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        this.send({ jsonrpc: '2.0', id: msg.id, result: this.onPermission(msg.params) });
      } else if (msg.method && msg.id !== undefined) {
        const handler = this.clientMethods.get(msg.method);
        this.send(
          handler
            ? { jsonrpc: '2.0', id: msg.id, result: handler(msg.params) }
            : {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32601, message: `Method not found: ${msg.method}` },
              }
        );
      } else if (msg.method === undefined && typeof msg.id === 'number') {
        this.waiters.get(msg.id)?.(msg);
        this.waiters.delete(msg.id);
      }
    }
  }

  send(message: JsonRpcMessage): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = TURN_TIMEOUT_MS
  ): Promise<JsonRpcMessage> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`timeout waiting for ${method}\nstderr:\n${this.stderr.slice(-2000)}`));
      }, timeoutMs);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  waitFor(
    predicate: (msg: JsonRpcMessage) => boolean,
    timeoutMs = TURN_TIMEOUT_MS
  ): Promise<JsonRpcMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error(`timeout waiting for message\nstderr:\n${this.stderr.slice(-2000)}`));
      }, timeoutMs);
      const listener = (msg: JsonRpcMessage) => {
        if (!predicate(msg)) return;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(msg);
      };
      this.listeners.add(listener);
    });
  }

  updates(sessionId: string, kind?: string): any[] {
    return this.messages
      .filter((m) => m.method === 'session/update' && m.params?.sessionId === sessionId)
      .map((m) => m.params.update)
      .filter((u) => !kind || u.sessionUpdate === kind);
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(timer);
  }
}

/** Hermetic child environment: no ambient provider key, isolated HOME. */
function agentEnv(baseURL: string): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'Path',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
    'SystemRoot',
    'SYSTEMROOT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'ComSpec',
    'PATHEXT',
    'LANG',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return {
    ...env,
    GROK_API_KEY: 'fake-key-for-tests',
    GROK_BASE_URL: baseURL,
    NO_COLOR: '1',
    // Must be ignored by `buddy acp`: permissions belong to the editor.
    CODEBUDDY_AUTO_CONFIRM: 'true',
  };
}

describe('buddy acp — real binary over stdio', () => {
  let fake: FakeOpenAIServer;
  let workspace: string;
  const clients: AcpTestClient[] = [];

  beforeAll(async () => {
    fake = await startFakeOpenAIServer((request) => {
      const text = lastUserText(request);
      if (text.includes('WRITE-FILE')) {
        if (isToolFollowUp(request)) return { text: 'Fichier traité.' };
        return {
          toolCalls: [
            {
              id: 'call_create_1',
              name: 'create_file',
              arguments: { path: 'created.txt', content: 'bonjour\n' },
            },
          ],
        };
      }
      if (text.includes('READ-BUFFER')) {
        if (isToolFollowUp(request)) {
          const observed = JSON.stringify(
            request.messages[request.messages.length - 1]?.content ?? ''
          );
          return { text: observed.includes('contenu du tampon') ? 'VU-TAMPON' : 'VU-DISQUE' };
        }
        return {
          toolCalls: [{ id: 'call_view_1', name: 'view_file', arguments: { path: 'buffer.txt' } }],
        };
      }
      if (text.includes('SLOW-TURN')) return { text: 'trop tard', delayMs: 30_000 };
      if (text.includes('Quel est mon code')) {
        const seen = JSON.stringify(request.messages).includes('4242');
        return { text: seen ? 'Ton code est 4242.' : 'Je ne connais pas ton code.' };
      }
      return { text: STREAMED_ANSWER };
    });
  });

  afterAll(async () => {
    await fake?.close();
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    if (workspace) await removeTestDir(workspace);
  });

  async function startSession(
    client: AcpTestClient,
    clientCapabilities: Record<string, unknown> = {}
  ) {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-ws-')));
    const init = await client.request('initialize', { protocolVersion: 1, clientCapabilities });
    expect(init.error).toBeUndefined();
    const created = await client.request('session/new', { cwd: workspace, mcpServers: [] });
    expect(created.error).toBeUndefined();
    return created.result.sessionId as string;
  }

  function newClient(args: string[] = []): AcpTestClient {
    const client = new AcpTestClient(agentEnv(fake.baseURL), args);
    clients.push(client);
    return client;
  }

  it('negotiates the version, accepts a resource_link, streams the answer and keeps stdout pure JSON-RPC', async () => {
    const client = newClient();
    const init = await client.request('initialize', {
      protocolVersion: 99,
      clientCapabilities: {},
    });
    expect(init.result.protocolVersion).toBe(1);
    expect(init.result.agentCapabilities.promptCapabilities.embeddedContext).toBe(true);

    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-ws-')));
    fs.writeFileSync(path.join(workspace, 'notes.txt'), 'contenu\n');
    const created = await client.request('session/new', { cwd: workspace, mcpServers: [] });
    const sessionId = created.result.sessionId as string;
    expect(created.result.modes.currentModeId).toBe('default');

    const before = fake.requests.length;
    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: 'Résume ce fichier' },
        {
          type: 'resource_link',
          uri: pathToFileURL(path.join(workspace, 'notes.txt')).href,
          name: 'notes.txt',
        },
      ],
    });
    expect(prompt.error).toBeUndefined();
    expect(prompt.result.stopReason).toBe('end_turn');

    const chunks = client
      .updates(sessionId, 'agent_message_chunk')
      .map((u) => u.content.text as string);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toContain(STREAMED_ANSWER);
    const sentToModel = JSON.stringify(fake.requests.slice(before));
    expect(sentToModel).toContain(
      `Fichier référencé : ${path.join(workspace, 'notes.txt')}`.replace(/\\/g, '\\\\')
    );
    expect(client.nonJsonLines).toEqual([]);
  }, 120_000);

  it('--runner lite still answers a text prompt through the bounded mini loop', async () => {
    const client = newClient(['--runner', 'lite']);
    const sessionId = await startSession(client);
    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Bonjour' }],
    });
    expect(prompt.result.stopReason).toBe('end_turn');
    const answer = client
      .updates(sessionId, 'agent_message_chunk')
      .map((u) => u.content.text)
      .join('');
    expect(answer).toContain(STREAMED_ANSWER);
    expect(client.stderr).toContain('runner=lite');
    expect(client.nonJsonLines).toEqual([]);
  }, 120_000);

  it('a permission refused by the editor means the tool does not run', async () => {
    const client = newClient();
    const sessionId = await startSession(client);
    const permissionRequests: any[] = [];
    client.onPermission = (params) => {
      permissionRequests.push(params);
      return { outcome: { outcome: 'selected', optionId: 'reject_once' } };
    };

    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'WRITE-FILE created.txt' }],
    });
    expect(prompt.result.stopReason).toBe('end_turn');

    expect(permissionRequests.length).toBeGreaterThanOrEqual(1);
    expect(permissionRequests[0].toolCall.toolCallId).toBe('call_create_1');
    expect(permissionRequests[0].options.map((o: any) => o.kind)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once',
    ]);
    const final = client
      .updates(sessionId, 'tool_call_update')
      .filter((u) => u.toolCallId === 'call_create_1')
      .pop();
    expect(final.status).toBe('failed');
    expect(fs.existsSync(path.join(workspace, 'created.txt'))).toBe(false);
    expect(client.stderr).toContain('CODEBUDDY_AUTO_CONFIRM ignored');
    expect(client.nonJsonLines).toEqual([]);
  }, 120_000);

  it('a permission granted by the editor lets the write happen, asked once per tool call', async () => {
    const client = newClient();
    const sessionId = await startSession(client);
    let asked = 0;
    client.onPermission = () => {
      asked++;
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    };

    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'WRITE-FILE created.txt' }],
    });
    expect(prompt.result.stopReason).toBe('end_turn');
    expect(asked).toBe(1);
    expect(fs.readFileSync(path.join(workspace, 'created.txt'), 'utf8')).toBe('bonjour\n');
    const final = client
      .updates(sessionId, 'tool_call_update')
      .filter((u) => u.toolCallId === 'call_create_1')
      .pop();
    expect(final.status).toBe('completed');
  }, 120_000);

  it('with fs.* advertised, reads come from the editor buffer and writes go to the editor, not the disk', async () => {
    const client = newClient();
    const sessionId = await startSession(client, {
      fs: { readTextFile: true, writeTextFile: true },
    });
    fs.writeFileSync(path.join(workspace, 'buffer.txt'), 'contenu du disque\n');
    const reads: string[] = [];
    const writes: Array<{ path: string; content: string }> = [];
    client.clientMethods.set('fs/read_text_file', (params) => {
      reads.push(params.path);
      return {
        content: params.path === path.join(workspace, 'buffer.txt') ? 'contenu du tampon\n' : '',
      };
    });
    client.clientMethods.set('fs/write_text_file', (params) => {
      writes.push({ path: params.path, content: params.content });
      return null;
    });
    client.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } });

    const read = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'READ-BUFFER' }],
    });
    expect(read.result.stopReason).toBe('end_turn');
    expect(reads).toContain(path.join(workspace, 'buffer.txt'));
    expect(
      client
        .updates(sessionId, 'agent_message_chunk')
        .map((u) => u.content.text)
        .join('')
    ).toContain('VU-TAMPON');

    const write = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'WRITE-FILE created.txt' }],
    });
    expect(write.result.stopReason).toBe('end_turn');
    expect(writes).toEqual([{ path: path.join(workspace, 'created.txt'), content: 'bonjour\n' }]);
    expect(fs.existsSync(path.join(workspace, 'created.txt'))).toBe(false);
  }, 120_000);

  it('plan mode (session/set_mode) blocks the write without asking the editor', async () => {
    const client = newClient();
    const sessionId = await startSession(client);
    let asked = 0;
    client.onPermission = () => {
      asked++;
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    };

    const switched = await client.request('session/set_mode', { sessionId, modeId: 'plan' });
    expect(switched.error).toBeUndefined();
    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'WRITE-FILE created.txt' }],
    });
    expect(prompt.result.stopReason).toBe('end_turn');
    expect(asked).toBe(0);
    expect(fs.existsSync(path.join(workspace, 'created.txt'))).toBe(false);
  }, 120_000);

  it('session/cancel stops a turn in flight with stopReason cancelled', async () => {
    const client = newClient();
    const sessionId = await startSession(client);
    const before = fake.requests.length;

    const pending = client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'SLOW-TURN' }],
    });
    const started = Date.now();
    while (fake.requests.length === before) {
      if (Date.now() - started > TURN_TIMEOUT_MS)
        throw new Error(`the model was never called\n${client.stderr.slice(-2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    client.notify('session/cancel', { sessionId });
    const result = await pending;
    expect(result.result.stopReason).toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(25_000);
  }, 120_000);

  it('session/load in a new process replays the conversation and restores the engine context', async () => {
    const first = newClient();
    const sessionId = await startSession(first);
    const told = await first.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Mon code secret est 4242.' }],
    });
    expect(told.result.stopReason).toBe('end_turn');
    await first.close();

    const second = newClient();
    await second.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const loaded = await second.request('session/load', {
      sessionId,
      cwd: workspace,
      mcpServers: [],
    });
    expect(loaded.error).toBeUndefined();
    const replayedUser = second
      .updates(sessionId, 'user_message_chunk')
      .map((u) => u.content.text)
      .join('');
    const replayedAgent = second
      .updates(sessionId, 'agent_message_chunk')
      .map((u) => u.content.text)
      .join('');
    expect(replayedUser).toContain('Mon code secret est 4242.');
    expect(replayedAgent).toContain(STREAMED_ANSWER);

    const asked = await second.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Quel est mon code ?' }],
    });
    expect(asked.result.stopReason).toBe('end_turn');
    const answer = second
      .updates(sessionId, 'agent_message_chunk')
      .map((u) => u.content.text)
      .join('');
    expect(answer).toContain('Ton code est 4242.');
  }, 180_000);
});
