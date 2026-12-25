import { isTurnCancelled, TURN_CANCELLED_FEEDBACK } from '../utils/turn-cancellation.js';
import { trackedSecretShellRefusal } from '../security/tracked-secret-shell.js';
import { checkGitNetwork, gitNullDevice, withGitSafety } from '../utils/git-safety.js';
import { getPermissionModeManager } from '../security/permission-modes.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { classifySecretPath } from '../security/secret-files.js';
import { spawn } from "child_process";
import * as path from "path";
import { ToolResult, getErrorMessage } from "../types/index.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import { AttributionManager } from "../ui/cli-enhancements.js";
import { getIdentityManager } from "../identity/identity-manager.js";

/**
 * Execute a command safely using spawn with array arguments
 * This prevents command injection attacks
 */
function canonicalDir(dir: string): string {
  try { return realpathSync(dir); } catch { return path.resolve(dir); }
}

/** Repository root that owns `.git`, ignoring `core.worktree`. Never the bare cwd. */
function discoveredWorkTree(start: string): string | undefined {
  const stop = new Set((process.env.GIT_CEILING_DIRECTORIES ?? '').split(path.delimiter).filter(Boolean).map(canonicalDir));
  let dir = canonicalDir(start);
  while (!stop.has(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = canonicalDir(parent);
  }
  return undefined;
}

function nativeGitEnv(cwd: string): NodeJS.ProcessEnv {
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  if (ceiling !== undefined) env.GIT_CEILING_DIRECTORIES = ceiling;
  const workTree = discoveredWorkTree(cwd);
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitNullDevice(),
    ...(workTree ? { GIT_WORK_TREE: workTree } : {}),
    GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'false', GIT_ASKPASS: 'false' };
}

function spawnGit(args: string[], cwd: string, filters: string[] = []): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', withGitSafety(args, filters), { cwd, env: nativeGitEnv(cwd), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', data => { stdout += data.toString(); });
    proc.stderr.on('data', data => { stderr += data.toString(); });
    proc.on('error', reject);
    proc.on('close', code => resolve({ stdout, stderr, exitCode: code ?? 1 }));
  });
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
  let filters: string[] = [];
  if (['status', 'diff', 'add', 'commit', 'checkout', 'stash', 'pull', 'cherry-pick'].includes(verb ?? '')) {
    const config = await spawnGit(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], cwd);
    if (config.exitCode !== 0 && config.exitCode !== 1) throw new Error('Cannot inspect Git filters safely.');
    filters = [...new Set(config.stdout.split('\0').flatMap(key => {
      const match = key.match(/^filter\.(.+)\.(?:clean|smudge|process|required)$/i);
      return match?.[1] ? [match[1]] : [];
    }))];
  }
  // Checked before each command, never during one: killing git halfway can
  // leave a lock or a partial index behind.
  if (isTurnCancelled()) throw new Error(TURN_CANCELLED_FEEDBACK);
  return spawnGit(args, cwd, filters);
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
