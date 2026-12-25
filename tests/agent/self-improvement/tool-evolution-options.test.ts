import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveToolInspirationCount,
  resolveToolRepairAttempts,
  TOOL_INSPIRATIONS_ENV,
  TOOL_REPAIR_ENV,
} from '../../../src/agent/self-improvement/tool-evolution-options.js';
import {
  formatInspirationSection,
  INSPIRATION_CODE_MAX_CHARS,
  selectToolInspirations,
} from '../../../src/agent/self-improvement/tool-inspirations.js';
import { LlmToolProposer, buildToolRepairPrompt } from '../../../src/agent/self-improvement/llm-tool-proposer.js';
import { toProposerView } from '../../../src/agent/self-improvement/tool-proposer.js';
import { AuthoredToolStore } from '../../../src/agent/self-improvement/authored-tool-store.js';
import { EvolutionaryArchive } from '../../../src/agent/self-improvement/evolutionary-archive.js';
import { SEED_TOOL_SCENARIOS } from '../../../src/agent/self-improvement/tool-benchmark.js';
import type { AuthoredToolSpec } from '../../../src/agent/self-improvement/authored-tool-runtime.js';
import type { ArchiveEntry } from '../../../src/agent/self-improvement/types.js';
import { removeTestDir } from '../../helpers/tmp.js';
import { trustProjectFixtures } from '../../helpers/project-trust.js';

trustProjectFixtures();

describe('strict opt-in parsing', () => {
  it.each([
    [undefined, 0],
    ['', 0],
    ['0', 0],
    ['-1', 0],
    ['abc', 0],
    ['2.5', 0],
    ['1e1', 0],
    ['true', 0],
    ['1', 1],
    [' 2 ', 2],
    ['3', 3],
    ['4', 0],
  ])('repair %j ⇒ %d (max 3)', (raw, expected) => {
    expect(resolveToolRepairAttempts(raw === undefined ? {} : { [TOOL_REPAIR_ENV]: raw })).toBe(expected);
  });

  it.each([
    [undefined, 0],
    ['0', 0],
    ['4', 4],
    ['5', 0],
    ['yes', 0],
  ])('inspirations %j ⇒ %d (max 4)', (raw, expected) => {
    expect(resolveToolInspirationCount(raw === undefined ? {} : { [TOOL_INSPIRATIONS_ENV]: raw })).toBe(expected);
  });
});

const spec = (name: string, code: string): AuthoredToolSpec => ({
  name,
  description: `${name} d`,
  parameters: { type: 'object', properties: {} },
  language: 'javascript',
  code,
});
const entry = (appliedRef: string, targetScenarioId: string, createdAt: string, kind: ArchiveEntry['kind'] = 'tool'): ArchiveEntry => ({
  proposalId: `p:${appliedRef}`,
  kind,
  targetScenarioId,
  delta: 1,
  scoreAfter: 1,
  appliedRef,
  createdAt,
  reviewedBy: 'tool-gate',
});

describe('selectToolInspirations', () => {
  it('returns nothing when count is 0', () => {
    expect(selectToolInspirations({ tools: [spec('authored__a', 'x')], archive: [entry('authored__a', 's1', '1')] }, 's0', 0)).toEqual([]);
  });

  it('caps at count, newest first, excludes the drafted scenario even if the tool was also archived elsewhere', () => {
    const tools = [spec('authored__a', 'alpha()'), spec('authored__b', 'beta()'), spec('authored__c', 'gamma()')];
    const archive = [
      entry('authored__a', 's1', '2026-10-01'),
      entry('authored__b', 's2', '2026-10-03'),
      entry('authored__c', 's3', '2026-10-02'),
      entry('authored__c', 's0', '2026-09-01'),
    ];
    const picked = selectToolInspirations({ tools, archive }, 's0', 2);
    expect(picked.map((p) => p.name)).toEqual(['authored__b', 'authored__a']);
  });

  it('ignores non-tool archive entries and tools no longer in the store', () => {
    const tools = [spec('authored__a', 'alpha()')];
    const archive = [entry('authored__a', 's1', '2', 'skill'), entry('authored__gone', 's1', '3')];
    expect(selectToolInspirations({ tools, archive }, 's0', 4)).toEqual([]);
  });

  it('skips a near-duplicate of an already picked inspiration', () => {
    const code = 'const i=JSON.parse(process.env.CODEBUDDY_TOOL_INPUT||"{}"); console.log(i.text.length);';
    const tools = [spec('authored__a', code), spec('authored__a2', `${code} `), spec('authored__b', 'print(1+2)')];
    const archive = [entry('authored__a', 's1', '3'), entry('authored__a2', 's2', '2'), entry('authored__b', 's3', '1')];
    expect(selectToolInspirations({ tools, archive }, 's0', 3).map((p) => p.name)).toEqual(['authored__a', 'authored__b']);
  });

  it('truncates long code', () => {
    const long = 'x'.repeat(INSPIRATION_CODE_MAX_CHARS + 50);
    const [insp] = selectToolInspirations({ tools: [spec('authored__l', long)], archive: [entry('authored__l', 's1', '1')] }, 's0', 1);
    expect(insp!.code.length).toBeLessThan(long.length);
    expect(insp!.code.endsWith('… (truncated)')).toBe(true);
  });

  it('formats to no line at all when empty', () => {
    expect(formatInspirationSection([])).toEqual([]);
  });
});

describe('buildToolRepairPrompt', () => {
  it('bounds feedback lines and length', () => {
    const prompt = buildToolRepairPrompt({
      previousDraft: '{}',
      feedback: Array.from({ length: 20 }, (_, i) => `reason ${i} ${'y'.repeat(400)}`),
      attempt: 2,
    });
    expect(prompt).toContain('repair attempt 2');
    expect(prompt.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(8);
    expect(prompt).not.toContain('reason 8');
    expect(prompt).not.toContain('y'.repeat(301));
  });
});

describe('wiring: the default inspiration source reads the workspace store + archive', () => {
  let dir: string | undefined;
  const saved = process.env[TOOL_INSPIRATIONS_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[TOOL_INSPIRATIONS_ENV];
    else process.env[TOOL_INSPIRATIONS_ENV] = saved;
    if (dir) removeTestDir(dir);
    dir = undefined;
  });

  it('a tool kept for another scenario reaches the prompt; the store is not modified', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), `cb-insp-${randomUUID()}-`));
    new AuthoredToolStore({ workDir: dir }).add(spec('authored__word_count', 'console.log("WIRED-INSPIRATION");'));
    new EvolutionaryArchive({ workDir: dir }).append({
      proposalId: 'p1',
      kind: 'tool',
      targetScenarioId: 'word-count',
      delta: 1,
      scoreAfter: 5,
      appliedRef: 'authored__word_count',
    });
    const storeFile = new AuthoredToolStore({ workDir: dir }).path;
    const before = fs.readFileSync(storeFile, 'utf8');

    process.env[TOOL_INSPIRATIONS_ENV] = '1';
    const prompts: string[] = [];
    const proposer = new LlmToolProposer({
      workDir: dir,
      client: {
        chat: async (messages) => {
          prompts.push(messages[0]!.content);
          return { choices: [{ message: { content: 'no json' } }] };
        },
      },
    });
    const slugify = SEED_TOOL_SCENARIOS.find((s) => s.id === 'slugify')!;
    await proposer.propose(toProposerView(slugify));
    expect(prompts[0]).toContain('WIRED-INSPIRATION');
    expect(fs.readFileSync(storeFile, 'utf8')).toBe(before);
  });
});
