/**
 * Authentication slash command handlers — Phase d.23.
 *
 * - `/login chatgpt` — opens the browser, runs the OAuth Authorization
 *   Code + PKCE flow against `auth.openai.com`, persists tokens to
 *   `~/.codebuddy/codex-auth.json`, displays email/plan.
 * - `/logout chatgpt` — wipes the credential file.
 * - `/whoami` — shows the current ChatGPT auth state (email, plan,
 *   FedRAMP marker) or "Anonymous".
 *
 * `chatgpt` and `xai` share this path with the CLI (`buddy login`).
 * Gemini and Anthropic still use API-key env vars.
 */

import { existsSync } from 'node:fs';
import { ChatEntry } from '../../agent/codebuddy-agent.js';
import type { CommandHandlerResult } from './branch-handlers.js';
import {
  clearCodexCredentials,
  getChatGptAuth,
  getLastChatGptRefreshFailure,
  describeChatGptRefreshFailure,
  hasCodexCredentials,
  getCodexAuthFilePath,
} from '../../providers/codex-oauth.js';
import {
  CHATGPT_OAUTH_DEFAULT_MODEL,
  CHATGPT_OAUTH_SAFE_FALLBACK_MODEL,
  discoverChatGptModels,
  selectChatGptOAuthModel,
} from '../../providers/chatgpt-models.js';

import { loginChatGptWithBrowser } from '../login-chatgpt.js';
import { isXaiLoginProvider, loginXai, XAI_LOGIN_FAILED } from '../login-xai.js';
import { announcesSlashFailure, failureFlag } from '../slash-failure.js';
import { chatGptProfileLoginHint, formatXaiConnectionLine } from '../whoami-status.js';

function makeEntry(content: string): ChatEntry {
  return {
    type: 'assistant',
    content,
    timestamp: new Date(),
  };
}

function describeProvider(args: string[]): 'chatgpt' | 'xai' | 'unknown' {
  const raw = (args[0] ?? 'chatgpt').toLowerCase().trim();
  if (raw === '' || raw === 'chatgpt' || raw === 'codex' || raw === 'openai') {
    return 'chatgpt';
  }
  if (isXaiLoginProvider(raw)) return 'xai';
  return 'unknown';
}

function rejectUnknownProvider(name: string | undefined): string[] {
  return [
    `Unknown provider: "${name}". Supported: \`chatgpt\`, \`xai\`.`,
    'Other providers (Gemini, Anthropic) authenticate via API key env vars.',
  ];
}

async function appendModelStatus(
  lines: string[],
  auth: NonNullable<Awaited<ReturnType<typeof getChatGptAuth>>>,
): Promise<void> {
  const catalog = await discoverChatGptModels(auth);
  const model = selectChatGptOAuthModel(CHATGPT_OAUTH_DEFAULT_MODEL, catalog);
  lines.push(`   Model:   ${model}`);
  if (!catalog) {
    lines.push(`   Discovery unavailable; safe fallback: ${CHATGPT_OAUTH_SAFE_FALLBACK_MODEL}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// /login [provider]
// ─────────────────────────────────────────────────────────────────────

export async function handleLogin(args: string[]): Promise<CommandHandlerResult> {
  const provider = describeProvider(args);
  const lines: string[] = [];
  let loginFailed = false;

  if (provider === 'xai') {
    const code = args.slice(1).join(' ').trim();
    try {
      await loginXai({
        stdout: (message) => lines.push(message),
        error: (message) => lines.push(message),
        ...(code ? { code } : {}),
      });
    } catch (err) {
      loginFailed = true;
      if ((err as { code?: string }).code !== XAI_LOGIN_FAILED) {
        lines.push('❌ Login failed');
        lines.push(`   ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const text = lines.join('\n');
    return {
      handled: true,
      ...(loginFailed || announcesSlashFailure(text) ? { failed: true } : {}),
      entry: makeEntry(text),
    };
  }

  if (provider !== 'chatgpt') {
    lines.push(...rejectUnknownProvider(args[0]));
    const text = lines.join('\n');
    return { handled: true, ...failureFlag(text), entry: makeEntry(text) };
  }

  lines.push('🔐 ChatGPT login');
  lines.push('='.repeat(50));
  lines.push('');

  try {
    // Same path as `buddy login`: prerequisite check first, manual URL kept.
    const auth = await loginChatGptWithBrowser({
      stdout: (message) => lines.push(message),
      warn: (message) => lines.push(`⚠️ ${message}`),
    });
    lines.push('✅ Authenticated successfully');
    if (auth.email) lines.push(`   Account: ${auth.email}`);
    if (auth.plan_type) lines.push(`   Plan:    ${auth.plan_type}`);
    if (auth.is_fedramp) lines.push(`   FedRAMP: yes`);
    await appendModelStatus(lines, auth);
    lines.push('');
    lines.push(`Tokens stored at: ${getCodexAuthFilePath()}`);
    lines.push(`Use ${CHATGPT_OAUTH_DEFAULT_MODEL} or another model exposed by your ChatGPT account.`);
  } catch (err) {
    loginFailed = true;
    lines.push('❌ Login failed');
    lines.push(`   ${err instanceof Error ? err.message : String(err)}`);
    lines.push('');
    lines.push('Run `/login chatgpt` again to retry.');
  }

  const text = lines.join('\n');
  return {
    handled: true,
    ...(loginFailed || announcesSlashFailure(text) ? { failed: true } : {}),
    entry: makeEntry(text),
  };
}

// ─────────────────────────────────────────────────────────────────────
// /logout [provider]
// ─────────────────────────────────────────────────────────────────────

export async function handleLogout(args: string[]): Promise<CommandHandlerResult> {
  const provider = describeProvider(args);
  const lines: string[] = [];

  if (provider === 'xai') {
    const { clearXaiCredentials, getXaiAuthFilePath, hasXaiCredentials } = await import(
      '../../providers/xai-oauth.js'
    );
    if (!existsSync(getXaiAuthFilePath()) && !hasXaiCredentials()) {
      lines.push('No xAI credentials on disk — already logged out.');
      return { handled: true, ...failureFlag(lines.join('\n')), entry: makeEntry(lines.join('\n')) };
    }
    clearXaiCredentials();
    lines.push(`✅ xAI credentials cleared (${getXaiAuthFilePath()})`);
    lines.push('Run `/login xai` to authenticate again.');
    return { handled: true, entry: makeEntry(lines.join('\n')) };
  }

  if (provider !== 'chatgpt') {
    lines.push(...rejectUnknownProvider(args[0]));
    return { handled: true,
    ...failureFlag(lines.join('\n')), entry: makeEntry(lines.join('\n')) };
  }

  if (!hasCodexCredentials()) {
    lines.push('No ChatGPT credentials on disk — already logged out.');
    return { handled: true,
    ...failureFlag(lines.join('\n')), entry: makeEntry(lines.join('\n')) };
  }

  clearCodexCredentials();
  lines.push('✅ ChatGPT credentials cleared');
  lines.push(`   Removed: ${getCodexAuthFilePath()}`);
  lines.push('Run `/login chatgpt` to authenticate again.');

  return { handled: true,
  ...failureFlag(lines.join('\n')), entry: makeEntry(lines.join('\n')) };
}

// ─────────────────────────────────────────────────────────────────────
// /whoami
// ─────────────────────────────────────────────────────────────────────

export async function handleWhoami(): Promise<CommandHandlerResult> {
  const lines: string[] = [];
  lines.push('Authentication status');
  lines.push('='.repeat(50));
  lines.push(formatXaiConnectionLine());
  let hardFailed = false;

  if (!hasCodexCredentials()) {
    lines.push('ChatGPT: not connected (run `/login chatgpt`)');
    const hint = chatGptProfileLoginHint();
    if (hint) lines.push(hint);
  } else {
    try {
      const auth = await getChatGptAuth();
      if (!auth) {
        hardFailed = true;
        const refreshFailure = getLastChatGptRefreshFailure();
        if (refreshFailure) {
          lines.push('ChatGPT: token refresh failed.');
          lines.push(`  ${describeChatGptRefreshFailure(refreshFailure)}`);
        } else {
          lines.push('ChatGPT: token unreadable (file present but no access_token).');
          lines.push('  Try `/logout chatgpt` then `/login chatgpt`.');
        }
      } else {
        lines.push('ChatGPT: ✅ connected');
        if (auth.email) lines.push(`  Account: ${auth.email}`);
        if (auth.plan_type) lines.push(`  Plan:    ${auth.plan_type}`);
        if (auth.is_fedramp) lines.push(`  FedRAMP: yes`);
        await appendModelStatus(lines, auth);
      }
    } catch (err) {
      hardFailed = true;
      lines.push('ChatGPT: ⚠️  error reading credentials');
      lines.push(`  ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const text = lines.join('\n');
  if (hardFailed) return { handled: true, failed: true, entry: makeEntry(text) };
  return { handled: true, ...failureFlag(text), entry: makeEntry(text) };
}
