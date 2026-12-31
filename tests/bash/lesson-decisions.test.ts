import tty from 'node:tty';
import readline from 'node:readline';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { getLessonCandidateQueue, LessonCandidateQueue, resetLessonCandidateQueues } from '../../src/agent/lesson-candidate-queue.js';
import { createSandboxConfigForMode, projectMetadataReadOnlyPaths } from '../../src/sandbox/os-sandbox.js';
import { CONTROLLED_SUBPROCESS_ENV } from '../../src/tools/bash/env-overrides.js';
import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { getLessonsTracker } from '../../src/agent/lessons-tracker.js';
import { retirementFile } from '../../src/agent/lesson-retirement-state.js';
import { openLessonRetirement } from '../../src/agent/lesson-retirement.js';
import { createLessonsCommand } from '../../src/commands/lessons.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { getFilteredEnv, validateCommand } from '../../src/tools/bash/command-validator.js';
import * as execution from '../../src/tools/bash/execution-policy.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { initializeGitFixture } from '../helpers/git-fixture.js';

trustProjectFixtures();
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('keeps the retirement decision outside BashTool even when the sandbox has the review profile', async () => {
  const dir = makeTmpDir('review-command-');
  initializeGitFixture(dir);
  vi.stubEnv('CODEBUDDY_HOME', join(dir, 'profile'));
  vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', 'true');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bash = new BashTool();
  try {
    const tracker = getLessonsTracker(dir);
    const lesson = tracker.add('PATTERN', 'Use search first', 'self_observed');
    await tracker.whenWritesComplete();
    const review = (await openLessonRetirement(dir))!;
    for (const session of ['one', 'two', 'three']) review.contradiction(lesson, 'project', session);
    expect(review.list()[0]?.status).toBe('pending');
    // Simulate only the sandbox transport. Dispatch the real command against the isolated fixture.
    const dispatch = vi.spyOn(execution, 'executeInWorkspaceSandbox').mockImplementation(async command => {
      await createLessonsCommand().exitOverride().parseAsync(command.split(' ').slice(2), { from: 'user' });
      return { available: true, result: { exitCode: 0, stdout: '', stderr: '', duration: 1,
        backend: 'bubblewrap', timedOut: false, sandboxed: true } };
    });
    const command = 'buddy lessons retirement accept ' + lesson.id + ' --by x';
    const result = await bash.execute(command, 2000, dir);
    expect.soft(review.list()[0]?.status).toBe('pending');
    expect.soft(result.error).toMatch(/human review/i);
    const first = await bash.executeStreaming(command, 2000, dir).next();
    expect(first).toMatchObject({ done: true, value: { success: false, error: expect.stringMatching(/human review/i) } });
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    bash.dispose();
    vi.restoreAllMocks();
    removeTmpDir(dir);
  }
});

it.each(['retirement accept', 'retirement decline', 'retirement restore', 'candidate approve',
  'candidates discard', 'candidate compare fixture --budget 10'])('reserves lessons %s for the reviewer', action => {
  expect(validateCommand('buddy lessons ' + action + ' fixture --by x').valid).toBe(false);
});
it.each(['retirement list', 'candidate show fixture', 'candidate compare fixture', 'candidate propose example'])(
  'checks non-decision lessons %s in the default shell', action => {
    const command = 'buddy lessons ' + action;
    expect(validateCommand(command)).toMatchObject(
      process.platform === 'win32' ? { valid: false, unknown: true } : { valid: true },
    );
    expect(validateCommand(command, 'bash')).toEqual({ valid: true });
  },
);

it.each([
  'buddy lessons candidate --by fixture approve item',
  'npx buddy lessons candidate --budget 10 compare item',
  'node dist/index.js lessons --by fixture retirement accept item',
  'bash -c "buddy lessons retirement accept item --by fixture"',
  'buddy lessons $GROUP accept item --by fixture',
  'buddy les"sons" candidates discard item',
])('checks decision arguments before dispatch: %s', command => {
  expect(validateCommand(command).valid).toBe(false);
});

it.each(['candidate approve item --by fixture', 'candidates discard item',
  'candidate compare item --budget 10', 'retirement accept item --by fixture',
  'retirement decline item --by fixture', 'retirement restore item --by fixture'])(
  'requires an independent terminal at the command boundary for %s', async action => {
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', 'true');
    vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', 'true');
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('unexpected exit'); });
    const parse = () => createLessonsCommand().exitOverride().configureOutput({ writeErr: () => {} })
      .parseAsync(action.split(' '), { from: 'user' });
    vi.spyOn(tty, 'isatty').mockReturnValue(true);
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
    vi.stubEnv('NO_TTY', undefined);
    const prompt = vi.spyOn(readline, 'createInterface').mockImplementation(() => { throw new Error('unexpected prompt'); });
    expect(CONTROLLED_SUBPROCESS_ENV.CODEBUDDY_TOOL_SUBPROCESS).toBe('1');
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', CONTROLLED_SUBPROCESS_ENV.CODEBUDDY_TOOL_SUBPROCESS);
    await expect(parse()).rejects.toMatchObject({ code: 'lessons.humanReview', exitCode: 1 });
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', undefined);
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', 'true');
    await expect(parse()).rejects.toMatchObject({ code: 'lessons.humanReview', exitCode: 1 });
    expect(prompt).not.toHaveBeenCalled();
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
    vi.stubEnv('NO_TTY', '1');
    await expect(parse()).rejects.toMatchObject({ code: 'lessons.humanReview', exitCode: 1 });
    vi.stubEnv('NO_TTY', undefined);
    vi.mocked(tty.isatty).mockReturnValue(false);
    await expect(parse()).rejects.toMatchObject({ code: 'lessons.humanReview', exitCode: 1 });
  });

it.each([undefined, 'CODEBUDDY_LEARNING_PAIRED_REVIEW', 'CODEBUDDY_LESSON_RETIREMENT_REVIEW'])(
  'protects current and future profiles in the workspace with review flag %s', async flag => {
    const dir = makeTmpDir('review-mount-');
    try {
      initializeGitFixture(dir);
      vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', undefined);
      vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', undefined);
      if (flag) vi.stubEnv(flag, 'true');
      const profile = join(realpathSync.native(dir), 'nested', 'profile');
      vi.stubEnv('CODEBUDDY_HOME', profile);
      const config = () => createSandboxConfigForMode('workspace-write', dir);
      expect.soft((await config()).readOnlyPaths).toContain(profile);
      mkdirSync(profile, { recursive: true });
      expect.soft((await config()).readOnlyPaths).toContain(profile);
      vi.stubEnv('CODEBUDDY_HOME', process.env.HOME);
      expect((await config()).readOnlyPaths).not.toContain(process.env.HOME);
      vi.stubEnv('CODEBUDDY_HOME', dir);
      expect(() => projectMetadataReadOnlyPaths(dir)).toThrow(/workspace root/i);
      await expect(config()).rejects.toThrow(/workspace|unsafe/i);
    } finally { removeTmpDir(dir); }
  },
);

it.each(['retirement accept', 'retirement decline', 'retirement restore', 'candidate approve',
  'candidates discard', 'candidate compare'])('does not treat an unattended terminal as consent to %s', async action => {
  const dir = makeTmpDir('review-consent-');
  try {
    vi.stubEnv('CODEBUDDY_HOME', join(dir, 'profile'));
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', undefined);
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
    vi.stubEnv('NO_TTY', undefined);
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', action.includes('compare') ? 'true' : undefined);
    vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', action.includes('compare') ? undefined : 'true');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(tty, 'isatty').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let id: string;
    let file: string;
    if (action.startsWith('retirement')) {
      const tracker = getLessonsTracker(dir);
      const lesson = tracker.add('PATTERN', 'Use search first', 'self_observed');
      await tracker.whenWritesComplete();
      const review = (await openLessonRetirement(dir))!;
      for (const session of ['one', 'two', 'three']) review.contradiction(lesson, 'project', session);
      if (action.endsWith('restore')) review.decide(lesson.id, 'accept', 'fixture');
      expect(review.list()[0]?.id).toBe(lesson.id);
      id = lesson.id;
      file = retirementFile(dir);
    } else {
      id = getLessonCandidateQueue(dir).propose({ category: 'RULE', content: 'Fixture only' }).candidate.id;
      file = join(dir, '.codebuddy', 'lesson-candidates.json');
    }
    const before = readFileSync(file);
    const prompt = vi.spyOn(readline.Interface.prototype, 'question').mockImplementation((_text, answer) => {
      if (typeof answer === 'function') answer('yes');
    });
    const args = [...action.split(' '), id, ...(action.endsWith('compare') ? ['--budget', '10'] : ['--by', 'fixture'])];
    const command = createLessonsCommand().exitOverride().configureOutput({ writeErr: () => {} });
    await expect(command.parseAsync(args, { from: 'user' })).rejects.toMatchObject({ code: 'lessons.humanReview' });
    const operation = action.endsWith('compare') ? 'compare --budget 10' : action.split(' ')[1];
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]?.[0]).toContain(JSON.stringify({ action: operation, id }));
    expect(readFileSync(file)).toEqual(before);
  } finally {
    vi.restoreAllMocks();
    removeTmpDir(dir);
  }
});

it.each([
  ['approve', 'CODEBUDDY_LEARNING_PAIRED_REVIEW'],
  ['discard', 'CODEBUDDY_LESSON_RETIREMENT_REVIEW'],
])('remembers review for %s in a fresh CLI with filtered environment', async (action, flag) => {
  const dir = makeTmpDir('review-filtered-');
  try {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(tty, 'isatty').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', undefined);
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
    vi.stubEnv('NO_TTY', undefined);
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', undefined);
    vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', undefined);
    const input = { category: 'RULE' as const, content: 'Fixture only' };
    const queue = getLessonCandidateQueue(dir);
    if (action === 'discard') queue.propose(input); // an older, repeated proposal
    vi.stubEnv(flag, 'true');
    const { candidate } = queue.propose(input);
    const file = join(dir, '.codebuddy', 'lesson-candidates.json');
    const before = readFileSync(file);
    expect(getFilteredEnv()[flag]).toBeUndefined();
    vi.stubEnv(flag, undefined);
    resetLessonCandidateQueues();
    const question = vi.spyOn(readline.Interface.prototype, 'question').mockImplementation((_text, answer) => {
      if (typeof answer === 'function') answer('no');
    });
    const cmd = createLessonsCommand().exitOverride().configureOutput({ writeErr: () => {} });
    await expect(cmd.parseAsync(['candidate', action, candidate.id, '--by', 'fixture'], { from: 'user' }))
      .rejects.toMatchObject({ code: 'lessons.humanReview' });
    expect(question).toHaveBeenCalledOnce();
    expect(readFileSync(file)).toEqual(before);
    question.mockImplementation((text, answer) => {
      if (typeof answer === 'function') answer(text.match(/recopiez (\d{6})/)?.[1] ?? '');
    });
    await createLessonsCommand().exitOverride()
      .parseAsync(['candidate', action, candidate.id, '--by', 'fixture'], { from: 'user' });
    expect(question).toHaveBeenCalledTimes(2);
    resetLessonCandidateQueues();
    expect(getLessonCandidateQueue(dir).get(candidate.id)?.status).toBe(action === 'approve' ? 'approved' : 'discarded');
  } finally { vi.restoreAllMocks(); removeTmpDir(dir); }
});

it.each(['timeout', 'close', 'error'])('cancels the prompt on %s without a response', async event => {
  vi.useFakeTimers();
  try {
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', 'true');
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', undefined);
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
    vi.stubEnv('NO_TTY', undefined);
    vi.spyOn(tty, 'isatty').mockReturnValue(true);
    const question = vi.spyOn(readline.Interface.prototype, 'question').mockImplementation(() => {});
    const cmd = createLessonsCommand().exitOverride().configureOutput({ writeErr: () => {} });
    const result = cmd.parseAsync(['candidate', 'discard', 'fixture'], { from: 'user' })
      .then(() => 'accepted', err => err.code);
    await vi.advanceTimersByTimeAsync(59_999);
    const prompt = question.mock.instances[0]!;
    expect(await Promise.race([result, 'pending'])).toBe('pending');
    if (event === 'timeout') await vi.advanceTimersByTimeAsync(1);
    else {
      if (event === 'close') prompt.close();
      else prompt.emit('error', new Error('fixture'));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(await Promise.race([result, 'pending'])).toBe('lessons.humanReview');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each([
  ['manual', true, undefined, false],
  ['manual', true, '', true],
  ['manual', true, '1', true],
  ['manual', false, undefined, true],
  ['self_observed', true, undefined, true],
] as const)('records confirmation for source %s, terminal %s, tool marker %s', (source, terminal, marker, expected) => {
  const dir = makeTmpDir('review-origin-');
  try {
    vi.stubEnv('CODEBUDDY_LEARNING_PAIRED_REVIEW', undefined);
    vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', undefined);
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', marker);
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', undefined);
    vi.stubEnv('NO_TTY', undefined);
    vi.spyOn(tty, 'isatty').mockReturnValue(terminal);
    const input = { category: 'RULE' as const, content: 'Fixture only', source };
    const { candidate } = getLessonCandidateQueue(dir).propose(input);
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', undefined);
    expect(new LessonCandidateQueue(dir).get(candidate.id)?.requiresConfirmation).toBe(expected ? true : undefined);
  } finally { removeTmpDir(dir); }
});

it('upgrades a repeated manual proposal from a filtered CLI and ignores stale cached consent', async () => {
  const dir = makeTmpDir('review-disk-');
  try {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(tty, 'isatty').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const key of ['CODEBUDDY_TOOL_SUBPROCESS', 'CODEBUDDY_HEADLESS_ONESHOT', 'NO_TTY',
      'CODEBUDDY_LEARNING_PAIRED_REVIEW', 'CODEBUDDY_LESSON_RETIREMENT_REVIEW']) vi.stubEnv(key, undefined);
    const propose = () => createLessonsCommand().exitOverride().parseAsync(['candidate', 'propose', 'Fixture only'], { from: 'user' });
    await propose();
    const cached = getLessonCandidateQueue(dir);
    const id = cached.list()[0]!.id;
    expect(cached.get(id)?.requiresConfirmation).toBeUndefined();
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', CONTROLLED_SUBPROCESS_ENV.CODEBUDDY_TOOL_SUBPROCESS);
    const other = new LessonCandidateQueue(dir);
    expect(other.propose({ category: 'INSIGHT', content: 'Fixture only', source: 'manual' }).deduped).toBe(true);
    vi.stubEnv('CODEBUDDY_TOOL_SUBPROCESS', undefined);
    expect(cached.get(id)?.requiresConfirmation).toBeUndefined();
    expect(LessonCandidateQueue.requiresConfirmation(dir, id)).toBe(true);
    const file = join(dir, '.codebuddy', 'lesson-candidates.json');
    const backup = readFileSync(file);
    writeFileSync(file + '.bak', backup);
    writeFileSync(file, '{');
    expect(LessonCandidateQueue.requiresConfirmation(dir, id)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('{');
    expect(readFileSync(file + '.bak')).toEqual(backup);
  } finally { vi.restoreAllMocks(); removeTmpDir(dir); }
});
