import path from 'node:path';
import { repositoryRoots } from '../security/tracked-secret-shell.js';
import { restrictionPath } from '../security/path-comparison.js';
import { realPathOf, rootForms } from '../security/protected-project-paths.js';
import { getWorkspaceIsolation } from '../workspace/workspace-isolation.js';
import { getNativeSandboxAdditionalPaths } from '../security/native-sandbox.js';
import { executableCandidates, executableSearch, isExecutableFile } from './command-exists.js';

// A rooted Windows path without a drive still depends on the active drive.
function fullyQualified(file: string, platform = process.platform): boolean {
  return platform === 'win32'
    ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(file)
    : path.posix.isAbsolute(file);
}

/** A bare prefix must be safe under both cmd and PowerShell lookup rules. */
export function shellRtkCandidates(cwd: string, env: NodeJS.ProcessEnv, platform = process.platform): string[] {
  const windows = platform === 'win32';
  const { searchPath, extensions: pathExt } = executableSearch(env, platform);
  const dirs = windows ? searchPath.split(';').filter(Boolean) : searchPath.split(':');
  if (!dirs.length || dirs.some(dir => !fullyQualified(dir, platform))) return [];
  if (!windows) return executableCandidates('rtk', cwd, env, platform);
  if (!fullyQualified(cwd, platform) || cwd.includes(';')) return [];
  // cmd can search cwd first. PowerShell also considers .ps1 outside PATHEXT.
  const extensions = ['.PS1', ...pathExt.split(';'), '.EXE', '.CMD', '.BAT', '.COM'];
  return executableCandidates('rtk', cwd, {
    PATH: [cwd, ...dirs].join(';'), PATHEXT: [...new Set(extensions)].join(';'),
  }, platform);
}

// Rewriting precedes shell approval. Neither the session nor the host
// checkout may supply the executable, including through npm's PATH or links.
export function trustedRtk(cwd: string, candidates: string[], mode: 'direct' | 'shell'): string | undefined {
  try {
    const workspace = getWorkspaceIsolation();
    const dirs = [cwd, process.cwd(), workspace.getActiveWorkspaceRoot(), ...workspace.getConfig().additionalAllowedPaths,
      ...getNativeSandboxAdditionalPaths()];
    const roots = [...repositoryRoots(dirs), ...dirs.flatMap(rootForms)];
    const outside = (file: string) => !/(?:^|[/\\])node_modules[/\\]\.bin(?:[/\\]|$)/i.test(file)
      && roots.every(root => !restrictionPath(file).inside(root));
    for (const candidate of candidates) {
      if (!isExecutableFile(candidate)) continue;
      if (fullyQualified(candidate) && outside(candidate)) {
        const real = realPathOf(candidate);
        if (outside(real)) return real;
      }
      // A bare "rtk" prefix uses the first match. Only a direct launch by
      // absolute path can safely skip a project shim and use a later match.
      if (mode === 'shell') return undefined;
    }
  } catch { /* An unverifiable optional helper is unavailable. */ }
  return undefined;
}
