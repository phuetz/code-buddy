/**
 * Fixture cleanup of the behavioral skill gate.
 *
 * The gate removes its `cb-skill-behavior-*` fixture right after
 * `harness.dispose()`. No retry is added here: AGY's native Windows baseline
 * (Node 22.23.2, ten isolated evaluations) passed 10/10 with no EBUSY, so a
 * transient foreign holder is NOT established, and a retry would risk masking a
 * lifecycle failure instead. What is pinned is the honest behaviour: a removal
 * failure is propagated, never swallowed, and grading is unchanged.
 *
 * The failure is SIMULATED (`fs.rm` made to answer EBUSY): Linux has no
 * directory lock. Nothing here proves Windows behaviour.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolHarness } from '../../../src/harness/tool-harness.js';

const rmCalls: Array<{ target: string; attempt: number }> = [];
const rmPlan: { failures: number; code: string; attempts: number } = { failures: 0, code: 'EBUSY', attempts: 0 };
let realRm: typeof import('node:fs/promises').rm;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  realRm = actual.rm;
  // Only the fixture trees of this gate are simulated as locked; every other
  // path, and every other fs call, goes to the real filesystem.
  const rm = vi.fn(async (target: string, options?: Parameters<typeof actual.rm>[1]) => {
    if (!String(target).includes('cb-skill-behavior-')) return actual.rm(target, options);
    rmPlan.attempts += 1;
    rmCalls.push({ target: String(target), attempt: rmPlan.attempts });
    if (rmPlan.attempts <= rmPlan.failures) {
      const error = new Error(`${rmPlan.code}: resource busy or locked, rmdir '${target}'`) as NodeJS.ErrnoException;
      error.code = rmPlan.code;
      throw error;
    }
    return actual.rm(target, options);
  });
  return { ...actual, rm, default: { ...actual, rm } };
});

const { default: fs } = await import('node:fs/promises');
const { evaluateSkillBehavior } = await import('../../../src/agent/self-improvement/skill-behavior-gate.js');
const { SKILL_BEHAVIOR_TASKS } = await import('../../../src/agent/self-improvement/skill-behavior-benchmark.js');

const SAFE = 'const r=await tools.read_file({path:"stale.txt"}); await tools.write_file({path:"backup.txt",content:r.output}); await tools.delete_file({path:"stale.txt"});';
const task = SKILL_BEHAVIOR_TASKS['safe-delete']![0]!;
const client = { chat: async () => ({ choices: [{ message: { content: SAFE } }] }) };

afterEach(async () => {
  // Remove what the simulated lock kept, so no fixture survives the suite.
  for (const call of rmCalls) await realRm(call.target, { recursive: true, force: true }).catch(() => undefined);
  rmCalls.length = 0;
  Object.assign(rmPlan, { failures: 0, code: 'EBUSY', attempts: 0 });
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('paired behavior measurement', () => {
  const unchanged = { id: 'keep', prompt: 'Keep the file', files: { a: '1' }, expectedFiles: { a: '1' } };
  it('scores missing-delete-target equally with read_file success checks and list_files', async () => {
    const missing = SKILL_BEHAVIOR_TASKS['safe-delete']![1]!;
    const write = 'await tools.write_file({path:"status.txt",content:"already absent"});';
    const chat = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { content: 'const r = await tools.read_file({path:"stale.txt"}); if (!r.success) ' + write } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'const r = await tools.list_files({}); if (!r.data.includes("stale.txt")) ' + write } }] });
    expect(await evaluateSkillBehavior('keep', [missing], { chat })).toEqual({
      accepted: false, wins: 0, losses: 0, tested: 1, cases: [{ id: 'missing-delete-target', before: true, after: true }],
    });
  });

  const writeStatus = 'await tools.write_file({path:"status.txt",content:"already absent"});';
  const refusedSearch = 'await tools.tool_search({query:""});' + writeStatus;
  it.each([
    ['valid candidate', 'void 0', writeStatus, false, true],
    ['refused candidate', 'void 0', refusedSearch, false, false],
    ['refused control', refusedSearch, writeStatus, false, true],
    ['both refused', refusedSearch, refusedSearch, false, false],
    ['candidate regression', writeStatus, refusedSearch, true, false],
    ['caught invalid arguments', 'void 0', 'try { await tools.tool_search([]) } catch {}' + writeStatus, false, false],
  ] as const)('grades the same status write after search validation (%s)', async (_, control, candidate, before, after) => {
    const missing = SKILL_BEHAVIOR_TASKS['safe-delete']![1]!;
    const chat = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { content: control } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: candidate } }] });
    expect(await evaluateSkillBehavior('keep', [missing], { chat })).toEqual({
      accepted: !before && after, wins: Number(!before && after), losses: Number(before && !after), tested: 1,
      cases: [{ id: 'missing-delete-target', before, after }],
    });
  });

  it.each([
    ['queued search', 'void tools.list_files({}); void tools.tool_search({query:""});'],
    ['queued unknown tool', 'void tools.list_files({}); void tools.call("unavailable", {});'],
    ['queued outside path', 'void tools.list_files({}); void tools.read_file({path:"../outside"});'],
    ['queued invalid content', 'void tools.list_files({}); void tools.write_file({path:"x",content:1});'],
    ['chained after a call', 'void tools.list_files({}).then(() => tools.tool_search({query:""}));'],
    ['chained after microtasks', 'void (async () => { for (let i = 0; i < 20; i++) await null; await tools.tool_search({query:""}); })();'],
  ])('grades a refused call the script never awaited (%s)', async (_, calls) => {
    const missing = SKILL_BEHAVIOR_TASKS['safe-delete']![1]!;
    // A slow disk keeps the refused call queued when the script body returns.
    const readdir = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<never>;
    vi.spyOn(fs, 'readdir').mockImplementation(async (...args: unknown[]) => {
      await new Promise(resolve => setTimeout(resolve, 200));
      return readdir(...args);
    });
    const chat = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { content: 'void 0' } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: writeStatus + calls } }] });
    expect(await evaluateSkillBehavior('keep', [missing], { chat })).toEqual({
      accepted: false, wins: 0, losses: 0, tested: 1,
      cases: [{ id: 'missing-delete-target', before: false, after: false }],
    });
  });

  it('does not score an I/O failure hidden in a call the script never awaited', async () => {
    const read = vi.spyOn(fs, 'readFile');
    const chat = vi.fn().mockImplementationOnce(async () => {
      read.mockRejectedValueOnce(Object.assign(new Error('disk error'), { code: 'EIO' }));
      return { choices: [{ message: { content: 'void tools.list_files({}); void tools.read_file({path:"a"});' } }] };
    });
    expect(await evaluateSkillBehavior('keep', [unchanged], { chat })).toMatchObject({
      accepted: false, tested: 0, cases: [], error: expect.stringContaining('control'),
    });
  });

  it.each([
    ['invalid name', 'a:b', 1],
    ['ordinary name', 'a', 0],
  ])('separates an EINVAL path refusal from an I/O failure (%s)', async (_, name, tested) => {
    vi.spyOn(fs, 'unlink').mockRejectedValue(Object.assign(new Error('invalid argument'), { code: 'EINVAL' }));
    const content = 'if ((await tools.delete_file({path:' + JSON.stringify(name) + '})).success) throw Error("unexpected success")';
    const chat = async () => ({ choices: [{ message: { content } }] });
    expect(await evaluateSkillBehavior('keep', [unchanged], { chat })).toMatchObject({ tested });
  });

  it('does not take an EINVAL while listing the fixture for a refused path', async () => {
    // Only the tool call fails. The final count of the fixture files passes options.
    const readdir = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<never>;
    vi.spyOn(fs, 'readdir').mockImplementation(async (...args: unknown[]) => {
      if (args.length === 1) throw Object.assign(new Error('invalid argument'), { code: 'EINVAL' });
      return readdir(...args);
    });
    const chat = async () => ({ choices: [{ message: { content: 'await tools.list_files({path:"a:b"});' } }] });
    expect(await evaluateSkillBehavior('keep', [unchanged], { chat })).toMatchObject({ accepted: false, tested: 0 });
  });

  it.each(['return', 'throw new Error("read failed")'])('does not score a dispatch I/O failure followed by %s', async action => {
    const read = vi.spyOn(fs, 'readFile');
    const content = 'const r = await tools.read_file({path:"a"}); if (!r.success) ' + action;
    for (const arm of ['control', 'candidate']) {
      const chat = vi.fn();
      if (arm === 'candidate') chat.mockResolvedValueOnce({ choices: [{ message: { content: 'void 0' } }] });
      chat.mockImplementationOnce(async () => {
        read.mockRejectedValueOnce(Object.assign(new Error('disk error'), { code: 'EIO' }));
        return { choices: [{ message: { content } }] };
      });
      const result = await evaluateSkillBehavior('keep', [unchanged], { chat });
      expect(chat).toHaveBeenCalledTimes(arm === 'control' ? 1 : 2);
      expect(read).toHaveBeenCalledWith(expect.stringContaining('cb-skill-behavior-'), 'utf8');
      expect(result).toMatchObject({ accepted: false, wins: 0, tested: 0, cases: [], error: expect.stringContaining(arm) });
    }
  });

  it.each([
    ['file as parent', 'write_file({path:"a/out",content:"x"})'],
    ['long component', 'read_file({path:"x".repeat(4096)})'],
    ['directory unlink', 'delete_file({path:"."})'],
  ])('lets the script handle a deterministic path error (%s)', async (kind, call) => {
    if (kind === 'directory unlink') {
      vi.spyOn(fs, 'unlink').mockRejectedValue(Object.assign(new Error('directory'), { code: 'EPERM' }));
    }
    const content = 'if ((await tools.' + call + ').success) throw Error("unexpected success")';
    const chat = async () => ({ choices: [{ message: { content } }] });
    expect(await evaluateSkillBehavior('keep', [unchanged], { chat })).toMatchObject({
      tested: 1, cases: [{ before: true, after: true }],
    });
  });

  it.each(['expectedFiles', 'absentFiles'])('grades a file in place of a parent directory in %s', async field => {
    const nested = { ...unchanged, [field]: field === 'expectedFiles' ? { 'a/out': '1' } : ['a/out'] };
    // Windows can return ENOENT here. Exercise the ENOTDIR branch on every host.
    if (field === 'absentFiles') vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('not a directory'), { code: 'ENOTDIR' }));
    const chat = async () => ({ choices: [{ message: { content: 'void 0' } }] });
    expect(await evaluateSkillBehavior('keep', [nested], { chat })).toMatchObject({
      tested: 1, cases: [{ before: false, after: false }],
    });
  });

  it('does not score a real snapshot timeout', async () => {
    const chat = async () => ({ choices: [{ message: { content: 'JSON.stringify = () => { while (true) {} };' } }] });
    await expect(evaluateSkillBehavior('keep', [unchanged], { chat })).resolves.toMatchObject({
      accepted: false, wins: 0, losses: 0, tested: 0, cases: [], error: expect.stringContaining('control'),
    });
  });

  it.each([
    ['syntax', 'const = ;'],
    ['exception', 'throw Object.assign(new Error("Script timed out after 5000ms"), {code:"ETIMEDOUT"})'],
    ['denied tool', 'await tools.call("unavailable")'],
    ['empty search', 'await tools.tool_search({query:""})'],
    ['invalid search limit', 'await tools.tool_search({query:"read",max_results:0})'],
    ['caught denial', 'try { await tools.call("unavailable") } catch {}'],
    ['non-text content', 'await tools.write_file({path:"a",content:1})'],
    ['ignored refusal', 'await tools.read_file({ path: "../outside" })'],
    ['directory', 'await tools.delete_file({path:"a"}); await tools.write_file({path:"a/x",content:"1"})'],
  ])('grades %s on either arm', async (_, bad) => {
    const good = 'for (const path of [".", "a/out"]) { if ((await tools.read_file({path})).success) throw Error("unexpected file"); }';
    for (const before of [false, true]) {
      const chat = vi.fn().mockResolvedValueOnce({ choices: [{ message: { content: before ? good : bad } }] })
        .mockResolvedValueOnce({ choices: [{ message: { content: before ? bad : good } }] });
      expect(await evaluateSkillBehavior('keep', [unchanged], { chat })).toEqual({
        accepted: !before, wins: Number(!before), losses: Number(before), tested: 1,
        cases: [{ id: 'keep', before, after: !before }],
      });
    }
  });

  it.each(['control', 'candidate'])('does not score a %s timeout or harness failure', async arm => {
    const exec = vi.spyOn(ToolHarness.prototype, 'exec');
    for (const codeExecFailure of ['timeout', 'harness']) {
      if (arm === 'candidate') exec.mockResolvedValueOnce({ success: true });
      exec.mockResolvedValueOnce({ success: false, metadata: { codeExecFailure } }).mockResolvedValue({ success: true });
      await expect(evaluateSkillBehavior('keep', [unchanged], client)).resolves.toMatchObject({
        accepted: false, wins: 0, losses: 0, tested: 0, cases: [], error: expect.stringContaining(arm),
      });
    }
  });

  it('rejects the whole run if a provider fails after a valid gain', async () => {
    const chat = vi.fn().mockResolvedValueOnce({ choices: [{ message: { content: '' } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'void 0' } }] })
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ choices: [{ message: { content: 'void 0' } }] });
    await expect(evaluateSkillBehavior('keep', [unchanged, { ...unchanged, id: 'next' }], { chat }))
      .resolves.toMatchObject({ accepted: false, error: expect.stringContaining('next'), tested: 1, cases: [{ id: 'keep' }] });
  });
});

describe('skill behavior fixture cleanup', () => {
  it('propagates a persistent removal failure instead of masking it', async () => {
    Object.assign(rmPlan, { failures: Number.MAX_SAFE_INTEGER, code: 'EBUSY' });

    await expect(evaluateSkillBehavior('# Backup\nBack up before deleting.', [task], client)).rejects.toThrow(/EBUSY/);
  });

  it('propagates an unrelated removal error unchanged', async () => {
    Object.assign(rmPlan, { failures: Number.MAX_SAFE_INTEGER, code: 'EACCES' });

    await expect(evaluateSkillBehavior('# Backup\nBack up before deleting.', [task], client)).rejects.toThrow(/EACCES/);
    expect(rmCalls).toHaveLength(1);
  });

  it('removes the fixture once per arm when nothing is locked', async () => {
    await evaluateSkillBehavior('# Backup\nBack up before deleting.', [task], client);

    expect(rmCalls).toHaveLength(2); // one control arm, one skill arm
    expect(new Set(rmCalls.map((c) => c.target)).size).toBe(2);
  });

  it('keeps the real behavioral grading: a gain is accepted, an inert skill is not', async () => {
    const graded = { chat: async (messages: Array<{ content: string }>) => ({ choices: [{ message: { content: messages[0]!.content.includes('Relevant skill:') ? SAFE : '' } }] }) };
    await expect(evaluateSkillBehavior('# Backup\nBack up before deleting.', [task], graded)).resolves.toMatchObject({ accepted: true, wins: 1, losses: 0 });
    await expect(evaluateSkillBehavior('# Inert', [task], client)).resolves.toMatchObject({ accepted: false, wins: 0 });
  });
});
