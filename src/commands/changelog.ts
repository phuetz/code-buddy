import { withGitSafety } from '../utils/git-safety.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import {
  groupChangelogCommits,
  renderChangelogMarkdown,
  type ChangelogCommit,
} from '../git/changelog.js';
import {
  PRODUCT_CHANGELOG_PATH,
  queryEvolutionNotes,
  readEvolutionNotes,
  type EvolutionNote,
} from '../self-model/evolution-notes.js';
import { logger } from '../utils/logger.js';

const GIT_LOG_FORMAT = '--format=%H%x00%s%x00%b';
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export type ChangelogGitRunner = (args: readonly string[], cwd: string) => Promise<string>;

export interface ChangelogCommandDependencies {
  cwd?: string;
  runGit?: ChangelogGitRunner;
  stdout?: (content: string) => void;
  readEvolutionNotes?: (workDir: string) => Promise<EvolutionNote[]>;
}

export interface ChangelogCollectionOptions {
  since?: string;
  to?: string;
}

export type ChangelogRangeMode = 'all' | 'date' | 'ref' | 'tag';

export interface ChangelogRange {
  since: string | null;
  to: string;
  mode: ChangelogRangeMode;
}

export interface CollectedChangelogCommits {
  commits: ChangelogCommit[];
  range: ChangelogRange;
}

interface ChangelogCliOptions extends ChangelogCollectionOptions {
  json: boolean;
  out?: string;
  self?: boolean;
  subject?: string;
  limit?: string;
}

class GitCommandError extends Error {
  readonly code: string | number | undefined;

  constructor(error: Error & { code?: string | number | null }, stderr: string) {
    super(stderr.trim() || error.message);
    this.name = 'GitCommandError';
    this.code = error.code ?? undefined;
  }
}

const defaultGitRunner: ChangelogGitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      withGitSafety([...args], cwd),
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new GitCommandError(error, stderr));
          return;
        }
        resolve(stdout);
      }
    );
  });

function normalizeOption(value: string | undefined, fallback: string, label: string): string {
  const normalized = value?.trim() ?? fallback;
  if (!normalized) throw new Error(`${label} must not be empty.`);
  return normalized;
}

function validateDate(value: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid date for --since: ${value}`);
  }
}

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function parseGitLog(output: string): ChangelogCommit[] {
  if (!output) return [];
  const fields = output.split('\0');
  if (fields.at(-1) === '') fields.pop();
  if (fields.length % 3 !== 0) {
    throw new Error('The output of `git log` is incomplete or unreadable.');
  }

  const commits: ChangelogCommit[] = [];
  for (let index = 0; index < fields.length; index += 3) {
    const hash = fields[index];
    const subject = fields[index + 1];
    const body = fields[index + 2];
    if (hash === undefined || subject === undefined || body === undefined) {
      throw new Error('The output of `git log` is incomplete or unreadable.');
    }
    commits.push({ hash, subject, body });
  }
  return commits;
}

async function ensureGitRepository(cwd: string, runGit: ChangelogGitRunner): Promise<void> {
  try {
    const gitDirectory = await runGit(['rev-parse', '--git-dir'], cwd);
    if (!gitDirectory.trim()) throw new Error('Git directory not found.');
  } catch (error) {
    if (error instanceof GitCommandError && error.code === 'ENOENT') {
      throw new Error('Git is not installed or accessible on this machine.');
    }
    throw new Error(
      `This directory is not a Git repository: ${cwd}. ` +
        'The `buddy changelog` command requires a Git checkout; an npm package does not include `.git`.',
    );
  }
}

async function tryResolveCommit(
  reference: string,
  cwd: string,
  runGit: ChangelogGitRunner
): Promise<string | undefined> {
  try {
    const resolved = await runGit(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${reference}^{commit}`],
      cwd
    );
    return resolved.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function repositoryHasCommits(cwd: string, runGit: ChangelogGitRunner): Promise<boolean> {
  const output = await runGit(['rev-list', '--max-count=1', '--all'], cwd);
  return output.trim().length > 0;
}

async function latestReachableTag(
  toHash: string,
  cwd: string,
  runGit: ChangelogGitRunner
): Promise<string | undefined> {
  try {
    const tag = await runGit(['describe', '--tags', '--abbrev=0', toHash], cwd);
    return tag.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Collect the selected Git history without mutating the repository. */
export async function collectChangelogCommits(
  options: ChangelogCollectionOptions = {},
  dependencies: Pick<ChangelogCommandDependencies, 'cwd' | 'runGit'> = {}
): Promise<CollectedChangelogCommits> {
  const cwd = path.resolve(dependencies.cwd ?? process.cwd());
  const runGit = dependencies.runGit ?? defaultGitRunner;
  const to = normalizeOption(options.to, 'HEAD', '--to');

  await ensureGitRepository(cwd, runGit);

  const toHash = await tryResolveCommit(to, cwd, runGit);
  if (!toHash) {
    if (to === 'HEAD' && !(await repositoryHasCommits(cwd, runGit))) {
      return { commits: [], range: { since: null, to, mode: 'all' } };
    }
    throw new Error(`Invalid Git reference for --to: ${to}`);
  }

  const requestedSince = options.since?.trim();
  if (options.since !== undefined && !requestedSince) {
    throw new Error('--since must not be empty.');
  }

  let range: ChangelogRange;
  let revision = toHash;
  let dateArgument: string | undefined;

  if (requestedSince && isIsoDate(requestedSince)) {
    validateDate(requestedSince);
    dateArgument = `--since=${requestedSince}`;
    range = { since: requestedSince, to, mode: 'date' };
  } else if (requestedSince) {
    const sinceHash = await tryResolveCommit(requestedSince, cwd, runGit);
    if (!sinceHash) throw new Error(`Invalid Git reference for --since: ${requestedSince}`);
    revision = `${sinceHash}..${toHash}`;
    range = { since: requestedSince, to, mode: 'ref' };
  } else {
    const tag = await latestReachableTag(toHash, cwd, runGit);
    if (tag) {
      const sinceHash = await tryResolveCommit(tag, cwd, runGit);
      if (!sinceHash) throw new Error(`Cannot resolve the latest Git tag: ${tag}`);
      revision = `${sinceHash}..${toHash}`;
      range = { since: tag, to, mode: 'tag' };
    } else {
      range = { since: null, to, mode: 'all' };
    }
  }

  const logArgs = ['log', '-z', '--no-color', GIT_LOG_FORMAT];
  if (dateArgument) logArgs.push(dateArgument);
  logArgs.push(revision, '--');
  const output = await runGit(logArgs, cwd);

  return {
    commits: parseGitLog(output),
    range,
  };
}

function noCommitsMessage(range: ChangelogRange): string {
  if (range.mode === 'all') {
    return `No commits found in Git history up to ${range.to}.`;
  }
  return `No commits found in the range ${range.since} → ${range.to}.`;
}

async function readExistingFile(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function prependOutput(filePath: string, markdown: string): Promise<void> {
  const existing = await readExistingFile(filePath);
  const content = existing ? `${markdown.trimEnd()}\n\n${existing}` : markdown;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
}

function writeStdout(content: string, writer?: (content: string) => void): void {
  (writer ?? ((value) => process.stdout.write(value)))(`${content.trimEnd()}\n`);
}

/** Shared presenter for `buddy changelog --self` and `buddy self evolution`. */
export function renderEvolutionNotesMarkdown(notes: readonly EvolutionNote[]): string {
  if (notes.length === 0) return 'No evolution notes found in CHANGELOG.md.';
  return [
    '# Documented Code Buddy evolution',
    '',
    ...notes.flatMap((note) => [
      `## ${note.date ?? 'Unknown date'} — ${note.title}`,
      '',
      ...note.facts.map((fact) => `- ${fact}`),
      ...(note.variables.length > 0 ? [`- Variables: ${note.variables.map((value) => `\`${value}\``).join(', ')}`] : []),
      ...(note.commands.length > 0 ? [`- Commands: ${note.commands.map((value) => `\`${value}\``).join(', ')}`] : []),
      ...(note.activation !== 'unspecified' ? [`- Activation: ${note.activation}`] : []),
      '',
    ]),
  ].join('\n').trimEnd();
}

function parseSelfLimit(value: string | undefined): number {
  if (value === undefined) return 5;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
    throw new Error('--limit must be an integer between 1 and 50.');
  }
  return parsed;
}

export function createChangelogCommand(dependencies: ChangelogCommandDependencies = {}): Command {
  const command = new Command('changelog')
    .description('Generate release notes from Conventional Commits')
    .option('--self', "read evolution notes from Code Buddy's packaged CHANGELOG.md")
    .option('--since <tag|YYYY-MM-DD|ref>', 'Exclusive Git start, or inclusive YYYY-MM-DD with --self (dated notes only)')
    .option('--to <ref>', 'Inclusive end of the Git range', 'HEAD')
    .option('--subject <subject>', 'filter evolution notes by subject (with --self)')
    .option('--limit <n>', 'maximum evolution notes (with --self)', '5')
    .option('--out <CHANGELOG.md>', 'Prepend release notes to this Markdown file')
    .option('--json', 'Write grouped JSON to stdout', false);

  command.action(async (options: ChangelogCliOptions) => {
    try {
      if (options.json && options.out) {
        throw new Error('`--json` and `--out` cannot be used together.');
      }

      if (options.self) {
        if (options.out) throw new Error('`--out` cannot be used with `--self`.');
        if (options.since !== undefined && !isIsoDate(options.since.trim())) {
          throw new Error('With `--self`, --since must be a YYYY-MM-DD date.');
        }
        if (options.since !== undefined) validateDate(options.since.trim());
        const cwd = path.resolve(dependencies.cwd ?? process.cwd());
        const notes = await (dependencies.readEvolutionNotes?.(cwd) ?? readEvolutionNotes());
        const selected = queryEvolutionNotes(notes, {
          ...(options.since ? { since: options.since.trim() } : {}),
          ...(options.subject ? { subject: options.subject } : {}),
          limit: parseSelfLimit(options.limit),
        });
        if (options.json) {
          writeStdout(JSON.stringify({
            kind: 'self_evolution',
            ...(!dependencies.readEvolutionNotes ? { source: PRODUCT_CHANGELOG_PATH } : {}),
            notes: selected,
          }, null, 2), dependencies.stdout);
        } else {
          writeStdout(renderEvolutionNotesMarkdown(selected), dependencies.stdout);
        }
        return;
      }

      const collection = await collectChangelogCommits(options, dependencies);
      const changelog = groupChangelogCommits(collection.commits);
      const message = changelog.totalCommits === 0 ? noCommitsMessage(collection.range) : undefined;

      if (options.json) {
        writeStdout(
          JSON.stringify(
            {
              range: collection.range,
              ...changelog,
              ...(message ? { message } : {}),
            },
            null,
            2
          ),
          dependencies.stdout
        );
        return;
      }

      if (message) {
        writeStdout(message, dependencies.stdout);
        return;
      }

      const markdown = renderChangelogMarkdown(changelog);
      if (!options.out) {
        writeStdout(markdown, dependencies.stdout);
        return;
      }

      const cwd = path.resolve(dependencies.cwd ?? process.cwd());
      const outputPath = path.resolve(cwd, options.out);
      await prependOutput(outputPath, markdown);
      logger.info(`Changelog updated: ${outputPath}`);
    } catch (error) {
      command.error(error instanceof Error ? error.message : String(error), {
        code: 'buddy.changelog',
        exitCode: 1,
      });
    }
  });

  return command;
}
