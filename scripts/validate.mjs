#!/usr/bin/env node
/** Run every validation stage sequentially; always retain failures and test filters. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function validationSteps(testArguments = []) {
  return [
    ['run', 'lint'],
    ['run', 'typecheck'],
    ['run', 'check:lock:npm10'],
    ['run', 'check:pack'],
    ['run', 'check:package'],
    ['test', '--', ...testArguments],
    ['run', 'check:secrets'],
    ['run', 'check:personal-data'],
    ['run', 'check:no-hardcoded-models'],
  ];
}

export function runValidation(testArguments, { npmPath, spawn = spawnSync } = {}) {
  if (!npmPath) {
    process.stderr.write('Lancer la validation avec npm run validate.\n');
    return 2;
  }
  let failure = 0;
  for (const args of validationSteps(testArguments)) {
    process.stdout.write(`\n[validate] npm ${args.join(' ')}\n`);
    const result = spawn(process.execPath, [npmPath, ...args], { stdio: 'inherit' });
    if (result.error) process.stderr.write(`${result.error.message}\n`);
    if (result.status !== 0 || result.error) failure = failure || result.status || 1;
  }
  return failure;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runValidation(process.argv.slice(2), { npmPath: process.env.npm_execpath });
}
