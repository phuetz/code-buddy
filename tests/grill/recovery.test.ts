import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyResponse } from '../../src/codebuddy/client.js';
import { GrillSession, type GrillClient, type GrillEvent } from '../../src/grill/session.js';
import { GrillHandler } from '../../src/commands/handlers/grill-handler.js';
import { runGrill } from '../../src/grill/run.js';
import { parseGrillAnswers } from '../../src/grill/protocol.js';
import { redactGrillProse, redactGrillText } from '../../src/grill/redaction.js';
import { removeTestDir } from '../helpers/tmp.js';
import { PassThrough } from 'node:stream';

const questions = [
  { id: 'Q1', question: 'Local ?', recommended: 'Local', dependsOn: [] },
  { id: 'Q2', question: 'JSON ?', recommended: 'JSON', dependsOn: ['Q1'] },
];
const tree = (steps = ['Créer README.md et vérifier la documentation choisie.']): CodeBuddyResponse => ({
  choices: [{ message: { role: 'assistant', content: JSON.stringify({ questions, steps }) }, finish_reason: 'stop' }],
});
const reads = (...files: string[]): CodeBuddyResponse => ({ choices: [{ message: { role: 'assistant', content: null,
  tool_calls: files.map((file, index) => ({ id: `r${index}`, type: 'function',
    function: { name: 'grill_read_file', arguments: JSON.stringify({ path: file }) } })),
}, finish_reason: 'tool_calls' }] });
function fake(...responses: CodeBuddyResponse[]) {
  const chat = vi.fn<GrillClient['chat']>();
  for (const response of responses) chat.mockResolvedValueOnce(response);
  return { chat };
}

describe('independent review regressions', () => {
  let cwd: string;
  beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-review-')); });
  afterEach(async () => { await removeTestDir(cwd); });

  it('redacts content before model/events and only lists deduplicated fact sources in the approved plan', async () => {
    const token = `ghp_FAKE${'a'.repeat(36)}`;
    const key = `sk-FAKE-${'b'.repeat(32)}`;
    fs.writeFileSync(path.join(cwd, 'README.md'), `Runtime: node\nDEPLOY_TOKEN=${token}`);
    fs.writeFileSync(path.join(cwd, 'settings.json'), JSON.stringify({ apiKey: key, runtime: 'node' }));
    const namedSecret = `notes-${token}.txt`;
    fs.writeFileSync(path.join(cwd, namedSecret), 'A non-sensitive fact');
    const events: GrillEvent[] = [];
    const client = fake(reads('README.md', './README.md', 'settings.json', namedSecret), tree(), tree(), tree([`Use apiKey="${key}" and verify README.md.`]));
    const session = new GrillSession(client, 'Documenter', cwd, 'fr', event => events.push(event));
    await session.start();
    const transcript = JSON.stringify(client.chat.mock.calls);
    expect(transcript).not.toContain(token);
    expect(transcript).not.toContain(key);
    expect(JSON.stringify(events)).not.toContain(token);
    expect(transcript).toContain('node');
    await session.respond('oui');
    const preview = await session.respond('oui');
    expect(preview).not.toContain(token);
    expect(preview).not.toContain(key);
    expect(JSON.stringify(client.chat.mock.calls)).not.toContain(token);
    await session.respond('approve plan');
    const plan = fs.readFileSync(path.join(cwd, 'PLAN.md'), 'utf8');
    expect(plan).not.toContain(token);
    expect(plan).not.toContain(key);
    expect(plan).not.toContain('Runtime: node');
    expect(plan.match(/grill_read_file: README.md/g)).toHaveLength(1);
    expect(fs.readFileSync(path.join(cwd, 'README.md'), 'utf8')).toContain(token);
  });

  it.each(['oui.', 'Oui !', 'ok', "d'accord", 'yes!', 'OK.'])('accepts %s as recommendations without changing final approval', input => {
    expect(parseGrillAnswers(input, questions).get('Q1')).toBe('Local');
  });

  it('accepts a comma before exceptions and punctuation on individual yes answers', () => {
    expect(parseGrillAnswers('oui, sauf Q2 : non', questions).get('Q2')).toBe('non');
    expect(parseGrillAnswers('Q1: oui.; Q2: yes!', questions).get('Q1')).toBe('Local');
  });

  it('keeps the CLI interview after a typo and a truncated model reply, exposing retry', async () => {
    const client = fake(tree(), { ...tree(), truncated: true }, tree(), tree());
    const inputs = ['faute de frappe', 'oui.', 'retry', 'ok', 'approve plan'];
    const output: string[] = [];
    expect(await runGrill('App', { cwd }, { client, output: value => output.push(value),
      readAnswer: async () => { const input = inputs.shift(); if (!input) throw new Error('Unexpected extra prompt'); return input; },
    })).toBe(true);
    expect(output.join('\n')).toContain('retry');
    expect(fs.existsSync(path.join(cwd, 'PLAN.md'))).toBe(true);
  });

  it('rebuilds model context from current decisions and deduplicated facts rather than replaying old trees', async () => {
    fs.writeFileSync(path.join(cwd, 'runtime.txt'), 'FACT-MARKER: node');
    const requests: string[] = [];
    const client = { chat: vi.fn<GrillClient['chat']>() };
    client.chat.mockImplementation(async messages => {
      requests.push(JSON.stringify(messages));
      if (requests.length === 1) return reads('runtime.txt', './runtime.txt');
      return tree();
    });
    const session = new GrillSession(client, 'App', cwd);
    await session.start(); await session.respond('oui'); await session.respond('oui');
    const final = JSON.parse(requests.at(-1)!);
    expect(final).toHaveLength(4); // System, idea, one authoritative tree, current answers/facts.
    expect(final[2].role).toBe('assistant');
    expect(JSON.parse(final[2].content).questions).toHaveLength(2);
    const state = JSON.parse(final[3].content);
    expect(state.settled).toEqual({ Q1: 'Local', Q2: 'JSON' });
    expect(Object.keys(state.inspectedFacts)).toHaveLength(1);
    expect(state.inspectedFacts['grill_read_file: runtime.txt']).toContain('FACT-MARKER');
  });

  it('can retry a failed first model call without reconstructing the interview', async () => {
    const client = fake();
    client.chat.mockRejectedValueOnce(new Error('provider temporarily unavailable'))
      .mockResolvedValueOnce(tree()).mockResolvedValueOnce(tree()).mockResolvedValueOnce(tree());
    const output: string[] = [];
    const input = ['retry', 'yes', 'yes', 'approve plan'];
    expect(await runGrill('App', { cwd }, { client, output: value => output.push(value),
      readAnswer: async () => input.shift() ?? 'cancel',
    })).toBe(true);
    expect(output.join('\n')).toContain('temporarily unavailable');
  });

  it('retains lines typed ahead while the model works, using the actual readline iterator', async () => {
    let release!: (reply: CodeBuddyResponse) => void;
    const client = fake();
    client.chat.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ ...tree(), truncated: true }).mockResolvedValueOnce(tree()).mockResolvedValueOnce(tree());
    const input = new PassThrough();
    const output: string[] = [];
    try {
      const running = runGrill('App', { cwd }, { client, input: input as unknown as NodeJS.ReadStream,
        output: text => output.push(text) });
      input.end('faute de frappe\noui.\nretry\nok\napprove plan\n');
      release(tree());
      expect(await running).toBe(true);
      expect(output.join('\n')).toContain('Truncated');
      expect(output.at(-1)).toContain('Plan approuvé');
    } finally { input.destroy(); }
  });

  it('shows an existing PLAN warning before approval and permits an explicit alternative filename', async () => {
    fs.writeFileSync(path.join(cwd, 'PLAN.md'), 'original');
    const session = new GrillSession(fake(tree(), tree(), tree()), 'App', cwd, 'en');
    await session.start(); await session.respond('yes');
    const preview = await session.respond('yes');
    expect(preview).toContain('PLAN-grill.md');
    expect(preview).toContain('already exists');
    await expect(session.respond('approve plan')).rejects.toThrow('PLAN-grill.md');
    expect(await session.respond('approve plan as PLAN-grill.md')).toContain('PLAN-grill.md');
    expect(fs.readFileSync(path.join(cwd, 'PLAN.md'), 'utf8')).toBe('original');
    expect(fs.existsSync(path.join(cwd, 'PLAN-grill.md'))).toBe(true);
  });

  it('allows changing a settled decision before approval, reopening dependent questions', async () => {
    const session = new GrillSession(fake(tree(), tree(), tree(), tree(), tree()), 'App', cwd);
    await session.start(); await session.respond('oui'); await session.respond('oui');
    expect(await session.respond('Q1: distant')).toContain('**Q2**');
    const preview = await session.respond('oui');
    expect(preview).toContain('distant');
    expect(fs.existsSync(path.join(cwd, 'PLAN.md'))).toBe(false);
  });

  it('rejects .git internals and files above 32 KiB without emitting their content', async () => {
    fs.mkdirSync(path.join(cwd, '.git'));
    fs.writeFileSync(path.join(cwd, '.git', 'config'), 'INTERNAL-MARKER');
    fs.writeFileSync(path.join(cwd, 'large.txt'), 'LARGE-MARKER'.repeat(4000));
    const events: GrillEvent[] = [];
    await new GrillSession(fake(reads('.git/config', 'large.txt'), tree()), 'App', cwd, 'fr', e => events.push(e)).start();
    expect(JSON.stringify(events)).toContain('Git internals');
    expect(JSON.stringify(events)).toContain('32 KiB');
    expect(JSON.stringify(events)).not.toContain('INTERNAL-MARKER');
    expect(JSON.stringify(events)).not.toContain('LARGE-MARKER');
  });

  it('leaves ordinary token wording intact while high-confidence secrets in prose stay masked', () => {
    expect(redactGrillProse('Ajouter l authentification par token: JWT')).toBe('Ajouter l authentification par token: JWT');
    expect(redactGrillProse('password: bcrypt')).toBe('password: bcrypt');
    expect(redactGrillProse('refresh token: opaque')).toBe('refresh token: opaque');
    const token = `ghp_${'a'.repeat(20)}`;
    expect(redactGrillProse(`voir ${token}`)).not.toContain(token);
    expect(redactGrillText('token: JWT')).toContain('REDACTED');
  });

  it('does not redact ordinary token wording in the idea, the answers, the questions or the plan', async () => {
    const idea = 'Ajouter l authentification par token: JWT';
    const question = {
      id: 'Q1', question: 'Quel mecanisme de token: JWT ?', recommended: 'token: JWT signe HS256, password: bcrypt', dependsOn: [] as string[],
    };
    const steps = ['Ajouter le middleware token: JWT pour les comptes.'];
    const reply = (): CodeBuddyResponse => ({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ questions: [question], steps }) }, finish_reason: 'stop' }] });
    const client = fake(reply(), reply());
    const session = new GrillSession(client, idea, cwd);
    const shown = await session.start();
    expect(shown).toContain('token: JWT');
    expect(shown).toContain('password: bcrypt');
    expect(shown).not.toContain('REDACTED');
    const transcript = JSON.stringify(client.chat.mock.calls);
    expect(transcript).toContain(idea);
    expect(transcript).toContain('password: bcrypt');
    expect(transcript).not.toContain('ENV_SECRET');
    const preview = await session.respond('Q1: bearer token: opaque');
    expect(preview).toContain('bearer token: opaque');
    expect(preview).toContain('middleware token: JWT');
    expect(preview).toContain(idea);
    expect(preview).not.toContain('REDACTED');
    expect(await session.respond('j’approuve le plan')).toContain('PLAN.md');
    const plan = fs.readFileSync(path.join(cwd, 'PLAN.md'), 'utf8');
    expect(plan).toContain('token: JWT');
    expect(plan).toContain('bearer token: opaque');
    expect(plan).not.toContain('REDACTED');
    const output: string[] = [];
    const answers = path.join(cwd, 'answers.json');
    fs.unlinkSync(path.join(cwd, 'PLAN.md'));
    const digest = preview.match(/SHA-256 ([0-9a-f]{64})/)?.[1];
    expect(digest).toBeDefined();
    fs.writeFileSync(answers, JSON.stringify(['Q1: bearer token: opaque', `j’approuve le plan ${digest}`]));
    expect(await runGrill(idea, { cwd, answers }, { client: fake(reply(), reply()), output: value => output.push(value) })).toBe(true);
    expect(output[0]).toContain('token: JWT');
    expect(output.join('\n')).not.toContain('REDACTED');
    const handled = await new GrillHandler().handle([idea], fake(reply()));
    expect(handled.entry?.content).toContain('token: JWT');
    expect(handled.entry?.content).not.toContain('REDACTED');
  });

  it('redacts a low-entropy value stored under a sensitive JSON key', async () => {
    fs.writeFileSync(path.join(cwd, 'settings.json'), JSON.stringify({ data: { private_key: 'FAKEOPAQUE2', note: 'visible-note' } }));
    const events: GrillEvent[] = [];
    const client = fake(reads('settings.json'), tree(), tree(), tree());
    await new GrillSession(client, 'App', cwd, 'fr', event => events.push(event)).start();
    const blob = JSON.stringify(client.chat.mock.calls) + JSON.stringify(events);
    expect(blob).not.toContain('FAKEOPAQUE2');
    expect(blob).toContain('visible-note');
  });

  it('keeps inspected file text inside one request and does not replay a full re-read', async () => {
    vi.stubEnv('CODEBUDDY_MAX_CONTEXT', '16384');
    vi.stubEnv('CODEBUDDY_MAX_TOKENS', '4096');
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) {
      fs.writeFileSync(path.join(cwd, name), `HEAD-${name}\n${'y'.repeat(10_000)}\nTAIL-${name}`);
    }
    const requests: string[] = [];
    const client = { chat: vi.fn<GrillClient['chat']>() };
    client.chat.mockImplementation(async messages => {
      requests.push(JSON.stringify(messages));
      if (requests.length === 1) return reads('a.txt', 'b.txt', 'c.txt', 'd.txt');
      if (requests.length === 2) return reads('a.txt');
      return tree();
    });
    const session = new GrillSession(client, 'App', cwd);
    await session.start();
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const request of requests) {
      expect(request.length).toBeLessThanOrEqual(20_000);
      expect(request).not.toContain('TAIL-a.txt');
      expect(request).not.toContain('y'.repeat(3_000));
    }
    expect(requests[1]).toContain('HEAD-a.txt');
    expect(requests[2]).toContain('Already read');
    expect(requests[2]).not.toContain('HEAD-a.txt\n' + 'y'.repeat(100));
    await session.respond('oui');
    const state = JSON.parse(requests.at(-1)!);
    const facts = JSON.parse(state.at(-1).content).inspectedFacts as Record<string, string>;
    expect(Object.values(facts).join('\n')).toContain('HEAD-a.txt');
    expect(Object.values(facts).join('\n')).not.toContain('TAIL-a.txt');
    expect(JSON.parse(state.at(-1).content).alreadyRead.join(' ')).toContain('a.txt');
  });

  it('lets retry continue after a round of repeated reads and names the known paths', async () => {
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'NOTE-FACT');
    const calls = Array.from({ length: 33 }, (_, index) => ({
      id: `c${index}`, type: 'function' as const,
      function: { name: 'grill_read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
    }));
    const client = fake({ choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }] }, tree());
    const session = new GrillSession(client, 'App', cwd, 'fr');
    await expect(session.start()).rejects.toThrow('Grill round read limit (32)');
    expect(await session.respond('retry')).toContain('Ronde 1');
    // The client receives the live messages array; the assistant tree is appended after chat returns
    // (session.test.ts expects that shift). The retry payload is the user message that carries it.
    const sent = client.chat.mock.calls.at(-1)![0].map(message => {
      try { return JSON.parse(String(message.content)) as { alreadyRead?: string[]; retry?: string }; }
      catch { return undefined; }
    }).find(item => Array.isArray(item?.alreadyRead));
    expect(sent?.alreadyRead?.join(' ')).toContain('note.txt');
    expect(sent?.retry).toContain('note.txt');
    expect(JSON.stringify(client.chat.mock.calls.at(-1))).not.toContain('NOTE-FACT'.repeat(2));
  });

  it('does not offer retry once the lifetime read ceiling is reached', async () => {
    let serial = 0;
    const client = { chat: vi.fn<GrillClient['chat']>() };
    client.chat.mockImplementation(async () => {
      const toolCalls = Array.from({ length: 32 }, () => {
        const file = `missing-${serial++}.txt`;
        return { id: `id-${file}`, type: 'function' as const, function: { name: 'grill_read_file', arguments: JSON.stringify({ path: file }) } };
      });
      return { choices: [{ message: { role: 'assistant', content: null, tool_calls: toolCalls }, finish_reason: 'tool_calls' }] };
    });
    const session = new GrillSession(client, 'App', cwd, 'fr');
    await expect(session.start()).rejects.toThrow(/tapez retry/);
    for (let index = 0; index < 3; index++) await expect(session.respond('retry')).rejects.toThrow(/tapez retry/);
    let terminal = '';
    try { await session.respond('retry'); } catch (error) { terminal = error instanceof Error ? error.message : String(error); }
    expect(terminal).toMatch(/ne peut plus aboutir/);
    expect(terminal).not.toMatch(/tapez retry/);
    const calls = client.chat.mock.calls.length;
    await expect(session.respond('retry')).resolves.toMatch(/ne peut plus aboutir/);
    expect(client.chat.mock.calls.length).toBe(calls);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink swapped into the final component between realpath and open', async () => {
    const target = path.join(cwd, 'fact.txt');
    const replacement = path.join(cwd, 'replacement.txt');
    fs.writeFileSync(target, 'fact'); fs.writeFileSync(replacement, 'RACE-MARKER');
    const open = fs.openSync.bind(fs);
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === target) { fs.unlinkSync(target); fs.symlinkSync(replacement, target); }
      return open(file, flags, mode);
    });
    const events: GrillEvent[] = [];
    try {
      await new GrillSession(fake(reads('fact.txt'), tree()), 'App', cwd, 'en', e => events.push(e)).start();
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(events.at(-1)?.content).toContain('ERROR');
      expect(events.at(-1)?.content).not.toContain('RACE-MARKER');
    } finally { spy.mockRestore(); }
  });
});
