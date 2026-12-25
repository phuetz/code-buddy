import fs from 'fs';
import os from 'os';
import path from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerApprovalsCommands } from '../../src/commands/cli/approvals-command.js';
import { removeTestDir } from '../helpers/tmp.js';

function auditLine(fields: Record<string, unknown>): string {
  return JSON.stringify({ id: 'a', decision: 'allow', ...fields });
}

describe('approvals CLI', () => {
  let auditDir: string;
  let output: string[];

  async function run(...args: string[]): Promise<string> {
    const program = new Command().exitOverride();
    registerApprovalsCommands(program);
    await program.parseAsync(['node', 'buddy', 'approvals', ...args]);
    return output.join('\n');
  }

  beforeEach(() => {
    auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-cli-'));
    vi.stubEnv('CODEBUDDY_AUDIT_DIR', auditDir);
    output = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      output.push(parts.join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    removeTestDir(auditDir);
  });

  it('lists the decisions recorded by the confirmation gates, newest first', async () => {
    fs.writeFileSync(path.join(auditDir, 'audit-2026-10-29.jsonl'), [
      auditLine({
        timestamp: '2026-10-29T08:00:00.000Z',
        action: 'confirmation_denied',
        source: 'gate:no-interactive-terminal',
        target: 'npm publish',
        details: JSON.stringify({ provenance: 'no-interactive-terminal', deterministic: true, operation: 'Run command outside the workspace sandbox' }),
      }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(auditDir, 'audit-2026-10-30.jsonl'), [
      auditLine({ timestamp: '2026-10-30T09:00:00.000Z', action: 'tool_executed', source: 'bash' }),
      auditLine({
        timestamp: '2026-10-30T10:00:00.000Z',
        action: 'confirmation_granted',
        source: 'gate:interactive-terminal',
        target: 'make deploy',
        details: JSON.stringify({ provenance: 'interactive-terminal', deterministic: false, operation: 'Run command outside the workspace sandbox' }),
      }),
    ].join('\n') + '\n');

    const text = await run('list');

    expect(text).toContain('Approval decisions (2, newest first)');
    expect(text.indexOf('make deploy')).toBeLessThan(text.indexOf('npm publish'));
    expect(text).toContain('GRANTED by interactive-terminal (human/setting)');
    expect(text).toContain('DENIED by no-interactive-terminal (rule)');
    expect(text).not.toContain('tool_executed');
  });

  it('filters denied decisions and prints JSON from the bare command', async () => {
    fs.writeFileSync(path.join(auditDir, 'audit-2026-10-30.jsonl'), [
      auditLine({ timestamp: '2026-10-30T10:00:00.000Z', action: 'confirmation_granted', source: 'gate:policy-engine', target: 'a.txt' }),
      auditLine({ timestamp: '2026-10-30T11:00:00.000Z', action: 'confirmation_denied', source: 'gate:declarative-rule', target: 'rm x' }),
    ].join('\n') + '\n');

    const parsed = JSON.parse(await run('--denied', '--json')) as { entries: Array<{ gate: string; target: string }> };

    expect(parsed.entries).toEqual([expect.objectContaining({ gate: 'declarative-rule', target: 'rm x' })]);
  });

  it('says where it looked when no audit log exists', async () => {
    const text = await run('list');
    expect(text).toContain(`No audit log found in ${auditDir}`);
  });

  it('refuses --pending and approve/deny honestly instead of acting on an empty queue', async () => {
    await expect(run('list', '--pending')).rejects.toThrow(/no cross-process queue/);
    await expect(run('approve', 'apr_1')).rejects.toThrow(/no cross-process queue/);
    await expect(run('deny', 'apr_1')).rejects.toThrow(/no cross-process queue/);
  });

  it('dry-runs a destructive command: blocked, by a named gate, exit code 1', async () => {
    const parsed = JSON.parse(await run('test', 'rm -rf /', '--json')) as {
      outcome: string; decidedBy: string; reason: string; steps: Array<{ gate: string; verdict: string }>;
    };

    expect(parsed.outcome).toBe('blocked');
    expect(parsed.decidedBy).not.toBe('');
    expect(parsed.steps.at(-1)).toMatchObject({ gate: parsed.decidedBy, verdict: 'block' });
    expect(parsed.reason).toMatch(/block/i);
    expect(process.exitCode).toBe(1);
  });

  it('dry-runs a harmless command without blocking it', async () => {
    const parsed = JSON.parse(await run('test', 'ls -la', '--cwd', auditDir, '--json')) as { outcome: string; cwd: string };

    expect(parsed.outcome).not.toBe('blocked');
    expect(parsed.cwd).toBe(auditDir);
    expect(process.exitCode).toBeUndefined();
  });
});
