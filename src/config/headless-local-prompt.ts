/**
 * Compact system prompt + tool cap for `buddy -p` against a local
 * runtime (Ollama / LM Studio / vLLM), or against any provider on request.
 * Opt-in: `CODEBUDDY_PROMPT_COMPACT=true`. Opt-out: `CODEBUDDY_PROMPT_COMPACT=false`.
 *
 * `HEADLESS_LOCAL_COMPACT_MAX_TOOLS` limits schemas actually sent. The
 * selector's anti-starvation slack (`alwaysInclude.length + 5` when maxTools
 * > 5) can exceed it; capCompactToolList removes that overflow. File editors
 * belong to the core: a French coding query otherwise selected diagnostics
 * instead, leaving the model to write source through shell heredocs. Recovery
 * stays inside the ceiling too. An armed dev-loop lock uses the last slot for
 * flag_inconsistent_test without dropping either editor.
 */

import { logger } from '../utils/logger.js';

export const HEADLESS_LOCAL_COMPACT_MAX_TOOLS = 8;
export const HEADLESS_LOCAL_COMPACT_MAX_TOKENS = 1500;
export const HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE = [
  'view_file',
  'bash',
  'search',
  'tool_search',
  // Coding must not depend on English RAG keywords. Without these, a French
  // task can expose diagnostics instead of editors and force shell heredocs.
  'create_file',
  'str_replace_editor',
] as const;

/**
 * Order of the compact core inside the ceiling. Both editors come before the
 * recovery tool: when a skill or memory request reserves two slots, the last
 * one cut used to be str_replace_editor (banc Hermes 20/10, v18-12: the right
 * answer was proposed, then refused because no editor was offered).
 * restore_context stays in whenever a slot is left.
 */
const COMPACT_TOOL_PRIORITY = [
  ...HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE,
  'restore_context',
] as const;

const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'vllm', 'lemonade']);

function explicitPromptCompactRefusal(value: string | undefined): boolean {
  const compact = value?.trim().toLowerCase();
  return compact === 'false' || compact === '0' || compact === 'off';
}

/**
 * Honour `--compact` without overriding an explicit refusal.
 *
 * `false` / `0` / `off` stay as they are and a headless warning is emitted.
 * Any other value (including unset) becomes `true`. The same predicate as
 * {@link isHeadlessPromptCompact}, so the flag and the variable cannot disagree.
 */
export function applyHeadlessCompactRequest(
  env: NodeJS.ProcessEnv,
  compactFlag: boolean,
): { refused: boolean } {
  if (!compactFlag) return { refused: false };
  if (explicitPromptCompactRefusal(env.CODEBUDDY_PROMPT_COMPACT)) {
    logger.warn(
      `--compact ignoré : CODEBUDDY_PROMPT_COMPACT=${env.CODEBUDDY_PROMPT_COMPACT ?? ''} a le dernier mot (false, 0 ou off).`,
    );
    return { refused: true };
  }
  env.CODEBUDDY_PROMPT_COMPACT = 'true';
  return { refused: false };
}

/**
 * Enforce the compact ceiling on the schemas about to be sent.
 *
 * Names already within the ceiling keep their order. Above it, `required`
 * comes first (empty unless a caller reserves a slot — an armed dev-loop test
 * lock reserves `flag_inconsistent_test` and `str_replace_editor`, a pending
 * artifact repair its tools, a native-memory or scheduler request its tools),
 * then the compact core and `restore_context`, then the selection order fills
 * the remaining slots, reserving room for explicit discoveries from this turn.
 * Discoveries replace ordinary fill tools, rather than adding to a full budget.
 * Required/core tools are retained: if these plus the discoveries exceed `max`,
 * the result exceeds `max`. An empty `required` keeps the historical order.
 */
export function capCompactToolList<T extends { function: { name: string } }>(
  tools: readonly T[],
  max: number = HEADLESS_LOCAL_COMPACT_MAX_TOOLS,
  required: readonly string[] = [],
  discovered: readonly string[] = [],
): T[] {
  if (!Number.isInteger(max) || max < 1 || tools.length <= max) return [...tools];
  const chosen: T[] = [];
  const used = new Set<string>();
  const byName = new Map<string, T>();
  for (const tool of tools) {
    if (!byName.has(tool.function.name)) byName.set(tool.function.name, tool);
  }
  for (const name of [...required, ...COMPACT_TOOL_PRIORITY]) {
    if (chosen.length >= max) break;
    const tool = byName.get(name);
    if (!tool || used.has(name)) continue;
    chosen.push(tool);
    used.add(name);
  }
  for (const tool of tools) {
    if (chosen.length + discovered.filter(name => byName.has(name) && !used.has(name)).length >= max) break;
    if (used.has(tool.function.name)) continue;
    chosen.push(tool);
    used.add(tool.function.name);
  }
  // Discoveries come from an explicit tool_search/register_tool result in this
  // turn. The fill loop reserved their slots; required/core tools already
  // selected above are retained even when that union exceeds the target.
  for (const name of discovered) {
    const tool = byName.get(name);
    if (!tool || used.has(name)) continue;
    chosen.push(tool);
    used.add(name);
  }
  return chosen;
}



const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function hostnameOf(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
    const host = new URL(withScheme).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when THIS request URL is a local runtime: a loopback host, or the same
 * host as a configured Ollama / vLLM / LM Studio endpoint.
 *
 * Ambient `OLLAMA_HOST` alone does not make a paid URL (OpenRouter, xAI, …)
 * local. A LAN runtime is local only when the request host matches it.
 * `gemini-cli://` and ChatGPT hosts are not local — the subscription path
 * covers those.
 */
export function isLocalRequestUrl(url: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const host = hostnameOf(url);
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host)) return true;
  for (const raw of [
    env.OLLAMA_HOST,
    env.VLLM_BASE_URL,
    env.LMSTUDIO_BASE_URL,
    env.LM_STUDIO_BASE_URL,
    env.CODEBUDDY_LMSTUDIO_BASE_URL,
  ]) {
    if (hostnameOf(raw) === host) return true;
  }
  return false;
}

/** Private, link-local or carrier-grade (Tailscale) IPv4 address. */
export function isPrivateIPv4Host(host: string | undefined): boolean {
  const parts = (host ?? '').split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b = 0] = parts;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

/** Name or IPv6 address that only exists on a private network. */
function isPrivateNetworkHost(host: string | undefined): boolean {
  if (!host) return false;
  // `fc00::/7` (unique local) and `fe80::/10` (link-local).
  if (host.includes(':')) return /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  return isPrivateIPv4Host(host) || /\.(?:local|lan)$/.test(host);
}

/**
 * True when the request goes to a machine of the user: this one, a declared
 * runtime, or any port of a private address (vLLM, llama.cpp, Lemonade…). The
 * provider name does not count: these servers often speak the `openai` protocol.
 * A proxy to a hosted model answers here too, so this says nothing of the model.
 */
export function isSelfHostedRequestUrl(url: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return isLocalRequestUrl(url, env) || isPrivateNetworkHost(hostnameOf(url));
}

export function isLocalLlmProvider(env: NodeJS.ProcessEnv = process.env): boolean {
  const provider = env.CODEBUDDY_PROVIDER?.trim().toLowerCase();
  if (provider && LOCAL_PROVIDERS.has(provider)) return true;
  if (provider) return false;
  if (env.OLLAMA_HOST?.trim()) return true;
  if (env.VLLM_BASE_URL?.trim()) return true;
  if (
    env.LMSTUDIO_BASE_URL?.trim()
    || env.LM_STUDIO_BASE_URL?.trim()
    || env.CODEBUDDY_LMSTUDIO_BASE_URL?.trim()
  ) {
    return true;
  }
  return false;
}

/**
 * Is the compact headless prompt in force?
 *
 * Two ways in, and the second is the point of this change:
 *
 * - **automatically**, against a local runtime, because those have small
 *   context windows. This was the original and only path.
 * - **on request**, via `CODEBUDDY_PROMPT_COMPACT=true` (or `1`/`on`), for any
 *   provider at all.
 *
 * The second exists because the saving is not about window size. Measured on a
 * one-sentence question against a remote provider: 5 991 input tokens by
 * default, and still 4 660 after replacing the entire system prompt and
 * disabling every tool. The agent surface is what costs, and a caller who only
 * wants an opinion on a text they supply has no use for it.
 *
 * `false`/`0`/`off` still wins over everything, so an automatic activation
 * stays escapable.
 */
export function isHeadlessPromptCompact(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CODEBUDDY_HEADLESS !== 'true') return false;
  const compact = env.CODEBUDDY_PROMPT_COMPACT?.trim().toLowerCase();
  if (explicitPromptCompactRefusal(env.CODEBUDDY_PROMPT_COMPACT)) return false;
  if (compact === 'true' || compact === '1' || compact === 'on') return true;
  return isLocalLlmProvider(env);
}

/**
 * @deprecated Renamed to {@link isHeadlessPromptCompact}: the mode is no longer
 * reserved to local runtimes. Kept so existing callers keep compiling.
 */
export function isHeadlessLocalPromptCompact(env: NodeJS.ProcessEnv = process.env): boolean {
  return isHeadlessPromptCompact(env);
}
