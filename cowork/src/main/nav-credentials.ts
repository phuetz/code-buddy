import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, fstatSync, ftruncateSync, lstatSync, mkdtempSync, openSync, renameSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';

export function windowsPowerShell(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot || env.WINDIR;
  if (!root || !/^[a-z]:[\\/]/i.test(root) || !win32.isAbsolute(root)) {
    throw new Error('Invalid Windows root');
  }
  return win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Only the empty staging file is visible while PowerShell runs.
async function restrictWindowsFile(path: string): Promise<void> {
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
    Set-Acl -LiteralPath $env:NAV_FILE -AclObject $acl
    $actual = Get-Acl -LiteralPath $env:NAV_FILE
    $rules = $actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
        $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) { exit 1 }
  `;
  await promisify(execFile)(windowsPowerShell(process.env),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, NAV_FILE: path }, windowsHide: true, timeout: 5000 });
}

function ownsEntry(fd: number, path: string): boolean {
  const file = fstatSync(fd, { bigint: true });
  const entry = lstatSync(path, { bigint: true });
  return entry.isFile() && file.nlink === 1n && file.dev === entry.dev && file.ino === entry.ino;
}

// Keep failed attempts empty and outside the profile. Never sweep another instance's files.
function retire(fd: number, path: string): void {
  ftruncateSync(fd, 0);
  if (!ownsEntry(fd, path)) return;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'nav-retired-'));
    renameSync(path, join(dir, 'empty'));
  } catch {
    // The profile and OS temp directory may be on different volumes.
    if (!ownsEntry(fd, path)) return;
    const local = mkdtempSync(join(dirname(path), '.nav-retired-'));
    renameSync(path, join(local, 'empty'));
  }
}

export class PublicationError extends Error {}

export async function publishNavCredentials(
  profile: string, port: number, token: string, current: () => boolean = () => true,
): Promise<void> {
  await setImmediate();
  if (!current()) return;
  let stage = 'profile access';
  try {
    const dir = lstatSync(profile);
    if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o022)))) {
      stage = 'unsafe profile (check owner and write permissions)';
      throw new Error();
    }
    const path = join(profile, `nav-status-${port}.json`);
    const staging = path + '.' + randomBytes(16).toString('hex');
    stage = 'exclusive creation';
    const fd = openSync(staging, 'wx', 0o600);
    let published = false;
    try {
      if (process.platform === 'win32') {
        stage = 'Windows ACL verification';
        await restrictWindowsFile(staging);
      }
      // No await between the generation check and the atomic replacement.
      if (!current()) return;
      stage = 'staging identity';
      if (!ownsEntry(fd, staging)) throw new Error();
      stage = 'write';
      writeFileSync(fd, JSON.stringify({ port, token }));
      stage = 'rename';
      renameSync(staging, path);
      published = true;
    } finally {
      try {
        if (!published) retire(fd, staging);
      } catch {
        stage += ' and staging cleanup';
        throw new Error();
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // Never propagate parser, subprocess or filesystem messages containing user data.
    throw new PublicationError(stage);
  }
}
