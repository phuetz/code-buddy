/**
 * `buddy spec next` — feed the next approved story to the autonomous coding runner.
 *
 * This is the execution end of the BMAD-inspired pipeline (Commit 3). It closes the
 * collaboration loop: the planning personas (`buddy spec plan`) produce review-gated
 * stories, a human approves one, and `spec next` hands that story — now carrying its
 * runner-contract fields (`allowedPaths` / `verification` / `riskLevel`) — to the
 * autonomous coding runner, which can itself delegate to fleet peers (`--fleet`).
 *
 * Lineage is durable: story → run (runId) → outcome. The story transitions
 * `approved → in_progress` before the run and, based on the run's terminal status,
 * `→ done` (with the verification as evidence) or `→ blocked` (with the reason). A run
 * that only scaffolds (no edit proposal supplied) leaves the story `in_progress` with
 * the command that continues it — never a false completion. Naming the story with
 * `--story` resumes it; a story in progress is never picked by default.
 *
 * The runner is 286KB+; it is lazy-imported inside the action so it never inflates CLI
 * boot. The contract module is small and imported normally.
 */

import { Command } from 'commander';
import fs from 'fs';
import { execFileSync } from 'node:child_process';
import { withGitSafety } from '../utils/git-safety.js';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { writeFileAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { redactSecrets } from '../security/data-redaction.js';
import path from 'path';
import { getSpecStore } from '../spec/spec-store.js';
import type { SpecStory, SpecRiskLevel } from '../spec/spec-store.js';
import {
  validateAgenticCodingTaskContract,
  validateAgenticCodingEditProposal,
  type AgenticCodingTaskContract,
} from '../agent/autonomous/agentic-coding-contract.js';
import { answerInTerminal, type TerminalConfirmations } from './terminal-confirmation.js';
import { quoteShellArgument } from '../utils/shell-configuration.js';

type FleetPolicy = AgenticCodingTaskContract['fleetPolicy'];

interface NextOptions {
  project?: string;
  story?: string;
  allowedPath: string[];
  verify: string[];
  fleet: string;
  risk?: string;
  editProposalFile?: string;
  apply?: boolean;
  runVerification?: boolean;
  output: string;
  dryRun?: boolean;
}

export function createNextCommand(): Command {
  const cmd = new Command('next');
  cmd
    .description('Feed the next approved story to the autonomous coding runner (lineage: story → run → outcome)')
    .option('-p, --project <id>', 'Project id (default: active)')
    .option('--story <id>', 'Run this approved story instead of the oldest one, or resume it when it is in progress')
    .option('--allowed-path <path>', 'Allow one more path, added to those of the story (repeatable)', collect, [])
    .option('--verify <cmd>', 'Write a check yourself; those of the story remain required (repeatable)', collect, [])
    .option('--fleet <policy>', 'Fleet collaboration: none | read-only-help | delegated-slices', 'none')
    .option('--risk <level>', 'Override riskLevel: low | medium | high')
    .option('--edit-proposal-file <path>', 'Apply a pre-produced edit proposal (drives the story toward done)')
    .option('--apply', 'Apply edits (requires --edit-proposal-file)', false)
    .option('--run-verification', 'Execute the checks; each one must be repeated with --verify', false)
    .option('--output <fmt>', 'Contract output format: text | json', 'text')
    .option('--dry-run', 'Print the contract and exit without transitioning or running', false)
    .action(async (opts: NextOptions) => {
      const store = getSpecStore(process.cwd());
      const projectId = resolveProjectId(store, opts.project);
      if (!projectId) return;

      const story = pickStory(store, projectId, opts.story);
      if (!story) return; // pickStory already reported why

      // ---- build + validate the contract BEFORE any state transition ----------
      const task = buildTaskText(story);
      if (!task) {
        return fail(
          `Story ${story.id} has no narrative or acceptance criteria — re-shard or edit it before running.`,
        );
      }
      const allowedPaths = unique([...opts.allowedPath, ...(story.allowedPaths ?? [])]);
      const verification = unique([...opts.verify, ...(story.verification ?? [])]);
      const fleetPolicy = parseFleetPolicy(opts.fleet);
      const riskLevel = parseRisk(opts.risk) ?? story.riskLevel ?? 'low';

      const candidate = {
        repo: process.cwd(),
        task,
        allowedPaths,
        verification,
        riskLevel,
        output: opts.output === 'json' ? 'json' : 'text',
        fleetPolicy,
      };
      const validation = validateAgenticCodingTaskContract(candidate);
      if (!validation.success) {
        console.error(`Cannot build a task contract from story ${story.id}:`);
        for (const err of validation.errors) console.error(`  - ${err}`);
        console.error(
          'Supply the missing fields with --allowed-path / --verify, or re-shard the story so it carries them.',
        );
        process.exit(1);
        return;
      }
      const contract = validation.contract;

      const generated = opts.runVerification ? contract.verification.filter(command => !opts.verify.includes(command)) : [];
      if (generated.length && !opts.dryRun) {
        return fail([
          'The plan proposes checks that you have not written yourself:',
          ...generated.map(command => `  ${command}`),
          'Read them. To accept them, run this command, which repeats every check with --verify:',
          `  ${commandLine({ ...opts, verify: contract.verification })}`,
        ].join('\n'));
      }

      if (opts.dryRun) {
        console.log(JSON.stringify(contract, null, 2));
        if (contract.output !== 'json') console.log(`\n(dry run — story ${story.id} left ${story.status})`);
        return;
      }

      if (opts.editProposalFile) {
        let input: unknown;
        try {
          input = JSON.parse(fs.readFileSync(path.resolve(opts.editProposalFile), 'utf8'));
        } catch {
          return fail('Cannot read the edit proposal as JSON. Correct the file and retry the same command.');
        }
        const parsed = validateAgenticCodingEditProposal(input);
        if (!parsed.success || parsed.proposal.edits.some(edit => edit.path === EXAMPLE_PATH && edit.find === 'old text' && edit.replace === 'new text')) {
          const detail = parsed.success ? 'Replace the example with your own edit.' : parsed.errors.join('\n');
          return fail(`Invalid edit proposal. ${detail}\nCorrect the file and retry the same command. Story unchanged.`);
        }
      }

      const progress = contract.output === 'json' ? console.error : console.log;

      // ---- durable run dir + task file (lineage artifact) ---------------------
      const runId = `spec-${story.id}-${randomUUID()}`;
      const runDir = path.join(process.cwd(), '.codebuddy', 'specs', projectId, 'runs', runId);
      const taskFile = path.join(runDir, 'task.json');
      try {
        store.reserveStoryRun(story, runId);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
      const superseded = `Run ${runId} was superseded. No result was saved for story ${story.id}.`;
      const interrupted = () => {
        if (!store.finishStoryRun(projectId, story.id, runId, undefined)) console.error(superseded);
      };
      process.once('exit', interrupted);
      let report: import('../agent/autonomous/agentic-coding-runner.js').AgenticCodingRunReport;
      let terminal: TerminalConfirmations | undefined;
      try {
        writeJsonAtomicSync(taskFile, contract);
        if (story.status === 'in_progress') {
          const previous = story.lineage?.runId;
          if (previous && !fs.existsSync(path.join(path.dirname(runDir), previous, 'report.json'))) {
            console.error(`Run ${previous} left no report. Resuming the interrupted story.`);
          }
          progress(`Story ${story.id} resumed (run ${runId})`);
          showSavedWork(story.id, progress);
        } else {
          progress(`Story ${story.id} → IN_PROGRESS (run ${runId})`);
        }
        const { ConfirmationService } = await import('../utils/confirmation-service.js');
        terminal = answerInTerminal(ConfirmationService.getInstance());
        const runner = await import('../agent/autonomous/agentic-coding-runner.js');
        report = await runner.runAgenticCodingCell({
          taskFile,
          runId,
          ...(opts.editProposalFile ? { editProposalFile: path.resolve(opts.editProposalFile) } : {}),
          applyEdits: Boolean(opts.apply),
          runVerification: Boolean(opts.runVerification),
          operatorVerification: opts.verify,
          ...(story.status === 'in_progress' ? { resumeStoryId: story.id } : {}),
        });
        const outcome = runOutcome(report, runId);
        // Keep the runner's redaction and publish the run file only under the
        // same lock as its evidence. A superseded runner publishes neither.
        const serialized = redactSecrets(`${JSON.stringify(report, null, 2)}\n`);
        if (!store.finishStoryRun(projectId, story.id, runId, outcome, () => {
          writeFileAtomicSync(path.join(runDir, 'report.json'), serialized);
        })) {
          console.error(superseded);
          process.exitCode = 1;
          return;
        }
        if (contract.output !== 'json' && !report.interruptedBranch && !report.rollback && report.status !== 'edited') {
          console.log(runner.renderAgenticCodingRunReport(report));
        }
      } catch (err) {
        const aborted = err instanceof Error && err.name === 'AbortError';
        const reason = `autonomous run failed: ${err instanceof Error ? err.message : String(err)}`;
        const current = store.finishStoryRun(projectId, story.id, runId, aborted ? undefined : { reason });
        console.error(!current ? superseded : aborted
          ? `Run interrupted. Resume with --story ${story.id}.`
          : `Story ${story.id} → BLOCKED: ${reason}`);
        process.exitCode = 1;
        return;
      } finally {
        process.off('exit', interrupted);
        terminal?.dispose();
      }

      showOutcome(story.id, runId, report, progress, { ...opts, story: story.id, verify: contract.verification });
      if (contract.output === 'json') console.log(JSON.stringify(report, null, 2));
    });

  return cmd;
}

// ============================================================================
// Outcome mapping
// ============================================================================

type RunReport = import('../agent/autonomous/agentic-coding-runner.js').AgenticCodingRunReport;

function runOutcome(report: RunReport, runId: string) {
  if (report.interruptedBranch) return undefined;
  switch (report.status) {
    case 'verified':
      return { evidence: summarizeVerification(report) || `autonomous run ${runId} verified` };
    case 'blocked':
    case 'validation_failed':
    case 'verification_failed':
      return { reason: summarizeFailure(report) || `run ${runId} ended ${report.status}` };
    default:
      return undefined;
  }
}

const EXAMPLE_PATH = 'src/example-to-replace.txt';

function proposalPath(supplied?: string): string {
  let root = fs.realpathSync(process.cwd());
  for (let dir = root; ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    if (fs.statSync(git, { throwIfNoEntry: false })?.isFile() || fs.existsSync(path.join(git, 'HEAD'))) {
      root = dir;
      break;
    }
    if (dir === path.dirname(dir)) break;
  }
  const outside = (file: string) => {
    const relative = path.relative(root, file);
    return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
  };
  if (supplied && fs.existsSync(supplied) && outside(fs.realpathSync(supplied))) return path.resolve(supplied);
  for (const base of [tmpdir(), homedir()]) {
    const real = fs.realpathSync(base);
    if (!outside(real)) continue;
    const file = path.join(fs.mkdtempSync(path.join(real, 'buddy-spec-')), 'proposal.json');
    // No executable edit until the operator supplies one.
    if (supplied && fs.existsSync(supplied)) writeFileAtomicSync(file, fs.readFileSync(supplied));
    else writeJsonAtomicSync(file, {
      summary: 'Example only. Replace this summary and edit before running.',
      edits: [{ type: 'replace_text', path: EXAMPLE_PATH, find: 'old text', replace: 'new text' }],
    });
    return file;
  }
  throw new Error('Choose a temporary directory outside the repository for the edit proposal.');
}

// A crash can leave a stash even before the sandbox branch exists. Look it
// up afresh at each boundary. Never address it by its mutable stack position.
function showSavedWork(storyId: string, progress: (message: string) => void): void {
  let list: string;
  try {
    list = execFileSync('git', withGitSafety(['stash', 'list', '--format=%H%x09%s']), {
      cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    progress(`Could not check for saved changes for story ${storyId}. Inspect git stash list.`);
    return;
  }
  const prefix = `codebuddy-self-improve-spec-${storyId}-`;
  for (const line of list.split(/\r?\n/)) {
    const [oid, subject] = line.split('\t');
    const name = subject?.split(': ').at(-1);
    if (!oid || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || !name?.startsWith(prefix)) continue;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name.slice(prefix.length))) continue;
    progress(`Your changes are saved in Git stash ${name}. To recover them on your original branch with a clean working tree, run`);
    progress(`  git stash apply --index ${oid}`);
  }
}

function showOutcome(
  storyId: string, runId: string, report: RunReport, progress: (message: string) => void, next: NextOptions,
): void {
  const outcome = runOutcome(report, runId);
  if (report.interruptedBranch) {
    progress(`Story ${storyId} stays IN_PROGRESS. ${report.blockedReasons.join(' ')}`);
    process.exitCode = 1;
    return;
  }
  if (report.rollback === 'restored') progress('The runner rolled back the changes.');
  if (report.rollback === 'failed') progress('Rollback failed. Inspect the working tree before retrying.');
  if (outcome?.evidence) {
    progress(`Story ${storyId} → DONE (evidence: ${outcome.evidence})`);
    showSavedWork(storyId, progress);
  } else if (outcome?.reason) {
    progress(`Story ${storyId} → BLOCKED: ${outcome.reason}`);
    showSavedWork(storyId, progress);
    process.exitCode = 1;
  } else {
    progress(`Story ${storyId} stays IN_PROGRESS (run status: ${report.status}).`);
    const editProposalFile = proposalPath(next.editProposalFile);
    if (report.status === 'edited' && !report.rollback) progress('Unverified edits may have been rolled back. Check the working tree.');
    progress(`  Put the edits in ${editProposalFile}, read the checks, then apply and verify together in a terminal:`);
    progress(`  ${commandLine({ ...next, editProposalFile, apply: true, runVerification: true })}`);
    progress(`  Or block it:  buddy spec story block ${storyId} --reason "<why>"`);
  }
}

function summarizeVerification(report: RunReport): string {
  const parts = report.verification.map((v) => `${v.command}: ${v.status}`);
  return parts.join('; ');
}

function summarizeFailure(report: RunReport): string {
  const failedChecks = report.verification
    .filter((v) => v.status !== 'passed')
    .map((v) => `${v.command} ${v.status}${v.reason ? ` (${v.reason})` : ''}`);
  return [...report.blockedReasons, ...report.validationErrors, ...failedChecks]
    .filter(Boolean)
    .join('; ');
}

// ============================================================================
// Helpers
// ============================================================================

/** The complete command for these options, ready to paste in the host shell. */
function commandLine(opts: NextOptions): string {
  const quote = (value: string) => (/^[\w./:@%+=-]+$/.test(value) ? value : quoteShellArgument(value));
  const option = (name: string, value?: string) => (value ? [`${name} ${quote(value)}`] : []);
  return [
    'buddy spec next',
    ...option('--project', opts.project),
    ...option('--story', opts.story),
    ...opts.allowedPath.flatMap(value => option('--allowed-path', value)),
    ...option('--fleet', opts.fleet === 'none' ? undefined : opts.fleet),
    ...option('--risk', opts.risk),
    ...option('--output', opts.output === 'json' ? opts.output : undefined),
    ...option('--edit-proposal-file', opts.editProposalFile),
    ...(opts.apply ? ['--apply'] : []),
    ...(opts.runVerification ? ['--run-verification'] : []),
    ...opts.verify.flatMap(value => option('--verify', value)),
  ].join(' ');
}

const NOT_RUNNABLE = {
  draft: (id: string) => `Approve it first: buddy spec story approve ${id} --by <name>`,
  blocked: (id: string) => `Reopen it, then approve it: buddy spec story reopen ${id}`,
  done: () => 'It is finished; add a new story to go further.',
};

function pickStory(
  store: ReturnType<typeof getSpecStore>,
  projectId: string,
  explicitId?: string,
): SpecStory | null {
  if (explicitId) {
    const story = store.getStory(projectId, explicitId);
    if (!story) {
      fail(`Story not found: ${explicitId}`);
      return null;
    }
    if (story.status === 'approved' || story.status === 'in_progress') return story;
    fail(`Story ${explicitId} is ${story.status}, not approved. ${NOT_RUNNABLE[story.status](explicitId)}`);
    return null;
  }
  const approved = store.listStories(projectId, 'approved')
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const first = approved[0];
  if (!first) {
    console.log('No approved stories. Approve one with: buddy spec story approve <id> --by <name>');
    return null;
  }
  return first;
}

function buildTaskText(story: SpecStory): string {
  const parts: string[] = [story.title];
  if (story.narrative.trim()) parts.push('', story.narrative.trim());
  if (story.acceptanceCriteria.length > 0) {
    parts.push('', 'Acceptance criteria:', ...story.acceptanceCriteria.map((c) => `- ${c}`));
  }
  return parts.join('\n').trim();
}

function parseFleetPolicy(value: string): FleetPolicy {
  const v = (value ?? '').trim();
  if (v === 'read-only-help' || v === 'delegated-slices' || v === 'none') return v;
  throw new Error('--fleet must be one of: none, read-only-help, delegated-slices');
}

function parseRisk(value?: string): SpecRiskLevel | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  throw new Error('--risk must be one of: low, medium, high');
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const v = (raw ?? '').trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

function resolveProjectId(
  store: ReturnType<typeof getSpecStore>,
  explicit?: string,
): string | null {
  if (explicit) {
    if (!store.getProject(explicit)) {
      fail(`Spec project not found: ${explicit}`);
      return null;
    }
    return explicit;
  }
  const active = store.getActiveProjectId();
  if (!active) {
    fail('No active spec project. Start one with: buddy spec plan start "<goal>"');
    return null;
  }
  return active;
}

function fail(message: string): void {
  console.error(message);
  process.exit(1);
}
