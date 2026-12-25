import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { collectEnvironmentReads, renderEnvironmentReads, ENV_REFERENCE_START, ENV_REFERENCE_END } from '../src/catalog/environment-reference.js';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--check')) throw new Error('Usage: generate-environment-reference.ts [--check]');
const root = process.cwd();
const file = path.join(root, 'docs/environment-variables.md');
const current = fs.readFileSync(file, 'utf8');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const generated = renderEnvironmentReads(collectEnvironmentReads(root), `https://github.com/phuetz/code-buddy/blob/v${version}/`);
const start = current.indexOf(ENV_REFERENCE_START);
const end = current.indexOf(ENV_REFERENCE_END);
if ((start < 0) !== (end < 0) || (start >= 0 && end < start)) throw new Error('Invalid environment reference markers');
const next = start < 0 ? `${current.trimEnd()}\n\n${generated}\n`
  : current.slice(0, start) + generated + current.slice(end + ENV_REFERENCE_END.length);
if (args.includes('--check')) {
  if (next !== current) {
    process.stderr.write('Environment reference is stale: run npx tsx scripts/generate-environment-reference.ts\n');
    process.exitCode = 1;
  } else process.stdout.write('Environment reference matches literal source reads.\n');
} else {
  fs.writeFileSync(file, next);
  // npm stages its manifests after the version hook. The hook stages generated files.
  const gitTagVersion = process.env.npm_config_git_tag_version;
  if (process.env.npm_new_version === version
      && gitTagVersion !== '' && gitTagVersion !== 'false'
      && fs.existsSync(path.join(root, '.git'))) {
    execFileSync(process.env.npm_config_git || 'git', ['add', '--', 'docs/environment-variables.md'], {
      cwd: root,
      stdio: 'inherit',
    });
  }
  process.stdout.write('Updated docs/environment-variables.md from literal source reads.\n');
}
