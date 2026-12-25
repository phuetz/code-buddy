import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { CLI_DEADLINE_MS, CLI_TEST_TIMEOUT_MS, inOwnProcessGroup, killCliGroup } from '../helpers/cli-process.js';

const repo = path.resolve('.');
const fixture = path.join(repo, 'tests/fixtures/headless-live-events-provider.mjs');
const marker = '{"fixture":true}\n';

interface TimedLine {
  receivedAtEpochMs: number;
  value: Record<string, unknown>;
}

interface ProviderRound {
  respondedAtEpochMs: number;
  exposedTools: string[];
  toolResults: number;
}

async function runFixture({
  flag,
  format,
  invalidSchema = false,
  repeatToolId = false,
  closePipe = false,
}: {
  flag?: string;
  format: string;
  invalidSchema?: boolean;
  repeatToolId?: boolean;
  closePipe?: boolean;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-live-events-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const trace = path.join(root, 'provider.jsonl');
  const release = closePipe ? path.join(root, 'release-first-response') : undefined;
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  const entry = process.env.CB_STREAM_ENTRY ?? path.join(repo, 'src/cli-boot.ts');
  const args = ['--import', pathToFileURL(fixture).href];
  if (entry.endsWith('.ts')) args.push('--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href);
  args.push(entry, '-p', 'Écris result.json contenant {"fixture":true}.',
    '--api-key', 'fixture', '--base-url', 'https://offline.invalid/v1',
    '--model', 'qwen/qwen3-coder', '--permission-mode', 'acceptEdits',
    '--max-tool-rounds', '4', '--no-self-heal', '--no-cache',
    '--output-format', format);
  if (invalidSchema) {
    const schema = path.join(root, 'schema.json');
    fs.writeFileSync(schema, JSON.stringify({ type: 'number' }));
    args.push('--output-schema', schema);
  }
  const inherited = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'TZ']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const env = {
    ...inherited,
    HOME: home, USERPROFILE: home, TMPDIR: root, TEMP: root, TMP: root,
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'), CODEBUDDY_HOME: path.join(home, '.codebuddy'),
    CODEBUDDY_PROVIDER: 'grok', CODEBUDDY_CKG_ENGINE: 'ts', CODEBUDDY_DISABLE_MCP: 'true',
    CODEBUDDY_SESSION_END_FLUSH: 'false',
    ...(flag === undefined ? {} : { CODEBUDDY_HEADLESS_LIVE_EVENTS: flag }),
    ...(release ? { CB_STREAM_FIRST_RELEASE: release } : {}),
    ...(repeatToolId ? { CB_STREAM_REPEAT_TOOL_ID: 'true' } : {}),
    NO_COLOR: '1', CI: 'true', TERM: 'dumb', LOG_LEVEL: 'error', CB_STREAM_TRACE: trace,
  };
  const stdoutPath = path.join(root, 'stdout.jsonl');
  const stderrPath = path.join(root, 'stderr.txt');
  const stdoutFd = closePipe ? undefined : fs.openSync(stdoutPath, 'w');
  const stderrFd = fs.openSync(stderrPath, 'w');
  const lines: TimedLine[] = [];
  let child: ChildProcess | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let offset = 0;
  let firstLine = '';
  const recordLine = (line: string) => {
    lines.push({ receivedAtEpochMs: Date.now(), value: JSON.parse(line) });
  };
  const readLines = () => {
    const buffer = fs.readFileSync(stdoutPath);
    let end = buffer.indexOf(10, offset);
    while (end !== -1) {
      const line = buffer.subarray(offset, end).toString('utf8');
      offset = end + 1;
      if (line) recordLine(line);
      end = buffer.indexOf(10, offset);
    }
  };

  try {
    const spawned = spawn(process.execPath, args, inOwnProcessGroup({
      cwd: project, env, stdio: ['ignore', stdoutFd ?? 'pipe', stderrFd],
    }));
    child = spawned;
    const exited = once(child, 'close');
    deadline = setTimeout(() => killCliGroup(spawned), CLI_DEADLINE_MS);
    if (release && child.stdout) {
      const pipe = child.stdout;
      pipe.setEncoding('utf8');
      pipe.on('data', chunk => {
        firstLine += chunk;
        if (firstLine.includes('\n')) pipe.destroy();
      });
      // Guarantee that the first tool_use is attempted after the reader closes.
      pipe.once('close', () => fs.writeFileSync(release, ''));
    } else {
      // Restricted Linux environments can drop Node-created socketpair output.
      // Poll the real stdout descriptor as complete NDJSON lines arrive.
      poll = setInterval(readLines, 20);
    }
    const [exitCode] = await exited;
    clearInterval(poll);
    if (closePipe) {
      if (firstLine.trim()) recordLine(firstLine.trim());
    } else {
      readLines();
    }

    const readOptional = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const sessionId = lines[0]?.value.session_id;
    const session = closePipe && typeof sessionId === 'string'
      ? readOptional(path.join(home, '.codebuddy', 'sessions', `${sessionId}.json`))
      : null;
    const savedMessages = session ? JSON.parse(session).messages as Array<{ type: string; content: string }> : [];
    return {
      entry, exitCode, lines, savedMessages,
      rounds: (readOptional(trace) ?? '').trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as ProviderRound),
      file: readOptional(path.join(project, 'result.json')),
      secondFile: readOptional(path.join(project, 'result-2.json')),
      stderr: fs.readFileSync(stderrPath, 'utf8'),
    };
  } finally {
    clearTimeout(deadline);
    clearInterval(poll);
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      killCliGroup(child);
      await closed;
    }
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('headless stream-json progressif', () => {
  it.each([
    { name: 'activé', flag: 'true', format: 'stream-json', invalidSchema: false },
    { name: 'absent', flag: undefined, format: 'stream-json', invalidSchema: false },
    { name: 'false', flag: 'false', format: 'stream-json', invalidSchema: false },
    { name: 'format json', flag: 'true', format: 'json', invalidSchema: false },
    { name: 'schéma invalide', flag: 'true', format: 'stream-json', invalidSchema: true },
  ])('conserve le contrat du mode $name', async ({ flag, format, invalidSchema }) => {
    const { entry, exitCode, rounds, lines, file, stderr } = await runFixture({ flag, format, invalidSchema });
    const liveStream = flag === 'true' && format === 'stream-json';
    if (liveStream && !invalidSchema && process.env.CB_STREAM_PROOF) {
      fs.writeFileSync(process.env.CB_STREAM_PROOF, JSON.stringify({ entry, exitCode, rounds, lines, file, stderr }, null, 2));
    }

    expect(exitCode, stderr).toBe(invalidSchema ? 1 : 0);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.exposedTools).toContain('create_file');
    expect(rounds[1]?.toolResults).toBeGreaterThan(0);
    expect(file).toBe(marker);
    const finalResponseAt = rounds[1]!.respondedAtEpochMs;
    if (invalidSchema) {
      expect(lines.map(line => line.value.type)).toEqual(['start', 'tool_use', 'tool_result']);
      expect(JSON.stringify(lines)).not.toContain('Fixture completed.');
      expect(stderr).toContain('Output schema validation failed');
    } else if (liveStream) {
      expect(lines.map(line => line.value.type)).toEqual(['start', 'tool_use', 'tool_result', 'summary']);
      expect(lines.slice(0, 3).every(line => line.receivedAtEpochMs < finalResponseAt)).toBe(true);
      expect(lines[1]?.value).toMatchObject({
        tool: 'create_file', tool_call_id: 'fixture-call', input: { path: 'result.json', content: marker },
      });
      expect(lines[2]?.value).toMatchObject({ tool: 'create_file', tool_call_id: 'fixture-call', success: true });
      expect(lines.at(-1)?.receivedAtEpochMs).toBeGreaterThanOrEqual(finalResponseAt);
    } else if (format === 'stream-json') {
      expect(lines.map(line => line.value.role ?? line.value.type)).toEqual(['user', 'assistant', 'tool', 'assistant', 'summary']);
      expect(lines.every(line => line.receivedAtEpochMs >= finalResponseAt)).toBe(true);
      expect(lines.at(-1)?.value.result).toBe('Fixture completed.');
    } else {
      expect(lines).toHaveLength(1);
      expect(lines[0]?.value).toMatchObject({ result: 'Fixture completed.' });
      expect(lines[0]?.receivedAtEpochMs).toBeGreaterThanOrEqual(finalResponseAt);
    }
  }, CLI_TEST_TIMEOUT_MS);

  it('apparie deux appels successifs qui réutilisent le même identifiant', async () => {
    const { exitCode, stderr, lines, rounds, file, secondFile } = await runFixture({
      flag: 'true', format: 'stream-json', repeatToolId: true,
    });
    expect(exitCode, stderr).toBe(0);
    expect(rounds).toHaveLength(3);
    expect([file, secondFile]).toEqual([marker, marker]);
    expect(lines.map(line => line.value.type)).toEqual([
      'start', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'summary',
    ]);
    for (const [index, filename] of ['result.json', 'result-2.json'].entries()) {
      const use = lines[1 + index * 2]!;
      const result = lines[2 + index * 2]!;
      // The first call keeps the provider's id; a reused one gets its own, the
      // same in the call and in its result.
      const id = (use.value as { tool_call_id: string }).tool_call_id;
      if (index === 0) expect(id).toBe('fixture-call');
      else expect(id).not.toBe('fixture-call');
      expect(use.value).toMatchObject({ input: { path: filename } });
      expect(result.value).toMatchObject({ tool_call_id: id, success: true });
      expect(result.receivedAtEpochMs).toBeLessThan(rounds[index + 1]!.respondedAtEpochMs);
    }
  }, CLI_TEST_TIMEOUT_MS);

  // The expected EPIPE diagnostic is for a POSIX pipe.
  it.skipIf(process.platform === 'win32')('sauvegarde le tour complet si le lecteur ferme le pipe', async () => {
    const { exitCode, stderr, lines, rounds, file, savedMessages } = await runFixture({
      flag: 'true', format: 'stream-json', closePipe: true,
    });
    expect(exitCode, stderr).toBe(1);
    expect(lines.map(line => line.value.type)).toEqual(['start']);
    expect(rounds).toHaveLength(2);
    expect(file).toBe(marker);
    expect(savedMessages.at(-1)).toMatchObject({ type: 'assistant', content: 'Fixture completed.' });
    expect(stderr).toContain('Error: write EPIPE');
    expect(stderr).not.toContain('Crash context saved');
  }, CLI_TEST_TIMEOUT_MS);
});
