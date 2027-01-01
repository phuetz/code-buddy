import { createIsolatedHome } from '../helpers/isolated-home.js';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ConfirmationService, type ConfirmationOptions } from '../../src/utils/confirmation-service.js';
import { explainShellCommand } from '../../src/tools/bash/dry-run.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { agenticCodingTaskContractSchema } from '../../src/agent/autonomous/agentic-coding-contract.js';
import { runVerificationCommands } from '../../src/agent/autonomous/agentic-coding-edits.js';
import { resolveBashInjections } from '../../src/skills/bash-injection.js';
import { withTurnOriginAsync } from '../../src/security/turn-origin.js';
import { RepairCoordinator } from '../../src/agent/execution/repair-coordinator.js';

const hostCheck = vi.hoisted(() => vi.fn(() => false));
const dispatch = vi.hoisted(() => vi.fn(async (_command: string) => ({
  available: true, result: { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false },
})));
const policy = vi.hoisted(() => vi.fn(async (): Promise<{ action: string; approvalKey: string; reason?: string; reviewOnly?: boolean; sensitiveCommand?: boolean; segmentEvaluations?: never[] }> => ({ action: 'sandbox', approvalKey: 'fixture', segmentEvaluations: [] })));
const rewrite = vi.hoisted(() => vi.fn(async (command: string) => ({ command, rewritten: false })));
vi.mock('../../src/tools/bash/execution-policy.js', async original => ({
  ...await original<typeof import('../../src/tools/bash/execution-policy.js')>(),
  workspaceSandboxIssue: async () => null,
  evaluateShellExecution: policy, executeInWorkspaceSandbox: dispatch, executableIdentitiesStillMatch: hostCheck,
}));
const analyzer = vi.hoisted(() => ({ late: false }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawnSync: (...args: Parameters<typeof actual.spawnSync>) =>
    analyzer.late && args[1]?.includes('-EncodedCommand')
      ? { error: Object.assign(new Error('late'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGTERM', stdout: '', stderr: '' }
      : actual.spawnSync(...args) };
});
vi.mock('../../src/tools/bash/rtk-rewrite.js', () => ({ rewriteCommandWithRtk: rewrite }));

const command = 'if true; then echo fixture; fi';
// Backslash continuations and partially quoted home paths here use POSIX syntax.
const onWindows = process.platform === 'win32';
const service = ConfirmationService.getInstance();
const tty = [process.stdin, process.stdout].map(stream => ({
  stream, original: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
}));
const tool = new BashTool();
function terminal(answer: boolean) {
  for (const { stream } of tty) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  for (const key of ['NO_TTY', 'CODEBUDDY_HEADLESS', 'CODEBUDDY_HEADLESS_ONESHOT', 'CODEBUDDY_TOOL_SUBPROCESS']) vi.stubEnv(key, undefined);
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
  service.setSessionFlag('allOperations', true);
  service.setSessionFlag('bashCommands', true);
  const listener = vi.fn((options: ConfirmationOptions) => service.confirmOperation(answer, true, options.requestId));
  service.on('confirmation-requested', listener);
  return listener;
}

function refuseWithFeedback(feedback?: string) {
  terminal(false).mockImplementation(options => service.rejectOperation(feedback, options.requestId));
}

afterEach(() => {
  for (const { stream, original } of tty) {
    if (original) Object.defineProperty(stream, 'isTTY', original);
    else Reflect.deleteProperty(stream, 'isTTY');
  }
  service.removeAllListeners('confirmation-requested');
  service.resetSession();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  policy.mockReset();
  hostCheck.mockReset();
});

async function execute(streaming: boolean, text = command, remote = false) {
  const options = { refuseUnconfinedEscalation: remote };
  if (!streaming) return tool.execute(text, 3000, process.cwd(), undefined, options);
  const run = tool.executeStreaming(text, 3000, process.cwd(), undefined, options);
  let step = await run.next();
  while (!step.done) step = await run.next();
  return step.value;
}

it.each([false, true])('requires a new local decision on every call, streaming = %s', async streaming => {
  const prompt = terminal(true);
  for (let n = 0; n < 2; n++) expect((await execute(streaming)).success).toBe(true);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(prompt.mock.calls[0]![0]).toMatchObject({
    filename: command, content: command, operation: expect.stringContaining('Je ne comprends pas'), forcePrompt: true,
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[0]?.[0]).toBe(command);
  expect(rewrite).not.toHaveBeenCalled();
});

const chainedGit = 'if true; then git add -- preuve.txt && git commit -m preuve; fi';

it.each([false, true])('names the native git tool when no screen can review a chained Git command, streaming = %s', async streaming => {
  const prompt = terminal(true);
  vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
  const refused = await execute(streaming, chainedGit);
  expect(refused).toMatchObject({ success: false, error: expect.stringContaining('Command blocked: ') });
  expect(refused.error).toContain('native git tool');
  expect(refused.error).toContain('"operation":"commit"');
  expect(refused.error).not.toContain('The user refused');
  expect((await execute(streaming)).error).not.toContain('native git tool');
  expect(prompt).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([false, true].flatMap(streaming => [undefined, 'Ne committe pas ce fichier'].map(feedback => ({ streaming, feedback }))))(
  'never suggests a way around a person who said no, streaming = $streaming, feedback = $feedback', async ({ streaming, feedback }) => {
    refuseWithFeedback(feedback);
    for (const reviewOnly of [false, true]) {
      if (reviewOnly) policy.mockResolvedValueOnce({ action: 'sandbox', approvalKey: 'fixture', reviewOnly, reason: 'Review required by fixture policy' });
      const refused = await execute(streaming, reviewOnly ? 'git add -- preuve.txt' : chainedGit);
      expect(refused.success).toBe(false);
      if (reviewOnly) expect(refused.error).toContain('Command blocked: Review required by fixture policy');
      expect(refused.error).toContain('The user refused this command' + (feedback ? ': ' + feedback : '.'));
      expect(refused.error).not.toContain('native git tool');
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

it.each([false, true])('keeps refusal feedback on one bounded line, streaming = %s', async streaming => {
  const feedback = '\x1b[31mStop\x1b[0m\r\n\x07ici ' + 'x'.repeat(1000);
  refuseWithFeedback(feedback);
  const refused = await execute(streaming, chainedGit);
  expect(refused.success).toBe(false);
  expect(refused.error).toContain('\nThe user refused this command: Stop ici ' + 'x'.repeat(490) + '…\nDo not reach');
  expect(refused.error).not.toContain('native git tool');
  expect(dispatch).not.toHaveBeenCalled();
});

const quoted = 'TypeError: x is not a function';
const decorated = '\u202e' + quoted + '\u202c\x1b[31';

async function throughHandler(text: string, streaming = false) {
  const { ToolHandler } = await import('../../src/agent/tool-handler.js');
  const repairCoordinator = new RepairCoordinator({ enabled: true, maxAttempts: 0 });
  const repair = vi.spyOn(repairCoordinator, 'attemptRepair');
  const handler = new ToolHandler({
    checkpointManager: {} as never, hooksManager: { executeHooks: vi.fn() } as never,
    marketplace: {} as never, repairCoordinator,
  });
  const profile = createIsolatedHome('refusal-');
  handler.setWorkingDirectory(profile.enter());
  onTestFinished(() => profile.leave());
  const call = { id: 'shell', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command: text }) } };
  if (!streaming) return { result: await handler.executeTool(call), repair, repairCoordinator };
  const run = handler.executeToolStreaming(call);
  let step = await run.next();
  while (!step.done) step = await run.next();
  return { result: step.value, repair, repairCoordinator };
}

it.each([false, true].flatMap(streaming =>
  ['unknown', 'sensitive', 'host', 'policy', 'cd'].map(gate => ({ streaming, gate }))))(
  'keeps a $gate refusal out of repair, streaming = $streaming', async ({ streaming, gate }) => {
    refuseWithFeedback(decorated);
    if (gate !== 'cd') policy.mockResolvedValueOnce({
      action: gate === 'policy' ? 'deny' : gate === 'host' ? 'ask' : 'sandbox',
      approvalKey: 'fixture', sensitiveCommand: gate === 'sensitive',
      reason: gate === 'policy' ? decorated : 'fixture',
    });
    const { result, repair } = await throughHandler(gate === 'cd' ? 'cd ..' : gate === 'unknown' ? command : 'echo fixture', streaming);
    expect(result.error).toContain(quoted);
    expect(repair).not.toHaveBeenCalled();
    expect(result.actionDecision?.outcome).toBe('deny');
    expect(result.error + result.actionDecision?.reason).not.toMatch(/\p{Cf}|\[31/u);
    expect(result.error + result.actionDecision?.reason).not.toContain('\x1b');
    expect(dispatch).not.toHaveBeenCalled();
  });

it('repairs a real process error even when its first line looks like a refusal', async () => {
  terminal(true);
  policy.mockResolvedValueOnce({ action: 'allow', approvalKey: 'fixture' });
  hostCheck.mockReturnValueOnce(true);
  const { result, repair, repairCoordinator } = await throughHandler(
    'node -e "console.error(\'Command blocked: TypeError: fixture\');process.exitCode=1"');
  expect(result.error).toMatch(/^Command blocked: TypeError:/);
  expect(result.actionDecision).toBeUndefined();
  expect(repair).toHaveBeenCalledOnce();
  expect(repairCoordinator.getMatchedErrorType(result.error!)).toBe('TypeError:');
  expect(repairCoordinator.isRepairableError(result.error!)).toBe(true);
});

it.each(['cd', 'argv'])('keeps the direct %s refusal structured and clean', async gate => {
  const { setSandboxCapabilityProbe } = await import('../../src/sandbox/os-sandbox.js');
  setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: false, recommended: 'none' }));
  onTestFinished(() => setSandboxCapabilityProbe(null));
  vi.stubEnv('CODEBUDDY_NATIVE_SANDBOX', undefined);
  refuseWithFeedback(decorated);
  const session = new BashTool();
  onTestFinished(() => session.dispose());
  const result = gate === 'cd' ? await session.execute('cd ..') : await session.shellFreeExec(['echo', 'fixture']);
  expect(result).toMatchObject({ success: false, error: quoted, actionDecision: { outcome: 'deny', reason: quoted } });
});

it.each([
  ['\u200b\u202e\u200c\u200d\u{E0041}', ''],
  ['\x1b]0;titre', ''],
  ['\x9b31', ''],
  ['\u200cمی\u200cخواهم 👩‍💻\u200d\u2066\ud800', 'می\u200cخواهم 👩‍💻�'],
  ['x'.repeat(497) + ' 👨‍👩‍👧‍👦!', 'x'.repeat(497) + '…'],
  ['x'.repeat(498) + '🇫🇷!', 'x'.repeat(498) + '…'],
  ['x'.repeat(498) + 'e\u0301!', 'x'.repeat(498) + '…'],
  [' '.repeat(100_000) + 'late', ''],
])('bounds and cleans pasted feedback %#', async (input, expected) => {
  refuseWithFeedback(input);
  for (const reason of [undefined, '', ' \u200b ']) {
    policy.mockResolvedValueOnce({ action: 'sandbox', approvalKey: 'fixture', reviewOnly: true, reason });
    const result = await execute(false, 'echo fixture');
    expect(result.error).toContain('Command blocked: Local review required\nThe user refused this command' +
      (expected ? ': ' + expected : '.') + '\nDo not reach');
  }
});

it.each([false, true])('keeps a remote refusal free of the native git advice, streaming = %s', async streaming => {
  const prompt = terminal(true);
  const refused = await execute(streaming, chainedGit, true);
  expect(refused).toMatchObject({ success: false, error: expect.stringContaining('Command blocked: ') });
  expect(refused.error).not.toContain('native git tool');
  expect(prompt).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

const LATE = 'L’analyse a dépassé 4 secondes. Vous pouvez refuser et réessayer.';
const SECRET = 'Elle nomme un secret ou un déploiement.';

it.each([false, true])('says before the answer that the command names a secret, streaming = %s', async streaming => {
  const prompt = terminal(false);
  const sensitive = { action: 'sandbox', approvalKey: 'fixture', segmentEvaluations: [] as never[], sensitiveCommand: true };
  policy.mockResolvedValueOnce(sensitive);
  expect((await execute(streaming)).success).toBe(false);
  expect(prompt).toHaveBeenCalledOnce();
  expect(prompt.mock.calls[0]![0].operation).toContain(SECRET);
  expect(prompt.mock.calls[0]![0].operation).not.toContain(LATE);
  policy.mockResolvedValueOnce(sensitive);
  expect((await explainShellCommand(command, process.cwd())).reason).toMatch(/secrets/);
});

it.each([false, true])('says before the answer that the analysis was too slow, streaming = %s', async streaming => {
  const host = await import('../../src/utils/shell-configuration.js');
  const config = vi.spyOn(host, 'getShellConfiguration')
    .mockReturnValue({ shell: 'powershell', executable: 'pwsh', argsPrefix: ['-NoProfile', '-Command'] });
  onTestFinished(() => { config.mockRestore(); analyzer.late = false; });
  analyzer.late = true;
  const prompt = terminal(false);
  const result = await execute(streaming, 'git status');
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('timed out') });
  expect(prompt).toHaveBeenCalledOnce();
  expect(prompt.mock.calls[0]![0].operation).toContain(LATE);
  expect(prompt.mock.calls[0]![0].operation).not.toContain(SECRET);
  const preview = await explainShellCommand('git status', process.cwd());
  expect(preview).toMatchObject({ outcome: 'needs-approval', reason: expect.stringContaining(LATE) });
  policy.mockResolvedValueOnce({ action: 'sandbox', approvalKey: 'fixture', segmentEvaluations: [], sensitiveCommand: true });
  expect((await explainShellCommand('git status', process.cwd())).reason).toMatch(/secrets.*4 secondes/);
  // Without anyone, the same refusal as before.
  service.removeAllListeners('confirmation-requested');
  expect(await execute(streaming, 'git status')).toMatchObject({ success: false, error: expect.stringContaining('timed out') });
  expect(dispatch).not.toHaveBeenCalled();
});

it('adds no reason to an ordinary unknown form', async () => {
  const prompt = terminal(false);
  await execute(false);
  expect(prompt.mock.calls[0]![0].operation).toBe('Je ne comprends pas toute cette commande. Autoriser cette exécution ?');
});

it.each([false, true])('preserves refusals and ignores broad grants, streaming = %s', async streaming => {
  const prompt = terminal(false);
  expect((await execute(streaming)).success).toBe(false);
  expect(prompt).toHaveBeenCalledOnce();
  policy.mockResolvedValueOnce({ action: 'deny', approvalKey: 'fixture' });
  expect((await execute(streaming)).success).toBe(false);
  expect((await execute(streaming, 'useradd fixture')).success).toBe(false);
  expect((await execute(streaming, command, true)).success).toBe(false);
  expect((await withTurnOriginAsync('voice', () => execute(streaming))).success).toBe(false);
  expect((await withTurnOriginAsync('scheduled', () => execute(streaming))).success).toBe(false);
  expect((await service.withApprovalContextAsync('ws:fixture', () => execute(streaming))).success).toBe(false);
  vi.stubEnv('CODEBUDDY_AUTONOMY_EXECUTOR', 'agent');
  expect((await execute(streaming)).success).toBe(false);
  vi.stubEnv('CODEBUDDY_AUTONOMY_EXECUTOR', undefined);
  vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', 'true');
  expect((await execute(streaming)).success).toBe(false);
  vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  expect((await execute(streaming)).success).toBe(false);
  expect(prompt).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([false, true])('keeps the original when a proposed rewrite is unknown, streaming = %s', async streaming => {
  rewrite.mockResolvedValueOnce({ command, rewritten: true });
  expect((await execute(streaming, 'echo ok')).success).toBe(true);
  expect(dispatch.mock.calls[0]?.[0]).toBe('echo ok');
});

it.skipIf(onWindows)('uses the joined line at the first preview check', async () => {
  const result = await explainShellCommand('echo mk\\\nfs', process.cwd());
  expect(result).toMatchObject({ outcome: 'blocked', decidedBy: 'command-safety' });
});

it('refuses outside an interactive shell tool', async () => {
  const repo = process.cwd();
  expect(new SandboxManager().validateCommand(command)).toMatchObject({ valid: false, unknown: true });
  expect((await explainShellCommand(command, repo)).outcome).toBe('needs-approval');
  const contract = agenticCodingTaskContractSchema.parse({
    repo, task: 'fixture', allowedPaths: ['src'], verification: [command], riskLevel: 'low',
  });
  expect((await runVerificationCommands(contract, 1000))[0]?.status).toBe('blocked');
  const source = join(repo, 'src/skills/bundled/file-edit.skill.md');
  expect(resolveBashInjections('!`' + command + '`', repo, source)).toContain('bash blocked:');
});

it.each([false, true])('keeps the terminal decision local with a mobile bridge, streaming = %s', async streaming => {
  const prompt = terminal(true);
  const mobile = vi.fn(async () => null);
  service.setWsApprovalBridge(mobile);
  try {
    expect((await execute(streaming)).success).toBe(true);
    service.setWsApprovalBridge(async () => { throw Error('unexpected mobile request'); });
    expect((await execute(streaming)).success).toBe(true);
    expect((await service.withApprovalContextAsync('ws:fixture', () => execute(streaming))).success).toBe(false);
    expect(mobile).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledTimes(2);
  } finally { service.setWsApprovalBridge(null); }
});

it.each([false, true])('never prompts for a mixed refusal, streaming = %s', async streaming => {
  const prompt = terminal(true);
  for (const text of ['ls *.ts && env useradd fixture', '! (useradd fixture)']) {
    expect((await execute(streaming, text)).success).toBe(false);
  }
  expect(prompt).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(['listener', 'MCP', 'GUI', 'NO_TTY', 'CODEBUDDY_TOOL_SUBPROCESS', 'CODEBUDDY_HEADLESS',
  'CODEBUDDY_SELF_IMPROVEMENT'])('refuses at the local channel gate for %s', async guard => {
  const listener = terminal(true);
  const bridge = vi.fn(async () => ({ confirmed: true }));
  if (guard === 'listener') service.removeListener('confirmation-requested', listener);
  else if (guard === 'MCP') service.setMcpApprovalBridge(bridge);
  else if (guard === 'GUI') service.setInteractiveBridge(bridge);
  else vi.stubEnv(guard, 'true');
  const timer = setTimeout(() => service.resetSession(), 1500);
  try {
    const result = await service.requestConfirmation({
      operation: 'Review', filename: command, localTerminalOnly: true,
    }, 'bash');
    expect(result).toMatchObject({ confirmed: false, actionDecision: { source: 'no-interactive-terminal' } });
    expect(bridge).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  } finally {
    clearTimeout(timer);
    service.setInteractiveBridge(null);
    service.setMcpApprovalBridge(null);
  }
});

it.each([false, true].flatMap(streaming => ['~/projet', '~', ...(onWindows ? [] : ['~/pro\\\njet', '~/"mon dossier"', '~/mon\\ dossier'])]
  .map(arg => ({ streaming, arg }))))('persists an accepted home directory $arg, streaming = $streaming', async ({ streaming, arg }) => {
  const { mkdirSync, realpathSync } = await import('node:fs');
  const profile = createIsolatedHome('session-');
  const home = profile.enter();
  onTestFinished(() => profile.leave());
  const target = join(home, arg === '~' ? '.' : arg.startsWith('~/pro') ? 'projet' : 'mon dossier');
  mkdirSync(target, { recursive: true });
  const session = new BashTool();
  const prompt = terminal(false);
  const line = 'cd ' + arg;
  expect((await explainShellCommand(line, home)).outcome).toBe('directory-change');
  const result = streaming ? (await session.executeStreaming(line, 3000, home).next()).value
    : await session.execute(line, 3000, home);
  expect(result).toMatchObject({ success: true });
  expect(session.getCurrentDirectory()).toBe(realpathSync(target));
  expect(prompt).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it('preserves the workspace boundary after home expansion', async () => {
  const { mkdirSync, realpathSync } = await import('node:fs');
  const profile = createIsolatedHome('session-');
  const home = profile.enter();
  onTestFinished(() => profile.leave());
  const base = join(home, 'inside');
  const target = join(home, 'outside');
  for (const dir of [base, target]) mkdirSync(dir, { recursive: true });
  const session = new BashTool();
  const prompt = terminal(false);
  const line = 'cd ~/outside';
  expect((await explainShellCommand(line, base)).outcome).toBe('needs-approval');
  expect((await session.execute(line, 3000, base)).success).toBe(false);
  expect(session.getCurrentDirectory()).not.toBe(realpathSync(target));
  expect(prompt.mock.calls[0]?.[0].operation).toBe('Change session directory outside workspace');
  service.removeListener('confirmation-requested', prompt);
  terminal(true);
  expect((await session.execute(line, 3000, base)).success).toBe(true);
  expect(session.getCurrentDirectory()).toBe(realpathSync(target));
  expect(dispatch).not.toHaveBeenCalled();
});

it.skipIf(onWindows).each([false, true])('uses one text for policy, approval and dispatch, streaming = %s', async streaming => {
  const prompt = terminal(true);
  expect((await execute(streaming, 'nice user\\\nadd fixture')).success).toBe(false);
  expect(prompt).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  const text = 'nice lessons list';
  expect((await execute(streaming, 'nice les\\\nsons list')).success).toBe(true);
  expect.soft(prompt.mock.calls[0]?.[0]).toMatchObject({
    filename: text, content: text, localTerminalOnly: true, forcePrompt: true, operation: expect.stringContaining('lessons'), detail: { cwd: process.cwd() },
  });
  expect.soft(dispatch.mock.calls[0]?.[0]).toBe(text);
  expect.soft(policy).toHaveBeenCalledWith(text, process.cwd(), expect.objectContaining({ commands: expect.any(Array) }));
  rewrite.mockResolvedValueOnce({ command: 'echo re\\\nwritten', rewritten: true });
  await execute(streaming, 'echo ok');
  expect(dispatch.mock.calls[1]?.[0]).toBe('echo rewritten');
});

it('persists PowerShell cd and runs the native working-directory and listing probes', async ctx => {
  const { spawnSync } = await import('node:child_process');
  const { mkdirSync, realpathSync, writeFileSync } = await import('node:fs');
  const host = await import('../../src/utils/shell-configuration.js');
  const shell = { shell: 'powershell' as const, executable: 'pwsh', argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'] };
  const probe = spawnSync(shell.executable, [...shell.argsPrefix, 'Get-Location'], { timeout: 15000 });
  if (probe.error && 'code' in probe.error && probe.error.code === 'ENOENT') return ctx.skip('pwsh absent');
  expect(probe.status, probe.error?.message ?? probe.stderr?.toString()).toBe(0);
  const parser = await import('../../src/security/powershell-parser.js');
  const parse = vi.spyOn(parser, 'parsePowerShellCommand');
  onTestFinished(() => { parse.mockRestore(); });
  const diagnostic = (error?: string) => JSON.stringify({
    error, warnings: parse.mock.results.flatMap(result => result.type === 'return' ? result.value.warnings : []),
  });
  const config = vi.spyOn(host, 'getShellConfiguration').mockReturnValue(shell);
  const profile = createIsolatedHome('pwsh-');
  const home = profile.enter();
  const session = new BashTool();
  try {
    const target = join(home, "l'outil");
    mkdirSync(target);
    writeFileSync(join(target, 'fixture.txt'), 'ok');
    const prompt = terminal(false);
    mkdirSync(join(home, 'projet'));
    for (const text of ['cd ~\\projet', "cd '~/projet'"]) {
      parse.mockClear();
      const changed = await session.execute(text, 3000, home);
      expect(changed.success, diagnostic(changed.error)).toBe(true);
      expect(session.getCurrentDirectory()).toBe(realpathSync(join(home, 'projet')));
    }
    const moved = await session.execute("cd 'l''outil'", 3000, home);
    expect(moved.success, diagnostic(moved.error)).toBe(true);
    expect(session.getCurrentDirectory()).toBe(realpathSync(target));
    for (const list of [false, true]) {
      dispatch.mockImplementationOnce(async (command, ...rest: unknown[]) => {
        expect(rest[0]).toBe(realpathSync(target));
        expect(command).toBe(list ? "Get-ChildItem -Force -LiteralPath '.'" : 'Get-Location | Select-Object -ExpandProperty Path');
        const result = spawnSync(shell.executable, [...shell.argsPrefix, command], { cwd: String(rest[0]), encoding: 'utf8', timeout: 15000 });
        expect(result.status, result.stderr).toBe(0);
        return { available: true, result: { stdout: result.stdout, stderr: '', exitCode: 0, timedOut: false } };
      });
      const result = list ? await session.listFiles('.') : await session.execute('pwd');
      expect(result.success, result.error).toBe(true);
      expect(result.output).toContain(list ? 'fixture.txt' : realpathSync(target));
    }
    expect((await session.executeStreaming('cd ..').next()).value).toMatchObject({ success: true });
    expect(session.getCurrentDirectory()).toBe(realpathSync(home));
    expect(prompt).not.toHaveBeenCalled();
  } finally {
    dispatch.mockReset();
    config.mockRestore();
    session.dispose();
    profile.leave();
  }
}, 90000);

it('refuses a confined directory change before asking', async () => {
  const profile = createIsolatedHome('session-');
  const cwd = profile.enter();
  onTestFinished(() => profile.leave());
  const prompt = terminal(true);
  for (const streaming of [false, true]) {
    const session = new BashTool();
    const options = { refuseUnconfinedEscalation: true };
    const result = streaming ? (await session.executeStreaming('cd ..', 3000, cwd, undefined, options).next()).value
      : await session.execute('cd ..', 3000, cwd, undefined, options);
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/confined workspace/) });
    session.dispose();
  }
  expect(prompt).not.toHaveBeenCalled();
});

it.each([false, true])('keeps the sandbox after a parsing prompt, streaming = %s', async streaming => {
  const prompt = terminal(true);
  policy.mockResolvedValueOnce({ action: 'ask', reviewOnly: true, approvalKey: 'fixture' });
  const result = await execute(streaming);
  expect(hostCheck).not.toHaveBeenCalled();
  expect(result.success).toBe(true);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(prompt).toHaveBeenCalledOnce();
});

it.each([false, true])('preserves the first checkpoint on approved fallback, streaming = %s', async streaming => {
  const checkpoints = await import('../../src/tools/bash/destructive-checkpoints.js');
  const checkpoint = vi.spyOn(checkpoints, 'checkpointDestructiveTargets').mockImplementation(() => {});
  const prompt = terminal(true);
  policy.mockResolvedValueOnce({ action: 'ask', reviewOnly: true, approvalKey: 'fixture' });
  dispatch.mockResolvedValueOnce({ available: false, unavailableBackend: true, reason: 'fixture unavailable' } as never);
  hostCheck.mockReturnValueOnce(true);
  try {
    const result = await execute(streaming, 'echo fixture');
    expect(result.success, result.error).toBe(true);
    expect(result.output).toContain('fixture');
    expect(hostCheck).toHaveBeenCalledOnce();
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenCalledOnce();
  } finally { checkpoint.mockRestore(); }
});

it('bounds a remote review reason only once', async () => {
  policy.mockResolvedValueOnce({ action: 'sandbox', approvalKey: 'fixture', reviewOnly: true, reason: '\u202e' + 'a'.repeat(501) });
  const result = await execute(false, 'echo fixture', true);
  const expected = 'Command blocked: ' + 'a'.repeat(499) + '…';
  expect(result).toMatchObject({ success: false, error: expected, actionDecision: { source: 'remote-review', reason: expected } });
  expect(dispatch).not.toHaveBeenCalled();
});

it('cleans dry-run feedback before recording the refusal', async () => {
  service.setDryRunMode(true);
  const preview = vi.spyOn(service, 'requestConfirmation').mockResolvedValueOnce({ confirmed: false, feedback: decorated });
  try {
    const { result } = await throughHandler('echo fixture');
    expect(result).toMatchObject({ success: false, error: quoted, actionDecision: { source: 'dry-run', reason: quoted } });
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    preview.mockRestore();
    service.setDryRunMode(false);
  }
});
