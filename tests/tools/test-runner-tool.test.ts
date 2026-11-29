import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { TestRunnerTool } from '../../src/tools/test-runner-tool.js';

describe('TestRunnerTool', () => {
  let homeDir: string;
  let originalHome: string | undefined;
  let originalCodebuddyHome: string | undefined;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'home-'));
    originalHome = process.env.HOME;
    originalCodebuddyHome = process.env.CODEBUDDY_HOME;
    process.env.HOME = homeDir;
    process.env.CODEBUDDY_HOME = path.join(homeDir, '.codebuddy');
  });

  afterEach(async () => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalCodebuddyHome !== undefined) process.env.CODEBUDDY_HOME = originalCodebuddyHome;
    else delete process.env.CODEBUDDY_HOME;
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  it('runs only the declared npm test script and summarizes output', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-runner-tool-'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node vitest-sim.js' } }));
    await fs.writeFile(path.join(root, 'vitest-sim.js'), 'console.log("Tests 2 passed");\nconsole.log("Tests 1 failed");\nprocess.exit(1);\n');

    const result = await new TestRunnerTool().execute({ root, timeoutMs: 10_000 });

    expect(result.success).toBe(false);
    const data = result.data as { runner: string; passed: number; failed: number; stdoutTail: string };
    expect(data.runner).toBe('vitest');
    expect(data.passed).toBe(2);
    expect(data.failed).toBe(1);
    expect(data.stdoutTail).toContain('Tests 2 passed');
  });

  // First Linux client (2026-11-09): a fresh `npm init` project testing with Node's
  // built-in runner got "Tests (unknown): 0 passed, 0 failed" for a green suite, and
  // the model reported the passing tests as failing.
  it('detects `node --test` and counts a real built-in runner suite', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-runner-node-'));
    await fs.mkdir(path.join(root, 'test'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
    await fs.writeFile(
      path.join(root, 'test', 'somme.test.js'),
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
        "test('un', () => assert.equal(1 + 1, 2));\ntest('deux', () => assert.equal(2 + 2, 4));\n" +
        "test('rouge', () => assert.equal(1, 2));\n",
    );

    const result = await new TestRunnerTool().execute({ root, timeoutMs: 30_000 });

    const data = result.data as { runner: string; passed: number; failed: number; exitCode: number };
    expect(data.runner).toBe('node');
    expect(data.passed).toBe(2);
    expect(data.failed).toBe(1);
    expect(result.success).toBe(false);
    expect(result.output).toContain('2 passed, 1 failed');
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ['spec', 'ℹ tests 3\nℹ suites 0\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\n'],
    ['tap', 'TAP version 13\n1..3\n# tests 3\n# suites 0\n# pass 3\n# fail 0\n# cancelled 0\n'],
  ])('parses the node:test %s reporter summary', async (_reporter, summary) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-runner-node-sim-'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test sim.js' } }));
    await fs.writeFile(path.join(root, 'sim.js'), `process.stdout.write(${JSON.stringify(summary)});\n`);

    const result = await new TestRunnerTool().execute({ root, timeoutMs: 10_000 });

    const data = result.data as { runner: string; passed: number; failed: number };
    expect(data.runner).toBe('node');
    expect(data.passed).toBe(3);
    expect(data.failed).toBe(0);
    expect(result.success).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does not present unrecognised output as "0 passed, 0 failed"', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-runner-unknown-'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node check.js' } }));
    await fs.writeFile(path.join(root, 'check.js'), 'console.log("all good: 7 assertions ok");\n');

    const result = await new TestRunnerTool().execute({ root, timeoutMs: 10_000 });

    expect(result.success).toBe(true);
    expect(result.output).not.toContain('0 passed, 0 failed');
    expect(result.output).toContain('exit code 0');
    expect(result.output).toContain('all good: 7 assertions ok');
    await fs.rm(root, { recursive: true, force: true });
  });
});
