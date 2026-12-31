import { guardedModelFetch } from '../providers/model-egress.js';
/**
 * `buddy try` — an isolated, zero-configuration coding-agent demonstration.
 *
 * The demo intentionally accepts only the two free paths advertised during
 * onboarding: an existing ChatGPT OAuth login, then a reachable local Ollama.
 * API keys are available through the explicit --use-api-key route.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, delimiter, join } from 'node:path';
import { Command } from 'commander';
import type { ChatEntry } from '../agent/types.js';
import { normalizeOllamaBaseUrl } from './ollama.js';
import { getOllamaBaseUrl } from '../utils/ollama-url.js';
import { getModelToolConfig } from '../config/model-tools.js';
import { fallbackData } from '../config/model-fallbacks.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';
import { hasCodexCredentials } from '../providers/codex-oauth.js';
import { readSavedKey } from '../config/saved-key.js';
import { resolveModelAccess } from '../providers/model-access.js';
import { resolveProviderFromCatalog } from '../providers/provider-catalog.js';
import { localModelPurpose } from '../wizard/environment-detection.js';

const OLLAMA_PROBE_TIMEOUT_MS = 2_000;
const DEMO_MAX_TOOL_ROUNDS = 12;

type EnvLike = Record<string, string | undefined>;

export interface TryProvider {
  kind: 'chatgpt' | 'ollama' | 'api';
  label: string;
  apiKey: string;
  baseURL: string;
  model: string;
}

export interface TryDemoAgent {
  systemPromptReady?: Promise<unknown>;
  processUserMessage(
    prompt: string,
    options?: { surface?: string },
  ): Promise<ChatEntry[]>;
  dispose?(options?: { skipSessionLearning?: boolean }): void;
}

export interface TryVerification {
  success: boolean;
  output: string;
}

interface ResolveTryProviderOptions {
  useApiKey?: boolean;
  env?: EnvLike;
  hasChatGptCredentials?: () => boolean;
  fetchImpl?: typeof fetch;
  ollamaProbeTimeoutMs?: number;
  /** Endpoint imposé par l'utilisateur (`--base-url`) : prime sur toute auto-détection. */
  baseUrlOverride?: string;
  /** Modèle imposé par l'utilisateur (`--model`). */
  modelOverride?: string;
}

export interface RunTryDemoOptions extends ResolveTryProviderOptions {
  /** Keep the owned demo directory for explicit inspection. Caller-owned workspaces are always kept. */
  keepWorkspace?: boolean;
  resolveProvider?: () => Promise<TryProvider | null>;
  /** Overrides the prepared demo fixture; the caller supplies its files. */
  createWorkspace?: () => Promise<string>;
  createAgent?: (provider: TryProvider, workspace: string) => Promise<TryDemoAgent>;
  verify?: (workspace: string) => Promise<TryVerification>;
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  /**
   * `false` masque la télémétrie, `true` la laisse passer. Une valeur omise préserve le niveau
   * de l'appelant pour la compatibilité de l'API ; la commande CLI passe toujours un booléen.
   */
  verbose?: boolean;
}

export interface TryCommandDependencies {
  runTryDemo?: (options: RunTryDemoOptions) => Promise<number>;
}

interface OllamaTagsResponse {
  models?: Array<{ name?: unknown; model?: unknown }>;
}

export const TRY_DEMO_PROMPT = `You are driving a short coding-agent demo in a temporary folder with a failing test fixture.

Exact goal:
1. Read the existing fizzbuzz.js and fizzbuzz.test.js. The tests are provided; do not rewrite them.
2. Replace the unfinished function in fizzbuzz.js. Keep its CommonJS export fizzBuzz(value). Return the number as a string, "Fizz" for multiples of 3, "Buzz" for multiples of 5, and "FizzBuzz" for multiples of 15.
3. Run exactly: node --test fizzbuzz.test.js
4. If a test fails, fix the code and run it again.
5. Finish with a very short summary naming the file you changed and the test result.

Write everything in English. Use the file and terminal tools with the configured permissions. Work only inside the temporary folder; no dependency installation is needed.`;

const DEMO_STARTER_SOURCE = `function fizzBuzz(value) {
  throw new Error('Implement fizzBuzz');
}

module.exports = { fizzBuzz };
`;

const DEMO_STARTER_TESTS = `const test = require('node:test');
const assert = require('node:assert/strict');
const { fizzBuzz } = require('./fizzbuzz.js');

test('ordinary numbers', () => {
  assert.equal(fizzBuzz(1), '1');
  assert.equal(fizzBuzz(2), '2');
});

test('multiples of 3 and 5', () => {
  assert.equal(fizzBuzz(3), 'Fizz');
  assert.equal(fizzBuzz(5), 'Buzz');
  assert.equal(fizzBuzz(15), 'FizzBuzz');
});
`;

const recommendedOllamaModel = getStartupProviderModels().ollama.defaultModel;

export const NO_TRY_PROVIDER_MESSAGE = [
  'No free provider is ready for the demo.',
  '',
  '1. Recommended — sign in with your ChatGPT account (OAuth, no API key, $0 marginal cost with your plan):',
  '   buddy login',
  '',
  '2. Or run a model locally with Ollama (install it from https://ollama.com first):',
  '   ollama serve',
  `   ollama pull ${recommendedOllamaModel}`,
  '   buddy try',
  '',
  '3. Or use your configured API key (provider usage may be billed):',
  '   Set OPENAI_API_KEY, ANTHROPIC_API_KEY, or GROK_API_KEY, then run:',
  '   buddy try --use-api-key',
  '',
  `The demo edits files, so the model must be able to call tools. ${fallbackData.localGuidance.chatOnlyFamily} under 14B`,
  `(including ${fallbackData.localGuidance.chatOnlyExample}) is chat-only in Code Buddy and cannot pass the demo.`,
].join('\n');

/** Pick a coding-oriented local model without assuming one exact Ollama tag. */
export function chooseOllamaModel(models: readonly string[], requested?: string): string | null {
  const usable = models.map((model) => model.trim()).filter(model => model && !localModelPurpose({ name: model }));
  const requestedModel = requested?.trim();
  if (requestedModel) {
    const exact = usable.find((model) => model.toLowerCase() === requestedModel.toLowerCase());
    if (exact) return exact;
  }

  // The demo edits files: a model that Code Buddy treats as chat-only
  // (supportsToolCalls: false, e.g. qwen2.5-coder:7b) cannot pass it, so a
  // tool-capable model is preferred whenever one is installed.
  const toolCapable = usable.filter((model) => getModelToolConfig(model).supportsToolCalls !== false);
  for (const pool of [toolCapable, usable]) {
    for (const pattern of [/qwen.*coder/i, /devstral/i, /codestral/i, /coder/i, /code/i]) {
      const match = pool.find((model) => pattern.test(model));
      if (match) return match;
    }
    if (pool.length > 0) return pool[0] ?? null;
  }
  return null;
}

/** True when Code Buddy treats this model as chat-only (no structured tool calls). */
export function isChatOnlyModel(model: string | undefined): boolean {
  if (!model) return false;
  return getModelToolConfig(model).supportsToolCalls === false;
}

function normalizeTryOllamaHost(rawHost?: string): string {
  let host = normalizeOllamaBaseUrl(rawHost);
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  return host;
}

function parseOllamaModels(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const models = (value as OllamaTagsResponse).models;
  if (!Array.isArray(models)) return [];
  return models
    .map((entry) => {
      const candidate = entry.name ?? entry.model;
      return typeof candidate === 'string' ? candidate : null;
    })
    .filter((model): model is string => Boolean(model));
}

/** Demande à un endpoint OpenAI-compatible le premier modèle qu'il expose. */
async function probeFirstModel(
  baseURL: string,
  options: ResolveTryProviderOptions,
): Promise<string | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await guardedModelFetch(fetchImpl)(`${baseURL}/models`, {
      signal: AbortSignal.timeout(options.ollamaProbeTimeoutMs ?? OLLAMA_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as { data?: Array<{ id?: string }> };
    return payload.data?.find((entry) => typeof entry.id === 'string')?.id;
  } catch {
    return undefined;
  }
}

/** GET `url` and report whether it answered 200 with a JSON object whose `field` is an array. */
async function answersWithList(
  url: string,
  field: 'models' | 'data',
  options: ResolveTryProviderOptions,
): Promise<boolean> {
  try {
    const response = await guardedModelFetch(options.fetchImpl)(url, {
      signal: AbortSignal.timeout(options.ollamaProbeTimeoutMs ?? OLLAMA_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const payload: unknown = await response.json();
    return Boolean(payload && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>)[field]));
  } catch {
    return false;
  }
}

/**
 * `--base-url` may be given with or without the `/v1` prefix (M-code-buddy-019:
 * `http://host:11434` used to POST `/chat/completions` and get Ollama's
 * « 404 page not found »). Rewrite only on positive evidence, otherwise keep
 * what the user typed: Ollama's native tags API, or — for a server that only
 * serves `/v1/…` — `/v1/models` answering while the root `/models` does not.
 * OpenAI-compatible servers that serve at the root keep their URL.
 */
async function resolveExplicitEndpointPrefix(
  baseURL: string,
  options: ResolveTryProviderOptions,
): Promise<string> {
  const host = baseURL.replace(/\/v1$/i, '');
  if (await answersWithList(`${host}/api/tags`, 'models', options)) return `${host}/v1`;
  if (host !== baseURL) return baseURL;
  if (await answersWithList(`${baseURL}/models`, 'data', options)) return baseURL;
  if (await answersWithList(`${baseURL}/v1/models`, 'data', options)) return `${baseURL}/v1`;
  return baseURL;
}

/** Free routes by default; API billing requires --use-api-key. */
export async function resolveTryProvider(
  options: ResolveTryProviderOptions = {},
): Promise<TryProvider | null> {
  const env = options.env ?? process.env;

  // Un endpoint demandé explicitement gagne toujours : l'auto-détection sert à
  // deviner quand l'utilisateur n'a rien dit, pas à contredire ce qu'il a dit.
  const baseUrlOverride = options.baseUrlOverride?.trim();
  if (baseUrlOverride) {
    const baseURL = await resolveExplicitEndpointPrefix(baseUrlOverride.replace(/\/+$/, ''), options);
    const model =
      options.modelOverride?.trim() ||
      (await probeFirstModel(baseURL, options)) ||
      env.OLLAMA_MODEL;
    if (!model) return null;
    return {
      kind: 'ollama',
      label: `Explicit endpoint (${baseURL} · ${model})`,
      apiKey: resolveModelAccess({ flags: { baseURL }, saved: readSavedKey(), env }).apiKey ?? 'local',
      baseURL,
      model,
    };
  }

  if (options.useApiKey) {
    const provider = resolveProviderFromCatalog({ env });
    if (!provider || provider.authMode !== 'api-key' || !provider.apiKey) return null;
    return {
      kind: 'api',
      label: `${provider.label} API key (usage may be billed)`,
      apiKey: provider.apiKey,
      baseURL: provider.baseURL,
      model: options.modelOverride?.trim() || provider.defaultModel,
    };
  }

  const providerOverride = env.CODEBUDDY_PROVIDER?.trim().toLowerCase();
  const forceOllama = providerOverride === 'ollama';
  const hasChatGpt = !forceOllama && (options.hasChatGptCredentials ?? hasCodexCredentials)();
  if (hasChatGpt) {
    const provider = resolveProviderFromCatalog({
      env,
      providerOverride: 'chatgpt',
      hasChatGptOAuth: true,
    });
    if (provider) {
      return {
        kind: 'chatgpt',
        label: 'ChatGPT OAuth',
        apiKey: provider.apiKey,
        baseURL: provider.baseURL,
        model: options.modelOverride?.trim() || provider.defaultModel,
      };
    }
  }

  const host = normalizeTryOllamaHost(getOllamaBaseUrl(env));
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await guardedModelFetch(fetchImpl)(`${host}/api/tags`, {
      signal: AbortSignal.timeout(options.ollamaProbeTimeoutMs ?? OLLAMA_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const models = parseOllamaModels(await response.json());
    const requestedModel = options.modelOverride?.trim();
    const model = requestedModel
      ? models.find((candidate) => candidate.toLowerCase() === requestedModel.toLowerCase()) ?? null
      : chooseOllamaModel(models, env.OLLAMA_MODEL);
    if (!model) return null;
    return {
      kind: 'ollama',
      label: `Ollama local (${model})`,
      apiKey: 'ollama',
      baseURL: `${host}/v1`,
      model,
    };
  } catch {
    return null;
  }
}

async function createDefaultAgent(
  provider: TryProvider,
  workspace: string,
): Promise<TryDemoAgent> {
  const [{ CodeBuddyAgent }, { ConfirmationService }, { getPermissionModeManager }] =
    await Promise.all([
      import('../agent/codebuddy-agent.js'),
      import('../utils/confirmation-service.js'),
      import('../security/permission-modes.js'),
    ]);
  const confirmation = ConfirmationService.getInstance();
  const previousFlags = confirmation.getSessionFlags();
  confirmation.setSessionFlag('allOperations', true);
  // The permission mode is checked BEFORE session flags: in `default` mode with
  // no TTY, create_file is refused ("User cancelled"). The demo runs in an
  // isolated temporary sandbox (workspace), so we auto-approve for the duration
  // of the demo and then restore the previous mode.
  const permMgr = getPermissionModeManager();
  const previousMode = permMgr.getMode();
  permMgr.setMode('bypassPermissions');
  const previousCwd = process.cwd();
  const restoreCeiling = setTemporaryEnv('GIT_CEILING_DIRECTORIES',
    [dirname(workspace), process.env.GIT_CEILING_DIRECTORIES].filter(Boolean).join(delimiter));
  const restoreContext = (): void => {
    try {
      confirmation.setSessionFlag('fileOperations', previousFlags.fileOperations);
      confirmation.setSessionFlag('bashCommands', previousFlags.bashCommands);
      confirmation.setSessionFlag('allOperations', previousFlags.allOperations);
      permMgr.setMode(previousMode);
    } finally {
      try { process.chdir(previousCwd); } finally { restoreCeiling(); }
    }
  };
  try {
    // Trust checks use the process cwd. The CLI demo owns this fresh scratch
    // directory; never persist a trust grant or disable the trust policy.
    // Also keep Git root discovery inside it when TMPDIR is in another repo.
    process.chdir(workspace);
    const agent = new CodeBuddyAgent(
      provider.apiKey,
      provider.baseURL,
      provider.model,
      DEMO_MAX_TOOL_ROUNDS,
      true,
      undefined,
      workspace,
    );
    return {
      systemPromptReady: agent.systemPromptReady,
      processUserMessage: (prompt, options) => agent.processUserMessage(prompt, options),
      dispose: (options) => {
        try {
          agent.dispose(options);
        } finally {
          restoreContext();
        }
      },
    };
  } catch (error) {
    restoreContext();
    throw error;
  }
}

async function verifyDefaultDemo(workspace: string): Promise<TryVerification> {
  // This oracle is supplied after generation, outside the model's files.
  // `node --test empty.js` exits zero and counts the file itself as one test;
  // that is not evidence that any assertion, or the requested code, ran.
  const completionMarker = `code-buddy-verified-${randomUUID()}`;
  const verifier = `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { run } = require('node:test');
    (async () => {
      const { fizzBuzz } = require(path.resolve('fizzbuzz.js'));
      assert.equal(typeof fizzBuzz, 'function', 'fizzBuzz must be exported');
      for (let n = 1; n <= 30; n++) {
        const expected = n % 15 === 0 ? 'FizzBuzz' : n % 3 === 0 ? 'Fizz' : n % 5 === 0 ? 'Buzz' : String(n);
        assert.equal(fizzBuzz(n), expected, 'fizzBuzz(' + n + ')');
      }
      let passed = 0;
      let failed = false;
      for await (const event of run({ files: [path.resolve('fizzbuzz.test.js')], execArgv: [] })) {
        if (event.type === 'test:stderr') process.stderr.write(event.data.message);
        if (event.type === 'test:fail') {
          failed = true;
          console.error(event.data.details.error);
        }
        if (event.type === 'test:pass' && event.data.details.type === 'test'
            && !event.data.skip && !event.data.todo
            && path.basename(event.data.name) !== 'fizzbuzz.test.js') passed++;
      }
      assert.ok(!failed, 'The generated tests failed');
      assert.ok(passed > 0, 'No executed test: registering node:test cases is required');
      console.log('# pass ' + passed + ' — independent FizzBuzz checks: 30/30');
      console.log(${JSON.stringify(completionMarker)});
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
  `;
  const verificationDir = await mkdtemp(join(tmpdir(), 'code-buddy-verify-'));
  const script = join(verificationDir, 'verify.cjs');
  try {
    await writeFile(script, verifier);
    return await new Promise<TryVerification>((resolve) => {
      execFile(
        process.execPath,
        [script],
        { cwd: workspace, timeout: 30_000, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          const completed = stdout.split(/\r?\n/).includes(completionMarker);
          const output = `${stdout.replace(completionMarker, '')}${stderr}`.trim();
          resolve({
            success: error === null && completed,
            output: completed || error ? output : `${output}\nIndependent verification did not finish.`.trim(),
          });
        },
      );
    });
  } finally {
    await rm(verificationDir, { recursive: true, force: true });
  }
}

function latestAssistantMessage(entries: readonly ChatEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === 'assistant' && entry.content.trim()) return entry.content.trim();
  }
  return null;
}

function invokedToolNames(entries: readonly ChatEntry[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.toolCall?.function.name) names.add(entry.toolCall.function.name);
    for (const toolCall of entry.toolCalls ?? []) names.add(toolCall.function.name);
  }
  return [...names];
}

function setTemporaryEnv(key: string, value: string): () => void {
  const previous = process.env[key];
  process.env[key] = value;
  return () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  };
}

/**
 * Execute the scripted demo. Returns a process-style exit code.
 *
 * Programmatic callers that omit `verbose` keep their logger state unchanged. The CLI passes
 * `false` by default because `buddy try` is a human-facing showcase whose short narrative must
 * not be drowned out by agent telemetry.
 */
export async function runTryDemo(options: RunTryDemoOptions = {}): Promise<number> {
  if (options.verbose !== false) return runTryDemoInner(options);

  // `try` est la toute première chose qu'un nouvel utilisateur exécute. Dans la CLI, la
  // télémétrie de l'agent (`INFO [notification] view_file completed in 26ms`, l'avertissement
  // `bypassPermissions` du bac à sable) noyait les huit lignes qui racontent la démo — au point
  // que la première capture vidéo en était illisible. On abaisse donc le niveau de journal pour
  // la durée de la démo, sauf si l'utilisateur demande explicitement le détail. Le niveau est
  // restauré à la fin, y compris en cas d'erreur.
  // Poser `LOG_LEVEL` ne suffit PAS : le logger est un singleton qui lit la variable à
  // l'import du module, donc bien avant cette ligne. Mesuré : 15 lignes de télémétrie
  // survivaient au correctif « par l'environnement », alors que le test unitaire, lui,
  // passait — il vérifiait la variable, pas le résultat. C'est `setLevel()` qui agit.
  const restoreEnv = setTemporaryEnv('LOG_LEVEL', 'error');
  let restoreLogger = () => {};
  try {
    const { logger } = await import('../utils/logger.js');
    const previousLevel = logger.getLevel();
    // Enregistrer la restauration AVANT la mutation : même un `setLevel` qui muterait puis
    // lancerait ne pourrait pas laisser le singleton au niveau `error`.
    restoreLogger = () => logger.setLevel(previousLevel);
    logger.setLevel('error');
    return await runTryDemoInner(options);
  } finally {
    try {
      restoreLogger();
    } finally {
      restoreEnv();
    }
  }
}

async function runTryDemoInner(options: RunTryDemoOptions): Promise<number> {
  const write = options.stdout ?? ((message: string) => process.stdout.write(`${message}\n`));
  const writeError = options.stderr ?? ((message: string) => process.stderr.write(`${message}\n`));
  const resolveProvider = options.resolveProvider ?? (() => resolveTryProvider(options));
  const provider = await resolveProvider();
  if (!provider) {
    writeError(NO_TRY_PROVIDER_MESSAGE);
    return 2;
  }

  const createAgent = options.createAgent ?? createDefaultAgent;
  const verify = options.verify ?? verifyDefaultDemo;
  const keepWorkspace = options.keepWorkspace === true || options.createWorkspace !== undefined;
  let workspace: string | undefined;
  const cleanupSync = () => {
    if (!workspace || keepWorkspace) return;
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      writeError(`Could not remove demo sandbox ${workspace}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const signalHandlers = (['SIGINT', 'SIGTERM'] as const).map(signal => {
    const handler = () => {
      cleanupSync();
      // The CLI's existing graceful shutdown still handles the signal. For a
      // standalone caller, restore Node's default signal behavior after cleanup.
      if (process.listenerCount(signal) === 1) {
        process.removeListener(signal, handler);
        process.kill(process.pid, signal);
      }
    };
    return { signal, handler };
  });
  const restoreEnv: Array<() => void> = [];
  let agent: TryDemoAgent | undefined;

  try {
    if (options.createWorkspace) {
      workspace = await options.createWorkspace();
    } else {
      // Acquire ownership and install cleanup without an async signal window.
      workspace = mkdtempSync(join(tmpdir(), 'code-buddy-try-'));
      if (!keepWorkspace) {
        process.once('exit', cleanupSync);
        for (const { signal, handler } of signalHandlers) process.prependListener(signal, handler);
      }
      // A TMPDIR nested in an ESM project must still follow the demo's CJS contract.
      await writeFile(join(workspace, 'package.json'), '{"type":"commonjs"}\n');
      await writeFile(join(workspace, 'fizzbuzz.js'), DEMO_STARTER_SOURCE);
      await writeFile(join(workspace, 'fizzbuzz.test.js'), DEMO_STARTER_TESTS);
    }
    restoreEnv.push(
      setTemporaryEnv('CODEBUDDY_HEADLESS', 'true'),
      setTemporaryEnv('CODEBUDDY_DISABLE_MCP', 'true'),
    );
    write('Code Buddy — coding-agent demo (duration depends on the model and hardware)');
    write(`[1/3] Provider: ${provider.label}`);
    write(`[2/3] Sandbox: ${workspace}`);
    write('      Failing tests are provided. The agent is completing FizzBuzz and running them…');
    agent = await createAgent(provider, workspace);
    await agent.systemPromptReady;
    const entries = await agent.processUserMessage(TRY_DEMO_PROMPT, { surface: 'cli' });
    const toolNames = invokedToolNames(entries);
    if (toolNames.length > 0) write(`      Tools used: ${toolNames.join(', ')}`);
    const assistantMessage = latestAssistantMessage(entries);
    if (assistantMessage) write(`      Agent: ${assistantMessage}`);

    write('[3/3] Independent verification: FizzBuzz outputs and executed node:test cases');
    const verification = await verify(workspace);
    if (!verification.success) {
      writeError(`❌ The demo did not produce a green test.${keepWorkspace ? ' The sandbox is kept for inspection.' : ' Run with --keep to inspect the sandbox.'}`);
      if (isChatOnlyModel(provider.model)) {
        writeError(
          `   Likely cause: ${provider.model} is chat-only in Code Buddy (it cannot call tools, so it cannot edit files).\n` +
            `   Pull a tool-capable model (for example \`ollama pull ${recommendedOllamaModel}\`) and run \`buddy try\` again.`,
        );
      }
      if (verification.output) writeError(verification.output);
      writeError(`   ${workspace}`);
      return 1;
    }

    write('✅ Demo succeeded: the code was written and its tests pass.');
    if (verification.output) {
      const passLine = verification.output.split('\n').find((line) => /pass/i.test(line));
      if (passLine) write(`   ${passLine.trim()}`);
    }
    if (keepWorkspace) write(`   Files to inspect: ${workspace}`);
    return 0;
  } catch (error) {
    writeError(`❌ Demo interrupted: ${error instanceof Error ? error.message : String(error)}`);
    if (workspace && keepWorkspace) writeError(`   The sandbox is kept: ${workspace}`);
    return 1;
  } finally {
    try {
      agent?.dispose?.({ skipSessionLearning: true });
    } finally {
      for (const restore of restoreEnv.reverse()) restore();
      try {
        if (workspace && !keepWorkspace) await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
      } finally {
        process.removeListener('exit', cleanupSync);
        for (const { signal, handler } of signalHandlers) process.removeListener(signal, handler);
      }
    }
  }
}

export function createTryCommand(dependencies: TryCommandDependencies = {}): Command {
  const executeTryDemo = dependencies.runTryDemo ?? runTryDemo;
  return new Command('try')
    .description('Run an isolated coding-agent demo (ChatGPT OAuth, Ollama, or --use-api-key)')
    .option('--use-api-key', 'Use a configured API key; provider usage may be billed')
    .option('--keep', 'Keep the demo sandbox after completion or interruption')
    .option('--verbose', 'Show agent telemetry during the demo')
    .option('--base-url <url>', 'Use this Ollama/OpenAI-compatible endpoint for the demo')
    .option('--model <model>', 'Use this model for the demo')
    .action(async (
      options: { verbose?: boolean; baseUrl?: string; model?: string; useApiKey?: boolean; keep?: boolean },
      command: Command,
    ) => {
      // `--base-url` et `--model` sont des options GLOBALES : sans cette reprise,
      // la démo les ignorait en silence et annonçait un succès obtenu ailleurs.
      const globals = command.parent?.opts<{ baseUrl?: string; model?: string }>() ?? {};
      const baseUrl = options.baseUrl ?? globals.baseUrl;
      const model = options.model ?? globals.model;
      process.exitCode = await executeTryDemo({
        verbose: options.verbose === true,
        useApiKey: options.useApiKey === true,
        keepWorkspace: options.keep === true,
        ...(baseUrl ? { baseUrlOverride: baseUrl } : {}),
        ...(model ? { modelOverride: model } : {}),
      });
    });
}
