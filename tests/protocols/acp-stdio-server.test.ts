import { PassThrough } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AcpStdioServer,
  ACP_PROTOCOL_VERSION,
  type AcpStdioServerOptions,
  type AcpPromptRunner,
} from '../../src/protocols/acp/acp-stdio-server.js';
import { AcpSessionStore } from '../../src/protocols/acp/acp-session-store.js';

/** Drives a real AcpStdioServer over in-memory ndjson streams. */
class AcpHarness {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly messages: Array<Record<string, any>> = [];
  readonly server: AcpStdioServer;

  constructor(
    promptRunner: AcpPromptRunner,
    options: Omit<Partial<AcpStdioServerOptions>, 'input' | 'output' | 'promptRunner'> = {},
  ) {
    this.output.setEncoding('utf8');
    this.output.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) this.messages.push(JSON.parse(trimmed));
      }
    });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebuddy-acp-test-'));
    const store = new AcpSessionStore({ storeDir: tmpDir });
    this.server = new AcpStdioServer({ input: this.input, output: this.output, promptRunner, store, ...options });
    this.server.start();
  }

  send(message: Record<string, unknown>): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  /** Let queued async dispatch flush. */
  async flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  /** Wait for a response instead of a fixed delay (store reads are async). */
  async waitForResponse(id: number, timeoutMs = 5_000): Promise<Record<string, any>> {
    const started = Date.now();
    for (;;) {
      const response = this.responseFor(id);
      if (response) return response;
      if (Date.now() - started > timeoutMs) throw new Error(`no response for id ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Same for any expected message: 15 ms of flush was not enough under load. */
  async waitForMessage(
    matches: (message: Record<string, any>) => boolean,
    label: string,
    timeoutMs = 5_000,
  ): Promise<Record<string, any>> {
    const started = Date.now();
    for (;;) {
      const message = this.messages.find(matches);
      if (message) return message;
      if (Date.now() - started > timeoutMs) throw new Error(`no ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  waitForRequest(method: string): Promise<Record<string, any>> {
    return this.waitForMessage((m) => m.method === method && m.id !== undefined, `${method} request`);
  }

  responseFor(id: number): Record<string, any> | undefined {
    return this.messages.find((m) => m.id === id);
  }

  requestFor(method: string): Record<string, any> | undefined {
    return this.messages.find((m) => m.method === method && m.id !== undefined);
  }

  notifications(method: string): Array<Record<string, any>> {
    return this.messages.filter((m) => m.method === method && m.id === undefined);
  }
}

describe('AcpStdioServer (real ndjson transport)', () => {
  let harness: AcpHarness;

  afterEach(() => {
    harness?.server.stop();
  });

  it('negotiates capabilities on initialize', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));
    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await harness.flush();

    const res = (await harness.waitForResponse(1));
    expect(res?.jsonrpc).toBe('2.0');
    expect(res?.result.protocolVersion).toBe(ACP_PROTOCOL_VERSION);
    expect(res?.result.agentInfo.name).toBe('Code Buddy');
    expect(res?.result.authMethods).toEqual([]);
    expect(res?.result.agentCapabilities.promptCapabilities).toBeTruthy();
    expect(res?.result.agentCapabilities.sessionCapabilities).toEqual({ list: {} });
  });

  it('answers an unsupported client version with its own version and still applies capabilities', async () => {
    const runner: AcpPromptRunner = async ({ canRequestClient, sendUpdate }) => {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: String(canRequestClient('fs/read_text_file')) },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);
    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: ACP_PROTOCOL_VERSION + 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    await harness.flush();

    // Schema: "the protocol version the client specified if supported by the
    // agent, or the latest protocol version supported by the agent".
    expect((await harness.waitForResponse(1))?.error).toBeUndefined();
    expect((await harness.waitForResponse(1))?.result.protocolVersion).toBe(ACP_PROTOCOL_VERSION);

    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'capabilities after negotiated init' }] },
    });
    await harness.flush();

    await harness.waitForResponse(3);
    expect(harness.notifications('session/update').at(-1)?.params.update.content.text).toBe('true');
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects a malformed initialize protocolVersion without applying capabilities', async () => {
    const runner: AcpPromptRunner = async ({ canRequestClient, sendUpdate }) => {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: String(canRequestClient('fs/read_text_file')) },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);
    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '1',
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    await harness.flush();

    expect((await harness.waitForResponse(1))?.error).toMatchObject({ code: -32602, message: 'Invalid initialize protocolVersion: 1' });

    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'capabilities after bad init' }] },
    });
    await harness.flush();

    await harness.waitForResponse(3);
    expect(harness.notifications('session/update').at(-1)?.params.update.content.text).toBe('false');
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('passes initialized client capabilities into prompt runners', async () => {
    const runner: AcpPromptRunner = async ({ canRequestClient, clientCapabilities, sendUpdate }) => {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: JSON.stringify({
            read: clientCapabilities.fs?.readTextFile === true,
            write: clientCapabilities.fs?.writeTextFile === true,
            canRead: canRequestClient('fs/read_text_file'),
            canWrite: canRequestClient('fs/write_text_file'),
            canRequestPermission: canRequestClient('session/request_permission'),
          }),
        },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: false },
          terminal: false,
        },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'capabilities' }] },
    });
    await harness.flush();

    await harness.waitForResponse(3);
    expect(harness.notifications('session/update').at(-1)?.params.update.content.text).toBe(JSON.stringify({
      read: true,
      write: false,
      canRead: true,
      canWrite: false,
      canRequestPermission: true,
    }));
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects malformed initialize client capabilities without changing active capabilities', async () => {
    const seenCanRead: string[] = [];
    const runner: AcpPromptRunner = async ({ canRequestClient }) => {
      seenCanRead.push(String(canRequestClient('fs/read_text_file')));
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: false },
          terminal: false,
        },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'before malformed capabilities' }] },
    });
    await harness.flush();
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });

    harness.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: [] },
      },
    });
    await harness.flush();

    expect((await harness.waitForResponse(4))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid initialize clientCapabilities.fs',
    });

    harness.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'after malformed capabilities' }] },
    });
    await harness.flush();

    expect(seenCanRead).toEqual(['true', 'true']);
    expect((await harness.waitForResponse(5))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('creates a session and runs a prompt, streaming an agent_message_chunk then end_turn', async () => {
    const runner: AcpPromptRunner = async ({ prompt, sendUpdate }) => {
      const text = prompt[0]?.text ?? '';
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo: ${text}` } });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/x', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;
    expect(typeof sessionId).toBe('string');

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'hello' }] },
    });
    await harness.flush();

    await harness.waitForResponse(2);
    const updates = harness.notifications('session/update');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params.sessionId).toBe(sessionId);
    expect(updates[0]?.params.update).toEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'echo: hello' },
    });

    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects malformed session/new cwd values instead of falling back to the server cwd', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: [], mcpServers: [] } });
    await harness.flush();

    expect((await harness.waitForResponse(1))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid session/new cwd',
    });
    expect((await harness.waitForResponse(1))?.result).toBeUndefined();

    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
    await harness.flush();
    expect((await harness.waitForResponse(2))?.result).toEqual({ sessions: [] });
  });

  it('loads an in-process session and replays prior session updates', async () => {
    const seenCwds: string[] = [];
    const runner: AcpPromptRunner = async ({ cwd, prompt, sendUpdate }) => {
      seenCwds.push(cwd);
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `history: ${prompt[0]?.text ?? ''}` },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/old', mcpServers: [] } });
    await harness.flush();
    expect((await harness.waitForResponse(1))?.result.agentCapabilities.loadSession).toBe(true);
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'first' }] },
    });
    await harness.flush();
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });

    harness.send({ jsonrpc: '2.0', id: 4, method: 'session/list', params: {} });
    await harness.flush();
    const updatedBeforeLoad = (await harness.waitForResponse(4))?.result.sessions[0].updatedAt;
    expect(updatedBeforeLoad).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const beforeLoadUpdateCount = harness.notifications('session/update').length;
    harness.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/load',
      params: { sessionId, cwd: '/tmp/new', mcpServers: [] },
    });
    await harness.flush();

    // The replay carries both sides: the recorded user prompt, then the agent.
    await harness.waitForResponse(5);
    const updates = harness.notifications('session/update');
    expect(updates).toHaveLength(beforeLoadUpdateCount + 2);
    expect(updates.slice(-2).map((u) => u.params)).toEqual([
      { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'first' } } },
      { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history: first' } } },
    ]);
    expect((await harness.waitForResponse(5))?.result).toEqual({ configOptions: null, modes: null });

    harness.send({ jsonrpc: '2.0', id: 6, method: 'session/list', params: {} });
    await harness.flush();
    expect((await harness.waitForResponse(6))?.result.sessions[0].updatedAt).not.toBe(updatedBeforeLoad);

    harness.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'after-load' }] },
    });
    await harness.flush();
    expect(seenCwds).toEqual(['/tmp/old', '/tmp/new']);
    expect((await harness.waitForResponse(7))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects malformed session/load cwd values instead of keeping the stale cwd silently', async () => {
    const seenCwds: string[] = [];
    const runner: AcpPromptRunner = async ({ cwd }) => {
      seenCwds.push(cwd);
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/old', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/load',
      params: { sessionId, cwd: [], mcpServers: [] },
    });
    await harness.flush();

    expect((await harness.waitForResponse(2))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid session/load cwd',
    });
    expect((await harness.waitForResponse(2))?.result).toBeUndefined();

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'after rejected load' }] },
    });
    await harness.flush();
    expect(seenCwds).toEqual(['/tmp/old']);
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects session/load while a prompt is active', async () => {
    const seenCwds: string[] = [];
    const runner: AcpPromptRunner = ({ cwd, signal }) => {
      seenCwds.push(cwd);
      return new Promise((resolve) => {
        if (signal.aborted) return resolve({ stopReason: 'cancelled' });
        signal.addEventListener('abort', () => resolve({ stopReason: 'end_turn' }));
      });
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/old', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'long prompt' }] },
    });
    await harness.flush();
    expect(harness.responseFor(2)).toBeUndefined();

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/load',
      params: { sessionId, cwd: '/tmp/new', mcpServers: [] },
    });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32000,
      message: 'Session has an active prompt; cancel or wait before loading',
    });

    harness.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    await harness.flush();
    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'cancelled' });

    harness.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'after failed load' }] },
    });
    harness.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    await harness.flush();

    expect(seenCwds).toEqual(['/tmp/old', '/tmp/old']);
    expect((await harness.waitForResponse(4))?.result).toEqual({ stopReason: 'cancelled' });
  });

  it('lists in-process sessions with cwd filtering and prompt-derived metadata', async () => {
    const runner: AcpPromptRunner = async ({ prompt, sendUpdate }) => {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `listed: ${prompt[0]?.text ?? ''}` },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
    await harness.flush();
    expect((await harness.waitForResponse(2))?.result).toEqual({ sessions: [] });

    harness.send({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: '/tmp/project-a', mcpServers: [] } });
    harness.send({ jsonrpc: '2.0', id: 4, method: 'session/new', params: { cwd: '/tmp/project-b', mcpServers: [] } });
    await harness.flush();
    const sessionA = (await harness.waitForResponse(3))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: sessionA, prompt: [{ type: 'text', text: 'Implement session list API' }] },
    });
    await harness.flush();

    harness.send({ jsonrpc: '2.0', id: 6, method: 'session/list', params: { cwd: '/tmp/project-a' } });
    await harness.flush();

    const listResult = (await harness.waitForResponse(6))?.result;
    expect(listResult.sessions).toEqual([
      expect.objectContaining({
        sessionId: sessionA,
        cwd: '/tmp/project-a',
        title: 'Implement session list API',
        _meta: {
          active: false,
          messageCount: 2,
        },
      }),
    ]);
    expect(listResult.sessions[0].updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(listResult.nextCursor).toBeUndefined();
  });

  it('lists in-process sessions newest first', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/project-old', mcpServers: [] } });
    await harness.flush();
    const olderSessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    await new Promise((resolve) => setTimeout(resolve, 5));
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project-new', mcpServers: [] } });
    await harness.flush();
    const newerSessionId = (await harness.waitForResponse(2))?.result.sessionId as string;

    harness.send({ jsonrpc: '2.0', id: 3, method: 'session/list', params: {} });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.result.sessions.map((session: { sessionId: string }) => session.sessionId)).toEqual([
      newerSessionId,
      olderSessionId,
    ]);
  });

  it('persists mcpServers across ACP server restarts', async () => {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codebuddy-acp-persist-mcp-'));
    const mcpServers = {
      filesystem: {
        command: 'node',
        args: ['server.js'],
      },
    };
    const seenMcpServers: unknown[] = [];

    try {
      harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }), {
        store: new AcpSessionStore({ storeDir }),
      });
      harness.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: '/tmp/project', mcpServers },
      });
      await harness.flush();
      const sessionId = (await harness.waitForResponse(1)).result.sessionId as string;
      harness.server.stop();
      await harness.server.whenIdle();

      harness = new AcpHarness(async ({ mcpServers: restored, sendUpdate }) => {
        seenMcpServers.push(restored);
        sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(restored) },
        });
        return { stopReason: 'end_turn' };
      }, {
        store: new AcpSessionStore({ storeDir }),
      });
      harness.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: 'use persisted mcp' }] },
      });

      expect((await harness.waitForResponse(2)).result).toEqual({ stopReason: 'end_turn' });
      expect(seenMcpServers[0]).toEqual(mcpServers);
      expect(harness.notifications('session/update').at(-1)?.params.update.content.text).toBe(JSON.stringify(mcpServers));
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('rejects unsupported session/list cursors instead of pretending pagination exists', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/list', params: { cursor: 'opaque-next-page' } });
    await harness.flush();

    expect((await harness.waitForResponse(2))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid or unsupported session/list cursor',
    });
  });

  it('rejects malformed session/list cwd filters instead of broadening visibility', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/project-a', mcpServers: [] } });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project-b', mcpServers: [] } });
    await harness.flush();

    harness.send({ jsonrpc: '2.0', id: 3, method: 'session/list', params: { cwd: [] } });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid session/list cwd',
    });
    expect((await harness.waitForResponse(3))?.result).toBeUndefined();
  });

  it('lets prompt runners call client methods and wait for JSON-RPC responses', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId, sendUpdate }) => {
      const result = await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
        line: 1,
        limit: 5,
      });
      const content = (result as { content?: string } | null)?.content ?? '';
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `client file: ${content}` },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file' }] },
    });
    await harness.flush();

    const clientRequest = await harness.waitForRequest('fs/read_text_file');
    expect(clientRequest).toMatchObject({
      jsonrpc: '2.0',
      method: 'fs/read_text_file',
      params: {
        sessionId,
        path: '/tmp/project/README.md',
        line: 1,
        limit: 5,
      },
    });
    expect(typeof clientRequest?.id).toBe('string');
    expect(harness.responseFor(3)).toBeUndefined();

    harness.send({
      jsonrpc: '2.0',
      id: clientRequest?.id,
      result: { content: 'hello from unsaved editor buffer' },
    });
    await harness.flush();

    await harness.waitForResponse(3);
    expect(harness.notifications('session/update').at(-1)?.params.update).toEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'client file: hello from unsaved editor buffer' },
    });
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects malformed client responses before fulfilling agent-to-client requests', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId, sendUpdate }) => {
      const result = await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
      });
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `unexpected: ${(result as { content?: string }).content ?? ''}` },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file with bad response envelope' }] },
    });
    await harness.flush();

    const clientRequest = await harness.waitForRequest('fs/read_text_file');
    expect(typeof clientRequest?.id).toBe('string');

    harness.send({
      id: clientRequest?.id,
      result: { content: 'accepted without jsonrpc envelope' },
    });
    await harness.flush();

    await harness.waitForResponse(3);
    expect(harness.notifications('session/update').some((message) =>
      String(message.params.update.content?.text ?? '').includes('accepted without jsonrpc envelope'),
    )).toBe(false);
    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid ACP client response',
    });
  });

  it('rejects client responses with malformed error payloads', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId }) => {
      await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file with bad error payload' }] },
    });
    await harness.flush();

    const clientRequest = await harness.waitForRequest('fs/read_text_file');
    expect(typeof clientRequest?.id).toBe('string');

    harness.send({
      jsonrpc: '2.0',
      id: clientRequest?.id,
      error: 'permission denied',
    });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid ACP client response',
    });
  });

  it('rejects client responses with malformed error object fields', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId }) => {
      await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file with malformed error object' }] },
    });
    await harness.flush();

    const clientRequest = await harness.waitForRequest('fs/read_text_file');
    expect(typeof clientRequest?.id).toBe('string');

    harness.send({
      jsonrpc: '2.0',
      id: clientRequest?.id,
      error: { code: 'E_PERMISSION', message: ['permission denied'] },
    });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid ACP client response',
    });
  });

  it('rejects client responses that include both result and error', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId, sendUpdate }) => {
      const result = await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
      });
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `unexpected: ${(result as { content?: string }).content ?? ''}` },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file with ambiguous response' }] },
    });
    await harness.flush();

    const clientRequest = await harness.waitForRequest('fs/read_text_file');
    expect(typeof clientRequest?.id).toBe('string');

    harness.send({
      jsonrpc: '2.0',
      id: clientRequest?.id,
      result: { content: 'should not be accepted' },
      error: { code: -32001, message: 'client rejected too' },
    });
    await harness.flush();

    await harness.waitForResponse(3);
    expect(harness.notifications('session/update').some((message) =>
      String(message.params.update.content?.text ?? '').includes('should not be accepted'),
    )).toBe(false);
    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid ACP client response',
    });
  });

  it('rejects pending client responses that include neither result nor error', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId }) => {
      await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    // Only the bound of the failure path (an ignored envelope times out with
    // -32000): 20 ms raced the reply itself on a loaded machine.
    harness = new AcpHarness(runner, { clientRequestTimeoutMs: 2_000 });

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file with empty response envelope' }] },
    });
    await harness.flush();

    const clientRequest = await harness.waitForRequest('fs/read_text_file');
    expect(typeof clientRequest?.id).toBe('string');

    harness.send({
      jsonrpc: '2.0',
      id: clientRequest?.id,
    });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid ACP client response',
    });
  });

  it('times out unanswered agent-to-client requests instead of hanging forever', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId }) => {
      await requestClient('fs/read_text_file', {
        sessionId,
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner, { clientRequestTimeoutMs: 20 });

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read but never receive response' }] },
    });
    await harness.flush();
    expect(await harness.waitForRequest('fs/read_text_file')).toBeTruthy();
    expect(harness.responseFor(3)).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 40));
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32000,
      message: 'ACP client request timed out after 20ms: fs/read_text_file',
    });
  });

  it('rejects optional client methods that were not advertised at initialize', async () => {
    const runner: AcpPromptRunner = async ({ requestClient }) => {
      await requestClient('fs/read_text_file', {
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read file' }] },
    });
    await harness.flush();

    expect(harness.requestFor('fs/read_text_file')).toBeUndefined();
    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32601,
      message: 'ACP client method is not advertised by initialize.clientCapabilities: fs/read_text_file',
    });
  });

  it('keeps prompt-derived metadata when a prompt fails', async () => {
    const runner: AcpPromptRunner = async ({ requestClient }) => {
      await requestClient('fs/read_text_file', {
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'Read the missing file' }] },
    });
    await harness.flush();
    expect((await harness.waitForResponse(3))?.error?.code).toBe(-32601);

    harness.send({ jsonrpc: '2.0', id: 4, method: 'session/list', params: {} });
    await harness.flush();

    expect((await harness.waitForResponse(4))?.result.sessions[0]).toMatchObject({
      sessionId,
      title: 'Read the missing file',
      _meta: {
        active: false,
        messageCount: 1,
      },
    });
  });

  it('keeps client capability checks stable for the active prompt', async () => {
    let continueRunner: (() => void) | undefined;
    const runner: AcpPromptRunner = async ({ requestClient, sendUpdate }) => {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'runner ready' },
      });
      await new Promise<void>((resolve) => {
        continueRunner = resolve;
      });
      await requestClient('fs/read_text_file', {
        path: '/tmp/project/README.md',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
    });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2)).result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'read after renegotiation' }] },
    });
    await harness.flush();
    await harness.waitForMessage(
      (m) => m.method === 'session/update' && m.params.update.content?.text === 'runner ready',
      'runner ready update',
    );
    expect(harness.notifications('session/update').at(-1)?.params.update.content.text).toBe('runner ready');

    harness.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      },
    });
    await harness.flush();
    continueRunner?.();
    await harness.flush();

    expect(harness.requestFor('fs/read_text_file')).toBeUndefined();
    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32601,
      message: 'ACP client method is not advertised by initialize.clientCapabilities: fs/read_text_file',
    });
  });

  it('rejects unknown agent-to-client methods instead of forwarding them', async () => {
    const runner: AcpPromptRunner = async ({ requestClient }) => {
      await requestClient('workspace/read_secret', {
        key: 'token',
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'try unknown client method' }] },
    });
    await harness.flush();

    expect(harness.requestFor('workspace/read_secret')).toBeUndefined();
    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32601,
      message: 'ACP client method is not advertised by initialize.clientCapabilities: workspace/read_secret',
    });
  });

  it('aborts pending client method calls when a session is cancelled', async () => {
    const runner: AcpPromptRunner = async ({ requestClient, sessionId }) => {
      await requestClient('session/request_permission', {
        sessionId,
        toolCall: { kind: 'read', title: 'Read file' },
      });
      return { stopReason: 'end_turn' };
    };
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;
    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'needs approval' }] },
    });
    await harness.flush();
    expect(await harness.waitForRequest('session/request_permission')).toBeTruthy();
    expect(harness.responseFor(2)).toBeUndefined();

    harness.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    await harness.flush();

    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'cancelled' });
  });

  it('returns a JSON-RPC error for an unknown sessionId', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));
    harness.send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: 'nope', prompt: [] } });
    await harness.flush();

    const res = (await harness.waitForResponse(7));
    expect(res?.error?.code).toBe(-32602);
    expect(res?.result).toBeUndefined();
  });

  it('rejects malformed session/prompt payloads before running the prompt', async () => {
    let called = false;
    harness = new AcpHarness(async () => {
      called = true;
      return { stopReason: 'end_turn' };
    });

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: 'not-an-array' },
    });
    await harness.flush();

    expect(called).toBe(false);
    expect((await harness.waitForResponse(2))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid or missing prompt',
    });
  });

  it('rejects malformed session/prompt content blocks without poisoning the session', async () => {
    const seenTexts: string[] = [];
    harness = new AcpHarness(async ({ prompt }) => {
      seenTexts.push(prompt[0]?.text ?? '');
      return { stopReason: 'end_turn' };
    });

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [null] },
    });
    await harness.flush();

    expect(seenTexts).toEqual([]);
    expect((await harness.waitForResponse(2))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid prompt content block at index 0',
    });

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'still usable' }] },
    });
    await harness.flush();

    expect(seenTexts).toEqual(['still usable']);
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
  });

  it('rejects unsupported session/prompt content block types before running the prompt', async () => {
    let called = false;
    harness = new AcpHarness(async () => {
      called = true;
      return { stopReason: 'end_turn' };
    });

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'image', url: 'file:///tmp/private.png' }] },
    });
    await harness.flush();

    expect(called).toBe(false);
    expect((await harness.waitForResponse(2))?.error).toMatchObject({
      code: -32602,
      message: 'Unsupported prompt content block type at index 0: image',
    });
  });

  it('cancels an in-flight turn via the session/cancel notification', async () => {
    const runner: AcpPromptRunner = ({ signal }) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve({ stopReason: 'cancelled' });
        signal.addEventListener('abort', () => resolve({ stopReason: 'end_turn' }));
      });
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'long' }] } });
    await harness.flush(); // prompt is pending on the abort signal
    expect(harness.responseFor(2)).toBeUndefined();

    harness.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); // notification, no id
    await harness.flush();

    // Server overrides the runner's reason to 'cancelled' because the signal aborted.
    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'cancelled' });
  });

  it('responds when session/cancel is sent as a JSON-RPC request', async () => {
    const runner: AcpPromptRunner = ({ signal }) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve({ stopReason: 'cancelled' });
        signal.addEventListener('abort', () => resolve({ stopReason: 'end_turn' }));
      });
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'long' }] } });
    await harness.flush();
    expect(harness.responseFor(2)).toBeUndefined();

    harness.send({ jsonrpc: '2.0', id: 3, method: 'session/cancel', params: { sessionId } });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.result).toBeNull();
    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'cancelled' });
  });

  it('rejects request-style session/cancel for unknown sessions', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/cancel', params: { sessionId: 'missing-session' } });
    await harness.flush();

    expect((await harness.waitForResponse(1))?.error).toMatchObject({
      code: -32602,
      message: 'Unknown or missing sessionId',
    });
  });

  it('rejects concurrent prompts for the same session', async () => {
    const runner: AcpPromptRunner = ({ signal }) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve({ stopReason: 'cancelled' });
        signal.addEventListener('abort', () => resolve({ stopReason: 'end_turn' }));
      });
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'first long prompt' }] },
    });
    await harness.flush();
    expect(harness.responseFor(2)).toBeUndefined();

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'second prompt' }] },
    });
    await harness.flush();

    expect((await harness.waitForResponse(3))?.error).toMatchObject({
      code: -32000,
      message: 'Session already has an active prompt',
    });

    harness.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    await harness.flush();
    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'cancelled' });
  });

  it('aborts in-flight turns when the stdio transport stops', async () => {
    const runner: AcpPromptRunner = ({ signal }) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve({ stopReason: 'cancelled' });
        signal.addEventListener('abort', () => resolve({ stopReason: 'end_turn' }));
      });
    harness = new AcpHarness(runner);

    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'long after editor closes' }] },
    });
    await harness.flush();
    expect(harness.responseFor(2)).toBeUndefined();

    harness.server.stop();
    await harness.flush();

    expect((await harness.waitForResponse(2))?.result).toEqual({ stopReason: 'cancelled' });
  });

  it('reports a parse error for malformed input', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));
    harness.input.write('not json\n');
    await harness.flush();

    const parseError = await harness.waitForMessage((m) => m.error?.code === -32700, 'parse error');
    expect(parseError).toBeTruthy();
    expect(parseError?.id).toBeNull();
  });

  it('returns invalid-request for request messages without a string method', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 8, params: {} });
    await harness.flush();

    expect((await harness.waitForResponse(8))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid Request',
    });
  });

  it('rejects request envelopes that are not JSON-RPC 2.0', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ id: 8, method: 'session/list', params: {} });
    await harness.flush();

    expect((await harness.waitForResponse(8))?.error).toMatchObject({
      code: -32600,
      message: 'Invalid Request',
    });
    expect((await harness.waitForResponse(8))?.result).toBeUndefined();
  });

  it('responds to JSON-RPC requests that use a null id', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({
      jsonrpc: '2.0',
      id: null,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
    await harness.flush();

    const response = await harness.waitForMessage((message) => message.id === null && message.result, 'null-id response');
    expect(response?.result.protocolVersion).toBe(ACP_PROTOCOL_VERSION);
  });

  it('rejects JSON-RPC requests with non-scalar ids', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: { bad: true }, method: 'session/list', params: {} });
    await harness.flush();

    const response = await harness.waitForMessage(
      (message) => message.id === null && message.error?.code === -32600,
      'invalid request error',
    );
    expect(response?.error).toMatchObject({
      code: -32600,
      message: 'Invalid Request',
    });
    expect(harness.messages.some((message) => message.result?.sessions)).toBe(false);
  });

  it('rejects non-object params on ACP requests instead of coercing them', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));

    harness.send({ jsonrpc: '2.0', id: 8, method: 'session/new', params: [] });
    await harness.flush();

    expect((await harness.waitForResponse(8))?.error).toMatchObject({
      code: -32602,
      message: 'Invalid params',
    });

    harness.send({ jsonrpc: '2.0', id: 9, method: 'session/list', params: {} });
    await harness.flush();
    expect((await harness.waitForResponse(9))?.result).toEqual({ sessions: [] });
  });

  it('returns method-not-found for unknown methods', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));
    harness.send({ jsonrpc: '2.0', id: 9, method: 'does/not-exist', params: {} });
    await harness.flush();

    expect((await harness.waitForResponse(9))?.error?.code).toBe(-32601);
  });
});

describe('AcpStdioServer — schema baseline (resource links, absolute cwd, modes, history)', () => {
  let harness: AcpHarness;

  afterEach(() => {
    harness?.server.stop();
  });

  it('accepts text, resource_link and embedded resource blocks, and refuses unadvertised image blocks', async () => {
    const seen: AcpContentBlockLike[][] = [];
    harness = new AcpHarness(async ({ prompt }) => {
      seen.push(prompt as AcpContentBlockLike[]);
      return { stopReason: 'end_turn' };
    });
    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    expect((await harness.waitForResponse(1))?.result.agentCapabilities.promptCapabilities).toEqual({ image: false, audio: false, embeddedContext: true });
    const sessionId = (await harness.waitForResponse(2))?.result.sessionId as string;

    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [
          { type: 'text', text: 'explain' },
          { type: 'resource_link', uri: 'file:///tmp/project/a.ts', name: 'a.ts' },
          { type: 'resource', resource: { uri: 'file:///tmp/project/b.md', text: '# b' } },
        ],
      },
    });
    await harness.flush();
    expect((await harness.waitForResponse(3))?.result).toEqual({ stopReason: 'end_turn' });
    expect(seen[0]?.map((block) => block.type)).toEqual(['text', 'resource_link', 'resource']);

    harness.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] },
    });
    harness.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'resource_link', name: 'no-uri' }] },
    });
    await harness.flush();
    expect((await harness.waitForResponse(4))?.error).toMatchObject({ code: -32602, message: 'Unsupported prompt content block type at index 0: image' });
    expect((await harness.waitForResponse(5))?.error).toMatchObject({ code: -32602, message: 'Invalid resource_link content block at index 0' });
  });

  it('rejects a relative session cwd (the schema requires an absolute path)', async () => {
    harness = new AcpHarness(async () => ({ stopReason: 'end_turn' }));
    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: 'relative/dir', mcpServers: [] } });
    await harness.flush();
    expect((await harness.waitForResponse(1))?.error).toMatchObject({ code: -32602, message: 'Invalid session/new cwd: must be an absolute path' });
  });

  it('advertises modes, switches with session/set_mode, rejects unknown modes and passes the mode to the runner', async () => {
    const modes: Array<string | undefined> = [];
    harness = new AcpHarness(async ({ modeId }) => {
      modes.push(modeId);
      return { stopReason: 'end_turn' };
    }, {
      modes: { defaultModeId: 'default', availableModes: [{ id: 'default', name: 'Ask' }, { id: 'plan', name: 'Plan' }] },
    });
    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const created = (await harness.waitForResponse(1))?.result;
    expect(created.modes).toEqual({
      currentModeId: 'default',
      availableModes: [{ id: 'default', name: 'Ask' }, { id: 'plan', name: 'Plan' }],
    });
    const sessionId = created.sessionId as string;

    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/set_mode', params: { sessionId, modeId: 'yolo' } });
    harness.send({ jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId, modeId: 'plan' } });
    harness.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'go' }] } });
    await harness.flush();
    expect((await harness.waitForResponse(2))?.error).toMatchObject({ code: -32602, message: 'Unknown session mode: yolo' });
    expect((await harness.waitForResponse(3))?.result).toEqual({});
    expect(modes).toEqual(['plan']);
  });

  it('coalesces streamed text chunks into one replayable history entry', async () => {
    harness = new AcpHarness(async ({ sendUpdate }) => {
      for (const text of ['Bon', 'jour', ' !']) {
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      }
      sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' });
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fin' } });
      return { stopReason: 'end_turn' };
    });
    harness.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    const sessionId = (await harness.waitForResponse(1))?.result.sessionId as string;
    harness.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'salut' }] } });
    await harness.flush();
    await harness.waitForResponse(2);
    const live = harness.notifications('session/update').length;

    harness.send({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId, cwd: '/tmp/project', mcpServers: [] } });
    await harness.flush();
    await harness.waitForResponse(3);
    const replay = harness.notifications('session/update').slice(live).map((n) => n.params.update);
    expect(replay.map((u) => [u.sessionUpdate, u.content?.text ?? u.toolCallId])).toEqual([
      ['user_message_chunk', 'salut'],
      ['agent_message_chunk', 'Bonjour !'],
      ['tool_call', 't1'],
      ['agent_message_chunk', 'fin'],
    ]);
  });
});

type AcpContentBlockLike = { type: string; [key: string]: unknown };
