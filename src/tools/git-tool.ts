import { isTurnCancelled, TURN_CANCELLED_FEEDBACK } from '../utils/turn-cancellation.js';
import { trackedSecretShellRefusal } from '../security/tracked-secret-shell.js';
import { checkGitNetwork, gitFilterNames, gitNullDevice, withGitSafety } from '../utils/git-safety.js';
import { realPathOf } from '../security/protected-project-paths.js';
import { isolatedGitEnv } from '../security/git-environment.js';
import { operatorGitIdentityEnv } from '../security/operator-env-snapshot.js';
import { getPermissionModeManager } from '../security/permission-modes.js';
import { realpathSync, statSync } from 'node:fs';
import { classifySecretPath } from '../security/secret-files.js';
import { spawn } from "child_process";
import * as path from "path";
import { ToolResult, getErrorMessage } from "../types/index.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import { AttributionManager } from "../ui/cli-enhancements.js";
import { getIdentityManager } from "../identity/identity-manager.js";

function nativeGitEnv(cwd: string): NodeJS.ProcessEnv {
  const env = isolatedGitEnv(cwd);
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = gitNullDevice();
  env.GIT_SSH_COMMAND = 'false';
  env.GIT_ASKPASS = 'false';
  return env;
}

function spawnGit(
  args: string[], cwd: string, filters: string[], env: NodeJS.ProcessEnv, asOpened = false,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', withGitSafety(args, filters), { cwd: asOpened ? cwd : realPathOf(cwd), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    if (args[0] !== 'config') {
      proc.stdout.on('data', data => { stdout += data.toString(); });
      proc.stderr.on('data', data => { stderr += data.toString(); });
      proc.on('error', reject);
      proc.on('close', code => resolve({ stdout, stderr, exitCode: code ?? 1 }));
      return;
    }

    // Only interrupt read-only config queries. An include can be a FIFO or
    // an unavailable share. Never wait for a stuck filesystem to close the pipes.
    const chunks: Buffer[] = [];
    let size = 0;
    const abort = () => {
      clearTimeout(timer);
      reject(new Error(CONFIG_ERROR));
      proc.kill('SIGKILL');
      proc.stdout.destroy();
      proc.stderr.destroy();
      proc.unref();
    };
    const timer = setTimeout(abort, 4000);
    proc.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > 1024 * 1024) abort();
      else chunks.push(data);
    });
    proc.stderr.resume();
    proc.on('error', () => {
      clearTimeout(timer);
      reject(new Error(CONFIG_ERROR));
    });
    proc.on('close', code => {
      clearTimeout(timer);
      try {
        // Never substitute replacement characters into an address or a filter name.
        stdout = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        resolve({ stdout, stderr, exitCode: code ?? -1 });
      } catch {
        reject(new Error(CONFIG_ERROR));
      }
    });
  });
}

// Git treats a bare boolean as true and an explicit empty value as false.
const BOOLEAN_VALUES = ['true', 'false', 'yes', 'no', 'on', 'off', '1', '0', ''];
const WORKTREE_VALUES = new Map([
  ['core.autocrlf', [...BOOLEAN_VALUES, 'input']],
  ['core.eol', ['lf', 'crlf', 'native']],
  ['core.safecrlf', [...BOOLEAN_VALUES, 'warn']],
  ['core.longpaths', BOOLEAN_VALUES],
]);
const WORKTREE_PATTERN = 'core\\.(autocrlf|eol|safecrlf|longpaths)';
const IDENTITY_PATTERN = '(user|author|committer)\\.(name|email)';
const CONFIG_ERROR = 'Cannot read Git configuration safely.';

/** Git expands conditions at the actual checkout. Only the no-includes pass
 * can supply values. Even a global include can point into the repository. */
async function readGitProfile(
  cwd: string, operator: NodeJS.ProcessEnv, ceiling: string | undefined,
  mode: 'worktree' | 'identity' | 'effective', asOpened = false,
) {
  const env: NodeJS.ProcessEnv = {
    ...operator, GIT_CEILING_DIRECTORIES: ceiling,
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'false', GIT_SSH_COMMAND: 'false',
  };
  if (mode === 'worktree') {
    // Operator config overrides are for identity only, never conversion or execution.
    for (const key of Object.keys(operator)) if (key.startsWith('GIT_CONFIG_')) delete env[key];
  }
  const effective = mode === 'effective';
  const pattern = mode === 'worktree' ? WORKTREE_PATTERN : IDENTITY_PATTERN;
  const config = await spawnGit([
    'config', effective ? '--includes' : '--no-includes', '--show-scope', '--null', '--get-regexp', `^${pattern}$`,
  ], cwd, [], env, asOpened);
  if (config.exitCode !== 0 && config.exitCode !== 1) return undefined;
  // --null emits scope NUL key [LF value] NUL, in increasing precedence.
  const entries = config.stdout.split('\0');
  const profile = new Map<string, string>();
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const scope = entries[i];
    if (!effective && scope !== 'global' && scope !== 'system' &&
        !(mode === 'identity' && scope === 'command')) continue;
    const entry = entries[i + 1]!;
    const split = entry.indexOf('\n');
    const key = split === -1 ? entry : entry.slice(0, split);
    if (split === -1 && mode !== 'worktree') throw new Error(CONFIG_ERROR);
    profile.set(key, split === -1 ? 'true' : entry.slice(split + 1));
  }
  return profile;
}

async function applyGitIdentity(cwd: string, operator: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv, cherryPick = false) {
  const roles = cherryPick ? ['committer'] : ['author', 'committer'];
  const prefix = (role: string) => 'GIT_' + role.toUpperCase() + '_';
  const fallback = roles.some(role =>
    operator[prefix(role) + 'NAME'] === undefined || operator[prefix(role) + 'EMAIL'] === undefined);
  const read = async (mode: 'identity' | 'effective') => {
    const profile = await readGitProfile(cwd, operator, env.GIT_CEILING_DIRECTORIES, mode);
    if (!profile) throw new Error(CONFIG_ERROR);
    return profile;
  };
  const trusted = fallback ? await read('identity') : new Map<string, string>();
  const effective = [fallback ? await read('effective') : trusted];
  if (fallback && realPathOf(cwd) !== path.resolve(cwd)) {
    // A gitdir include matches one spelling of the checkout. This pass can only
    // refuse, so it also asks under the name the folder was opened with.
    const ceilings = [env.GIT_CEILING_DIRECTORIES, process.env.GIT_CEILING_DIRECTORIES].filter(Boolean);
    const opened = await readGitProfile(
      cwd, operator, ceilings.length ? ceilings.join(path.delimiter) : undefined, 'effective', true);
    if (!opened) throw new Error(CONFIG_ERROR);
    effective.push(opened);
  }
  let mismatch = false;
  const proposed: string[] = [];
  for (const role of roles) {
    const base = prefix(role);
    for (const field of ['name', 'email']) {
      const key = base + field.toUpperCase();
      // A role-specific setting wins even over user.* from a later scope.
      const resolve = (config: Map<string, string>) =>
        operator[key] ?? config.get(role + '.' + field) ?? config.get('user.' + field);
      const value = resolve(trusted);
      if (!value?.trim()) {
        throw new Error('Git identity unknown. Set user.name and user.email in your global Git configuration.');
      }
      if (effective.some(config => value !== resolve(config))) mismatch = true;
      env[key] = value;
    }
    if (operator[base + 'DATE'] !== undefined) env[base + 'DATE'] = operator[base + 'DATE'];
    proposed.push(`${role} ${env[base + 'NAME']} <${env[base + 'EMAIL']}>`.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ''));
  }
  if (mismatch) {
    throw new Error(
      'Git identity mismatch. Repository or included settings differ. ' +
      `Git would receive ${proposed.join(' and ')}. ` +
      'Run git config --show-origin --get-all user.email and check role-specific settings. ' +
      'Align or remove the repository value, or set ' +
      roles.map(role => prefix(role) + 'NAME and ' + prefix(role) + 'EMAIL').join(', ') +
      ' before starting Code Buddy.',
    );
  }
}

function worktreeDefaults(profile: Map<string, string>, local: Set<string>): string[] {
  const defaults: string[] = [];
  for (const [key, allowed] of WORKTREE_VALUES) {
    if (local.has(key) || (key === 'core.longpaths' && process.platform !== 'win32')) continue;
    const value = profile.get(key)?.toLowerCase();
    if (value === undefined) continue;
    if (!allowed.includes(value)) throw new Error(`Invalid Git setting: ${key}`);
    defaults.push('-c', `${key}=${value}`);
  }
  return defaults;
}

async function execGitRaw(args: string[], cwd: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const refusal = await trackedSecretShellRefusal(cwd);
  if (refusal) throw new Error(refusal);
  const verb = args[0] === '--literal-pathspecs' ? args[1] : args[0];
  checkGitNetwork(verb);
  if (getPermissionModeManager().getMode() === 'dontAsk' &&
    !['status', 'diff', 'log', 'rev-parse', 'blame', 'add', 'commit'].includes(verb ?? '')) {
    throw new Error('Git operation requires explicit approval outside dontAsk mode.');
  }
  const env = nativeGitEnv(cwd);
  let filters: string[] = [];
  let defaults: string[] = [];
  if (['status', 'diff', 'add', 'commit', 'checkout', 'stash', 'pull', 'cherry-pick', 'blame', 'bisect'].includes(verb ?? '')) {
    // This isolated read also sees local includes and worktree config. Never
    // override one of their keys with a higher-precedence command-line value.
    const config = await spawnGit([
      'config', '--null', '--name-only', '--get-regexp', `^(filter\\..*\\.(clean|smudge|process|required)|${WORKTREE_PATTERN})$`,
    ], cwd, [], env);
    if (config.exitCode !== 0 && config.exitCode !== 1) throw new Error('Cannot inspect Git filters safely.');
    filters = gitFilterNames(config.stdout);
    const local = new Set(config.stdout.split('\0'));
    const needsIdentity = verb === 'commit' || verb === 'pull' || (verb === 'stash' && args[1] !== 'pop') ||
      (verb === 'cherry-pick' && !args.includes('--no-commit'));
    const operator = operatorGitIdentityEnv();
    if (needsIdentity) await applyGitIdentity(cwd, operator, env, verb === 'cherry-pick');
    const profile = await readGitProfile(cwd, operator, env.GIT_CEILING_DIRECTORIES, 'worktree');
    // A plain commit with verified identity can still record the existing
    // index without conversion if the profile is unreadable. Never guess on add.
    if (!profile && verb !== 'commit') throw new Error(CONFIG_ERROR);
    if (profile) defaults = worktreeDefaults(profile, local);
  }
  // Do not interrupt a mutation: killing Git halfway can leave a partial index.
  if (isTurnCancelled()) throw new Error(TURN_CANCELLED_FEEDBACK);
  return spawnGit([...defaults, ...args], cwd, filters, env);
}

async function execGitSafe(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const result = await execGitRaw(args, cwd);
  if (result.exitCode !== 0) throw new Error(result.stderr || `git ${args[0]} failed with code ${result.exitCode}`);
  return result;
}

export interface GitStatus {
  staged: string[];
  unstaged: string[];
  untracked: string[];
  branch: string;
  ahead: number;
  behind: number;
}

export interface CommitOptions {
  message?: string;
  autoGenerate?: boolean;
  push?: boolean;
  addAll?: boolean;
}

export interface BlameLine {
  lineNumber: number;
  commitHash: string;
  author: string;
  date: string;
  content: string;
}

export interface BlameOptions {
  startLine?: number;
  endLine?: number;
}

export interface CherryPickOptions {
  noCommit?: boolean;
}

/** Final bisect summary line, git-version agnostic (unquoted term < 2.55, quoted term >= 2.55 / custom terms). */
const BISECT_DONE_PATTERN = /\bis the first '?[\w-]+'? commit\b/;

export class GitTool {
  private confirmationService = ConfirmationService.getInstance();
  private attributionManager: AttributionManager;
  private cwd: string;

  constructor(cwd?: string) {
    this.cwd = cwd || process.cwd();
    this.attributionManager = new AttributionManager();
  }

  /**
   * Resolve the Co-Authored-By name from the identity system.
   * Falls back to "Code Buddy <noreply@example.com>".
   */
  private resolveAttributionName(): string {
    try {
      const identity = getIdentityManager();
      const soul = identity.get('SOUL.md');
      if (soul?.content) {
        // Extract name from first heading or first line
        const nameMatch = soul.content.match(/^#\s+(.+)/m);
        if (nameMatch?.[1]) {
          const name = nameMatch[1].trim();
          return `Co-Authored-By: ${name} <noreply@example.com>`;
        }
      }
      const identityFile = identity.get('IDENTITY.md');
      if (identityFile?.content) {
        const nameMatch = identityFile.content.match(/^#\s+(.+)/m);
        if (nameMatch?.[1]) {
          const name = nameMatch[1].trim();
          return `Co-Authored-By: ${name} <noreply@example.com>`;
        }
      }
    } catch {
      // Identity system not initialized -- use default
    }
    return this.attributionManager.getCommitFooter();
  }

  /**
   * Append Co-Authored-By trailer to a commit message if not already present.
   */
  private applyAttribution(message: string): string {
    if (!this.attributionManager.isEnabled()) {
      return message;
    }
    // Check if any Co-Authored-By trailer is already present (case-insensitive)
    if (/co-authored-by:/i.test(message)) {
      return message;
    }
    const footer = this.resolveAttributionName();
    if (!footer) {
      return message;
    }
    return `${message}\n\n${footer}`;
  }

  /**
   * Execute git command safely with array arguments
   * @param args - Array of command arguments (NOT a single string)
   */
  private async execGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
    try {
      return await execGitSafe(args, this.cwd);
    } catch (error: unknown) {
      throw new Error(getErrorMessage(error));
    }
  }

  /**
   * Get the attribution manager for external configuration.
   */
  getAttributionManager(): AttributionManager {
    return this.attributionManager;
  }

  async isGitRepo(): Promise<boolean> {
    try {
      await this.execGit(['rev-parse', '--git-dir']);
      return true;
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<GitStatus> {
    // Execute both git status commands in parallel
    const [{ stdout: porcelain }, { stdout: branchInfo }] = await Promise.all([
      this.execGit(['status', '--porcelain=v1']),
      this.execGit(['status', '--branch', '--porcelain=v2']),
    ]);

    const staged: string[] = [];
    const unstaged: string[] = [];
    const untracked: string[] = [];

    for (const line of porcelain.split("\n").filter(Boolean)) {
      const indexStatus = line[0];
      const workTreeStatus = line[1];
      const file = line.slice(3);

      if (indexStatus === "?" && workTreeStatus === "?") {
        untracked.push(file);
      } else {
        if (indexStatus !== " " && indexStatus !== "?") {
          staged.push(file);
        }
        if (workTreeStatus !== " " && workTreeStatus !== "?") {
          unstaged.push(file);
        }
      }
    }

    // Parse branch info
    let branch = "unknown";
    let ahead = 0;
    let behind = 0;

    for (const line of branchInfo.split("\n")) {
      if (line.startsWith("# branch.head")) {
        branch = line.split(" ")[2] || "unknown";
      } else if (line.startsWith("# branch.ab")) {
        const match = line.match(/\+(\d+)\s+-(\d+)/);
        if (match?.[1] !== undefined && match[2] !== undefined) {
          ahead = parseInt(match[1]);
          behind = parseInt(match[2]);
        }
      }
    }

    return { staged, unstaged, untracked, branch, ahead, behind };
  }

  async getDiff(staged: boolean = false): Promise<string> {
    const args = staged ? ['diff', '--cached'] : ['diff'];
    const { stdout } = await this.execGit(args);
    return stdout;
  }

  async getLog(count: number = 5): Promise<string> {
    // Clamp count to safe range
    const safeCount = Math.max(1, Math.min(Math.floor(count) || 5, 1000));
    const { stdout } = await this.execGit(
      ['log', '--oneline', `-${safeCount}`, '--format=%h %s']
    );
    return stdout;
  }

  async add(files: string[] | "all"): Promise<ToolResult> {
    // Literal, named files only. Never expand Git pathspecs or stage a directory.
    if (files === 'all' && getPermissionModeManager().getMode() !== 'dontAsk') {
      const review = await this.confirmationService.requestConfirmation({
        operation: 'Git add all', filename: this.cwd, forcePrompt: true,
        content: 'Stage every change in this workspace',
      }, 'bash');
      if (!review.confirmed) return { success: false, error: review.feedback || 'Global staging refused.' };
      try {
        await this.execGit(['add', '.']);
        return { success: true, output: 'Staged: all changes' };
      } catch (error: unknown) { return { success: false, error: getErrorMessage(error) }; }
    }
    if (files === 'all' || !Array.isArray(files) || files.length === 0) {
      return { success: false, error: 'Git add requires named files under the workspace; global staging is refused.' };
    }
    const root = realpathSync(this.cwd);
    for (const file of files) {
      if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.startsWith('-') ||
        /[*?[\]{}:]/.test(file) || file.split(/[\\/]/).some(p => p === '..' || p === '.git' || p === '.codebuddy') ||
        classifySecretPath(path.resolve(root, file)).secret) {
        return { success: false, error: 'Git add requires safe named workspace files.' };
      }
      try {
        const target = realpathSync(path.resolve(root, file));
        if (!target.startsWith(root + path.sep) || !statSync(target).isFile()) {
          return { success: false, error: 'Git add path is not a file under the workspace.' };
        }
      } catch {
        return { success: false, error: 'Git add path must be an existing named file.' };
      }
    }
    const args = ['--literal-pathspecs', 'add', '--', ...files];

    try {
      await this.execGit(args);
      return {
        success: true,
        output: `Staged: ${files.join(", ")}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async commit(message: string): Promise<ToolResult> {
    // Check for user confirmation
    const sessionFlags = this.confirmationService.getSessionFlags();
    if (getPermissionModeManager().getMode() !== 'dontAsk' && !sessionFlags.bashCommands && !sessionFlags.allOperations) {
      const confirmationResult = await this.confirmationService.requestConfirmation(
        {
          operation: "Git commit",
          filename: "repository",
          showVSCodeOpen: false,
          content: `Commit message: "${message}"`,
        },
        "bash"
      );

      if (!confirmationResult.confirmed) {
        return {
          success: false,
          error: confirmationResult.feedback || "Commit cancelled by user",
        };
      }
    }

    try {
      // Apply Co-Authored-By attribution trailer
      const attributed = this.applyAttribution(message);
      // Use array args - message is safely passed as a single argument
      const { stdout } = await this.execGit(['commit', '-m', attributed]);
      return {
        success: true,
        output: stdout.trim(),
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async push(setUpstream: boolean = false): Promise<ToolResult> {
    try {
      // Use array args to prevent command injection
      const args = setUpstream ? ['push', '-u', 'origin', 'HEAD'] : ['push'];
      const { stdout, stderr } = await this.execGit(args);
      return {
        success: true,
        output: stdout.trim() || stderr.trim() || "Push successful",
      };
    } catch (error: unknown) {
      // Auto-set upstream on first attempt only (prevent infinite recursion)
      if (!setUpstream && getErrorMessage(error).includes("no upstream branch")) {
        return this.push(true);
      }
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async pull(): Promise<ToolResult> {
    try {
      const { stdout } = await this.execGit(['pull']);
      return {
        success: true,
        output: stdout.trim() || "Already up to date",
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async autoCommit(options: CommitOptions = {}): Promise<ToolResult> {
    const { addAll = true, push = false } = options;

    // Check if in a git repo
    if (!(await this.isGitRepo())) {
      return {
        success: false,
        error: "Not a git repository",
      };
    }

    // Get status
    const status = await this.getStatus();
    const hasChanges =
      status.staged.length > 0 ||
      status.unstaged.length > 0 ||
      status.untracked.length > 0;

    if (!hasChanges) {
      return {
        success: false,
        error: "No changes to commit",
      };
    }

    // Add all changes if requested
    if (addAll) {
      // Preflight before requesting global staging. Commit rechecks after approval.
      try {
        await applyGitIdentity(this.cwd, operatorGitIdentityEnv(), nativeGitEnv(this.cwd));
      } catch (error: unknown) {
        return { success: false, error: getErrorMessage(error) };
      }
      const addResult = await this.add("all");
      if (!addResult.success) {
        return addResult;
      }
    }

    // Generate or use provided commit message
    let message = options.message;
    if (!message || options.autoGenerate) {
      message = await this.generateCommitMessage();
    }

    // Commit
    const commitResult = await this.commit(message);
    if (!commitResult.success) {
      return commitResult;
    }

    // Push if requested
    if (push) {
      const pushResult = await this.push();
      if (!pushResult.success) {
        return {
          success: false,
          error: `Commit successful but push failed: ${pushResult.error}`,
        };
      }
      return {
        success: true,
        output: `${commitResult.output}\n${pushResult.output}`,
      };
    }

    return commitResult;
  }

  private async generateCommitMessage(): Promise<string> {
    // Get status and diff in parallel
    const [status, diff] = await Promise.all([
      this.getStatus(),
      this.getDiff(true),
    ]);

    // Analyze changes to generate appropriate message
    const allFiles = [...status.staged, ...status.unstaged, ...status.untracked];

    // Determine commit type based on files changed
    let type = "chore";
    let scope = "";

    if (allFiles.some((f) => f.includes("test") || f.includes("spec"))) {
      type = "test";
    } else if (allFiles.some((f) => f.includes("README") || f.includes("doc"))) {
      type = "docs";
    } else if (allFiles.some((f) => f.includes("fix") || diff.includes("fix"))) {
      type = "fix";
    } else if (allFiles.some((f) => f.endsWith(".ts") || f.endsWith(".js"))) {
      type = "feat";
    }

    // Determine scope from directory
    const directories = allFiles
      .map((f) => path.dirname(f))
      .filter((d) => d !== ".");
    const firstDir = directories[0];
    if (firstDir !== undefined) {
      const commonDir = firstDir.split("/")[0];
      if (commonDir && commonDir !== "src") {
        scope = commonDir;
      }
    }

    // Generate description
    const fileCount = allFiles.length;
    const fileTypes = [...new Set(allFiles.map((f) => path.extname(f)))];

    let description = "";
    const firstFile = allFiles[0];
    if (fileCount === 1 && firstFile !== undefined) {
      description = `update ${path.basename(firstFile)}`;
    } else if (fileTypes.length === 1) {
      description = `update ${fileCount} ${fileTypes[0]} files`;
    } else {
      description = `update ${fileCount} files`;
    }

    return scope
      ? `${type}(${scope}): ${description}`
      : `${type}: ${description}`;
  }

  async stash(message?: string): Promise<ToolResult> {
    try {
      // Use array args to prevent command injection
      const args = message ? ['stash', '-m', message] : ['stash'];
      const { stdout } = await this.execGit(args);
      return {
        success: true,
        output: stdout.trim() || "Stashed changes",
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async stashPop(): Promise<ToolResult> {
    try {
      const { stdout } = await this.execGit(['stash', 'pop']);
      return {
        success: true,
        output: stdout.trim(),
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async checkout(branchOrFile: string, create: boolean = false): Promise<ToolResult> {
    try {
      // Use array args to prevent command injection
      const args = create ? ['checkout', '-b', branchOrFile] : ['checkout', branchOrFile];
      const { stdout } = await this.execGit(args);
      return {
        success: true,
        output: stdout.trim() || `Switched to ${branchOrFile}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  async branch(name?: string, delete_: boolean = false): Promise<ToolResult> {
    try {
      // Use array args to prevent command injection
      if (delete_ && name) {
        const { stdout } = await this.execGit(['branch', '-d', name]);
        return { success: true, output: stdout.trim() };
      } else if (name) {
        const { stdout } = await this.execGit(['branch', name]);
        return { success: true, output: stdout.trim() || `Created branch ${name}` };
      } else {
        const { stdout } = await this.execGit(['branch', '-a']);
        return { success: true, output: stdout.trim() };
      }
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * Run git blame on a file and return structured output
   * @param filePath - Path to the file to blame
   * @param options - Optional line range filtering
   */
  async blame(filePath: string, options?: BlameOptions): Promise<ToolResult> {
    try {
      const args = ['blame', '--porcelain'];

      // Add line range if specified
      if (options?.startLine !== undefined && options?.endLine !== undefined) {
        args.push(`-L`, `${options.startLine},${options.endLine}`);
      } else if (options?.startLine !== undefined) {
        args.push(`-L`, `${options.startLine},`);
      }

      args.push('--', filePath);

      const { stdout } = await this.execGit(args);

      // Parse porcelain output into structured blame lines
      const blameLines = this.parseBlameOutput(stdout);

      if (blameLines.length === 0) {
        return {
          success: true,
          output: 'No blame information available (file may be empty or not committed)',
        };
      }

      // Format output for display
      const formatted = blameLines.map((bl) =>
        `${bl.lineNumber}\t${bl.commitHash.slice(0, 8)}\t${bl.author}\t${bl.date}\t${bl.content}`
      ).join('\n');

      const header = 'Line\tCommit\tAuthor\tDate\tContent';

      return {
        success: true,
        output: `${header}\n${formatted}`,
        data: blameLines,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * Parse git blame --porcelain output into structured BlameLine objects
   */
  private parseBlameOutput(porcelainOutput: string): BlameLine[] {
    const lines = porcelainOutput.split('\n');
    const blameLines: BlameLine[] = [];
    let currentHash = '';
    let currentAuthor = '';
    let currentDate = '';
    let currentLineNumber = 0;

    for (const line of lines) {
      // Header line: <hash> <orig-line> <final-line> [<num-lines>]
      const headerMatch = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/);
      if (headerMatch?.[1] !== undefined && headerMatch[2] !== undefined) {
        currentHash = headerMatch[1];
        currentLineNumber = parseInt(headerMatch[2], 10);
        continue;
      }

      // Author line
      if (line.startsWith('author ')) {
        currentAuthor = line.slice(7);
        continue;
      }

      // Author time (unix timestamp) - convert to ISO date
      if (line.startsWith('author-time ')) {
        const timestamp = parseInt(line.slice(12), 10);
        currentDate = new Date(timestamp * 1000).toISOString().split('T')[0] ?? '';
        continue;
      }

      // Content line (starts with tab)
      if (line.startsWith('\t')) {
        blameLines.push({
          lineNumber: currentLineNumber,
          commitHash: currentHash,
          author: currentAuthor,
          date: currentDate,
          content: line.slice(1),
        });
      }
    }

    return blameLines;
  }

  /**
   * Cherry-pick a commit into the current branch
   * @param commitHash - The commit hash to cherry-pick
   * @param options - Cherry-pick options
   */
  async cherryPick(commitHash: string, options?: CherryPickOptions): Promise<ToolResult> {
    try {
      const args = ['cherry-pick'];

      if (options?.noCommit) {
        args.push('--no-commit');
      }

      args.push(commitHash);

      // Use raw execution to handle conflict exit code (1) gracefully
      const result = await execGitRaw(args, this.cwd);

      if (result.exitCode === 0) {
        return {
          success: true,
          output: result.stdout.trim() || `Cherry-picked commit ${commitHash.slice(0, 8)} successfully`,
        };
      }

      // Check for conflicts
      const combinedOutput = `${result.stdout}\n${result.stderr}`;
      if (combinedOutput.includes('CONFLICT') || combinedOutput.includes('conflict')) {
        // Get the list of conflicted files
        let conflictFiles = '';
        try {
          const statusResult = await this.execGit(['diff', '--name-only', '--diff-filter=U']);
          conflictFiles = statusResult.stdout.trim();
        } catch {
          // Ignore -- we'll report the conflict without file details
        }

        return {
          success: false,
          error: `Cherry-pick of ${commitHash.slice(0, 8)} resulted in conflicts`,
          output: conflictFiles
            ? `Conflicted files:\n${conflictFiles}\n\nResolve conflicts and run 'git cherry-pick --continue' or 'git cherry-pick --abort'`
            : `Resolve conflicts and run 'git cherry-pick --continue' or 'git cherry-pick --abort'`,
        };
      }

      // Other failure
      return {
        success: false,
        error: result.stderr.trim() || `Cherry-pick failed with exit code ${result.exitCode}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * Start a git bisect session
   * @param badRef - The known bad commit (defaults to HEAD)
   * @param goodRef - The known good commit
   */
  async bisectStart(badRef?: string, goodRef?: string): Promise<ToolResult> {
    try {
      // Start bisect
      const startArgs = ['bisect', 'start'];
      if (badRef) {
        startArgs.push(badRef);
      }
      if (goodRef) {
        startArgs.push(goodRef);
      }

      const { stdout } = await this.execGit(startArgs);

      return {
        success: true,
        output: stdout.trim() || 'Bisect session started',
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * Mark the current bisect commit as good, bad, or skip
   * @param result - The test result for the current commit
   */
  async bisectStep(result: 'good' | 'bad' | 'skip'): Promise<ToolResult> {
    try {
      const { stdout, stderr } = await this.execGit(['bisect', result]);
      // git routes bisect messages inconsistently across versions (the shell-script
      // bisect wrote the summary to stdout; the newer builtin can emit the
      // "<commit> is the first bad commit" summary and progress on stderr). Inspect
      // both streams so completion detection is git-version agnostic.
      const combined = `${stdout}\n${stderr}`.trim();

      // Check if bisect is done (found the first bad commit). git < 2.55 prints
      // "<sha> is the first bad commit"; git >= 2.55 quotes the term
      // ("is the first 'bad' commit", or the custom --term-bad name), so match
      // the phrase shape rather than one literal.
      const isDone = BISECT_DONE_PATTERN.test(combined);
      // Surface both streams so callers (and tests) see the summary wherever git
      // put it; when only stdout is present this is identical to the old behavior.
      const output = combined;

      return {
        success: true,
        output: output,
        data: { done: isDone },
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * Reset/end the bisect session
   */
  async bisectReset(): Promise<ToolResult> {
    try {
      const { stdout } = await this.execGit(['bisect', 'reset']);
      return {
        success: true,
        output: stdout.trim() || 'Bisect session reset',
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    }
  }

  formatStatus(status: GitStatus): string {
    let output = `Branch: ${status.branch}`;

    if (status.ahead > 0 || status.behind > 0) {
      output += ` (`;
      if (status.ahead > 0) output += `↑${status.ahead}`;
      if (status.behind > 0) output += `↓${status.behind}`;
      output += `)`;
    }
    output += "\n\n";

    if (status.staged.length > 0) {
      output += "Staged:\n";
      status.staged.forEach((f) => (output += `  ✓ ${f}\n`));
    }

    if (status.unstaged.length > 0) {
      output += "Modified:\n";
      status.unstaged.forEach((f) => (output += `  ● ${f}\n`));
    }

    if (status.untracked.length > 0) {
      output += "Untracked:\n";
      status.untracked.forEach((f) => (output += `  ? ${f}\n`));
    }

    if (
      status.staged.length === 0 &&
      status.unstaged.length === 0 &&
      status.untracked.length === 0
    ) {
      output += "Working tree clean\n";
    }

    return output;
  }
}

// Singleton instance
let gitToolInstance: GitTool | null = null;

export function getGitTool(cwd?: string): GitTool {
  if (!gitToolInstance || cwd) {
    gitToolInstance = new GitTool(cwd);
  }
  return gitToolInstance;
}
