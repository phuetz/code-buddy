import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyResponse, CodeBuddyToolCall } from '../../src/codebuddy/client.js';
import { GrillSession, type GrillClient, type GrillEvent } from '../../src/grill/session.js';
import { parseGrillAnswers, type GrillQuestion } from '../../src/grill/protocol.js';
import { runGrill } from '../../src/grill/run.js';
import { GrillHandler } from '../../src/commands/handlers/grill-handler.js';
import { removeTestDir } from '../helpers/tmp.js';

function response(content: string | null, calls?: CodeBuddyToolCall[]): CodeBuddyResponse {
  return { choices: [{ message: { role: 'assistant', content, tool_calls: calls }, finish_reason: calls ? 'tool_calls' : 'stop' }] };
}
function tool(name: string, file = 'project.json'): CodeBuddyResponse {
  return response(null, [{ id: 'read-1', type: 'function', function: { name, arguments: JSON.stringify({ path: file }) } }]);
}
const q = (id: string, dependsOn: string[] = []): GrillQuestion => ({
  id, question: `Choisir ${id} ?`, recommended: `Choix ${id}`, dependsOn,
});
const initial = [q('Q1'), q('Q2', ['Q1']), q('Q3'), q('Q4', ['Q2'])];
const tree = (questions = initial, steps = ['Créer src/app.ts et vérifier les tests du parcours choisi.']) => response(JSON.stringify({ questions, steps }));
function fake(...replies: CodeBuddyResponse[]) {
  const chat = vi.fn<GrillClient['chat']>();
  for (const reply of replies) chat.mockResolvedValueOnce(reply);
  return { chat };
}

describe('Grill decision interview', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-session-'));
    fs.writeFileSync(path.join(cwd, 'project.json'), '{"runtime":"node"}');
  });
  afterEach(async () => { await removeTestDir(cwd); });

  it('conducts three frontiers, discovers a fact, applies an exception and writes only after explicit approval', async () => {
    const client = fake(tool('grill_read_file'), tree(), tree(), tree(), tree());
    const events: GrillEvent[] = [];
    const session = new GrillSession(client, 'Application de décisions', cwd, 'fr', event => events.push(event));
    const first = await session.start();
    expect(first).toContain('Ronde 1');
    expect(first).toContain('**Q1**');
    expect(first).toContain('**Q3**');
    expect(first).not.toContain('**Q2**');
    expect(first).not.toContain('runtime'); // It read the fact rather than asking the user.
    expect(events).toEqual([
      { type: 'tool_call', name: 'grill_read_file', content: '{"path":"project.json"}' },
      { type: 'tool_result', name: 'grill_read_file', content: '{"runtime":"node"}' },
    ]);
    expect(client.chat.mock.calls[1]![0].some(message => message.role === 'tool' && String(message.content).includes('node'))).toBe(true);
    const second = await session.respond('oui sauf Q3 : Choix alternatif');
    expect(second).toContain('Ronde 2');
    expect(second).toContain('**Q2**');
    expect(second).not.toContain('**Q4**');
    const third = await session.respond('oui');
    expect(third).toContain('Ronde 3');
    expect(third).toContain('**Q4**');
    const plan = await session.respond('oui');
    expect(plan).toContain('Frontière vide');
    expect(plan).toContain('Choix alternatif');
    expect(plan).toContain('project.json');
    expect(fs.readdirSync(cwd)).toEqual(['project.json']);
    expect(await session.respond('oui')).toContain('Frontière vide');
    expect(fs.existsSync(path.join(cwd, 'PLAN.md'))).toBe(false);
    expect(await session.respond('j’approuve le plan')).toContain('PLAN.md écrit');
    expect(fs.readFileSync(path.join(cwd, 'PLAN.md'), 'utf8')).toMatch(/^# Plan\n\nObjective: Application de décisions/);
    expect(fs.existsSync(path.join(cwd, 'src', 'app.ts'))).toBe(false);
    await expect(session.respond('approve plan')).rejects.toThrow('Interview ended');
  });

  it('keeps partial answers in the same round and does not call the model until the frontier is settled', async () => {
    const client = fake(tree(), tree());
    const session = new GrillSession(client, 'App', cwd, 'en');
    await session.start();
    expect(await session.respond('Q1: local')).toContain('Round 1');
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(await session.respond('Q3: yes')).toContain('Round 2');
    expect(client.chat).toHaveBeenCalledTimes(2);
  });

  it('allows the model to expand the tree when an answer unlocks a new decision', async () => {
    const client = fake(tree([q('Q1')]), tree([q('Q1'), q('Q2', ['Q1'])]), tree([q('Q1'), q('Q2', ['Q1'])]));
    const session = new GrillSession(client, 'App', cwd);
    await session.start();
    expect(await session.respond('oui')).toContain('**Q2**');
    expect(await session.respond('oui')).toContain('Frontière vide');
  });

  it('does not silently drop an unanswered branch omitted by the model', async () => {
    const client = fake(tree([q('Q1'), q('Q2', ['Q1'])]), tree([]));
    const session = new GrillSession(client, 'App', cwd);
    await session.start();
    expect(await session.respond('oui')).toContain('**Q2**');
  });

  it('skips conditional branches only after their prerequisite has an actual answer', async () => {
    const questions = [q('Q1'), { ...q('Q2', ['Q1']), when: { id: 'Q1', equals: 'web' } }, q('Q3', ['Q2'])];
    const session = new GrillSession(fake(tree(questions), tree(questions)), 'App', cwd);
    await session.start();
    const plan = await session.respond('Q1: desktop');
    expect(plan).toContain('Frontière vide');
    expect(plan).toContain('Branches non applicables');
    expect(plan).toContain('- Q3:');
  });

  it.each([
    ['unknown dependency', [q('Q1', ['Q99'])], 'Unknown prerequisite'],
    ['cycle', [q('Q1', ['Q2']), q('Q2', ['Q1'])], 'Cyclic'],
    ['duplicate', [q('Q1'), q('Q1')], 'Duplicate'],
  ])('refuses %s instead of presenting a false final plan', async (_name, questions, error) => {
    await expect(new GrillSession(fake(tree(questions)), 'App', cwd).start()).rejects.toThrow(error);
    expect(fs.existsSync(path.join(cwd, 'PLAN.md'))).toBe(false);
  });

  it('refuses a model changing an answered recommendation', async () => {
    const session = new GrillSession(fake(tree([q('Q1')]), tree([{ ...q('Q1'), recommended: 'changed' }])), 'App', cwd);
    await session.start();
    await expect(session.respond('oui')).rejects.toThrow('changed settled decision');
  });

  it.each(['create_file', 'bash', 'apply_patch', 'peer_delegate'])('never executes forbidden model tool %s', async name => {
    const events: GrillEvent[] = [];
    const session = new GrillSession(fake(tool(name), tree()), 'App', cwd, 'en', event => events.push(event));
    await session.start();
    expect(events.at(-1)?.content).toContain('Forbidden grill tool');
    expect(fs.readdirSync(cwd)).toEqual(['project.json']);
  });

  it('refuses traversal, credentials and nonregular files while allowing directory facts', async () => {
    fs.writeFileSync(path.join(cwd, '.env'), 'DUMMY=fixture');
    const events: GrillEvent[] = [];
    const client = fake(response(null, [
      ...tool('grill_read_file', '../').choices[0]!.message.tool_calls!,
      ...tool('grill_read_file', '.env').choices[0]!.message.tool_calls!,
      ...tool('grill_read_file', '.').choices[0]!.message.tool_calls!,
      ...tool('grill_list_directory', '.').choices[0]!.message.tool_calls!,
    ]), tree());
    await new GrillSession(client, 'App', cwd, 'fr', event => events.push(event)).start();
    const results = events.filter(event => event.type === 'tool_result').map(event => event.content);
    expect(results[0]).toContain('Outside grill workspace');
    expect(results[1]).toContain('secret file is blocked');
    expect(results[2]).toContain('regular file');
    expect(results[3]).toContain('project.json');
  });

  it.skipIf(process.platform === 'win32')('refuses symlinks escaping the workspace', async () => {
    fs.symlinkSync(path.dirname(cwd), path.join(cwd, 'escape'));
    const events: GrillEvent[] = [];
    await new GrillSession(fake(tool('grill_list_directory', 'escape'), tree()), 'App', cwd, 'fr', event => events.push(event)).start();
    expect(events.at(-1)?.content).toContain('Outside grill workspace');
  });

  it('refuses an existing PLAN.md without changing its contents, and allows cancellation', async () => {
    fs.writeFileSync(path.join(cwd, 'PLAN.md'), 'existing');
    const session = new GrillSession(fake(tree([])), 'App', cwd, 'en');
    await session.start();
    await expect(session.respond('approve plan')).rejects.toThrow('PLAN.md');
    expect(session.phase).toBe('approval');
    expect(fs.readFileSync(path.join(cwd, 'PLAN.md'), 'utf8')).toBe('existing');
    expect(await session.respond('cancel')).toContain('No plan written');
  });

  it('bounds a model looping on read tools', async () => {
    const client = { chat: vi.fn<GrillClient['chat']>().mockResolvedValue(tool('grill_list_directory', '.')) };
    await expect(new GrillSession(client, 'App', cwd).start()).rejects.toThrow('read tool limit');
    expect(client.chat).toHaveBeenCalledTimes(7);
  });

  it('closes research after two missing paths and asks the model for the frontier from known facts', async () => {
    const client = fake(tool('grill_read_file'), tool('grill_list_directory', 'missing-src'),
      tool('grill_list_directory', 'missing-lib'), tree());
    expect(await new GrillSession(client, 'App', cwd).start()).toContain('Ronde 1');
    expect(client.chat.mock.calls.at(-1)?.[1]).toEqual([]);
    expect(client.chat.mock.calls.at(-1)?.[0].at(-2)?.content).toContain('Research budget reached');
    expect(fs.readdirSync(cwd)).toEqual(['project.json']);
  });

  it('retries empty or malformed JSON with tools removed, without repairing imagined decisions', async () => {
    const client = fake(response(''), response('{broken'), tree());
    expect(await new GrillSession(client, 'App', cwd).start()).toContain('Ronde 1');
    expect(client.chat.mock.calls[1]?.[1]).toEqual([]);
    expect(client.chat.mock.calls[1]?.[2]).toMatchObject({ responseFormat: 'json' });
    expect(fs.existsSync(path.join(cwd, 'PLAN.md'))).toBe(false);
  });

  it('stops on persistent malformed JSON or truncated output rather than inventing a plan', async () => {
    await expect(new GrillSession(fake(response(''), response(''), response('')), 'App', cwd).start())
      .rejects.toThrow('Invalid interview JSON after 3 attempts');
    await expect(new GrillSession(fake({ ...tree(), truncated: true }), 'App', cwd).start())
      .rejects.toThrow('Truncated');
  });

  it('runs an English interview from an answer file and never treats EOF as approval', async () => {
    const answers = path.join(cwd, 'answers.json');
    fs.writeFileSync(answers, '["yes"]');
    const output: string[] = [];
    expect(await runGrill('App', { cwd, answers, lang: 'en' }, {
      client: fake(tree([q('Q1')]), tree([q('Q1')])), output: text => output.push(text),
    })).toBe(false);
    expect(output.at(-1)).toContain('Answers exhausted');
    expect(output[0]).toContain('Round 1');
    expect(fs.existsSync(path.join(cwd, 'PLAN.md'))).toBe(false);
    const digest = output.join('\n').match(/SHA-256 ([0-9a-f]{64})/)?.[1];
    expect(digest).toBeDefined();
    fs.writeFileSync(answers, JSON.stringify(['yes', `approve plan ${digest}`]));
    expect(await runGrill('App', { cwd, answers, lang: 'en' }, {
      client: fake(tree([q('Q1')]), tree([q('Q1')])), output: () => {},
    })).toBe(true);
  });

  it('keeps slash sessions by client identity and requires answer prefix', async () => {
    const handler = new GrillHandler();
    const a = fake(tree([q('Q1')]));
    const b = fake(tree([q('Q1')]));
    expect((await handler.handle(['App'], a)).entry?.content).toContain('Ronde 1');
    expect((await handler.handle(['App'], b)).entry?.content).toContain('Ronde 1');
    expect((await handler.handle(['another', 'idea'], a)).failed).toBe(true);
    expect((await handler.handle(['cancel'], a)).entry?.content).toContain('annulé');
    expect((await handler.handle(['cancel'], b)).entry?.content).toContain('annulé');
    expect((await handler.handle(['answer', 'oui'], a)).failed).toBe(true);
  });

  it('rejects unknown exceptions and duplicate answers without accepting the rest', () => {
    expect(() => parseGrillAnswers('oui sauf Q99: autre', [q('Q1')])).toThrow('Invalid question');
    expect(() => parseGrillAnswers('Q1: x; Q1: y', [q('Q1')])).toThrow('Invalid question');
    expect(() => parseGrillAnswers('texte Q1: x', [q('Q1')])).toThrow();
  });
});
