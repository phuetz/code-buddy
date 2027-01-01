import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

function run(args: string[], quiet = false, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    encoding: 'utf8', input: '', timeout: 30000,
    env: { ...process.env, CODEBUDDY_PROVIDER: 'ollama', OLLAMA_HOST: 'http://127.0.0.1:1',
      CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_QUIET: String(quiet), ...env },
  });
  if (result.error) throw result.error;
  return result;
}

it('silences only startup confirmations in quiet mode', () => {
  const args = ['--mcp-debug', '--vim', '--force-tools', '--auto-approve', '--add-dir', resolve('tests'), '--model', 'fixture'];
  const normal = run(args);
  const quiet = run(args, true);
  for (const label of ['MCP debug: ENABLED', 'Vim mode: ENABLED', 'Force tools: ENABLED', 'Auto-approve: ENABLED', 'Writable directories added:']) {
    expect(normal.stderr).toContain(label);
    expect.soft(quiet.stderr).not.toContain(label);
  }
  expect(quiet.status).toBe(normal.status);
}, 65000);

it('prints the frozen audit date in plain text', () => {
  const result = run(['hermes', 'parity']);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Frozen audit (2026-07-06)');
}, 35000);

const guide = readFileSync('docs/getting-started.md', 'utf8');
it('documents changelog outside a Git checkout', () => {
  expect(guide).toContain('This directory is not a Git repository');
  expect(guide).toContain('from the packaged changelog without Git');
});
it('points triage users to the full help', () => {
  expect(guide.split('\n').find(line => line.startsWith('| `buddy triage '))).toContain('buddy --help-all');
  expect(run(['--help-all']).stdout).toMatch(/\btriage\b/);
}, 35000);

it('exits 1 and reports the context refusal even when an output schema is requested', () => {
  const result = run([
    '--prompt', 'Bonjour '.repeat(2400), '--api-key', 'fixture',
    '--base-url', 'http://127.0.0.1:1/v1', '--model', 'qa-mock-model',
    '--max-tool-rounds', '1', '--no-self-heal', '--ephemeral', '--quiet',
    '--output-format', 'json', '--output-schema', '{"type":"object"}',
  ], true, { CODEBUDDY_MAX_CONTEXT: '1024', CODEBUDDY_HEADLESS: 'true', LOG_LEVEL: 'error' });
  expect(result.status).toBe(1);
  expect(result.stderr).not.toContain('Output schema validation failed');
  expect(JSON.parse(result.stdout).result).toContain('context budget');
}, 35000);
