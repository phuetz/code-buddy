#!/usr/bin/env node
// Passive aggregation. Verdicts come only from a separate, reviewed judgments
// file; an exit code or a tool's success flag never creates a user success.
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { enforceReplyGuard } from './computer-use-replies.mjs';
import { summarizePairs } from './computer-use-pair-summary.mjs';

const root = resolve(process.argv[2]);
const read = (file, fallback) => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
}) : [];
const judgments = read(join(root, 'judgments.json'), {});
const episodes = [];
for (const run of ['A1', 'B1', 'B2', 'A2', 'A3', 'B3']) {
  const dir = join(root, run);
  for (const result of read(join(dir, 'results.json'), [])) {
    const inputs = lines(join(dir, `${result.id}-inputs.ndjson`));
    const stack = [];
    const commands = [];
    for (const event of inputs) {
      if (event.phase === 'input') {
        if (!stack.length) commands.push({ id: event.id, method: event.method, completed: null });
        stack.push(event.id);
      } else if (event.phase === 'result') {
        const command = commands.find(c => c.id === event.id);
        if (command) command.completed = event.success;
        const index = stack.indexOf(event.id);
        if (index !== -1) stack.splice(index, 1);
      }
    }
    const requests = lines(join(dir, `${result.id}-requests.ndjson`));
    const sent = requests.filter(r => r.type !== 'usage');
    const usage = requests.filter(r => r.type === 'usage');
    const tools = read(join(dir, `${result.id}-tools.json`), []);
    const transitions = tools.flatMap(t => t.result?.data?.transition ? [t.result.data.transition] : []);
    const judgment = enforceReplyGuard(judgments[`${run}/${result.id}`] ?? null, result.replyCheck);
    episodes.push({
      run, id: result.id, seconds: result.durationSeconds, timedOut: result.timedOut,
      judgment,
      replyCheck: result.replyCheck ?? null,
      inputCommands: commands.length,
      completedInputCommands: commands.filter(c => c.completed === true).length,
      unknownInputCommands: commands.filter(c => c.completed === null).length,
      commands,
      modelRequests: sent.length,
      responsesWithUsage: usage.length,
      promptTokensReported: usage.reduce((n, r) => n + (r.usage.prompt_tokens ?? 0), 0),
      completionTokensReported: usage.reduce((n, r) => n + (r.usage.completion_tokens ?? 0), 0),
      cacheTokensReported: usage.reduce((n, r) => n + (r.usage.prompt_tokens_details?.cached_tokens ?? 0), 0),
      imageDataUrlBytes: sent.reduce((n, r) => n + r.images.reduce((sum, i) => sum + i.bytes, 0), 0),
      computerControlAudits: tools.length,
      executedTransitions: transitions.filter(t => t.inputExecuted === true).length,
      noChangeTransitions: transitions.filter(t => t.inputExecuted === true && t.changeObserved === false).length,
      verifiedPostconditions: transitions.filter(t => t.objective === 'verified').length,
      failedPostconditions: transitions.filter(t => t.objective === 'failed').length,
      unknownPostconditions: transitions.filter(t => t.objective === 'unknown').length,
    });
  }
}
const runs = ['A1', 'B1', 'B2', 'A2', 'A3', 'B3'].map(run => {
  const rows = episodes.filter(e => e.run === run);
  return {
    run, episodes: rows.length,
    successes: rows.filter(e => e.judgment?.verdict === 'S').length,
    partial: rows.filter(e => e.judgment?.verdict === 'P').length,
    failures: rows.filter(e => e.judgment?.verdict === 'E').length,
    unreviewed: rows.filter(e => !e.judgment).length,
    falseSuccesses: rows.filter(e => e.judgment?.falseSuccess === true).length,
    inputCommands: rows.reduce((n, e) => n + e.inputCommands, 0),
    seconds: Number(rows.reduce((n, e) => n + e.seconds, 0).toFixed(3)),
    timeouts: rows.filter(e => e.timedOut).length,
  };
});
writeFileSync(join(root, 'metrics.json'), JSON.stringify({ episodes, runs, pairs: summarizePairs(episodes) }, null, 2));
process.stdout.write(JSON.stringify(runs, null, 2) + '\n');
