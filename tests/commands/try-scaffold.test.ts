import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTryDemo } from '../../src/commands/try.js';

describe('first coding demo fixture', () => {
  it.each([false, true])('requires the agent to repair the failing fixture (repair: %s)', async repair => {
    let workspace: string | undefined;
    let fixtureChecked = false;
    const output: string[] = [];
    try {
      const code = await runTryDemo({
        resolveProvider: async () => ({
          kind: 'ollama', label: 'test', apiKey: 'local',
          baseURL: 'http://127.0.0.1:1/v1', model: 'qwen3:4b-instruct',
        }),
        createAgent: async (_provider, directory) => {
          workspace = directory;
          const originalTests = await readFile(join(directory, 'fizzbuzz.test.js'), 'utf8');
          const before = spawnSync(process.execPath, ['--test', 'fizzbuzz.test.js'], {
            cwd: directory, encoding: 'utf8', timeout: 10_000,
          });
          expect(before.status).toBe(1);
          expect(before.stdout + before.stderr).toContain('Implement fizzBuzz');
          fixtureChecked = true;
          return { processUserMessage: async () => {
            if (repair) {
              await writeFile(join(directory, 'fizzbuzz.js'),
                `exports.fizzBuzz = n => n % 15 === 0 ? 'FizzBuzz' : n % 3 === 0 ? 'Fizz' : n % 5 === 0 ? 'Buzz' : String(n);`);
            }
            expect(await readFile(join(directory, 'fizzbuzz.test.js'), 'utf8')).toBe(originalTests);
            return [];
          } };
        },
        stdout: message => output.push(message),
        stderr: message => output.push(message),
      });
      expect(fixtureChecked, output.join('\n')).toBe(true);
      expect(code, output.join('\n')).toBe(repair ? 0 : 1);
    } finally {
      if (workspace) await rm(workspace, { recursive: true, force: true });
    }
  });
});
