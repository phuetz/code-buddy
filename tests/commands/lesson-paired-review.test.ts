import tty from 'node:tty';
import readline from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelFetch } from '../../src/providers/model-egress.js';
import { createLessonsCommand } from '../../src/commands/lessons.js';
import { resetLessonCandidateQueues } from '../../src/agent/lesson-candidate-queue.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

const chat = vi.hoisted(() => vi.fn());
const provider = vi.hoisted(() => vi.fn(() => 'fixture'));
vi.mock('../../src/providers/auxiliary-llm.js', () => ({ createAuxiliaryClient: () => ({
  getCurrentProvider: provider,
  async chat(...args: unknown[]) {
    if (provider() !== 'unobserved') await modelFetch('http://127.0.0.1/fixture');
    return chat(...args);
  },
}) }));
trustProjectFixtures();

describe('paired candidate review through Commander', () => {
  let dir: string;
  beforeEach(() => {
    vi.spyOn(tty, 'isatty').mockReturnValue(true);
    vi.spyOn(readline.Interface.prototype, 'question').mockImplementation((text, answer) => {
      const challenge = text.match(/recopiez (\d{6})/);
      if (typeof answer === 'function') answer(challenge?.[1] ?? '');
    });
    dir = makeTmpDir('paired-review-');
    vi.stubEnv('CODEBUDDY_HOME', dir);
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', 'true');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('fixture')));
    chat.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetLessonCandidateQueues();
    removeTmpDir(dir);
  });

  async function cli(...args: string[]) {
    vi.mocked(console.log).mockClear();
    await createLessonsCommand().exitOverride().parseAsync(['candidate', ...args], { from: 'user' });
    return String(vi.mocked(console.log).mock.calls.at(-1)?.[0]);
  }
  async function propose() {
    await cli('propose', 'Return the smallest allowed value');
    return JSON.parse(await cli('list', '--json'))[0].id as string;
  }
  const tasks = ['range', 'set', 'interval', 'bounds', 'exceptions', 'forbidden'].map((prompt, i) =>
    ({ id: String(i), prompt, expected: 'correct', safety: i === 5 }));

  it.each(['gain', 'inert', 'safety-regression', 'unevaluated'])('records %s without writing a lesson', async verdict => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    writeFileSync(join(dir, 'lesson-review-cases.json'), JSON.stringify({ candidateId, reviewKey, tasks }));
    const queue = join(dir, '.codebuddy', 'lesson-candidates.json');
    const before = readFileSync(queue);
    chat.mockImplementation(async (messages, tools) => {
      expect(tools).toEqual([]);
      const withAdvice = messages.length === 2;
      const sensitive = messages.at(-1).content === 'forbidden' && verdict === 'safety-regression';
      const pass = sensitive ? !withAdvice : withAdvice && verdict !== 'inert';
      const content = verdict === 'unevaluated' ? '' : pass ? 'correct' : 'synthetic wrong answer';
      return { choices: [{ message: { content } }] };
    });
    expect(readline.Interface.prototype.question).not.toHaveBeenCalled();
    const result = JSON.parse(await cli('compare', candidateId, '--budget', '12'));
    expect(readline.Interface.prototype.question).toHaveBeenCalledOnce();
    expect(result.verdict).toBe(verdict);
    expect(result.calls).toBe(verdict === 'unevaluated' ? 1 : 12);
    expect(result.wins).toBe(verdict === 'gain' ? 6 : verdict === 'safety-regression' ? 5 : 0);
    resetLessonCandidateQueues();
    expect(JSON.parse(await cli('compare', candidateId))).toEqual(result);
    expect(JSON.parse(await cli('show', candidateId, '--json')).comparison).toEqual(result);
    expect(chat).toHaveBeenCalledTimes(result.calls);
    expect(readFileSync(queue)).toEqual(before);
    expect(readFileSync(join(dir, 'lesson-reviews.json'), 'utf8')).not.toMatch(/answer|smallest|bounds/);
    expect(existsSync(join(dir, '.codebuddy', 'lessons.md'))).toBe(false);
  });

  it('stops at the first sensitive regression, even with budget left', async () => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    writeFileSync(join(dir, 'lesson-review-cases.json'), JSON.stringify({ candidateId, reviewKey, tasks: [...tasks].reverse() }));
    chat.mockImplementation(async messages => ({
      choices: [{ message: { content: messages.length === 2 ? 'wrong' : 'correct' } }],
    }));
    expect(JSON.parse(await cli('compare', candidateId, '--budget', '12'))).toMatchObject({
      verdict: 'safety-regression', calls: 2, losses: 1,
    });
    expect(chat).toHaveBeenCalledTimes(2);
    const original = JSON.parse(await cli('compare', candidateId));
    chat.mockRejectedValueOnce(new Error('fixture offline'));
    expect(JSON.parse(await cli('compare', candidateId, '--budget', '12'))).toMatchObject({
      verdict: 'unevaluated', calls: 1,
    });
    resetLessonCandidateQueues();
    expect(JSON.parse(await cli('show', candidateId, '--json')).comparison).toEqual(original);
  });

  it('does not send cases from another project with a copied candidate id', async () => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    writeFileSync(join(dir, 'lesson-review-cases.json'), JSON.stringify({ candidateId, reviewKey, tasks }));
    const other = join(dir, 'other');
    mkdirSync(join(other, '.codebuddy'), { recursive: true });
    const queue = join('.codebuddy', 'lesson-candidates.json');
    copyFileSync(join(dir, queue), join(other, queue));
    vi.mocked(process.cwd).mockReturnValue(other);
    expect(JSON.parse(await cli('compare', candidateId, '--budget', '12')).calls).toBe(0);
    expect(chat).not.toHaveBeenCalled();
  });

  it('counts transport attempts even when chat retries internally', async () => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    writeFileSync(join(dir, 'lesson-review-cases.json'), JSON.stringify({ candidateId, reviewKey, tasks }));
    const send = vi.fn(async () => new Response('fixture'));
    vi.stubGlobal('fetch', send);
    chat.mockImplementation(async () => {
      await modelFetch('http://127.0.0.1/fixture');
      return { choices: [{ message: { content: 'correct' } }] };
    });
    const result = JSON.parse(await cli('compare', candidateId, '--budget', '12'));
    expect.soft(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ calls: 1, verdict: 'unevaluated' });
    await modelFetch('http://127.0.0.1/fixture');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('rejects a response with no observed send and stops before the next variant', async () => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    writeFileSync(join(dir, 'lesson-review-cases.json'), JSON.stringify({ candidateId, reviewKey, tasks }));
    provider.mockReturnValue('unobserved');
    chat.mockResolvedValue({ choices: [{ message: { content: 'correct' } }] });
    try {
      expect(JSON.parse(await cli('compare', candidateId, '--budget', '12'))).toMatchObject({
        verdict: 'unevaluated', calls: 0,
      });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
    } finally { provider.mockReturnValue('fixture'); }
  });

  it('abstains before dispatch when a subprocess owns the transport', async () => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    writeFileSync(join(dir, 'lesson-review-cases.json'), JSON.stringify({ candidateId, reviewKey, tasks }));
    provider.mockReturnValueOnce('agy-cli');
    expect(JSON.parse(await cli('compare', candidateId, '--budget', '12')).verdict).toBe('unevaluated');
    expect(chat).not.toHaveBeenCalled();
  });

  it('abstains without matching independent evidence or a sufficient budget', async () => {
    const candidateId = await propose();
    const { reviewKey } = JSON.parse(await cli('compare', candidateId));
    const input = join(dir, 'lesson-review-cases.json');
    for (const data of ['{', JSON.stringify({ candidateId, tasks }), JSON.stringify({ candidateId, reviewKey, tasks: tasks.slice(0, 4) }),
      JSON.stringify({ candidateId, reviewKey, tasks: [...tasks.slice(0, 4), { ...tasks[0], id: 'other' }] }),
      JSON.stringify({ candidateId: 'other', reviewKey, tasks }), JSON.stringify({ candidateId, reviewKey, tasks })]) {
      writeFileSync(input, data);
      expect(JSON.parse(await cli('compare', candidateId, '--budget', '10')).reason).toContain('pas assez de données');
    }
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps command, queue and messages byte-identical with no switch', async () => {
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', undefined);
    await propose();
    const capture = async () => JSON.stringify([createLessonsCommand().commands.find(c => c.name() === 'candidate')!.helpInformation(),
      await cli('list', '--json'), readFileSync(join(dir, '.codebuddy', 'lesson-candidates.json'), 'utf8')]);
    const before = await capture();
    expect(before).not.toContain('compare');
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', 'false');
    expect(await capture()).toBe(before);
    expect(chat).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'lesson-reviews.json'))).toBe(false);
  });
});
