import type { ChildProcess } from 'node:child_process';
import { CLIENT_RUNTIME } from '../../config/client-runtime.js';

const LAUNCH_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES',
  'TERM', 'COLORTERM', 'NO_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
]);

export function advisorEnvironment(parent: NodeJS.ProcessEnv, providerKeys: readonly string[] = []): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(parent).filter(([key, value]) =>
    value !== undefined && (LAUNCH_ENV_KEYS.has(key.toUpperCase()) || providerKeys.includes(key.toUpperCase()))));
}

/** Arm escalation once, and cancel it as soon as the direct child is reaped. */
export function childStopper(child: ChildProcess, graceMs: number): () => void {
  const policy = CLIENT_RUNTIME.advisorProcess;
  let stopping = false;
  const running = () => child.exitCode == null && child.signalCode == null;
  return () => {
    if (stopping || !running()) return;
    stopping = true;
    child.kill(policy.stopSignal as NodeJS.Signals);
    const timer = setTimeout(() => {
      if (running()) child.kill(policy.forceSignal as NodeJS.Signals);
    }, graceMs);
    timer.unref();
    child.once('close', () => clearTimeout(timer));
  };
}
