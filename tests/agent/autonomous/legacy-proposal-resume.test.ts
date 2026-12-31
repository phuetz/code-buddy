/**
 * Resume of `proposal_generated` checkpoints written before fingerprints existed.
 * Rule under test: without proof that an edit is done or still to do, nothing is
 * written and success is never announced.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgenticCodingTaskContract } from '../../../src/agent/autonomous/agentic-coding-contract.js';
import { removeTestDirAsync } from '../../helpers/tmp.js';

vi.mock('../../../src/agent/autonomous/checkpoint-manager.js', async importOriginal => ({
  ...await importOriginal<object>(),
  saveCheckpoint: vi.fn(async () => undefined),
}));
import { saveCheckpoint } from '../../../src/agent/autonomous/checkpoint-manager.js';
import { resumeProposal } from '../../../src/agent/autonomous/verification-loop.js';

type Edit = AgenticCodingTaskContract['edits'][number];

const FILE = 'docs/a.md';
const edit = (find: string, replace: string, expectedOccurrences = 1): Edit =>
  ({ type: 'replace_text', path: FILE, find, replace, expectedOccurrences });
const count = (text: string, find: string) => text.split(find).length - 1;
const apply = (text: string, { find, replace }: Edit) => text.split(find).join(replace);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let root: string;
let serial = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-legacy-resume-'));
});
afterAll(async () => removeTestDirAsync(root));

async function createRepo(content: string): Promise<string> {
  const repo = path.join(root, String(serial++));
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.writeFile(path.join(repo, FILE), content);
  return repo;
}

/** No timestamp means that nothing dates the file against the checkpoint. */
async function resume(repo: string, edits: Edit[], timestamp = '', proposalHashes?: Record<string, string[]>) {
  const contract: AgenticCodingTaskContract = {
    repo, task: 'legacy', allowedPaths: ['docs/...'], verification: [], riskLevel: 'low', edits,
    maxFilesChanged: 2, maxToolRounds: 5, memoryPolicy: 'none', fleetPolicy: 'none', output: 'text',
  };
  vi.mocked(saveCheckpoint).mockClear();
  let reason: string | undefined;
  try {
    await resumeProposal({ runId: 'legacy', contract, options: {}, step: 'proposal_generated', timestamp, proposalHashes }, {});
  } catch (error) {
    reason = (error as Error).message;
  }
  return {
    reason,
    announced: vi.mocked(saveCheckpoint).mock.calls.some(([saved]) => saved.step === 'applied'),
    text: await fs.readFile(path.join(repo, FILE), 'utf8'),
  };
}

const LONG = 'x = 1; // provisoire';
const SHORT = 'x = 1;';
const IMPORT = [edit('import a;\n', 'import a;\nimport b;\n')];

describe('legacy proposal, file changed since the checkpoint or undated', () => {
  it.each([
    ['shortening, find still there', [edit(LONG, SHORT)], LONG],
    ['doubled comment, one already removed', [edit(LONG, SHORT)], LONG + '\n'],
    ['replacement present elsewhere', [edit('return false;', 'return true;')], 'a(){return false;}\nb(){return true;}\n'],
    ['done, then the user added the old text again', [edit('return false;', 'return true;')], 'a(){return true;}\nuser(){return false;}\n'],
    ['rename to an existing name', [edit('foo()', 'bar()')], 'foo();\nbar();\n'],
    ['both lines of an insertion', IMPORT, 'import a;\nimport b;\n'],
    ['insertion already present once more', [edit('}\n}\n', '}\n}\n}\n')], 'f{g{h{\n}\n}\n}\n'],
    ['chained edits', [edit('b', 'ba'), edit('ba', 'aba')], 'ba'],
    ['overlapping text', [edit('aab', 'aabaab')], 'aabaabaab'],
    ['deletion, which leaves no trace', [edit('old;', '')], 'old;\nkeep;\n'],
    ['deletion possibly done', [edit('old;', '')], 'keep;\n'],
    ['emptied file', [edit('old', 'new')], ''],
    ['only one of two occurrences replaced', [edit(LONG, SHORT, 2)], LONG + '\n' + SHORT],
    ['old text still visible inside the new one', [edit('old', 'old old')], 'old old'],
    ['target changed by the user', [edit(LONG, SHORT)], 'x = 2; // provisoire'],
  ] as const)('stops without writing: %s', async (_, edits, content) => {
    const result = await resume(await createRepo(content), [...edits]);
    expect(result).toEqual({ reason: expect.stringContaining(FILE), announced: false, text: content });
  });

  it('says what to do when the state is ambiguous', async () => {
    const { reason } = await resume(await createRepo(LONG), [edit(LONG, SHORT)]);
    expect(reason).toMatch(/cannot tell .* already written.*nothing was written.*start a new run/i);
  });

  it.each([
    ['intact', [edit('old', 'new')], 'old\n'],
    ['done', [edit('old', 'new')], 'new\n'],
    ['shortening done', [edit(LONG, SHORT)], SHORT],
    ['insertion intact', IMPORT, 'import a;\n'],
    ['first of two edits done', [edit('one', '1'), edit('two', '2')], '1 two'],
    ['user line around an intact edit', [edit('old', 'new')], 'old\nuser\n'],
    ['user line around a done edit', [edit('old', 'new')], 'new\nuser\n'],
  ] as const)('rejects apparently unambiguous text without fingerprints: %s', async (_, edits, content) => {
    expect(await resume(await createRepo(content), [...edits]))
      .toEqual({ reason: expect.stringContaining(FILE), announced: false, text: content });
  });
});

/** Every state a run of `edits` over `original` can leave behind. */
function history(original: string, edits: Edit[]): string[] {
  const states = [original];
  for (const e of edits) states.push(apply(states.at(-1)!, e));
  return states;
}

function* words(alphabet: string, min: number, max: number): Generator<string> {
  if (min === 0) yield '';
  if (max === 0) return;
  for (const letter of alphabet) for (const rest of words(alphabet, Math.max(0, min - 1), max - 1)) yield letter + rest;
}

function randomHistories(total: number, seed: number) {
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const word = (min: number, max: number) =>
    Array.from({ length: min + random(max - min + 1) }, () => 'ab;'[random(3)]).join('');
  const histories: { edits: Edit[]; states: string[] }[] = [];
  while (histories.length < total) {
    const original = word(2, 10);
    const wanted = 1 + random(3);
    const edits: Edit[] = [];
    let text = original;
    for (let i = 0; i < 40 && edits.length < wanted; i++) {
      const find = word(1, 4);
      const replace = word(0, 4);
      const n = count(text, find);
      if (!n || find === replace) continue;
      edits.push(edit(find, replace, n));
      text = apply(text, edits.at(-1)!);
    }
    if (edits.length) histories.push({ edits, states: history(original, edits) });
  }
  return histories;
}

describe('systematic search for false successes', () => {
  async function search(histories: Iterable<{ edits: Edit[]; states: string[] }>) {
    const repo = await createRepo('');
    const wrong: unknown[] = [];
    const tally = { success: 0, blocked: 0 };
    for (const { edits, states } of histories) {
      for (const content of new Set(states)) {
        await fs.writeFile(path.join(repo, FILE), content);
        const legacy = await resume(repo, edits);
        if (legacy.announced || !legacy.reason || legacy.text !== content) {
          throw new Error('Legacy resume must refuse without writing');
        }
        const hashes = states.map(state => createHash('sha256').update(state).digest('hex'));
        const { reason, announced, text } = await resume(repo, edits, '', { [FILE]: hashes });
        const success = reason === undefined;
        tally[success ? 'success' : 'blocked']++;
        if (success !== (states.indexOf(content) === states.lastIndexOf(content)) || announced !== success || text !== (success ? states.at(-1) : content)) {
          wrong.push({ content, edits: edits.map(e => [e.find, e.replace, e.expectedOccurrences]), text, expected: states.at(-1) });
        }
      }
    }
    return { wrong: wrong.slice(0, 5), wrongCount: wrong.length, tally };
  }

  it('finds none over every short find/replace pair', async () => {
    function* pairs() {
      for (const find of words('ab', 1, 2)) for (const replace of words('ab', 0, 3)) {
        if (find === replace) continue;
        for (const original of words('ab', 1, 5)) {
          const n = count(original, find);
          if (!n) continue;
          const edits = [edit(find, replace, n)];
          yield { edits, states: history(original, edits) };
        }
      }
    }
    const result = await search(pairs());
    expect(result).toMatchObject({ wrong: [], wrongCount: 0 });
    expect(result.tally.success).toBeGreaterThan(100);
    expect(result.tally.blocked).toBe(0);
  }, 120_000);

  it('finds none over random chains of one to three edits', async () => {
    const result = await search(randomHistories(3000, 1));
    expect(result).toMatchObject({ wrong: [], wrongCount: 0 });
    expect(result.tally.success).toBeGreaterThan(100);
  }, 120_000);
});

describe('legacy proposal, file unchanged since before the checkpoint', () => {
  it('refuses even intact files regardless of clock precision', async () => {
    const histories = [
      { edits: [edit(LONG, SHORT)], states: [LONG, SHORT] },
      ...randomHistories(200, 7),
    ];
    const intact = await Promise.all(histories.map(async h => ({ ...h, repo: await createRepo(h.states[0]!) })));
    const future = await createRepo(LONG);
    const stale = await createRepo(SHORT);
    const touched = await createRepo(LONG);
    await wait(2_200);
    const timestamp = new Date().toISOString();
    for (const { repo, edits, states } of intact) {
      expect(await resume(repo, edits, timestamp))
        .toEqual({ reason: expect.stringContaining(FILE), announced: false, text: states[0] });
    }
    // A checkpoint from the future means the clock moved: its date proves nothing.
    expect(await resume(future, [edit(LONG, SHORT)], new Date(Date.now() + 3_600_000).toISOString()))
      .toMatchObject({ announced: false, text: LONG });
    // Never written, yet the target is missing: the proposal does not fit this file.
    expect(await resume(stale, [edit(LONG, SHORT)], timestamp)).toMatchObject({ announced: false, text: SHORT });
    // Restoring an old modification time does not hide a later write.
    await fs.writeFile(path.join(touched, FILE), LONG);
    await fs.utimes(path.join(touched, FILE), new Date(0), new Date(0));
    expect(await resume(touched, [edit(LONG, SHORT)], timestamp)).toMatchObject({ announced: false, text: LONG });
  }, 60_000);
});

describe.each([true, false])('proposal over two files (fingerprints=%s)', fingerprints => {
  const edits = ['a', 'b'].map(name => ({ ...edit(`before ${name}`, `after ${name}`), path: `docs/${name}.md` }));
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const proposalHashes = Object.fromEntries(['a', 'b'].map(name =>
    [`docs/${name}.md`, [sha(`before ${name}\n`), sha(`after ${name}\n`)]]));

  async function run(a: string, b: string, refuseB = false) {
    const repo = await createRepo(a);
    const [fileA, fileB] = [path.join(repo, 'docs/a.md'), path.join(repo, 'docs/b.md')];
    await fs.writeFile(fileB, b);
    await fs.writeFile(path.join(repo, 'docs/user.md'), 'before a, user');
    const realFileB = await fs.realpath(fileB);
    const write = fs.writeFile;
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
      if (refuseB && file === realFileB) throw new Error('EACCES');
      return write(file, ...rest);
    });
    try {
      const { announced } = await resume(repo, edits, '', fingerprints ? proposalHashes : undefined);
      return [announced, await fs.readFile(fileA, 'utf8'), await fs.readFile(fileB, 'utf8')];
    } finally {
      spy.mockRestore();
      expect(await fs.readFile(path.join(repo, 'docs/user.md'), 'utf8')).toBe('before a, user');
    }
  }

  it.each([
    ['none written, or both undone by the user', 'before a\n', 'before b\n'],
    ['one written', 'after a\n', 'before b\n'],
    ['both written', 'after a\n', 'after b\n'],
  ])('requires fingerprints: %s', async (_, a, b) => {
    expect(await run(a, b)).toEqual(fingerprints ? [true, 'after a\n', 'after b\n'] : [false, a, b]);
  });

  it('stops on a truncated file and leaves the other one alone', async () => {
    expect(await run('afte', 'before b\n')).toEqual([false, 'afte', 'before b\n']);
  });

  it('puts the first file back when the second one cannot be written', async () => {
    expect(await run('before a\n', 'before b\n', true)).toEqual([false, 'before a\n', 'before b\n']);
  });

  it.each([
    ['written file', 'after a\nuser\n', 'before b\n'],
    ['unwritten file', 'after a\n', 'before b\nuser\n'],
    ['before any write', 'before a\nuser\n', 'before b\n'],
  ])('keeps the line a user added: %s', async (_, a, b) => {
    expect(await run(a, b)).toEqual([false, a, b]);
  });
});
