import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateSessionSkill, listSessionSkillProposals } from '../../src/skills/session-skill-generator.js';
import { proposeSessionSkillAtEnd } from '../../src/agent/session-end-flush.js';
import { registerSkillsCommands } from '../../src/commands/skills-cli/index.js';
import type { ChatEntry } from '../../src/agent/types.js';

let root: string;
let previousCwd: string;
let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousCwd = process.cwd();
  previousExitCode = process.exitCode;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-skills-'));
  process.chdir(root);
  vi.stubEnv('CODEBUDDY_SESSION_SKILLS', 'true');
});
afterEach(() => { process.exitCode = previousExitCode; process.chdir(previousCwd); fs.rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
function program() { const p = new Command(); p.exitOverride(); registerSkillsCommands(p); return p; }
const metrics = { toolCalls: 8, errorsRecovered: 0, filesTouched: ['a.ts', 'b.ts'], summary: 'Read files and verified the result.' };

it('stages the generator output outside installed skills and never overwrites a live skill', () => {
  const result = generateSessionSkill({ metrics, topic: 'Repair timers', register: true });
  expect(result).not.toBeNull();
  expect(fs.existsSync(path.join(root, '.codebuddy/skills'))).toBe(false);
  const content = fs.readFileSync(result!.filePath, 'utf8');
  expect(content).toContain('Repair timers');
  expect(content).toContain('Résumé de session à relire');
  expect(content).toContain('Fichiers ciblés par les outils d’écriture');
  expect(content).toContain('ne constitue pas une procédure vérifiée');
  expect(listSessionSkillProposals()).toHaveLength(1);
});

it('makes the session-end proposal visible, requires agreement, then lists the accepted skill', async () => {
  const history: ChatEntry[] = [{ type: 'user', content: 'Repair timers', timestamp: new Date() }];
  for (let n = 0; n < 8; n++) history.push({ type: 'tool_result', content: 'ok', timestamp: new Date(),
    toolCall: { id: `call-${n}`, type: 'function', function: { name: 'view_file', arguments: '{}' } } });
  history.push({ type: 'assistant', content: metrics.summary!, timestamp: new Date() });
  expect(proposeSessionSkillAtEnd(history)).toContain('Skill proposé : authored-repair-timers');
  expect(proposeSessionSkillAtEnd(history)).toBeUndefined();
  const name = listSessionSkillProposals()[0]!.name;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await program().parseAsync(['skills', 'list', '--json'], { from: 'user' });
  expect(log.mock.calls.map(call => call[0]).join('')).toContain(name);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(program().parseAsync(['skills', 'accept', name], { from: 'user' })).resolves.toBeDefined();
  expect(process.exitCode).toBe(1);
  expect(error.mock.calls.flat().join(' ')).toContain('Accord requis');
  process.exitCode = previousExitCode;
  expect(fs.existsSync(path.join(root, '.codebuddy/skills', name))).toBe(false);
  await program().parseAsync(['skills', 'accept', name, '--yes'], { from: 'user' });
  expect(fs.existsSync(path.join(root, '.codebuddy/skills', name, 'SKILL.md'))).toBe(true);
  expect(listSessionSkillProposals()).toEqual([]);
  log.mockClear();
  await program().parseAsync(['skills', 'list', '--json'], { from: 'user' });
  expect(JSON.parse(log.mock.calls[0]![0]).availableSkills.some((skill: {name: string}) => skill.name === name)).toBe(true);
});

it('does not generate when opt-in is off, nor confuse an unrecovered error with a recovery', () => {
  const history: ChatEntry[] = [{ type: 'tool_result', content: 'Error: failed', timestamp: new Date() }];
  expect(proposeSessionSkillAtEnd(history)).toBeUndefined();
  vi.stubEnv('CODEBUDDY_SESSION_SKILLS', 'false');
  expect(proposeSessionSkillAtEnd(history)).toBeUndefined();
});

it.each(['unknown-skill', '../../etc'])('reports an ordinary CLI error for %s rather than rejecting the command', async name => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(program().parseAsync(['skills', 'accept', name, '--yes'], { from: 'user' })).resolves.toBeDefined();
  expect(process.exitCode).toBe(1);
  expect(error.mock.calls.flat().join(' ')).toContain('Proposition introuvable');
  expect(fs.existsSync(path.join(root, '.codebuddy/skills'))).toBe(false);
});
