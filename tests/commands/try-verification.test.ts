import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTryDemo } from '../../src/commands/try.js';

const correct = `exports.fizzBuzz = n => n % 15 === 0 ? 'FizzBuzz' : n % 3 === 0 ? 'Fizz' : n % 5 === 0 ? 'Buzz' : String(n);`;
const realTest = `const test = require('node:test'); const assert = require('node:assert/strict'); const { fizzBuzz } = require('./fizzbuzz'); test('number', () => assert.equal(fizzBuzz(1), '1'));`;

describe('independent demo verification', () => {
  it.each([
    ['uncalled assertions and wrong implementation', `exports.fizzBuzz = () => '';`, `function runTests() { require('node:assert/strict').equal('', '1'); }`, 1],
    ['empty test file even with correct implementation', correct, '', 1],
    ['empty suite without an executed test', correct, `require('node:test').describe('empty suite', () => {});`, 1],
    ['module exits successfully before verification', `process.exit(0);`, realTest, 1],
    ['green model tests of a wrong implementation', `exports.fizzBuzz = () => '1';`, realTest, 1],
    ['working implementation and executed test', correct, realTest, 0],
  ])('%s', async (_label, source, test, expected) => {
    const workspace = await mkdtemp(join(tmpdir(), 'demo-verification-'));
    await writeFile(join(workspace, 'package.json'), '{"type":"commonjs"}');
    const output: string[] = [];
    try {
      const code = await runTryDemo({
        resolveProvider: async () => ({ kind: 'ollama', label: 'test', apiKey: 'local', baseURL: 'http://127.0.0.1:1/v1', model: 'qwen3:4b-instruct' }),
        createWorkspace: async () => workspace,
        createAgent: async () => ({ processUserMessage: async () => {
          await writeFile(join(workspace, 'fizzbuzz.js'), source);
          await writeFile(join(workspace, 'fizzbuzz.test.js'), test);
          return [];
        } }),
        stdout: message => output.push(message),
        stderr: message => output.push(message),
      });
      expect(code, output.join('\n')).toBe(expected);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
