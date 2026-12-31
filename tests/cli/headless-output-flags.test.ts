import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCliWithFileOutput } from '../helpers/cli-process.js';
import { repoScratchRoot } from '../helpers/tmp.js';

const CLI_TIMEOUT_MS = 45_000;
// Let the child close or hit its own watchdog before Vitest times out.
const CLI_TEST_TIMEOUT_MS = CLI_TIMEOUT_MS + 15_000;
interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runCli(
  responseContent: string,
  tempDir: string,
  extraArgs: string[],
): Promise<CliResult> {
  const homeDir = path.join(tempDir, 'home');
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  const args = [
    '--import', pathToFileURL(path.resolve('tests/fixtures/headless-scripted-provider.mjs')).href,
    '--import', pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href,
    path.resolve('src/index.ts'),
    '--prompt',
    'HEADLESS_OUTPUT_FLAGS_PROBE',
    '--api-key',
    'test-key',
    '--base-url',
    'https://offline.invalid/v1',
    '--model',
    'qa-mock-model',
    '--max-tool-rounds',
    '1',
    '--no-self-heal',
    '--ephemeral',
    '--quiet',
    '--disabled-tools',
    '*',
    '--output-format',
    'text',
    ...extraArgs,
  ];
  return runCliWithFileOutput(args, {
    // The test project, not the repository: from the repository root every start
    // read and style-analysed 7,408 source files (84 MB) that no assertion uses.
    cwd: tempDir,
    outputDir: tempDir,
    deadlineMs: CLI_TIMEOUT_MS,
    env: {
      ...cleanEnv,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEBUDDY_SESSIONS_DIR: path.join(homeDir, '.codebuddy', 'sessions'),
      CODEBUDDY_RUNS_DIR: path.join(homeDir, '.codebuddy', 'runs'),
      CODEBUDDY_PROVIDER: 'openai',
      CB_TEST_TOOL_ACTIONS: '[]',
      CB_TEST_REPLY: responseContent,
      CODEBUDDY_DISABLE_MCP: 'true',
      CODEBUDDY_HEADLESS: 'true',
      CODEBUDDY_REQUEST_TIMEOUT_MS: '5000',
      LOG_LEVEL: 'error',
      NODE_ENV: 'development',
      NO_COLOR: '1',
    },
  });
}

describe('headless output file and schema flags', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'tmp-headless-output-flags-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function runWithResponse(responseContent: string, extraArgs: string[]): Promise<CliResult> {
    return runCli(responseContent, tempDir, extraArgs);
  }

  function writeSchema(schema: object): string {
    const schemaPath = path.join(tempDir, 'output-schema.json');
    fs.writeFileSync(schemaPath, JSON.stringify(schema));
    return schemaPath;
  }

  const responseText = '{"answer":"last assistant response"}';

  it('writes the last assistant message exactly with -o', async () => {
    const target = path.join(tempDir, 'answer.txt');
    const result = await runWithResponse(responseText, ['-o', target]);

    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe(responseText);
  }, CLI_TEST_TIMEOUT_MS);

  it('creates missing parent directories for -o', async () => {
    const target = path.join(tempDir, 'nested', 'deep', 'answer.txt');
    const result = await runWithResponse(responseText, ['-o', target]);

    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe(responseText);
  }, CLI_TEST_TIMEOUT_MS);

  it('accepts a conforming final JSON response with --output-schema', async () => {
    const schemaPath = writeSchema({
      type: 'object',
      properties: {
        answer: { type: 'string', minLength: 1 },
      },
      required: ['answer'],
      additionalProperties: false,
    });
    const result = await runWithResponse(responseText, ['--output-schema', schemaPath]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${responseText}\n`);
  }, CLI_TEST_TIMEOUT_MS);

  it('rejects a final JSON response that does not conform to the schema', async () => {
    const schemaPath = writeSchema({
      type: 'object',
      properties: {
        answer: { type: 'string' },
      },
      required: ['answer'],
    });
    const result = await runWithResponse('{"other":"value"}', ['--output-schema', schemaPath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Output schema validation failed');
    expect(result.stderr).toContain('missing required property "answer"');
  }, CLI_TEST_TIMEOUT_MS);

  it('rejects a non-JSON final assistant response with --output-schema', async () => {
    const schemaPath = writeSchema({ type: 'object' });
    const result = await runWithResponse('not JSON', ['--output-schema', schemaPath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Output schema validation failed');
    expect(result.stderr).toContain('not valid JSON');
  }, CLI_TEST_TIMEOUT_MS);

  it('does not alter the output file when combined validation fails', async () => {
    const target = path.join(tempDir, 'answer.txt');
    const originalContent = 'preserve this content';
    fs.writeFileSync(target, originalContent);
    const schemaPath = writeSchema({
      type: 'object',
      required: ['answer'],
      properties: { answer: { type: 'string' } },
    });
    const result = await runWithResponse('{"other":"value"}', [
      '-o',
      target,
      '--output-schema',
      schemaPath,
    ]);

    expect(result.exitCode).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe(originalContent);
  }, CLI_TEST_TIMEOUT_MS);

  it('fails with code 1 for an invalid schema file', async () => {
    const schemaPath = path.join(tempDir, 'invalid-schema.json');
    fs.writeFileSync(schemaPath, '{ invalid json');
    const result = await runWithResponse(responseText, ['--output-schema', schemaPath]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Failed to load or parse schema');
  }, CLI_TEST_TIMEOUT_MS);
});
