import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Default cron (`CODEBUDDY_CRON_RELIABLE` unset) still runs message tasks
 * through CronAgentBridge. The factory must be registered by `cron run`
 * itself: the agent module is not loaded on this path.
 */
const turns = vi.hoisted(() => ({ messages: [] as string[] }));

vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class MockCronAgent {
    abortCurrentOperation(): void { /* mock */ }
    releaseInstanceResources(): void { /* mock */ }
    async processUserMessage(message: string): Promise<Array<{ type: string; content: string }>> {
      turns.messages.push(message);
      return [{ type: 'assistant', content: 'MOCK_OK' }];
    }
  },
}));

let tempCronHome: string;
let previousCronHome: string | undefined;
let previousReliable: string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

async function buildProgram(): Promise<Command> {
  const { registerCronCommands } = await import('../../src/commands/cron-cli/index.js');
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerCronCommands(program, { onRunComplete: async () => {} });
  return program;
}

async function add(args: string[]): Promise<void> {
  await (await buildProgram()).parseAsync(['cron', 'add', ...args], { from: 'user' });
}

function createdId(name: string): string {
  const line = logSpy.mock.calls.map(call => String(call[0])).find(text => text.includes(name));
  const match = line?.match(/\[([0-9a-f]+)\]/);
  if (!match?.[1]) throw new Error(`missing created id for ${name}`);
  return match[1];
}

describe('buddy cron run message without CODEBUDDY_CRON_RELIABLE', () => {
  beforeEach(async () => {
    turns.messages.length = 0;
    previousCronHome = process.env.CODEBUDDY_CRON_HOME;
    previousReliable = process.env.CODEBUDDY_CRON_RELIABLE;
    tempCronHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-cron-msg-'));
    process.env.CODEBUDDY_CRON_HOME = tempCronHome;
    delete process.env.CODEBUDDY_CRON_RELIABLE;
    vi.stubEnv('GROK_API_KEY', 'cle-inventee'); // the job needs a provider, the agent is replaced
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
  });

  afterEach(async () => {
    const { resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();
    vi.unstubAllEnvs();
    logSpy.mockRestore();
    if (previousCronHome === undefined) delete process.env.CODEBUDDY_CRON_HOME;
    else process.env.CODEBUDDY_CRON_HOME = previousCronHome;
    if (previousReliable === undefined) delete process.env.CODEBUDDY_CRON_RELIABLE;
    else process.env.CODEBUDDY_CRON_RELIABLE = previousReliable;
    vi.resetModules();
    await fs.rm(tempCronHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('runs a message job through the registered factory', async () => {
    await add(['Dire OK', '--every', '60000', '--message', 'Dis juste OK']);
    const id = createdId('Dire OK');
    await (await buildProgram()).parseAsync(['cron', 'run', id, '--json'], { from: 'user' });
    const payload = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
      run?: { status?: string; error?: string; outputData?: string };
    };
    expect(payload.run?.error ?? '').not.toContain('cron agent factory is not registered');
    expect(payload.run?.status).toBe('success');
    expect(payload.run?.outputData).toContain('MOCK_OK');
    expect(turns.messages.some(message => message.includes('Dis juste OK'))).toBe(true);
  });

  it('registers the factory for a message job reached through two script links', async () => {
    await add(['Feuille', '--every', '60000', '--message', 'mot de la feuille']);
    const leaf = createdId('Feuille');
    const marker = path.join(tempCronHome, 'mid.txt');
    const script = {
      executable: process.execPath,
      args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'mid')`],
    };
    await add(['Milieu', '--every', '60000', '--script', JSON.stringify(script), '--then', leaf]);
    const mid = createdId('Milieu');
    await add(['Tete', '--every', '60000', '--script', JSON.stringify(script), '--then', mid]);
    const top = createdId('Tete');
    await (await buildProgram()).parseAsync(['cron', 'run', top, '--json'], { from: 'user' });
    expect(turns.messages.some(message => message.includes('mot de la feuille'))).toBe(true);
    const { getCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    expect(getCronScheduler().getJob(leaf)?.lastError ?? '').not.toContain('cron agent factory is not registered');
  });
});
