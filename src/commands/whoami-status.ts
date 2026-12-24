import { existsSync } from 'node:fs';

import { usesDistinctCodexProfile } from '../providers/codex-auth-file.js';
import { getXaiAuthFilePath } from '../providers/xai-oauth.js';

export interface WhoamiChatGpt {
  email?: string;
  plan?: string;
  model?: string;
  fedramp?: boolean;
  fallback?: string;
}

export interface WhoamiLocal {
  provider: string;
  model?: string;
  baseURL?: string;
}

/** Printed by `buddy whoami` and `/whoami`. Presence only: the file is never read. */
export const XAI_WHOAMI_CONNECTED = 'xAI: connected';
export const XAI_WHOAMI_ABSENT =
  'xAI: not connected (run `buddy login xai` to authenticate)';

/**
 * Prefixes kept when a ChatGPT refresh failed and the ChatGPT block was already
 * printed on its own. `xAI:` must stay: that branch used to keep only `Local:`.
 */
export const WHOAMI_LINES_KEPT_WHEN_CHATGPT_REFRESH_FAILS = ['Local:', 'xAI:'] as const;

export function formatXaiConnectionLine(): string {
  return existsSync(getXaiAuthFilePath()) ? XAI_WHOAMI_CONNECTED : XAI_WHOAMI_ABSENT;
}

export function chatGptProfileLoginHint(): string | undefined {
  if (!usesDistinctCodexProfile()) return undefined;
  return 'Run `buddy login chatgpt` in this profile. Existing credentials stay in their original profile.';
}

export function whoamiLinesAfterChatGptRefreshFailure(lines: readonly string[]): string[] {
  return lines.filter((line) =>
    WHOAMI_LINES_KEPT_WHEN_CHATGPT_REFRESH_FAILS.some((prefix) => line.startsWith(prefix)),
  );
}

export function formatWhoamiStatus(input: {
  chatgpt?: WhoamiChatGpt | null;
  local?: WhoamiLocal | null;
  providerHealth?: string[];
}): string[] {
  const lines: string[] = [];
  const chatgpt = input.chatgpt;
  if (!chatgpt) {
    lines.push('ChatGPT: not connected (run `buddy login` to authenticate)');
  } else {
    lines.push('ChatGPT: ✅ connected');
    if (chatgpt.email) lines.push(`  Account:    ${chatgpt.email}`);
    if (chatgpt.plan) lines.push(`  Plan:       ${chatgpt.plan}`);
    if (chatgpt.fedramp) lines.push('  FedRAMP:    yes');
    if (chatgpt.model) lines.push(`  Model:      ${chatgpt.model}`);
    if (chatgpt.fallback) lines.push(`  Safe fallback: ${chatgpt.fallback}`);
  }

  lines.push(formatXaiConnectionLine());

  const local = input.local;
  if (local && (local.provider === 'ollama' || local.provider === 'lmstudio')) {
    const bits = [local.provider];
    if (local.model) bits.push(local.model);
    if (local.baseURL) bits.push(local.baseURL);
    lines.push(`Local: ${bits.join(' · ')}`);
  }

  if (input.providerHealth && input.providerHealth.length > 0) {
    lines.push(...input.providerHealth);
  }

  return lines;
}
