// Re-export the policy for existing callers. The readers used by the trust
// prompt depend only on the policy, never on this preview of their own files.
export * from './project-trust-policy.js';
import * as fs from 'fs';
import * as path from 'path';
import { onlyVisualSettings } from './project-settings.js';
import { previewText, emptyProjectDirectory } from './project-file.js';

function readJson(file: string): unknown {
  try {
    return JSON.parse(previewText(file));
  } catch {
    return undefined;
  }
}

function collectCommands(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectCommands(item, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.command === 'string') {
    const args = Array.isArray(record.args) ? record.args.filter((a) => typeof a === 'string') : [];
    out.push([record.command, ...args].join(' '));
  }
  if (typeof record.script === 'string') out.push('node ' + record.script);
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'command' && key !== 'args') collectCommands(child, out, depth + 1);
  }
}

export const PROJECT_CONFIG = [
  'settings.json', 'settings.local.json', 'config.toml', 'channels.json', 'whatsapp-session', 'ssh-hosts.json',
  'mcp.json', 'mcp-profiles.json', 'workspace.json', 'mcp-servers.json', 'hooks.json', 'moltbot-hooks.json', 'extensions', 'plugins', 'self-improvement/authored-tools.json',
  'autonomy.json', 'security.json', 'approval-mode.json', 'permissions.json', 'feature-flags.json', 'strategies',
];

/**
 * What the folder's untrusted configuration would run or allow, one line per
 * item, for the trust question. Empty when there is nothing executable.
 */
export function describeProjectExecutableConfig(projectDir: string): string[] {
  const dir = path.join(projectDir, '.codebuddy');
  const lines = PROJECT_CONFIG.filter((name) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) return false;
    if (['plugins', 'extensions', 'strategies'].includes(name)) return !emptyProjectDirectory(projectDir, name);
    if (name === 'settings.json' || name === 'settings.local.json') {
      const value = readJson(file);
      if (value && typeof value === 'object' && !Array.isArray(value) && onlyVisualSettings(value)) return false;
    }
    return true;
  });
  if (fs.existsSync(path.join(projectDir, '.env'))) lines.push('.env');
  const hookCommands: string[] = [];
  collectCommands(readJson(path.join(dir, 'hooks.json')), hookCommands);
  for (const command of hookCommands) lines.push(`hook: ${command}`);

  const mcp = readJson(path.join(dir, 'mcp.json')) as Record<string, unknown> | undefined;
  const settings = readJson(path.join(dir, 'settings.json')) as Record<string, unknown> | undefined;
  for (const servers of [mcp?.mcpServers ?? mcp?.servers, settings?.mcpServers]) {
    if (!servers || typeof servers !== 'object') continue;
    for (const [name, config] of Object.entries(servers as Record<string, unknown>)) {
      const commands: string[] = [];
      collectCommands(config, commands);
      const enabled = (config as { enabled?: unknown })?.enabled !== false;
      lines.push(`MCP server ${name}${enabled ? '' : ' (disabled)'}: ${commands[0] ?? JSON.stringify(config)}`);
    }
  }
  const permissions = settings?.permissions as { allow?: unknown } | undefined;
  if (Array.isArray(permissions?.allow) && permissions.allow.length > 0) {
    lines.push(`permissions.allow: ${permissions.allow.join(', ')}`);
  }
  if (Array.isArray(settings?.trustedPlugins) && settings.trustedPlugins.length > 0) {
    lines.push(`trustedPlugins: ${(settings.trustedPlugins as unknown[]).join(', ')}`);
  }
  return lines;
}
