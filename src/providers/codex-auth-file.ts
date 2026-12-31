import { homedir } from 'node:os';
import path from 'node:path';
import { readJsonAtomicSyncReadOnly } from '../utils/atomic-write.js';
import { getCodeBuddyHome } from '../utils/codebuddy-home.js';

const CODEX_AUTH_FILE = 'codex-auth.json';

export function getCodexProfileAuthPath(env = process.env, fallbackHome?: string): string {
  return path.join(getCodeBuddyHome(env, { fallbackHome, legacyAlias: false }), CODEX_AUTH_FILE);
}

export function usesDistinctCodexProfile(): boolean {
  const defaultPath = path.join(homedir(), '.codebuddy', CODEX_AUTH_FILE);
  return path.resolve(getCodexProfileAuthPath()) !== path.resolve(defaultPath);
}

export function hasCodexProfileCredentials(file = getCodexProfileAuthPath()): boolean {
  const auth = readJsonAtomicSyncReadOnly<{ tokens?: { access_token?: unknown } } | null>(file);
  const token = auth.status === 'ok' ? auth.value?.tokens?.access_token : undefined;
  return typeof token === 'string' && token.length > 0;
}

export function hasFleetCodexCredentials(): boolean {
  return hasCodexProfileCredentials(process.env.CODEBUDDY_CODEX_AUTH_PATH?.trim() || undefined);
}
