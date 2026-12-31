import { assertHostLaunch } from '../security/imported-skill-host.js';
import { guardedModelFetch, isLocalOnly } from '../providers/address-key.js';
import { UNKNOWN_MODEL_LIMITS } from '../config/model-limits.js';
import fleetModels from '../config/data/fleet-models.json' with { type: 'json' };
import { getModelPricing } from '../config/model-pricing.js';

/**
 * Fleet — capability registry (Fleet P2).
 *
 * Builds a `PeerCapability` snapshot from local config so the running
 * Code Buddy peer can advertise itself in `peer.describe`. The
 * router (Fleet P3) consumes these snapshots to score "which peer is
 * best for which task".
 *
 * Detection layers, in order:
 *   1. Explicit `CODEBUDDY_FLEET_*` env vars (machineLabel, gpu, ram)
 *   2. ChatGPT Codex OAuth credentials (`buddy login chatgpt`)
 *   3. Configured cloud keys (`process.env.ANTHROPIC_API_KEY`,
 *      `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GROK_API_KEY`,
 *      `MISTRAL_API_KEY`)
 *   4. Local Ollama daemon — best-effort `GET http://127.0.0.1:11434/api/tags`
 *      (fails silently when Ollama isn't running)
 *   5. Local LM Studio — best-effort `GET http://127.0.0.1:1234/v1/models`
 *   6. Local OmniRoute gateway — best-effort `GET {OMNIROUTE_BASE_URL}/v1/models`
 *      (loopback proxy to 90+ cloud free tiers → advertised with `cloud` egress)
 *
 * The registry is **opportunistic** — it only advertises providers
 * that are actually reachable at boot time. A 5-min refresh keeps
 * the snapshot in sync if the user starts/stops Ollama mid-session.
 *
 * @module fleet/capability-registry
 */

import { getOllamaBaseUrl } from '../utils/ollama-url.js';
import { discoverProviderModels } from '../providers/model-discovery.js';
import * as fs from 'node:fs';
import * as os from 'os';
import * as path from 'node:path';
import { logger } from '../utils/logger.js';
import { getFleetLoad } from './fleet-load.js';
import { explainModelToolConfig, getModelStrengths, getModelToolConfig } from '../config/model-tools.js';
import { CLIENT_RUNTIME, getFleetLmStudioBaseURL } from '../config/client-runtime.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';
import { hasFleetCodexCredentials } from '../providers/codex-auth-file.js';
import { classifyModelEgress } from '../providers/model-egress.js';
import type {
  FleetModelDescriptor,
  ModelStrength,
  PeerCapability,
  FleetProvider,
} from './types.js';

/** Cached snapshot — rebuilt every refresh interval. */
let cached: PeerCapability | null = null;
let lastRefreshAt = 0;
/** In-flight rebuild shared by concurrent callers after cache expiry. */
let building: Promise<PeerCapability> | null = null;
/** Refresh window: 5 minutes — enough to catch a manual Ollama restart. */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(27)}(?:[@-Z\\-_]|\\[[0-?]*[ -/]*[@-~])`,
  'g',
);

/**
 * Get the local peer's capability snapshot. Cached for 5 minutes
 * since the underlying network probes can take ~200 ms. Pass
 * `force: true` after a config change to bust.
 */
export async function getLocalCapabilities(
  options: { force?: boolean } = {}
): Promise<PeerCapability> {
  const now = Date.now();
  if (
    !options.force &&
    cached &&
    now - lastRefreshAt < REFRESH_INTERVAL_MS
  ) {
    // `activeRequests` is live load, never cached — a 5-min-old count
    // would make the router's load term worse than useless.
    return { ...cached, activeRequests: getFleetLoad().activeRequests };
  }
  if (!building) {
    building = buildCapabilitySnapshot()
      .then((snapshot) => {
        cached = snapshot;
        lastRefreshAt = Date.now();
        return snapshot;
      })
      .finally(() => {
        building = null;
      });
  }

  const snapshot = await building;
  return { ...snapshot, activeRequests: getFleetLoad().activeRequests };
}

/** Sync getter — returns last cached snapshot or empty stub. */
export function getCachedCapabilities(): PeerCapability {
  return cached ?? emptyCapability();
}

/** Reset the cache. For tests + after config mutation. */
export function resetCapabilityCache(): void {
  cached = null;
  lastRefreshAt = 0;
}

// ─────────── Internals ───────────

async function buildCapabilitySnapshot(): Promise<PeerCapability> {
  const machineLabel =
    process.env.CODEBUDDY_FLEET_HOSTNAME?.trim() ||
    process.env.CODEBUDDY_FLEET_MACHINE_LABEL?.trim() ||
    os.hostname();

  const models: FleetModelDescriptor[] = [];

  // Layer 1 — ChatGPT subscription auth. This is not the OpenAI API:
  // it routes through chatgpt.com/backend-api/codex and should be priced
  // as zero marginal cost for the fleet router.
  if (hasFleetCodexCredentials()) {
    models.push(...buildChatGptOAuthCatalog());
  }

  // Layer 2 — cloud keys. Each detection adds 1-3 representative model
  // descriptors (we don't enumerate every Anthropic model, just a
  // handful that the router can route to).
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
    models.push(...buildAnthropicCatalog());
  }
  if (process.env.OPENAI_API_KEY) {
    models.push(...buildOpenAICatalog());
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    models.push(...buildGeminiCatalog());
  }
  if (detectGeminiCliBinary()) {
    models.push(...buildGeminiCliCatalog());
  }
  // These probes are independent. Share the discovery window so one slow CLI
  // cannot consume the router's deadline before HTTP providers get a turn.
  const [agyModels, ollamaModels, lmStudioModels, lemonadeModels, omnirouteModels] = await Promise.all([
    isLocalOnly() ? [] : probeAgyCli(), probeOllama(), probeLmStudio(), probeLemonade(), isLocalOnly() ? [] : probeOmniRoute(),
  ]);
  models.push(...agyModels);
  if (process.env.GROK_API_KEY || process.env.XAI_API_KEY) {
    models.push(...buildGrokCatalog());
  }
  if (process.env.MISTRAL_API_KEY) {
    models.push(...buildMistralCatalog());
  }
  if (process.env.OPENROUTER_API_KEY) {
    models.push(...buildOpenRouterCatalog());
  }

  models.push(...ollamaModels, ...lmStudioModels, ...lemonadeModels, ...omnirouteModels);

  const egress: PeerCapability['egress'] = models.some((model) => model.egress === 'cloud')
    ? 'cloud' // any cloud key present → peer is a cloud-egress peer
    : models.some((model) => model.egress === 'lan')
      ? 'lan'
      : 'local';

  return {
    models,
    egress,
    machineLabel,
    machineSpec: {
      cpu: process.env.CODEBUDDY_FLEET_CPU,
      gpu: process.env.CODEBUDDY_FLEET_GPU,
      ramGb: parseRamGb(process.env.CODEBUDDY_FLEET_RAM_GB),
    },
    maxConcurrency: parseConcurrency(
      process.env.CODEBUDDY_FLEET_MAX_CONCURRENCY,
    ),
    roles: deriveRolesForPeer(models),
  };
}

/**
 * Build the Hermes-style role tags advertised by this peer. Env var
 * `CODEBUDDY_FLEET_ROLES` (CSV) is the operator override and wins
 * outright; otherwise we infer from model strengths so a peer with a
 * Codex-class model auto-claims the `code` role, a Claude/Opus-class
 * one claims `review`+`research`, and a cheap/fast peer claims `safe`.
 */
function deriveRolesForPeer(models: FleetModelDescriptor[]): string[] {
  const explicit = process.env.CODEBUDDY_FLEET_ROLES?.trim();
  if (explicit) {
    const list = explicit
      .split(',')
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    if (list.length > 0) return Array.from(new Set(list));
  }
  const set = new Set<string>();
  for (const m of models) {
    for (const s of m.strengths) {
      if (s === 'code') set.add('code');
      if (s === 'reasoning' || s === 'thinking') {
        set.add('review');
        set.add('research');
      }
      if (s === 'cheap' || s === 'fast') {
        set.add('safe');
      }
      if (s === 'long-context') set.add('research');
    }
  }
  if (set.size === 0) set.add('balanced');
  return Array.from(set);
}

function emptyCapability(): PeerCapability {
  return {
    models: [],
    egress: 'local',
    machineLabel: os.hostname(),
  };
}

/**
 * Best-effort detection of the local `gemini` binary. Mirrors the
 * factory's `resolveGeminiCliBinary` but kept private here to avoid a
 * cross-module dependency between capability registry and the factory.
 */
function detectGeminiCliBinary(): boolean {
  return resolveLocalBinary('GEMINI_CLI_PATH', 'gemini') !== null;
}

function resolveLocalBinary(envName: string, binaryName: string): string | null {
  const explicit = process.env[envName];
  if (explicit) {
    try { return fs.existsSync(explicit) ? explicit : null; } catch { return null; }
  }
  const PATH = process.env.PATH ?? '';
  if (!PATH) return null;
  for (const dir of PATH.split(path.delimiter)) {
    if (!dir) continue;
    try {
      const candidate = path.join(dir, binaryName);
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* skip dir */
    }
  }
  return null;
}

/**
 * Derive a model's strengths — delegates to `getModelStrengths()`
 * (config/model-tools.ts, the single source of truth), plus the one piece
 * of knowledge model-tools cannot have: the provider (it only sees names).
 */
function deriveStrengths(modelId: string, provider: FleetProvider): ModelStrength[] {
  const out = new Set<ModelStrength>(getModelStrengths(modelId));
  if (provider === 'mistral') out.add('french');
  return Array.from(out);
}

function parseRamGb(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseConcurrency(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

// ─── Catalogs ───────────────────────────────────────────────────────

/** Context of a model at its provider: same source as the engine. */
function contextOf(id: string, provider: string): number {
  const address = findRuntimeProvider(provider)?.defaultBaseURL;
  return explainModelToolConfig(id, address).config.contextWindow ?? UNKNOWN_MODEL_LIMITS.contextWindow;
}

/** Representative Anthropic models the router knows about. */
function buildAnthropicCatalog(): FleetModelDescriptor[] {
  const ids = fleetModels.anthropic;
  return ids.map((id) => ({
    id,
    contextWindow: contextOf(id, 'anthropic'),
    strengths: deriveStrengths(id, 'anthropic'),
    costInputUsdPerMtok: getModelPricing(id).inputPerMillion,
    costOutputUsdPerMtok: getModelPricing(id).outputPerMillion,
    provider: 'anthropic',
    egress: 'cloud',
  }));
}

function buildOpenAICatalog(): FleetModelDescriptor[] {
  const ids = fleetModels.openai;
  return ids.map((id) => ({
    id,
    contextWindow: contextOf(id, 'openai'),
    strengths: deriveStrengths(id, 'openai'),
    costInputUsdPerMtok: getModelPricing(id).inputPerMillion,
    costOutputUsdPerMtok: getModelPricing(id).outputPerMillion,
    provider: 'openai',
    egress: 'cloud',
  }));
}

function buildChatGptOAuthCatalog(): FleetModelDescriptor[] {
  const preferred = process.env.CHATGPT_MODEL || fleetModels.chatgptDefault;
  const ids = [preferred, ...fleetModels.chatgpt].filter((id, index, all) => all.indexOf(id) === index);

  return ids.map((id) => {
    const config = getModelToolConfig(id);
    return {
      id,
      contextWindow: config.chatGptContextWindow ?? contextOf(id, 'chatgpt'),
      strengths: deriveStrengths(id, 'chatgpt-oauth'),
      costInputUsdPerMtok: 0,
      costOutputUsdPerMtok: 0,
      provider: 'chatgpt-oauth',
      egress: 'cloud',
    };
  });
}

function buildGeminiCatalog(): FleetModelDescriptor[] {
  const ids = fleetModels.gemini;
  return ids.map((id) => ({
    id,
    contextWindow: contextOf(id, 'gemini'),
    strengths: deriveStrengths(id, 'gemini'),
    costInputUsdPerMtok: getModelPricing(id).inputPerMillion,
    costOutputUsdPerMtok: getModelPricing(id).outputPerMillion,
    provider: 'gemini',
    egress: 'cloud',
  }));
}

/**
 * Catalog for the Gemini CLI subprocess provider. Cost is reported as
 * 0/Mtok because the user has already paid for the Ultra subscription
 * — the marginal cost per token is zero from the fleet router's POV.
 * Egress is still classified `cloud` upstream so privacy-tagged tasks
 * can avoid this peer.
 */
function buildGeminiCliCatalog(): FleetModelDescriptor[] {
  // Concrete versions pinned first (so the router scoring keys on
  // stable identifiers), then the auto-bumping aliases as fallbacks.
  const ids = fleetModels.geminiCli;
  return ids.map((id) => ({
    id,
    contextWindow: contextOf(id, 'gemini'),
    strengths: deriveStrengths(id, 'gemini-cli'),
    costInputUsdPerMtok: 0,
    costOutputUsdPerMtok: 0,
    provider: 'gemini-cli',
    egress: 'cloud',
  }));
}

/** Parse `agy models` output. Model display names are intentionally opaque. */
export function parseAgyModelsOutput(stdout: string): string[] {
  return Array.from(new Set(
    stdout
      .replace(ANSI_ESCAPE_PATTERN, '')
      .split(/\r?\n|\r/)
      .map((line) => line.replace(/^[\u2800-\u28ff]\s*/, '').trim())
      .filter((line) =>
        line.length > 0 &&
        line.length <= 200 &&
        !line.toLowerCase().includes('fetching available models'),
      ),
  ));
}

async function probeAgyCli(): Promise<FleetModelDescriptor[]> {
  const binaryPath = resolveLocalBinary('AGY_CLI_PATH', 'agy');
  if (!binaryPath) return [];
  const names = await probeAgyModelsWithPty(binaryPath);
  return names.map((id): FleetModelDescriptor => ({
    id,
    contextWindow: contextOf(id, 'gemini'),
    strengths: deriveAgyStrengths(id),
    costInputUsdPerMtok: 0,
    costOutputUsdPerMtok: 0,
    provider: 'agy-cli',
    egress: 'cloud',
  }));
}

async function probeAgyModelsWithPty(binaryPath: string): Promise<string[]> {
  try {
    const pty = await import('node-pty');
    return await new Promise<string[]>((resolve) => {
      let output = '';
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
      assertHostLaunch();
      const child = pty.spawn(binaryPath, ['models'], {
        name: 'xterm-color',
        cols: 120,
        rows: 30,
        cwd: process.cwd(),
        env,
      });
      const finish = (models: string[]) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(models);
      };
      child.onData((data) => {
        if (output.length < 256 * 1024) output += data;
      });
      child.onExit(({ exitCode }) => {
        finish(exitCode === 0 ? parseAgyModelsOutput(output) : []);
      });
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* process already exited */ }
        finish([]);
      }, CLIENT_RUNTIME.defaults.fleetAgyDiscoveryTimeoutMs);
    });
  } catch (error) {
    logger.debug?.('[capability-registry] agy PTY discovery skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function deriveAgyStrengths(modelId: string): ModelStrength[] {
  const strengths = new Set<ModelStrength>(deriveStrengths(modelId, 'agy-cli'));
  const normalized = modelId.toLowerCase();
  strengths.add('long-context');
  if (normalized.includes('flash')) {
    strengths.add('fast');
    strengths.add('cheap');
  }
  if (
    normalized.includes('pro') ||
    normalized.includes('thinking') ||
    normalized.includes('opus')
  ) {
    strengths.add('reasoning');
    strengths.add('thinking');
  }
  if (normalized.includes('claude') || normalized.includes(fleetModels.agyCodeFamily)) {
    strengths.add('code');
  }
  return Array.from(strengths);
}

function buildGrokCatalog(): FleetModelDescriptor[] {
  const ids = fleetModels.grok;
  return ids.map((id) => ({
    id,
    contextWindow: contextOf(id, 'grok'),
    strengths: deriveStrengths(id, 'grok'),
    costInputUsdPerMtok: getModelPricing(id).inputPerMillion,
    costOutputUsdPerMtok: getModelPricing(id).outputPerMillion,
    provider: 'grok',
    egress: 'cloud',
  }));
}

function buildMistralCatalog(): FleetModelDescriptor[] {
  const ids = fleetModels.mistral;
  return ids.map((id) => ({
    id,
    contextWindow: contextOf(id, 'mistral'),
    strengths: deriveStrengths(id, 'mistral'),
    costInputUsdPerMtok: getModelPricing(id).inputPerMillion,
    costOutputUsdPerMtok: getModelPricing(id).outputPerMillion,
    provider: 'mistral',
    egress: 'cloud',
  }));
}

function buildOpenRouterCatalog(): FleetModelDescriptor[] {
  const entry = findRuntimeProvider('openrouter');
  const ids = entry?.models ?? ['openrouter/free'];
  return ids.map((id): FleetModelDescriptor => ({
    id,
    contextWindow: contextOf(id, 'openrouter'),
    strengths: deriveStrengths(id, 'openrouter'),
    costInputUsdPerMtok: id === 'openrouter/free' || id.endsWith(':free') ? 0 : undefined,
    costOutputUsdPerMtok: id === 'openrouter/free' || id.endsWith(':free') ? 0 : undefined,
    provider: 'openrouter',
    egress: 'cloud',
  }));
}

// ─── Local probes ───────────────────────────────────────────────────

async function probeOllama(): Promise<FleetModelDescriptor[]> {
  const url = process.env.OLLAMA_BASE_URL || getOllamaBaseUrl();
  try {
    const ids = await discoverProviderModels({ provider: 'ollama', baseURL: url, timeoutMs: 800 });
    return ids.map((id): FleetModelDescriptor => ({
      id,
      // Ollama doesn't expose ctx via /api/tags — best-effort heuristic.
      contextWindow: guessOllamaContext(id),
      strengths: deriveStrengths(id, 'ollama'),
      provider: 'ollama',
      egress: classifyModelEgress(url, true),
    }));
  } catch (err) {
    logger.debug?.('[capability-registry] Ollama probe skipped', {
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

async function probeLmStudio(): Promise<FleetModelDescriptor[]> {
  const url = getFleetLmStudioBaseURL(process.env);
  try {
    const ids = await discoverProviderModels({ provider: 'lmstudio', baseURL: url, timeoutMs: 800 });
    return ids.map((id): FleetModelDescriptor => ({
      id,
      contextWindow: contextOf(id, 'lmstudio'),
      strengths: deriveStrengths(id, 'lm-studio'),
      provider: 'lm-studio',
      egress: classifyModelEgress(url, true),
    }));
  } catch (err) {
    logger.debug?.('[capability-registry] LM Studio probe skipped', {
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

async function probeLemonade(): Promise<FleetModelDescriptor[]> {
  const configured = process.env.LEMONADE_HOST?.trim();
  const url = configured
    ? (/^https?:\/\//i.test(configured) ? configured : `http://${configured}`)
    : 'http://127.0.0.1:13305';
  try {
    const res = await guardedModelFetch()(`${url.replace(/\/+$/, '')}/v1/models`, {
      signal: AbortSignal.timeout(800),
      headers: process.env.LEMONADE_API_KEY
        ? { Authorization: `Bearer ${process.env.LEMONADE_API_KEY}` }
        : undefined,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
    if (!Array.isArray(data.data)) return [];
    return data.data
      .filter((model): model is { id: string } => typeof model.id === 'string' && model.id.length > 0)
      .map((model): FleetModelDescriptor => ({
        id: model.id,
        contextWindow: contextOf(model.id, 'lemonade'),
        strengths: deriveStrengths(model.id, 'lemonade'),
        provider: 'lemonade',
        egress: classifyModelEgress(url, true),
      }));
  } catch (error) {
    logger.debug?.('[capability-registry] Lemonade probe skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Default OmniRoute endpoint (`omniroute serve`), mirrors the provider catalog. */
const DEFAULT_OMNIROUTE_BASE_URL = 'http://127.0.0.1:20128';
const OMNIROUTE_PROBE_TIMEOUT_MS = 800;

/**
 * Turn an OmniRoute base URL (HOST:PORT, with or without `/v1`) into its
 * `/v1/models` endpoint. Exported for the unit tests.
 */
export function omnirouteModelsUrl(baseURL: string | undefined): string {
  let host = (baseURL ?? '').trim() || DEFAULT_OMNIROUTE_BASE_URL;
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  host = host.replace(/\/+$/, '').replace(/\/v1$/i, '');
  return `${host}/v1/models`;
}

/**
 * Probe a local OmniRoute gateway. OmniRoute is a loopback OpenAI-compatible
 * proxy that fans out to 90+ cloud free tiers, so its models are advertised
 * with `cloud` egress (the process is local, the inference is not) at $0.
 * Best-effort: short timeout, never throws — an absent gateway costs nothing.
 */
async function probeOmniRoute(): Promise<FleetModelDescriptor[]> {
  const url = omnirouteModelsUrl(process.env.OMNIROUTE_BASE_URL);
  try {
    const apiKey = process.env.OMNIROUTE_API_KEY?.trim();
    const res = await guardedModelFetch()(url, {
      signal: AbortSignal.timeout(OMNIROUTE_PROBE_TIMEOUT_MS),
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
    if (!Array.isArray(data.data)) return [];
    return data.data
      .filter((model): model is { id: string } => typeof model.id === 'string' && model.id.length > 0)
      .map((model): FleetModelDescriptor => ({
        id: model.id,
        contextWindow: contextOf(model.id, 'omniroute'),
        strengths: deriveStrengths(model.id, 'omniroute'),
        provider: 'omniroute',
        egress: 'cloud',
      }));
  } catch (error) {
    logger.debug?.('[capability-registry] OmniRoute probe skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function guessOllamaContext(modelName: string): number {
  // Best-effort heuristic from the Ollama model card conventions.
  if (/q?wen.*32k|gemma.*32k|llama-?3.*-32k|long/i.test(modelName)) {
    return 32_000;
  }
  if (/qwen3?\.?6.*a3b|llama-?3.*70b/i.test(modelName)) {
    return 32_000;
  }
  return 8_000;
}
