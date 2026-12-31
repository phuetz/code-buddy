/**
 * `buddy lessons` CLI command
 *
 * Manages the persistent lessons.md self-improvement loop.
 * Lessons are automatically injected before every LLM turn (before the
 * todo suffix) so the agent internalises learned patterns across sessions.
 *
 * Subcommands: list, add, search, graph, clear
 */

import readline from 'node:readline';
import tty from 'node:tty';
import { randomInt } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import {
  getLessonsTracker,
  renderLessonConceptGraph,
  renderLessonConceptVaultFiles,
} from '../agent/lessons-tracker.js';
import type { LessonCategory, LessonGraphRenderFormat } from '../agent/lessons-tracker.js';
import { getLessonCandidateQueue, isIndependentLessonTerminal } from '../agent/lesson-candidate-queue.js';
import type { LessonCandidate, LessonCandidateStatus } from '../agent/lesson-candidate-queue.js';

const VALID_CATEGORIES: LessonCategory[] = ['PATTERN', 'RULE', 'CONTEXT', 'INSIGHT'];
const VALID_CANDIDATE_STATUSES: LessonCandidateStatus[] = ['pending', 'approved', 'discarded'];

// A terminal alone can be unattended. For each decision ask for a
// fresh response before loading writable state or starting a paid request.
async function requireHumanReview(lessons: Command, action: string, id: string): Promise<void> {
  const refuse = () => lessons.error('Lesson decisions require human review in an independent terminal.',
    { code: 'lessons.humanReview' });
  if (!isIndependentLessonTerminal() || !tty.isatty(2)) return refuse();

  const code = String(randomInt(100000, 1000000));
  const prompt = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const target = JSON.stringify({ action, id });
  const timer = setTimeout(() => prompt.close(), 60_000);
  try {
    const answer = await new Promise<string>(resolve => {
      prompt.once('close', () => resolve(''));
      prompt.once('error', () => resolve(''));
      prompt.question(`${target} — Pour confirmer, recopiez ${code} : `, resolve);
    });
    if (answer.trim() !== code) refuse();
  } finally {
    clearTimeout(timer);
    prompt.close();
  }
}

export function createLessonsCommand(): Command {
  const cmd = new Command('lessons');
  cmd.description(
    'Manage lessons learned (self-improvement loop) — injected into every agent turn'
  );

  // ---- list ----------------------------------------------------------------
  cmd
    .command('list')
    .alias('ls')
    .description('List all lessons, optionally filtered by category')
    .option('-c, --category <cat>', `Filter by category: ${VALID_CATEGORIES.join('|')}`)
    .action((opts) => {
      const cat = opts.category?.toUpperCase() as LessonCategory | undefined;
      if (cat && !VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
        process.exit(1);
      }
      const tracker = getLessonsTracker(process.cwd());
      const items = tracker.list(cat);
      if (items.length === 0) {
        console.log('No lessons recorded yet.');
        return;
      }
      // Group by category for readability
      const grouped = new Map<LessonCategory, typeof items>();
      for (const item of items) {
        const arr = grouped.get(item.category) ?? [];
        arr.push(item);
        grouped.set(item.category, arr);
      }
      for (const category of VALID_CATEGORIES) {
        const catItems = grouped.get(category);
        if (!catItems || catItems.length === 0) continue;
        console.log(`\n## ${category}`);
        for (const item of catItems) {
          const ctx = item.context ? ` (${item.context})` : '';
          const date = new Date(item.createdAt).toISOString().slice(0, 10);
          console.log(`  [${item.id}]${ctx} ${item.content}  — ${date} ${item.source}`);
        }
      }
    });

  // ---- show ----------------------------------------------------------------
  cmd
    .command('show <id>')
    .description('Show one lesson by id, with the file(s) it lives in')
    .option('--json', 'Output JSON')
    .action((id, opts) => {
      const tracker = getLessonsTracker(process.cwd());
      const item = tracker.get(id);
      if (!item) {
        console.error(`Lesson not found: ${id}`);
        process.exit(1);
      }
      if (opts.json) {
        console.log(JSON.stringify(item, null, 2));
        return;
      }
      const ctx = item.context ? ` (${item.context})` : '';
      const date = new Date(item.createdAt).toISOString().slice(0, 10);
      console.log(`[${item.id}] ${item.category}${ctx}`);
      console.log(`  ${item.content}`);
      console.log(`  — ${date} ${item.source}`);
      for (const loc of item.locations) console.log(`  file: ${loc.path} (${loc.scope})`);
    });

  // ---- rm ------------------------------------------------------------------
  cmd
    .command('rm <id>')
    .alias('remove')
    .description('Delete a lesson by id (from every file it lives in)')
    .option('--json', 'Output JSON')
    .action(async (id, opts) => {
      const tracker = getLessonsTracker(process.cwd());
      const result = await tracker.removeWithReport(id);
      if (!result.removed) {
        console.error(`Lesson not found: ${id}`);
        process.exit(1);
      }
      if (opts.json) {
        console.log(JSON.stringify({ id, ...result }, null, 2));
        return;
      }
      for (const loc of result.removedFrom) console.log(`Removed [${id}] from ${loc.path} (${loc.scope})`);
    });

  // ---- edit ----------------------------------------------------------------
  cmd
    .command('edit <id>')
    .description('Edit a lesson in place (id, date and source are preserved)')
    .option('--content <text>', 'New content (single line)')
    .option('-c, --category <cat>', `New category: ${VALID_CATEGORIES.join('|')}`)
    .option('--context <ctx>', 'New domain context (single token, hyphens allowed)')
    .option('--clear-context', 'Remove the context')
    .option('--json', 'Output JSON')
    .action(async (id, opts) => {
      if (opts.content === undefined && opts.category === undefined && opts.context === undefined && !opts.clearContext) {
        console.error('Nothing to change — pass at least one of --content, --category, --context, --clear-context');
        process.exit(1);
      }
      let category: LessonCategory | undefined;
      if (opts.category !== undefined) {
        category = opts.category.toUpperCase() as LessonCategory;
        if (!VALID_CATEGORIES.includes(category)) {
          console.error(`Invalid category: ${category}. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
          process.exit(1);
        }
      }
      const tracker = getLessonsTracker(process.cwd());
      try {
        const updated = await tracker.update(id, {
          ...(opts.content !== undefined ? { content: opts.content } : {}),
          ...(category !== undefined ? { category } : {}),
          ...(opts.clearContext ? { context: null } : opts.context !== undefined ? { context: opts.context } : {}),
        });
        if (!updated) {
          console.error(`Lesson not found: ${id}`);
          process.exit(1);
        }
        if (opts.json) {
          console.log(JSON.stringify(updated, null, 2));
          return;
        }
        const ctx = updated.context ? ` (${updated.context})` : '';
        console.log(`Updated [${updated.id}] (${updated.category})${ctx}: ${updated.content}`);
        for (const loc of updated.locations) console.log(`  file: ${loc.path} (${loc.scope})`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  // ---- add -----------------------------------------------------------------
  cmd
    .command('add <content>')
    .description('Add a new lesson')
    .option('-c, --category <cat>', `Category: ${VALID_CATEGORIES.join('|')}`, 'INSIGHT')
    .option('--context <ctx>', 'Optional domain context (e.g. TypeScript, React)')
    .action((content, opts) => {
      const cat = opts.category.toUpperCase() as LessonCategory;
      if (!VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
        process.exit(1);
      }
      const tracker = getLessonsTracker(process.cwd());
      try {
        const item = tracker.add(cat, content, 'manual', opts.context);
        console.log(`Added [${item.id}] (${item.category}): ${item.content}`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  // ---- search --------------------------------------------------------------
  cmd
    .command('search <query>')
    .description('Search lessons by keyword')
    .option('-c, --category <cat>', `Filter by category: ${VALID_CATEGORIES.join('|')}`)
    .option('-n, --limit <n>', 'Max results', '10')
    .action((query, opts) => {
      const cat = opts.category?.toUpperCase() as LessonCategory | undefined;
      if (cat && !VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}`);
        process.exit(1);
      }
      const limit = parseInt(opts.limit, 10) || 10;
      const tracker = getLessonsTracker(process.cwd());
      const results = tracker.search(query, cat).slice(0, limit);
      if (results.length === 0) {
        console.log(`No lessons found matching "${query}".`);
        return;
      }
      console.log(`Found ${results.length} lesson(s) matching "${query}":\n`);
      for (const item of results) {
        const ctx = item.context ? ` (${item.context})` : '';
        console.log(`  [${item.id}] ${item.category}${ctx}: ${item.content}`);
      }
    });

  // ---- graph ---------------------------------------------------------------
  cmd
    .command('graph')
    .description('Build a mini-Obsidian concept graph from lessons')
    .option('-q, --query <query>', 'Optional text filter before graphing')
    .option('--concept <concept>', 'Only graph lessons linked to a concept slug, label, wiki link, or Markdown target')
    .option('-c, --category <cat>', `Filter by category: ${VALID_CATEGORIES.join('|')}`)
    .option('-n, --limit <n>', 'Max lessons to graph', '50')
    .option('--json', 'Print full graph JSON')
    .option('--markdown', 'Print an Obsidian-friendly Markdown index')
    .option('--mermaid', 'Print Mermaid graph diagram')
    .option('--no-keywords', 'Exclude fallback keyword concepts and keep only explicit links, tags, context, and related metadata')
    .option('--graph-output <file>', 'Write graph output to a file')
    .option('--vault <dir>', 'Write an Obsidian-style lessons vault directory')
    .action((opts) => {
      const cat = opts.category?.toUpperCase() as LessonCategory | undefined;
      if (cat && !VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}`);
        process.exit(1);
      }
      const limit = parseInt(opts.limit, 10) || 50;
      const tracker = getLessonsTracker(process.cwd());
      const graph = tracker.buildConceptGraph({
        query: opts.query,
        concept: opts.concept,
        category: cat,
        includeKeywords: opts.keywords !== false,
        limit,
      });
      const format: LessonGraphRenderFormat = opts.json
        ? 'json'
        : opts.markdown
          ? 'markdown'
          : opts.mermaid
            ? 'mermaid'
            : inferGraphOutputFormat(opts.graphOutput);
      const output = renderLessonConceptGraph(graph, format);

      if (opts.vault) {
        const files = renderLessonConceptVaultFiles(graph);
        writeLessonVault(opts.vault, files);
        console.log(`Lessons vault exported to ${opts.vault} (${files.length} files)`);
        return;
      }

      if (opts.graphOutput) {
        const outputDir = path.dirname(path.resolve(opts.graphOutput));
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(opts.graphOutput, output, 'utf-8');
        console.log(`Graph exported to ${opts.graphOutput}`);
        return;
      }

      console.log(output);
    });

  // ---- clear ---------------------------------------------------------------
  cmd
    .command('clear')
    .description('Remove lessons (all or by category)')
    .option('-c, --category <cat>', `Remove only this category: ${VALID_CATEGORIES.join('|')}`)
    .option('-y, --yes', 'Skip confirmation prompt')
    .action((opts) => {
      const cat = opts.category?.toUpperCase() as LessonCategory | undefined;
      if (cat && !VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}`);
        process.exit(1);
      }
      if (!opts.yes) {
        const target = cat ? `category ${cat}` : 'ALL lessons';
        console.log(`This will remove ${target}. Pass --yes to confirm.`);
        return;
      }
      const tracker = getLessonsTracker(process.cwd());
      const n = tracker.clearByCategory(cat);
      console.log(`Cleared ${n} lesson(s)${cat ? ` in category ${cat}` : ''}.`);
    });

  // ---- context (preview) ---------------------------------------------------
  cmd
    .command('context')
    .description('Preview the lessons context block injected into each agent turn')
    .action(async () => {
      const tracker = getLessonsTracker(process.cwd());
      const review = process.env.CODEBUDDY_LESSON_RETIREMENT_REVIEW === 'true'
        ? await import('../agent/lesson-retirement.js').then(m => m.openLessonRetirement(process.cwd()))
        : undefined;
      const block = review ? tracker.buildContextBlock({ includeLesson: review.include }) : tracker.buildContextBlock();
      if (!block) console.log('No lessons — nothing to inject.');
      else console.log(block);
    });

  // ---- stats ---------------------------------------------------------------
  cmd
    .command('stats')
    .description('Show statistics about recorded lessons')
    .action(() => {
      const tracker = getLessonsTracker(process.cwd());
      const stats = tracker.getStats();
      console.log(`Total: ${stats.total}`);
      for (const cat of VALID_CATEGORIES) {
        console.log(`  ${cat}: ${stats.byCategory[cat] ?? 0}`);
      }
      if (stats.oldestAt) console.log(`Oldest: ${new Date(stats.oldestAt).toISOString().slice(0, 10)}`);
      if (stats.newestAt) console.log(`Newest: ${new Date(stats.newestAt).toISOString().slice(0, 10)}`);
    });

  // ---- export --------------------------------------------------------------
  cmd
    .command('export')
    .description('Export lessons to stdout or a file')
    .option('-f, --format <fmt>', 'Output format: md|json|csv', 'md')
    .option('-o, --output <file>', 'Write to file instead of stdout')
    .action((opts) => {
      const fmt = (opts.format as 'md' | 'json' | 'csv') || 'md';
      if (!['md', 'json', 'csv'].includes(fmt)) {
        console.error(`Invalid format: ${fmt}. Must be one of: md, json, csv`);
        process.exit(1);
      }
      const tracker = getLessonsTracker(process.cwd());
      const content = tracker.export(fmt);
      if (opts.output) {
        fs.writeFileSync(opts.output, content, 'utf-8');
        console.log(`Exported to ${opts.output}`);
      } else {
        console.log(content);
      }
    });

  // ---- provenance ----------------------------------------------------------
  cmd
    .command('provenance <lessonId>')
    .description('Show what created a lesson and which runs have used it')
    .option('--json', 'Output JSON')
    .action(async (lessonId: string, opts: { json?: boolean }) => {
      const { getLessonProvenanceIndex } = await import('../agent/lesson-provenance.js');
      const record = getLessonProvenanceIndex(process.cwd()).getProvenance(lessonId);

      if (opts.json) {
        console.log(JSON.stringify(record ?? { lessonId, createdBy: undefined, usedBy: [] }, null, 2));
        return;
      }

      if (!record) {
        console.log(`No provenance recorded for lesson ${lessonId}.`);
        return;
      }
      console.log(`\nProvenance for lesson ${lessonId}`);
      if (record.createdBy) {
        const c = record.createdBy;
        const parts = [
          c.runId ? `run ${c.runId}` : null,
          c.outcomeId ? `outcome ${c.outcomeId}` : null,
          c.sagaId ? `saga ${c.sagaId}` : null,
        ].filter(Boolean).join(', ');
        console.log(`  Created by: ${parts || '(unknown)'}${c.note ? ` — ${c.note}` : ''}`);
        console.log(`              at ${new Date(c.at).toISOString()}`);
      } else {
        console.log('  Created by: (not recorded)');
      }
      console.log(`  Used by (${record.usedBy.length} run(s)):`);
      for (const usage of record.usedBy.slice(-20)) {
        const outcome = process.env.CODEBUDDY_LESSON_OUTCOMES === 'true' && usage.status
          ? ` — ${usage.status}, ${usage.probablyFollowed ? 'probably followed' : 'presented'}` +
            (usage.provenOutcomeId ? `, verified task ${usage.provenOutcomeId}` : '')
          : '';
        console.log(`    - ${usage.runId}  ${new Date(usage.at).toISOString()}${outcome}`);
      }
      console.log('');
    });

  // ---- use (record that a run loaded a lesson) -----------------------------
  cmd
    .command('use <lessonId>')
    .description('Record that a run loaded a lesson (used-by provenance)')
    .requiredOption('--run <runId>', 'The run that used the lesson')
    .action(async (lessonId: string, opts: { run: string }) => {
      const { getLessonProvenanceIndex } = await import('../agent/lesson-provenance.js');
      getLessonProvenanceIndex(process.cwd()).recordUsage(lessonId, opts.run);
      console.log(`Recorded usage: lesson ${lessonId} used by run ${opts.run}`);
    });

  // ---- candidate (review queue, Hermes parity item 7) ----------------------
  cmd.addCommand(createLessonCandidateCommand(cmd));

  if (process.env.CODEBUDDY_LESSON_RETIREMENT_REVIEW === 'true') {
    cmd.command('retirement <action> [id]')
      .description('Revoir les retraits proposés (list, accept, decline, restore)')
      .option('--by <name>', 'Responsable de la décision humaine')
      .action(async (action: string, id: string | undefined, opts: { by?: string }) => {
        if (action !== 'list') await requireHumanReview(cmd, action, id ?? '');
        const { openLessonRetirement } = await import('../agent/lesson-retirement.js');
        const review = await openLessonRetirement(process.cwd());
        if (!review) throw new Error('Relecture indisponible pour cette session.');
        if (action === 'list') {
          const items = review.list();
          console.log(JSON.stringify({ items, ...(!items.length && { reason: 'pas assez de données' }) }));
        } else {
          console.log(JSON.stringify(review.decide(id ?? '', action, opts.by)));
        }
      });
  }

  // ---- decay ---------------------------------------------------------------
  cmd
    .command('decay')
    .description('Remove old INSIGHT lessons past their age limit')
    .option('-d, --days <n>', 'Max age in days for INSIGHT lessons', '90')
    .option('--dry-run', 'Show what would be removed without deleting')
    .action((opts) => {
      const maxAge = parseInt(opts.days, 10) || 90;
      const tracker = getLessonsTracker(process.cwd());
      if (opts.dryRun) {
        const threshold = Date.now() - maxAge * 86_400_000;
        const toRemove = tracker.list('INSIGHT').filter(i => i.createdAt > 0 && i.createdAt < threshold);
        console.log(`Would remove ${toRemove.length} INSIGHT lesson(s) older than ${maxAge} days.`);
      } else {
        const n = tracker.autoDecay(maxAge);
        console.log(`Removed ${n} expired INSIGHT lesson(s).`);
      }
    });

  return cmd;
}

/**
 * `buddy lessons candidate ...` — review queue for proposed lessons.
 *
 * The agent (or a human) PROPOSES lessons here; nothing is written into
 * lessons.md until a reviewer explicitly approves a candidate. This is the
 * "no silent procedural memory mutation" guarantee from the Hermes learning
 * loop (parity TODO item 7).
 */
function createLessonCandidateCommand(lessons: Command): Command {
  const cmd = new Command('candidate');
  cmd.alias('candidates');
  cmd.description('Review queue for proposed lessons (approve/edit/discard before they reach lessons.md)');

  if (process.env.CODEBUDDY_LEARNING_PAIRED_REVIEW === 'true') {
    cmd.command('compare <id>')
      .description('Relire le verdict ou envoyer la proposition et les cas au fournisseur paired avec un budget explicite')
      .option('--budget <calls>', 'Autoriser au plus 20 appels, deux par cas')
      .action(async (id: string, opts: { budget?: string }) => {
        if (opts.budget !== undefined) await requireHumanReview(lessons, `compare --budget ${opts.budget}`, id);
        const { reviewLessonCandidate } = await import('../agent/lesson-paired-review.js');
        const result = await reviewLessonCandidate(process.cwd(), id, opts.budget === undefined ? undefined : Number(opts.budget));
        console.log(JSON.stringify(result));
      });
  }

  cmd
    .command('propose <content>')
    .description('Propose a lesson candidate (does NOT write lessons.md)')
    .option('-c, --category <cat>', `Category: ${VALID_CATEGORIES.join('|')}`, 'INSIGHT')
    .option('--context <ctx>', 'Optional domain context (e.g. TypeScript, React)')
    .option('--run <runId>', 'Originating run id for provenance')
    .option('--note <note>', 'Free-form provenance note')
    .action((content: string, opts: { category: string; context?: string; run?: string; note?: string }) => {
      const cat = opts.category.toUpperCase() as LessonCategory;
      if (!VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
        process.exit(1);
      }
      try {
        const queue = getLessonCandidateQueue(process.cwd());
        const { candidate, deduped } = queue.propose({
          category: cat,
          content,
          ...(opts.context ? { context: opts.context } : {}),
          source: 'manual',
          ...(opts.run || opts.note
            ? { provenance: { ...(opts.run ? { runId: opts.run } : {}), ...(opts.note ? { note: opts.note } : {}) } }
            : {}),
        });
        const prefix = deduped ? 'Matched existing pending candidate' : 'Proposed candidate';
        console.log(`${prefix} [${candidate.id}] (${candidate.category}): ${candidate.content}`);
        console.log('Approve it with: buddy lessons candidate approve ' + candidate.id + ' --by <name>');
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  cmd
    .command('list')
    .alias('ls')
    .description('List lesson candidates, optionally filtered by status')
    .option('-s, --status <status>', `Filter: ${VALID_CANDIDATE_STATUSES.join('|')}`)
    .option('--json', 'Output JSON')
    .action((opts: { status?: string; json?: boolean }) => {
      const status = opts.status?.toLowerCase() as LessonCandidateStatus | undefined;
      if (status && !VALID_CANDIDATE_STATUSES.includes(status)) {
        console.error(`Invalid status: ${status}. Must be one of: ${VALID_CANDIDATE_STATUSES.join(', ')}`);
        process.exit(1);
      }
      const queue = getLessonCandidateQueue(process.cwd());
      const items = queue.list(status);
      if (opts.json) {
        console.log(JSON.stringify(items, null, 2));
        return;
      }
      if (items.length === 0) {
        console.log(status ? `No ${status} lesson candidates.` : 'No lesson candidates yet.');
        return;
      }
      for (const item of items) {
        console.log(formatCandidateLine(item));
      }
    });

  cmd
    .command('show <id>')
    .description('Show a single lesson candidate')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const candidate = getLessonCandidateQueue(process.cwd()).get(id);
      if (!candidate) {
        console.error(`Lesson candidate not found: ${id}`);
        process.exit(1);
        return;
      }
      const comparison = process.env.CODEBUDDY_LEARNING_PAIRED_REVIEW === 'true' && candidate.status === 'pending'
        ? await import('../agent/lesson-paired-review.js').then(m => m.reviewLessonCandidate(process.cwd(), id)).catch(() => undefined)
        : undefined;
      if (opts.json) {
        console.log(JSON.stringify(comparison ? { ...candidate, comparison } : candidate, null, 2));
        return;
      }
      console.log(formatCandidateLine(candidate));
      if (comparison) console.log('  Comparaison — ' + JSON.stringify(comparison));
      if (candidate.context) console.log(`  context: ${candidate.context}`);
      if (candidate.provenance) console.log(`  provenance: ${JSON.stringify(candidate.provenance)}`);
      if (candidate.reviewedBy) console.log(`  reviewed by: ${candidate.reviewedBy}`);
      if (candidate.reviewNote) console.log(`  review note: ${candidate.reviewNote}`);
      if (candidate.approvedLessonId) console.log(`  approved lesson: ${candidate.approvedLessonId}`);
    });

  cmd
    .command('approve <id>')
    .description('Approve a candidate — writes it into lessons.md (requires a reviewer)')
    .requiredOption('--by <name>', 'Human reviewer approving the candidate')
    .option('--content <content>', 'Edit the lesson content before writing')
    .option('-c, --category <cat>', `Override category: ${VALID_CATEGORIES.join('|')}`)
    .option('--context <ctx>', 'Override domain context')
    .option('--note <note>', 'Reviewer note')
    .action(async (
      id: string,
      opts: { by: string; content?: string; category?: string; context?: string; note?: string },
    ) => {
      await requireHumanReview(lessons, 'approve', id);
      const cat = opts.category?.toUpperCase() as LessonCategory | undefined;
      if (cat && !VALID_CATEGORIES.includes(cat)) {
        console.error(`Invalid category: ${cat}. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
        process.exit(1);
      }
      try {
        const queue = getLessonCandidateQueue(process.cwd());
        const { candidate, lesson } = await queue.approve(id, {
          reviewedBy: opts.by,
          ...(opts.content ? { content: opts.content } : {}),
          ...(cat ? { category: cat } : {}),
          ...(opts.context !== undefined ? { context: opts.context } : {}),
          ...(opts.note ? { reviewNote: opts.note } : {}),
        });
        console.log(`Approved candidate ${candidate.id} → lesson [${lesson.id}] (${lesson.category}): ${lesson.content}`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  cmd
    .command('discard <id>')
    .description('Discard a candidate (it will never reach lessons.md)')
    .option('--by <name>', 'Reviewer discarding the candidate')
    .option('--reason <reason>', 'Why it was discarded')
    .action(async (id: string, opts: { by?: string; reason?: string }) => {
      await requireHumanReview(lessons, 'discard', id);
      try {
        const candidate = getLessonCandidateQueue(process.cwd()).discard(id, {
          ...(opts.by ? { reviewedBy: opts.by } : {}),
          ...(opts.reason ? { reason: opts.reason } : {}),
        });
        console.log(`Discarded candidate ${candidate.id}.`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  return cmd;
}

function formatCandidateLine(item: LessonCandidate): string {
  const ctx = item.context ? ` (${item.context})` : '';
  const date = new Date(item.createdAt).toISOString().slice(0, 10);
  return `[${item.id}] ${item.status.toUpperCase()} ${item.category}${ctx}: ${item.content}  — ${date}`;
}

function inferGraphOutputFormat(outputPath?: string): LessonGraphRenderFormat {
  if (!outputPath) return 'summary';

  const ext = path.extname(outputPath).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.mmd' || ext === '.mermaid') return 'mermaid';
  return 'summary';
}

function writeLessonVault(root: string, files: { path: string; content: string }[]): void {
  const rootPath = path.resolve(root);
  fs.mkdirSync(rootPath, { recursive: true });

  for (const file of files) {
    const target = path.resolve(rootPath, file.path);
    if (target !== rootPath && !target.startsWith(rootPath + path.sep)) {
      throw new Error(`Refusing to write outside vault: ${file.path}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, 'utf-8');
  }
}
