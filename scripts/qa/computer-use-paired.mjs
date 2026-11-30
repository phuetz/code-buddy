#!/usr/bin/env node
// Three paired repetitions, counterbalanced A/B, B/A, A/B. Each run owns its
// HOME and display lifecycle; it never shares a mutable app profile with a peer.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const baseline = option('--baseline');
if (!baseline) throw new Error('--baseline must name an existing QA source archive (no clone/worktree).');
const out = resolve(option('--artifacts', join(repo, '_qa/computer-use-paired')));
const home = resolve(option('--home', join(repo, '_qa/computer-use-paired/home')));
const model = option('--model', process.env.GROK_MODEL || 'qwen3.5-4b-ctx32k:latest');
const provider = option('--provider', process.env.CODEBUDDY_PROVIDER || 'ollama');
const order = ['A1', 'B1', 'B2', 'A2', 'A3', 'B3'];
const plan = { order, model, provider, baseline: resolve(baseline), revisionB: repo, runs: [] };
mkdirSync(out, { recursive: true });
let active;
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; active?.kill(signal); });
for (const name of order) {
  if (interrupted) break;
  const argv = [join(repo, 'scripts/qa/cowork-computer-use.mjs'),
    '--home', join(home, name), '--artifacts', join(out, name),
    '--pilot-root', name.startsWith('A') ? resolve(baseline) : repo,
    '--display', option('--display', ':83'), '--timeout', '240',
    '--provider', provider, '--model', model,
    ...['--base-url', '--cowork-base-url', '--pilot-config'].flatMap(key => args.includes(key) ? [key, option(key)] : []),
    '--sandbox-helper', option('--sandbox-helper', '/opt/google/chrome/chrome-sandbox'),
    ...(name.startsWith('B') ? ['--observed'] : []),
    ...(args.includes('--desktop-model-profile') ? ['--desktop-model-profile'] : []),
  ];
  const run = { name, argv, started: new Date().toISOString() };
  plan.runs.push(run);
  writeFileSync(join(out, 'paired-manifest.json'), JSON.stringify(plan, null, 2));
  process.stdout.write(`START ${name}\n`);
  active = spawn(process.execPath, argv, { cwd: repo, env: process.env, stdio: 'inherit' });
  const result = await new Promise((resolve, reject) => {
    active.once('error', reject);
    active.once('close', (code, signal) => resolve({ code, signal }));
  });
  Object.assign(run, result, { finished: new Date().toISOString() });
  writeFileSync(join(out, 'paired-manifest.json'), JSON.stringify(plan, null, 2));
  process.stdout.write(`END ${name}: ${JSON.stringify(result)}\n`);
  if (interrupted) break;
  // Exit 2 deliberately means manual adjudication is still required.
  if (result.code !== 2) throw new Error(`Run ${name} did not finish normally.`);
}
process.exitCode = interrupted ? 130 : 2;
