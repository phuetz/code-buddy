/**
 * ACP engine runner + permission bridge, in process: the real AcpStdioServer
 * over in-memory streams, the real ConfirmationService singleton with the ACP
 * interactive bridge, and a scripted agent standing in for CodeBuddyAgent.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StreamingChunk } from '../../../src/agent/types.js';
import { createAcpConfirmationBridge } from '../../../src/protocols/acp/acp-permission-bridge.js';
import {
  createAcpEngineRunner,
  promptToMessage,
  type AcpEngineAgent,
  type AcpEngineRunnerOptions,
} from '../../../src/protocols/acp/acp-engine-runner.js';
import { AcpSessionStore } from '../../../src/protocols/acp/acp-session-store.js';
import {
  AcpStdioServer,
  type AcpSessionModesConfig,
} from '../../../src/protocols/acp/acp-stdio-server.js';
import {
  getPermissionModeManager,
  type PermissionMode,
} from '../../../src/security/permission-modes.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';
import { removeTestDir } from '../../helpers/tmp.js';

type Msg = Record<string, any>;

const MODES: AcpSessionModesConfig = {
  defaultModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Demander' },
    { id: 'plan', name: 'Plan' },
  ],
};

class Harness {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly messages: Msg[] = [];
  readonly server: AcpStdioServer;
  onPermission: (params: any) => unknown = () => ({
    outcome: { outcome: 'selected', optionId: 'reject_once' },
  });

  constructor(runner: ReturnType<typeof createAcpEngineRunner>, storeDir: string) {
    this.output.setEncoding('utf8');
    let buffer = '';
    this.output.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Msg;
        this.messages.push(msg);
        if (msg.method === 'session/request_permission') {
          this.send({ jsonrpc: '2.0', id: msg.id, result: this.onPermission(msg.params) });
        }
      }
    });
    this.server = new AcpStdioServer({
      input: this.input,
      output: this.output,
      promptRunner: runner,
      store: new AcpSessionStore({ storeDir }),
      modes: MODES,
    });
    this.server.start();
  }

  send(message: Msg): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  async response(id: number, timeoutMs = 5_000): Promise<Msg> {
    const started = Date.now();
    for (;;) {
      const found = this.messages.find((m) => m.id === id && m.method === undefined);
      if (found) return found;
      if (Date.now() - started > timeoutMs) throw new Error(`no response for ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  updates(kind?: string): any[] {
    return this.messages
      .filter((m) => m.method === 'session/update')
      .map((m) => m.params.update)
      .filter((u) => !kind || u.sessionUpdate === kind);
  }

  async open(cwd: string): Promise<string> {
    this.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
    await this.response(1);
    this.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
    return (await this.response(2)).result.sessionId as string;
  }
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
}

function fakeAgent(
  script: (message: string) => AsyncGenerator<StreamingChunk, void, unknown>
): AcpEngineAgent & {
  aborted: number;
  imported: unknown[];
  messages: string[];
} {
  const agent = {
    aborted: 0,
    imported: [] as unknown[],
    messages: [] as string[],
    processUserMessageStream(message: string) {
      agent.messages.push(message);
      return script(message);
    },
    abortCurrentOperation() {
      agent.aborted++;
    },
    exportConversationState() {
      return { messages: agent.messages.slice() };
    },
    importConversationState(state: never) {
      agent.imported.push(state);
    },
  };
  return agent;
}

describe('ACP engine runner (real server, real ConfirmationService bridge)', () => {
  let workspace: string;
  let storeDir: string;
  let harness: Harness | undefined;
  const modesSeen: PermissionMode[] = [];

  function runnerFor(agent: AcpEngineAgent, extra: Partial<AcpEngineRunnerOptions> = {}) {
    return createAcpEngineRunner({
      createAgent: () => agent,
      defaultPermissionMode: 'default',
      withPermissionMode: (mode, fn) => {
        modesSeen.push(mode);
        return getPermissionModeManager().withModeAsync(mode, fn);
      },
      withApprovalContext: (id, fn) =>
        ConfirmationService.getInstance().withApprovalContextAsync(id, fn),
      ...extra,
    });
  }

  beforeEach(() => {
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', '');
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-runner-ws-')));
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-runner-store-'));
    modesSeen.length = 0;
    ConfirmationService.getInstance().setInteractiveBridge(createAcpConfirmationBridge());
  });

  afterEach(async () => {
    ConfirmationService.getInstance().setInteractiveBridge(null);
    vi.unstubAllEnvs();
    if (harness) {
      harness.server.stop();
      await harness.server.whenIdle();
      harness = undefined;
    }
    await removeTestDir(workspace);
    await removeTestDir(storeDir);
  });

  it('streams text, thoughts and tool calls, announcing each call once and refreshing it while args stream', async () => {
    const agent = fakeAgent(async function* () {
      yield { type: 'reasoning', reasoning: 'je regarde' };
      yield {
        type: 'tool_calls',
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 'view_file', arguments: '{"pa' } },
        ],
      };
      yield { type: 'tool_calls', toolCalls: [toolCall('c1', 'view_file', { path: 'a.txt' })] };
      yield {
        type: 'tool_result',
        toolCall: toolCall('c1', 'view_file', { path: 'a.txt' }),
        toolResult: { success: true, output: 'contenu' },
      };
      yield { type: 'tool_calls', toolCalls: [toolCall('c2', 'bash', { command: 'false' })] };
      yield {
        type: 'tool_result',
        toolCall: toolCall('c2', 'bash', { command: 'false' }),
        toolResult: { success: false, error: 'exit 1' },
      };
      yield { type: 'content', content: 'Bon' };
      yield { type: 'content', content: 'jour' };
      yield { type: 'content', content: '\n[tokens: 31,197 in / 172 out | cost: $0.0000]' };
      yield { type: 'done' };
    });
    harness = new Harness(runnerFor(agent), storeDir);
    const sessionId = await harness.open(workspace);
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'va' }] },
    });
    expect((await harness.response(3)).result).toEqual({ stopReason: 'end_turn' });

    expect(harness.updates('agent_thought_chunk').map((u) => u.content.text)).toEqual([
      'je regarde',
    ]);
    expect(harness.updates('agent_message_chunk').map((u) => u.content.text)).toEqual([
      'Bon',
      'jour',
    ]);
    const announced = harness.updates('tool_call');
    expect(announced.map((u) => [u.toolCallId, u.kind, u.status])).toEqual([
      ['c1', 'read', 'pending'],
      ['c2', 'execute', 'pending'],
    ]);
    const updates = harness.updates('tool_call_update');
    expect(updates[0]).toMatchObject({
      toolCallId: 'c1',
      title: 'view_file: a.txt',
      locations: [{ path: path.join(workspace, 'a.txt') }],
    });
    expect(updates.filter((u) => u.status).map((u) => [u.toolCallId, u.status])).toEqual([
      ['c1', 'completed'],
      ['c2', 'failed'],
    ]);
    expect(
      updates.find((u) => u.toolCallId === 'c2' && u.status === 'failed').content[0].content.text
    ).toBe('exit 1');
    expect(modesSeen).toEqual(['default']);
  });

  it('a confirmation raised inside the turn is asked to the editor, correlated to the call, and a refusal blocks it', async () => {
    let decision: unknown;
    const target = path.join('src', 'x.ts');
    const agent = fakeAgent(async function* () {
      yield {
        type: 'tool_calls',
        toolCalls: [toolCall('w1', 'create_file', { path: target, content: 'x' })],
      };
      decision = await ConfirmationService.getInstance().requestConfirmation(
        { operation: 'Write file', filename: path.join(workspace, target), diffPreview: '+x' },
        'file'
      );
      yield {
        type: 'tool_result',
        toolCall: toolCall('w1', 'create_file', { path: target, content: 'x' }),
        toolResult: { success: false, error: 'refusé' },
      };
    });
    harness = new Harness(runnerFor(agent), storeDir);
    const asked: any[] = [];
    harness.onPermission = (params) => {
      asked.push(params);
      return { outcome: { outcome: 'selected', optionId: 'reject_once' } };
    };
    const sessionId = await harness.open(workspace);
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'écris' }] },
    });
    await harness.response(3);

    expect(asked).toHaveLength(1);
    expect(asked[0].sessionId).toBe(sessionId);
    expect(asked[0].toolCall.toolCallId).toBe('w1');
    expect(asked[0].toolCall.content[0].content.text).toContain('+x');
    expect(decision).toMatchObject({ confirmed: false });
  });

  it('an allowed call is asked once even when the engine gates it twice', async () => {
    const decisions: unknown[] = [];
    const file = path.join(workspace, 'y.ts');
    const agent = fakeAgent(async function* () {
      yield {
        type: 'tool_calls',
        toolCalls: [toolCall('w2', 'create_file', { path: file, content: 'y' })],
      };
      const service = ConfirmationService.getInstance();
      decisions.push(
        await service.requestConfirmation(
          { operation: 'Execute tool: create_file', filename: file, toolName: 'create_file' },
          'file'
        )
      );
      decisions.push(
        await service.requestConfirmation({ operation: 'Write file', filename: file }, 'file')
      );
    });
    harness = new Harness(runnerFor(agent), storeDir);
    let asked = 0;
    harness.onPermission = () => {
      asked++;
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    };
    const sessionId = await harness.open(workspace);
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'écris' }] },
    });
    await harness.response(3);
    expect(asked).toBe(1);
    expect(decisions).toMatchObject([
      { confirmed: true, actionDecision: { outcome: 'allow' } },
      { confirmed: true, actionDecision: { outcome: 'allow' } },
    ]);
  });

  it('a confirmation raised outside any ACP turn is refused without asking anyone', async () => {
    const result = await createAcpConfirmationBridge()({ operation: 'Write file', filename: '/x' });
    expect(result.confirmed).toBe(false);
  });

  it('session/cancel aborts the engine, fails the pending calls and answers cancelled', async () => {
    let release!: () => void;
    const agent = fakeAgent(async function* () {
      yield { type: 'tool_calls', toolCalls: [toolCall('s1', 'bash', { command: 'sleep 60' })] };
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const original = agent.abortCurrentOperation;
    agent.abortCurrentOperation = () => {
      original.call(agent);
      release();
    };
    harness = new Harness(runnerFor(agent), storeDir);
    const sessionId = await harness.open(workspace);
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'attends' }] },
    });
    while (harness.updates('tool_call').length === 0)
      await new Promise((resolve) => setTimeout(resolve, 5));
    harness.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });

    expect((await harness.response(3)).result).toEqual({ stopReason: 'cancelled' });
    expect(agent.aborted).toBe(1);
    expect(harness.updates('tool_call_update').pop()).toMatchObject({
      toolCallId: 's1',
      status: 'failed',
    });
  });

  it('applies the session mode to the turn and saves / restores the engine state through session/load', async () => {
    const agent = fakeAgent(async function* () {
      yield { type: 'content', content: 'ok' };
    });
    harness = new Harness(runnerFor(agent), storeDir);
    const sessionId = await harness.open(workspace);
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_mode',
      params: { sessionId, modeId: 'plan' },
    });
    expect((await harness.response(3)).result).toEqual({});
    harness.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'premier' }] },
    });
    await harness.response(4);
    expect(modesSeen).toEqual(['plan']);
    harness.server.stop();
    await harness.server.whenIdle();

    // A new server/runner (a new process in real life) over the same store.
    const restored = fakeAgent(async function* () {
      yield { type: 'content', content: 'suite' };
    });
    harness = new Harness(runnerFor(restored), storeDir);
    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
    await harness.response(1);
    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/load',
      params: { sessionId, cwd: workspace, mcpServers: [] },
    });
    expect((await harness.response(2)).result.modes.currentModeId).toBe('plan');
    expect(harness.updates('user_message_chunk').map((u) => u.content.text)).toEqual(['premier']);
    expect(harness.updates('agent_message_chunk').map((u) => u.content.text)).toEqual(['ok']);
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'second' }] },
    });
    await harness.response(3);
    expect(restored.imported).toEqual([{ messages: ['premier'] }]);
  });
});

describe('promptToMessage', () => {
  it('keeps resource links as file references and inlines embedded text resources', () => {
    const file = path.resolve('/projet/src/a.ts');
    const message = promptToMessage([
      { type: 'text', text: 'Explique' },
      { type: 'resource_link', uri: pathToFileURL(file).href, name: 'a.ts' },
      { type: 'resource', resource: { uri: 'file:///projet/b.md', text: '# Titre' } },
      { type: 'resource', resource: { uri: 'file:///projet/c.png', blob: 'AAAA' } },
    ]);
    expect(message).toContain('Explique');
    expect(message).toContain(`[Fichier référencé : ${file}]`);
    expect(message).toContain('# Titre');
    expect(message).toContain('Ressource binaire jointe, non incluse');
  });
});
