import { checkAutomaticNetwork } from '../providers/model-egress.js';
/**
 * Install a PluginManager plugin from a git repository (`/plugins install
 * owner/repo --ref v1.2.0`).
 *
 * The repository is cloned into a staging directory next to the plugin
 * directory, checked out at the requested ref, validated (manifest.json +
 * index.js) and moved to `<pluginDir>/<manifest.id>`. The exact commit is
 * recorded in `.codebuddy-install.json`. Nothing is trusted automatically:
 * the PluginManager trust gate still decides whether the code runs.
 */

import { execFile } from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import { pathToFileURL } from 'url';
import { validateManifest, type PluginManifest } from './types.js';
import { withGitSafety } from '../utils/git-safety.js';

export const GIT_INSTALL_RECORD = '.codebuddy-install.json';

export type GitRunner = (args: string[], cwd?: string) => Promise<string>;

export interface GitPluginInstallOptions {
  /** `owner/repo` (GitHub), an https:// or file:// URL, or an absolute path to a local repository. */
  source: string;
  /** Tag, branch or commit; default branch when omitted. */
  ref?: string;
  /** PluginManager directory (`<cwd>/.codebuddy/plugins` by default). */
  pluginDir: string;
  /** Injectable for tests; defaults to the `git` binary. */
  runGit?: GitRunner;
}

export interface GitPluginInstallResult {
  pluginId: string;
  name: string;
  version: string;
  path: string;
  url: string;
  ref?: string;
  commit: string;
}

const OWNER_REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/;
const SAFE_REF = /^[A-Za-z0-9._/-]{1,200}$/;

/** True when an install argument designates a git source rather than a marketplace id. */
export function isGitPluginSource(source: string): boolean {
  return (
    OWNER_REPO.test(source) ||
    source.startsWith('https://') ||
    source.startsWith('file://') ||
    path.isAbsolute(source)
  );
}

/** Map an install argument to the URL handed to `git clone`. Throws on anything else. */
export function resolveGitPluginUrl(source: string): string {
  if (source.startsWith('-')) {
    throw new Error(`Invalid plugin source "${source}"`);
  }
  const ownerRepo = OWNER_REPO.exec(source);
  if (ownerRepo && !source.startsWith('/')) {
    const owner = ownerRepo[1]!;
    const repo = ownerRepo[2]!;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      throw new Error(`Invalid plugin source "${source}"`);
    }
    return `https://github.com/${owner}/${repo}.git`;
  }
  if (source.startsWith('https://') || source.startsWith('file://')) {
    return source;
  }
  if (path.isAbsolute(source)) {
    return pathToFileURL(source).href;
  }
  throw new Error(
    `Unsupported plugin source "${source}". Use owner/repo, an https:// or file:// URL, or an absolute path.`,
  );
}

export function validateGitRef(ref: string): void {
  if (!SAFE_REF.test(ref) || ref.startsWith('-') || ref.includes('..') || ref.endsWith('/')) {
    throw new Error(`Invalid git ref "${ref}"`);
  }
}

const defaultRunGit: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      withGitSafety(process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args, cwd),
      {
        cwd,
        timeout: 120_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message).trim().split('\n').slice(-3).join(' ');
          reject(new Error(`git ${args[0]} failed: ${detail}`));
          return;
        }
        resolve(String(stdout));
      },
    );
  });

async function resolveCommit(runGit: GitRunner, repoDir: string, ref: string): Promise<string> {
  for (const candidate of [ref, `origin/${ref}`]) {
    try {
      const sha = (await runGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], repoDir)).trim();
      if (sha) return sha;
    } catch {
      // try the next candidate
    }
  }
  throw new Error(`Ref "${ref}" not found in the repository`);
}

export async function installPluginFromGit(options: GitPluginInstallOptions): Promise<GitPluginInstallResult> {
  checkAutomaticNetwork('plugin download');
  const runGit = options.runGit ?? defaultRunGit;
  const url = resolveGitPluginUrl(options.source.trim());
  if (options.ref !== undefined) validateGitRef(options.ref);

  const pluginDir = path.resolve(options.pluginDir);
  // Staging lives beside the plugin directory so discover() never scans it,
  // and on the same filesystem so the final move is a rename.
  const parent = path.dirname(pluginDir);
  await fs.ensureDir(parent);
  const staging = await fs.mkdtemp(path.join(parent, '.plugin-'));

  try {
    await runGit(['clone', '--quiet', '--', url, staging]);
    if (options.ref !== undefined) {
      const sha = await resolveCommit(runGit, staging, options.ref);
      await runGit(['checkout', '--quiet', '--detach', sha], staging);
    }
    const commit = (await runGit(['rev-parse', 'HEAD'], staging)).trim();

    const manifestPath = path.join(staging, 'manifest.json');
    if (!(await fs.pathExists(manifestPath))) {
      throw new Error('The repository has no manifest.json at its root');
    }
    const rawManifest: unknown = await fs.readJson(manifestPath);
    const validation = validateManifest(rawManifest);
    if (!validation.valid) {
      throw new Error(`Invalid manifest.json: ${validation.errors.join('; ')}`);
    }
    const manifest = rawManifest as PluginManifest;
    if (!(await fs.pathExists(path.join(staging, 'index.js')))) {
      throw new Error('The repository has no index.js at its root');
    }

    const target = path.join(pluginDir, manifest.id);
    if (await fs.pathExists(target)) {
      throw new Error(`Plugin "${manifest.id}" already exists in ${target}; remove it first`);
    }

    await fs.remove(path.join(staging, '.git'));
    const record = {
      source: options.source,
      url,
      ...(options.ref !== undefined ? { ref: options.ref } : {}),
      commit,
      installedAt: new Date().toISOString(),
    };
    await fs.writeJson(path.join(staging, GIT_INSTALL_RECORD), record, { spaces: 2 });
    await fs.ensureDir(pluginDir);
    await fs.move(staging, target);

    return {
      pluginId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      path: target,
      url,
      ...(options.ref !== undefined ? { ref: options.ref } : {}),
      commit,
    };
  } finally {
    await fs.remove(staging);
  }
}
