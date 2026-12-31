import { InvalidArgumentError, type Command } from 'commander';

export const CLI_PERMISSION_MODES = [
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
] as const;

export type CliPermissionMode = (typeof CLI_PERMISSION_MODES)[number];

export function isCliPermissionMode(value: unknown): value is CliPermissionMode {
  return typeof value === 'string'
    && (CLI_PERMISSION_MODES as readonly string[]).includes(value);
}

export function parseCliPermissionMode(value: string): CliPermissionMode {
  if (isCliPermissionMode(value)) return value;
  throw new InvalidArgumentError(
    `expected one of ${CLI_PERMISSION_MODES.join(', ')} (received ${JSON.stringify(value)})`,
  );
}

/**
 * Legacy `--security-mode` / `/security mode` names, mapped onto the permission
 * mode that the approval gates really consult. No alias removes a barrier:
 * `full-auto` only accepts workspace edits like `acceptEdits`; sandboxed shell
 * commands already run without a prompt, and commands outside the sandbox,
 * network and destructive effects still ask.
 */
export const SECURITY_MODE_ALIASES = {
  suggest: 'default',
  'auto-edit': 'acceptEdits',
  'full-auto': 'acceptEdits',
} as const satisfies Record<string, CliPermissionMode>;

export type SecurityModeAlias = keyof typeof SECURITY_MODE_ALIASES;

export function isSecurityModeAlias(value: unknown): value is SecurityModeAlias {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SECURITY_MODE_ALIASES, value);
}

export function parseCliSecurityMode(value: string): SecurityModeAlias {
  if (isSecurityModeAlias(value)) return value;
  throw new InvalidArgumentError(
    `expected one of ${Object.keys(SECURITY_MODE_ALIASES).join(', ')} (received ${JSON.stringify(value)}); ` +
      `use --permission-mode ${CLI_PERMISSION_MODES.join('|')} for the other modes`,
  );
}

/**
 * Commander delegates tokens after a subcommand to that command, so a root
 * option written in the natural trailing position is otherwise rejected by
 * the child. Move only this global option ahead of the command while keeping
 * `--` as the standard escape hatch for literal prompt/argument text.
 */
export function hoistPermissionModeOption(argv: readonly string[]): string[] {
  const executablePrefix = argv.slice(0, 2);
  const tokens = argv.slice(2);
  const hoisted: string[] = [];
  const remaining: string[] = [];

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--') {
      remaining.push(...tokens.slice(index));
      break;
    }
    if (token?.startsWith('--permission-mode=')) {
      hoisted.push(token);
      continue;
    }
    if (token === '--permission-mode') {
      hoisted.push(token);
      const value = tokens[index + 1];
      if (value !== undefined && value !== '--' && !value.startsWith('-')) {
        hoisted.push(value);
        index += 1;
      }
      continue;
    }
    if (token !== undefined) remaining.push(token);
  }

  return [...executablePrefix, ...hoisted, ...remaining];
}

/** Apply the root posture to every action, including lazily re-parsed trees. */
export function installPermissionModeActionHook(
  program: Command,
  applyMode: (mode: CliPermissionMode) => Promise<void> | void,
): void {
  let appliedMode: CliPermissionMode | undefined;
  program.hook('preAction', async (_thisCommand, actionCommand) => {
    const options = actionCommand.optsWithGlobals();
    // A legacy security mode maps onto a permission mode. An explicit
    // --permission-mode still wins, and shell/network/destructive effects keep
    // their own guards.
    const mode = options.permissionMode
      ?? (isSecurityModeAlias(options.securityMode) ? SECURITY_MODE_ALIASES[options.securityMode] : undefined);
    if (options.dangerouslySkipPermissions || options.autoApprove || options.yolo ||
        mode === 'bypassPermissions' || mode === 'dontAsk') {
      const { isPermissionBypassDisabled } = await import('../config/managed-settings.js');
      if (isPermissionBypassDisabled()) {
        actionCommand.error('Permission bypass refused by managed policy (disableBypassPermissions).');
      }
    }
    if (!isCliPermissionMode(mode) || mode === appliedMode) return;
    await applyMode(mode);
    appliedMode = mode;
  });
}
