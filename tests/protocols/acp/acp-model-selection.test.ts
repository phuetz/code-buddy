import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { StreamingChunk } from '../../../src/agent/types.js';
import { createAcpEngineRunner } from '../../../src/protocols/acp/acp-engine-runner.js';
import { AcpSessionStore } from '../../../src/protocols/acp/acp-session-store.js';
import { AcpStdioServer, type AcpPromptRunner } from '../../../src/protocols/acp/acp-stdio-server.js';
import { makeTmpDir, removeTestDir } from '../../helpers/tmp.js';

const MODELS = {
  defaultModelId: 'fixture-a',
  availableModels: [
    { modelId: 'fixture-a', name: 'Fixture A' },
    { modelId: 'fixture-b', name: 'Fixture B' },
  ],
};

interface Response {
  id?: number;
  result?: { sessionId?: string; models?: unknown; stopReason?: string };
  error?: { code: number; message: string };
}

class Harness {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly server: AcpStdioServer;
  private nextId = 0;

  constructor(storeDir: string, runner: AcpPromptRunner, models: typeof MODELS | null = MODELS) {
    const options = models ? { models } : {};
    this.server = new AcpStdioServer({
      input: this.input,
      output: this.output,
      promptRunner: runner,
      store: new AcpSessionStore({ storeDir }),
      ...options,
    });
    this.output.setEncoding('utf8');
    this.server.start();
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Response> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => {
        this.output.off('data', onData);
        reject(new Error(`No ACP response for ${method}`));
      }, 5_000);
      const onData = (chunk: string): void => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const response = JSON.parse(line) as Response;
          if (response.id !== id) continue;
          clearTimeout(timer);
          this.output.off('data', onData);
          resolve(response);
        }
      };
      this.output.on('data', onData);
      this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async newSession(): Promise<string> {
    const response = await this.request('session/new', { cwd: process.cwd() });
    expect(response.error).toBeUndefined();
    expect(response.result?.sessionId).toBeTypeOf('string');
    return response.result!.sessionId!;
  }

  prompt(sessionId: string, text = 'hello'): Promise<Response> {
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  }

  async close(): Promise<void> {
    this.server.stop();
    await this.server.whenIdle();
    this.input.destroy();
    this.output.destroy();
  }
}

describe('ACP session model selection through the real transport and engine runner', () => {
  const harnesses: Harness[] = [];
  const directories: string[] = [];
  const runners: Array<ReturnType<typeof createAcpEngineRunner>> = [];
  const makeHarness = (runner: AcpPromptRunner, directory?: string, models: typeof MODELS | null = MODELS): Harness => {
    const storeDir = directory ?? makeTmpDir('acp-models-');
    if (!directory) directories.push(storeDir);
    const harness = new Harness(storeDir, runner, models);
    harnesses.push(harness);
    return harness;
  };

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.close();
    for (const runner of runners.splice(0)) runner.dispose();
    for (const directory of directories.splice(0)) removeTestDir(directory);
  });

  it('switches the next provider model without losing history or changing another session', async () => {
    const turns: Array<{ sessionId: string; model: string; history: string[] }> = [];
    let agents = 0;
    const runner = createAcpEngineRunner({
      createAgent: ({ sessionId }) => {
        agents++;
        let model = 'fixture-a';
        const history: string[] = [];
        return {
          setModel(next: string) { model = next; },
          abortCurrentOperation() {},
          async *processUserMessageStream(message: string): AsyncGenerator<StreamingChunk> {
            history.push(message);
            turns.push({ sessionId, model, history: [...history] });
            yield { type: 'content', content: 'ok' };
          },
        };
      },
      defaultPermissionMode: 'default',
      withPermissionMode: async (_mode, fn) => fn(),
    });
    runners.push(runner);
    const harness = makeHarness(runner);
    const first = await harness.newSession();
    const second = await harness.newSession();
    await harness.prompt(first, 'before');
    const switched = await harness.request('session/set_model', { sessionId: first, modelId: 'fixture-b' });
    expect(switched.error).toBeUndefined();
    await harness.prompt(first, 'after');
    await harness.prompt(second, 'separate');
    expect(turns).toEqual([
      { sessionId: first, model: 'fixture-a', history: ['before'] },
      { sessionId: first, model: 'fixture-b', history: ['before', 'after'] },
      { sessionId: second, model: 'fixture-a', history: ['separate'] },
    ]);
    expect(agents).toBe(2);
  });

  it('advertises the configured models and restores the selected model after a new server starts', async () => {
    const seen: Array<string | undefined> = [];
    const runner: AcpPromptRunner = async (ctx) => {
      seen.push((ctx as typeof ctx & { modelId?: string }).modelId);
      return { stopReason: 'end_turn' };
    };
    const directory = makeTmpDir('acp-model-persist-');
    directories.push(directory);
    const first = makeHarness(runner, directory);
    const created = await first.request('session/new', { cwd: process.cwd() });
    expect(created.result?.models).toEqual({ currentModelId: 'fixture-a', availableModels: MODELS.availableModels });
    const sessionId = created.result!.sessionId!;
    expect((await first.request('session/set_model', { sessionId, modelId: 'fixture-b' })).error).toBeUndefined();
    await first.close();
    const second = makeHarness(runner, directory);
    const loaded = await second.request('session/load', { sessionId, cwd: process.cwd() });
    expect(loaded.result?.models).toEqual({ currentModelId: 'fixture-b', availableModels: MODELS.availableModels });
    await second.prompt(sessionId);
    expect(seen).toEqual(['fixture-b']);
  });

  it('rejects unknown models and missing or unknown sessions without changing the selection', async () => {
    const harness = makeHarness(async () => ({ stopReason: 'end_turn' }));
    const sessionId = await harness.newSession();
    for (const params of [
      { sessionId, modelId: 'not-configured' }, { sessionId, modelId: '' },
      { sessionId, modelId: 42 }, { sessionId },
      { sessionId: 'missing', modelId: 'fixture-b' }, { modelId: 'fixture-b' },
    ]) {
      expect((await harness.request('session/set_model', params)).error?.code).toBe(-32602);
    }
    expect((await harness.request('session/load', { sessionId })).result?.models)
      .toEqual({ currentModelId: 'fixture-a', availableModels: MODELS.availableModels });
  });

  it('refuses switching during a running turn', async () => {
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const done = new Promise<void>((resolve) => { release = resolve; });
    const harness = makeHarness(async () => {
      started();
      await done;
      return { stopReason: 'end_turn' };
    });
    const sessionId = await harness.newSession();
    const prompt = harness.prompt(sessionId);
    await running;
    try {
      expect((await harness.request('session/set_model', { sessionId, modelId: 'fixture-b' })).error?.code).toBe(-32000);
    } finally {
      release();
      await prompt;
    }
  });

  it('leaves model selection unavailable when no models are configured', async () => {
    const harness = makeHarness(async () => ({ stopReason: 'end_turn' }), undefined, null);
    const created = await harness.request('session/new', { cwd: process.cwd() });
    expect(created.result?.models).toBeUndefined();
    expect((await harness.request('session/set_model', { sessionId: created.result?.sessionId, modelId: 'fixture-b' })).error?.code).toBe(-32601);
  });

  it('uses the configured initial model when a saved selection has been removed', async () => {
    const directory = makeTmpDir('acp-model-removed-');
    directories.push(directory);
    const runner: AcpPromptRunner = async () => ({ stopReason: 'end_turn' });
    const first = makeHarness(runner, directory);
    const sessionId = await first.newSession();
    await first.request('session/set_model', { sessionId, modelId: 'fixture-b' });
    await first.close();
    const availableModels = [MODELS.availableModels[0]!];
    const second = makeHarness(runner, directory, { defaultModelId: 'fixture-a', availableModels });
    const loaded = await second.request('session/load', { sessionId });
    expect(loaded.result?.models).toEqual({ currentModelId: 'fixture-a', availableModels });
  });

  it('restores engine history before applying the persisted session model', async () => {
    const directory = makeTmpDir('acp-model-engine-restore-');
    directories.push(directory);
    const turns: string[] = [];
    const createRunner = () => {
      const runner = createAcpEngineRunner({
        createAgent: () => {
          let model = 'fixture-a';
          let history: string[] = [];
          return {
            setModel(next: string) { model = next; },
            abortCurrentOperation() {},
            importConversationState(state: never) { history = [...(state as string[])]; },
            exportConversationState() { return [...history]; },
            async *processUserMessageStream(message: string): AsyncGenerator<StreamingChunk> {
              history.push(message);
              turns.push(`${model}:${history.join(',')}`);
              yield { type: 'content', content: 'ok' };
            },
          };
        },
        defaultPermissionMode: 'default',
        withPermissionMode: async (_mode, fn) => fn(),
      });
      runners.push(runner);
      return runner;
    };
    const first = makeHarness(createRunner(), directory);
    const sessionId = await first.newSession();
    await first.prompt(sessionId, 'before');
    expect((await first.request('session/set_model', { sessionId, modelId: 'fixture-b' })).error).toBeUndefined();
    await first.close();
    const second = makeHarness(createRunner(), directory);
    await second.request('session/load', { sessionId });
    await second.prompt(sessionId, 'after');
    expect(turns).toEqual(['fixture-a:before', 'fixture-b:before,after']);
  });
});
