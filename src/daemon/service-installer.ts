/**
 * Service Installer
 *
 * Installs Code Buddy daemon as a system service for persistent operation.
 * Supports:
 * - macOS: launchd (LaunchAgent plist)
 * - Linux: systemd (user service unit)
 * - Windows: NSSM-based Windows service or Task Scheduler
 *
 * Usage: `buddy daemon start --install-daemon`
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { homedir, platform } from 'os';
import { execSync } from 'child_process';
import { logger } from '../utils/logger.js';
import { isServiceReliabilityEnabled } from './service-reliability.js';
import type { LingerStatus } from './linger-diagnostic.js';

// ============================================================================
// Types
// ============================================================================

export interface ServiceInstallerConfig {
  serviceName: string;
  displayName: string;
  description: string;
  execPath: string;
  args: string[];
  workingDirectory: string;
  env?: Record<string, string>;
  port?: number;
}

export interface ServiceInstallResult {
  success: boolean;
  servicePath: string;
  platform: string;
  instructions?: string;
  error?: string;
  /** Problems the caller must show (reliable systemd unit only, e.g. linger off). */
  warnings?: string[];
}

/** Checks made before writing the reliable systemd unit (injectable for tests). */
export interface ServiceInstallerDeps {
  /** Rejects when `systemd-notify` cannot run: Type=notify would never become ready. */
  assertNotifyBinary(): Promise<void>;
  /** Read-only linger diagnosis; the installer never enables linger. */
  diagnoseLinger(): Promise<{ status: LingerStatus; instruction: string }>;
}

const defaultInstallerDeps: ServiceInstallerDeps = {
  assertNotifyBinary: async () => {
    const { probeNotifyBinary } = await import('./systemd-notifier.js');
    await probeNotifyBinary();
  },
  diagnoseLinger: async () => {
    const { diagnoseLinger } = await import('./linger-diagnostic.js');
    return diagnoseLinger();
  },
};

/**
 * systemd settings of the reliable unit (CODEBUDDY_SERVICE_RELIABILITY). The
 * stop bound covers the service's own drain (10 s) and cleanup (5 s) bounds.
 */
export const RELIABLE_SYSTEMD_LIMITS = {
  timeoutStartSec: 60,
  watchdogSec: 30,
  timeoutStopSec: 20,
  startLimitIntervalSec: 60,
  startLimitBurst: 5,
} as const;

export type ServiceControlAction = 'start' | 'stop' | 'restart';

export interface ServiceControlResult {
  success: boolean;
  action: ServiceControlAction;
  platform: string;
  error?: string;
}

// ============================================================================
// Defaults
// ============================================================================

const DEFAULT_SERVICE_NAME = 'com.codebuddy.daemon';
const DEFAULT_DISPLAY_NAME = 'Code Buddy Daemon';
const DEFAULT_DESCRIPTION = 'Code Buddy AI assistant daemon service';

function getDefaultExecPath(): string {
  try {
    return execSync('which buddy 2>/dev/null || which codebuddy 2>/dev/null || echo npx', {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'npx';
  }
}

// ============================================================================
// Service Installer
// ============================================================================

export class ServiceInstaller {
  private config: ServiceInstallerConfig;
  /** The default args start a foreground PID writer, not the daemon itself. */
  private readonly argsGiven: boolean;
  private readonly deps: ServiceInstallerDeps;

  constructor(config?: Partial<ServiceInstallerConfig>, deps: Partial<ServiceInstallerDeps> = {}) {
    this.argsGiven = Boolean(config?.args);
    this.deps = { ...defaultInstallerDeps, ...deps };
    const execPath = config?.execPath || getDefaultExecPath();
    this.config = {
      serviceName: config?.serviceName || DEFAULT_SERVICE_NAME,
      displayName: config?.displayName || DEFAULT_DISPLAY_NAME,
      description: config?.description || DEFAULT_DESCRIPTION,
      execPath,
      args: config?.args || ['daemon', 'start', '--foreground'],
      workingDirectory: config?.workingDirectory || homedir(),
      env: (() => {
        let env = config?.env;
        for (const name of ['CODEBUDDY_SECRET_BOUNDARY', 'CODEBUDDY_CRON_RELIABLE', 'CODEBUDDY_INBOUND_AUTONOMY']) {
          const value = process.env[name];
          const enabled = name === 'CODEBUDDY_CRON_RELIABLE'
            ? value === 'true' || value === '1' : value === 'true';
          if (enabled && env?.[name] === undefined) env = { ...env, [name]: value! };
        }
        return env;
      })(),
      port: config?.port || 3000,
    };
  }

  async install(): Promise<ServiceInstallResult> {
    const os = platform();
    switch (os) {
      case 'darwin':
        return this.installLaunchd();
      case 'linux':
        return this.installSystemd();
      case 'win32':
        return this.installWindows();
      default:
        return {
          success: false,
          servicePath: '',
          platform: os,
          error: `Unsupported platform: ${os}. Use 'buddy daemon start' for manual operation.`,
        };
    }
  }

  async uninstall(): Promise<ServiceInstallResult> {
    const os = platform();
    switch (os) {
      case 'darwin':
        return this.uninstallLaunchd();
      case 'linux':
        return this.uninstallSystemd();
      case 'win32':
        return this.uninstallWindows();
      default:
        return {
          success: false,
          servicePath: '',
          platform: os,
          error: `Unsupported platform: ${os}`,
        };
    }
  }

  /**
   * Start/stop/restart the installed service through the platform's service
   * manager (systemd user unit, launchd plist, Task Scheduler task). Fails
   * cleanly when the service isn't installed — install() is the only way to
   * create it.
   */
  async control(action: ServiceControlAction): Promise<ServiceControlResult> {
    const os = platform();
    const current = await this.status();
    if (!current.installed) {
      return {
        success: false,
        action,
        platform: os,
        error: `Service ${this.config.serviceName} is not installed`,
      };
    }

    try {
      switch (os) {
        case 'linux':
          execSync(`systemctl --user ${action} ${this.config.serviceName}.service`, { stdio: 'pipe' });
          return { success: true, action, platform: os };
        case 'darwin': {
          const plistPath = this.getLaunchdPlistPath();
          if (action === 'stop' || action === 'restart') {
            execSync(`launchctl unload ${plistPath} 2>/dev/null || true`, { stdio: 'pipe' });
          }
          if (action === 'start' || action === 'restart') {
            execSync(`launchctl load ${plistPath}`, { stdio: 'pipe' });
          }
          return { success: true, action, platform: os };
        }
        case 'win32': {
          if (action === 'stop' || action === 'restart') {
            execSync(`schtasks /end /tn "${this.config.serviceName}"`, { stdio: 'pipe' });
          }
          if (action === 'start' || action === 'restart') {
            execSync(`schtasks /run /tn "${this.config.serviceName}"`, { stdio: 'pipe' });
          }
          return { success: true, action, platform: os };
        }
        default:
          return { success: false, action, platform: os, error: `Unsupported platform: ${os}` };
      }
    } catch (error) {
      return {
        success: false,
        action,
        platform: os,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async status(): Promise<{ installed: boolean; running: boolean; platform: string }> {
    const os = platform();
    try {
      switch (os) {
        case 'darwin': {
          const plistPath = this.getLaunchdPlistPath();
          const exists = await fileExists(plistPath);
          if (!exists) return { installed: false, running: false, platform: os };
          const output = execSync(`launchctl list ${this.config.serviceName} 2>/dev/null || true`, {
            encoding: 'utf8',
          });
          return { installed: true, running: output.includes('PID'), platform: os };
        }
        case 'linux': {
          const unitPath = this.getSystemdUnitPath();
          const exists = await fileExists(unitPath);
          if (!exists) return { installed: false, running: false, platform: os };
          const output = execSync(
            `systemctl --user is-active ${this.config.serviceName}.service 2>/dev/null || true`,
            { encoding: 'utf8' }
          );
          return { installed: true, running: output.trim() === 'active', platform: os };
        }
        case 'win32': {
          const taskOutput = execSync(
            `schtasks /query /tn "${this.config.serviceName}" 2>nul || echo NOT_FOUND`,
            { encoding: 'utf8' }
          );
          const installed = !taskOutput.includes('NOT_FOUND');
          return { installed, running: taskOutput.includes('Running'), platform: os };
        }
        default:
          return { installed: false, running: false, platform: os };
      }
    } catch {
      return { installed: false, running: false, platform: os };
    }
  }

  // --------------------------------------------------------------------------
  // macOS: launchd
  // --------------------------------------------------------------------------

  private getLaunchdPlistPath(): string {
    return path.join(homedir(), 'Library', 'LaunchAgents', `${this.config.serviceName}.plist`);
  }

  private async installLaunchd(): Promise<ServiceInstallResult> {
    const plistPath = this.getLaunchdPlistPath();
    const dir = path.dirname(plistPath);
    await fs.mkdir(dir, { recursive: true });

    const envEntries = this.config.env
      ? Object.entries(this.config.env)
          .map(([k, v]) => `      <key>${k}</key>\n      <string>${v}</string>`)
          .join('\n')
      : '';

    const envBlock = envEntries
      ? `    <key>EnvironmentVariables</key>\n    <dict>\n${envEntries}\n    </dict>`
      : '';

    const permanentRefusal = process.env.CODEBUDDY_DAEMON_RESTART_GUARD === 'true'
      || this.config.env?.CODEBUDDY_SECRET_BOUNDARY === 'true'
      || ['true', '1'].includes(this.config.env?.CODEBUDDY_CRON_RELIABLE ?? '');
    // launchd has no RestartPreventExitStatus. Translate only EX_CONFIG (78)
    // to success and forward termination to the owned child.
    const launchArgs = permanentRefusal ? [
      '/bin/sh', '-c',
      `"$@" & child=$!; trap 'kill -TERM "$child" 2>/dev/null; wait "$child"; exit 0' TERM INT; wait "$child"; status=$?; if [ "$status" -eq 78 ]; then exit 0; fi; exit "$status"`,
      'codebuddy-service', this.config.execPath, ...this.config.args,
    ] : [this.config.execPath, ...this.config.args];
    const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${this.config.serviceName}</string>
    <key>ProgramArguments</key>
    <array>
${launchArgs.map(a => `        <string>${xml(a)}</string>`).join('\n')}
    </array>
    <key>WorkingDirectory</key>
    <string>${this.config.workingDirectory}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
${permanentRefusal
    ? '    <dict>\n        <key>SuccessfulExit</key>\n        <false/>\n    </dict>' : '    <true/>'}
    <key>StandardOutPath</key>
    <string>${path.join(homedir(), '.codebuddy', 'daemon', 'codebuddy.log')}</string>
    <key>StandardErrorPath</key>
    <string>${path.join(homedir(), '.codebuddy', 'daemon', 'codebuddy-error.log')}</string>
${envBlock}
</dict>
</plist>`;

    await fs.writeFile(plistPath, plist, 'utf8');
    logger.info(`Wrote launchd plist to ${plistPath}`);

    try {
      execSync(`launchctl load ${plistPath}`, { stdio: 'pipe' });
    } catch {
      logger.warn('launchctl load failed — service may need manual loading');
    }

    return {
      success: true,
      servicePath: plistPath,
      platform: 'darwin',
      instructions: `Service installed. Run 'launchctl load ${plistPath}' to start, or it will start on next login.`,
    };
  }

  private async uninstallLaunchd(): Promise<ServiceInstallResult> {
    const plistPath = this.getLaunchdPlistPath();
    try {
      execSync(`launchctl unload ${plistPath} 2>/dev/null`, { stdio: 'pipe' });
    } catch {
      // Already unloaded
    }
    try {
      await fs.unlink(plistPath);
    } catch {
      // Already removed
    }
    return { success: true, servicePath: plistPath, platform: 'darwin' };
  }

  // --------------------------------------------------------------------------
  // Linux: systemd
  // --------------------------------------------------------------------------

  private getSystemdUnitPath(): string {
    return path.join(homedir(), '.config', 'systemd', 'user', `${this.config.serviceName}.service`);
  }

  private async installSystemd(): Promise<ServiceInstallResult> {
    const unitPath = this.getSystemdUnitPath();
    const reliable = isServiceReliabilityEnabled();
    const warnings: string[] = [];
    if (reliable) {
      try {
        await this.deps.assertNotifyBinary();
      } catch (error) {
        // Refuse before writing anything: a Type=notify unit could never report ready.
        return {
          success: false,
          servicePath: unitPath,
          platform: 'linux',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const dir = path.dirname(unitPath);
    await fs.mkdir(dir, { recursive: true });

    const serviceEnv = reliable
      ? { ...this.config.env, CODEBUDDY_SERVICE_RELIABILITY: 'true' }
      : this.config.env;
    const envLines = serviceEnv
      ? Object.entries(serviceEnv)
          .map(([k, v]) => `Environment="${k}=${v}"`)
          .join('\n')
      : '';

    // The reliable unit already caps restarts (RELIABLE_SYSTEMD_LIMITS, same
    // 60 s / 5 bound), so this opt-in only shapes the historical unit.
    const restartLimit = process.env.CODEBUDDY_SYSTEMD_RESTART_LIMIT === 'true'
      ? 'StartLimitIntervalSec=60\nStartLimitBurst=5\n'
      : '';

    // Opt-in restart-loop guard (T4.1). User units do not inherit the shell
    // environment, so the switch is written into the unit. Exit 78 always
    // prevents restart, including when the private-home bootstrap refuses.
    const restartGuard = process.env.CODEBUDDY_DAEMON_RESTART_GUARD === 'true'
      ? 'Environment=CODEBUDDY_DAEMON_RESTART_GUARD=true\n'
      : '';

    const unit = reliable ? this.reliableSystemdUnit(envLines, restartGuard) : `[Unit]
Description=${this.config.description}
After=network.target
${restartLimit}
[Service]
Type=simple
ExecStart=${this.config.execPath} ${this.config.args.join(' ')}
WorkingDirectory=${this.config.workingDirectory}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=78
${restartGuard}${envLines}

[Install]
WantedBy=default.target
`;

    await fs.writeFile(unitPath, unit, 'utf8');
    logger.info(`Wrote systemd unit to ${unitPath}`);

    // Enabling linger is an explicit opt-in; without it the reliable mode only
    // diagnoses linger (read-only) and warns.
    if (process.env.CODEBUDDY_SYSTEMD_LINGER === 'true') {
      try {
        execSync('loginctl enable-linger', { stdio: 'pipe' });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(`loginctl enable-linger failed: ${reason}`);
        return { success: false, servicePath: unitPath, platform: 'linux', error: `Systemd unit was written, but linger failed: ${reason}` };
      }
    }

    if (reliable) {
      const linger = await this.deps.diagnoseLinger();
      if (linger.status !== 'enabled') {
        const warning = `Linger is ${linger.status} for this user: the user service stops at logout and does not start at boot until it is enabled. ${linger.instruction}`;
        logger.warn(warning);
        warnings.push(warning);
      }
    }
    const withWarnings = warnings.length > 0 ? { warnings } : {};

    try {
      execSync('systemctl --user daemon-reload', { stdio: 'pipe' });
      execSync(`systemctl --user enable ${this.config.serviceName}.service`, { stdio: 'pipe' });
      execSync(`systemctl --user start ${this.config.serviceName}.service`, { stdio: 'pipe' });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`systemctl commands failed: ${reason}`);
      return {
        success: false,
        servicePath: unitPath,
        platform: 'linux',
        error: `Systemd unit was written, but systemctl failed: ${reason}`,
        ...withWarnings,
      };
    }

    return {
      success: true,
      servicePath: unitPath,
      platform: 'linux',
      instructions: `Service installed. Run 'systemctl --user status ${this.config.serviceName}' to check.`,
      ...withWarnings,
    };
  }

  /**
   * Unit of the reliable mode: the process reports READY=1 only once its
   * components run, systemd kills it if the heartbeat stops (frozen or
   * unhealthy), the stop is bounded and reaches every child of the cgroup, and
   * restarts are capped at 5 per 60 s.
   */
  private reliableSystemdUnit(envLines: string, restartGuard = ''): string {
    const limits = RELIABLE_SYSTEMD_LIMITS;
    // Without explicit args, run `daemon __run__`: it is the entry point that
    // hosts the reliable service (READY=1, watchdog, bounded stop); the default
    // `daemon start --foreground` keeps the historical, non-notifying path.
    const args = this.argsGiven ? this.config.args : ['daemon', '__run__', '--port', String(this.config.port)];
    return `[Unit]
Description=${this.config.description}
After=network.target
StartLimitIntervalSec=${limits.startLimitIntervalSec}
StartLimitBurst=${limits.startLimitBurst}

[Service]
Type=notify
NotifyAccess=all
ExecStart=${this.config.execPath} ${args.join(' ')}
WorkingDirectory=${this.config.workingDirectory}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=78
TimeoutStartSec=${limits.timeoutStartSec}
TimeoutStopSec=${limits.timeoutStopSec}
WatchdogSec=${limits.watchdogSec}
KillMode=control-group
${restartGuard}${envLines}

[Install]
WantedBy=default.target
`;
  }

  private async uninstallSystemd(): Promise<ServiceInstallResult> {
    const unitPath = this.getSystemdUnitPath();
    try {
      execSync(`systemctl --user stop ${this.config.serviceName}.service 2>/dev/null`, { stdio: 'pipe' });
      execSync(`systemctl --user disable ${this.config.serviceName}.service 2>/dev/null`, { stdio: 'pipe' });
    } catch {
      // Already stopped/disabled
    }
    try {
      await fs.unlink(unitPath);
      execSync('systemctl --user daemon-reload', { stdio: 'pipe' });
    } catch {
      // Already removed
    }
    return { success: true, servicePath: unitPath, platform: 'linux' };
  }

  // --------------------------------------------------------------------------
  // Windows: Task Scheduler
  // --------------------------------------------------------------------------

  private async installWindows(): Promise<ServiceInstallResult> {
    const taskName = this.config.serviceName;
    const cmd = `${this.config.execPath} ${this.config.args.join(' ')}`;

    try {
      execSync(
        `schtasks /create /tn "${taskName}" /tr "${cmd}" /sc onlogon /rl highest /f`,
        { stdio: 'pipe' }
      );
      // Start immediately
      execSync(`schtasks /run /tn "${taskName}"`, { stdio: 'pipe' });
    } catch {
      logger.warn('schtasks commands failed — service may need manual creation');
    }

    return {
      success: true,
      servicePath: taskName,
      platform: 'win32',
      instructions: `Task '${taskName}' created. It will run on logon. Use 'schtasks /query /tn "${taskName}"' to check.`,
    };
  }

  private async uninstallWindows(): Promise<ServiceInstallResult> {
    const taskName = this.config.serviceName;
    try {
      execSync(`schtasks /delete /tn "${taskName}" /f 2>nul`, { stdio: 'pipe' });
    } catch {
      // Already removed
    }
    return { success: true, servicePath: taskName, platform: 'win32' };
  }
}

// ============================================================================
// Helpers
// ============================================================================

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Singleton
// ============================================================================

let installerInstance: ServiceInstaller | null = null;

export function getServiceInstaller(config?: Partial<ServiceInstallerConfig>): ServiceInstaller {
  if (!installerInstance) {
    installerInstance = new ServiceInstaller(config);
  }
  return installerInstance;
}

export function resetServiceInstaller(): void {
  installerInstance = null;
}
