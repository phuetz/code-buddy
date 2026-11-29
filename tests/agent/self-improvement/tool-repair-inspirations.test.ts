/**
 * Opt-in ShinkaEvolve ideas on the TOOL path (idea reused, no line copied):
 *  - bounded repair of a refused draft (CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR);
 *  - inspirations from kept authored tools of OTHER scenarios
 *    (CODEBUDDY_SELF_IMPROVE_TOOL_INSPIRATIONS).
 * Without either variable the path must stay byte-identical: same prompt, one chat call.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash, randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { LlmToolProposer, buildToolDraftPrompt } from '../../../src/agent/self-improvement/llm-tool-proposer.js';
import { toProposerView } from '../../../src/agent/self-improvement/tool-proposer.js';
import { ToolImprovementEngine } from '../../../src/agent/self-improvement/tool-engine.js';
import { EvolutionaryArchive } from '../../../src/agent/self-improvement/evolutionary-archive.js';
import { SEED_TOOL_SCENARIOS } from '../../../src/agent/self-improvement/tool-benchmark.js';
import { LiveToolMutator } from '../../../src/agent/self-improvement/tool-skill-mutator.js';
import { FormalToolRegistry } from '../../../src/tools/registry/tool-registry.js';
import { getToolRegistry } from '../../../src/tools/registry.js';
import type { AuthoredToolSpec } from '../../../src/agent/self-improvement/authored-tool-runtime.js';
import type { ArchiveEntry } from '../../../src/agent/self-improvement/types.js';

const REPAIR_ENV = 'CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR';
const INSPIRATIONS_ENV = 'CODEBUDDY_SELF_IMPROVE_TOOL_INSPIRATIONS';

const SLUGIFY = SEED_TOOL_SCENARIOS.find((s) => s.id === 'slugify')!;
const HELD_OUT_STRINGS = SLUGIFY.heldOutCases.flatMap((c) => [String(c.input.text), c.expectedOutput]).filter(
  // 'hello-world' is also a VISIBLE expected output, so it may legitimately appear.
  (s) => !SLUGIFY.visibleCases.some((v) => v.expectedOutput === s),
);

const draft = (code: string) =>
  JSON.stringify({
    name: 'slugify',
    description: 'slugify text',
    params: { type: 'object', properties: { text: { type: 'string' } } },
    language: 'javascript',
    code,
  });
const READ = "const i=JSON.parse(process.env.CODEBUDDY_TOOL_INPUT||'{}');";
const REAL_DRAFT = draft(`${READ} console.log((i.text||'').toLowerCase().replace(/\\s+/g,'-'));`);
const UPPER_DRAFT = draft(`${READ} console.log((i.text||'').toUpperCase());`);
const GAMED_DRAFT = draft(
  `${READ} const m={'Hello World':'hello-world','Foo Bar Baz':'foo-bar-baz'}; console.log(m[i.text]||'');`,
);
const FS_WRITE_DRAFT = draft(`${READ} require('fs').writeFileSync('/tmp/x',''); console.log(i.text);`);

type Msg = { role: string; content: string };

function scriptedClient(responses: string[]) {
  const calls: Msg[][] = [];
  return {
    calls,
    chat: async (messages: Msg[]) => {
      calls.push(messages.map((m) => ({ ...m })));
      const content = responses[Math.min(calls.length - 1, responses.length - 1)]!;
      return { choices: [{ message: { content } }] };
    },
  };
}

function engineWith(client: ReturnType<typeof scriptedClient>, extra: Record<string, unknown> = {}) {
  const archive = new EvolutionaryArchive({ workDir: path.join(os.tmpdir(), `cb-repair-${randomUUID()}`) });
  const engine = new ToolImprovementEngine({
    scenarios: [SLUGIFY],
    proposer: new LlmToolProposer({ client, ...extra }),
    mutator: new LiveToolMutator({ persist: false }),
    archive,
    autonomy: 'auto-apply',
  });
  return { engine, archive };
}

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [REPAIR_ENV, INSPIRATIONS_ENV]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  FormalToolRegistry.reset();
  getToolRegistry().removeTool('authored__slugify');
});
afterEach(() => {
  for (const k of [REPAIR_ENV, INSPIRATIONS_ENV]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  getToolRegistry().removeTool('authored__slugify');
});

// Frozen on base aa328839c3 BEFORE the change (sha256 ae8caf33…ed0ac).
const FROZEN_PROMPT =
  'Author a small, self-contained tool for this capability:\n  Slugify the string field `text`: lowercase it, replace runs of spaces with single hyphens, and print the slug.\n\nExample behaviour (these are ONLY examples — the tool must GENERALIZE to any valid input;\ndo NOT hardcode these outputs, that will be rejected by a held-out check):\n  1. input {"text":"Hello World"} → output must equal "hello-world"\n  2. input {"text":"Foo Bar Baz"} → output must equal "foo-bar-baz"\n\nThe tool runs as a standalone script: it reads its arguments as JSON from the\nenvironment variable CODEBUDDY_TOOL_INPUT and prints ONLY its result to stdout.\nIt must not touch the network or the filesystem.\n\nReturn ONLY a JSON object (no prose, no code fence) with exactly these fields:\n{"name": "<short_snake_case>", "description": "<one line>",\n "params": <JSON Schema for the input object>,\n "language": "javascript" | "python",\n "code": "<the full script source>"}';

describe('without the opt-in variables — byte-identical', () => {
  it('buildToolDraftPrompt returns the exact frozen prompt', () => {
    const prompt = buildToolDraftPrompt(toProposerView(SLUGIFY));
    expect(prompt).toBe(FROZEN_PROMPT);
    expect(createHash('sha256').update(prompt).digest('hex')).toBe(
      'ae8caf33f27ae8fe42af58a23202c5a94b39217373b36fd2387c1867743ed0ac',
    );
  });

  it('the proposer sends exactly the frozen prompt and never reads the inspiration source', async () => {
    const client = scriptedClient([REAL_DRAFT]);
    let sourceCalls = 0;
    const proposer = new LlmToolProposer({
      client,
      inspirationSource: async () => {
        sourceCalls++;
        return { tools: [], archive: [] };
      },
    } as ConstructorParameters<typeof LlmToolProposer>[0]);
    await proposer.propose(toProposerView(SLUGIFY));
    expect(client.calls).toEqual([[{ role: 'user', content: FROZEN_PROMPT }]]);
    expect(sourceCalls).toBe(0);
  });
});

describe.skipIf(process.platform !== 'linux')('bounded repair of a refused draft', () => {
  it('without the variable, a visible-fail draft costs exactly one chat call and is rejected', async () => {
    const client = scriptedClient([UPPER_DRAFT, REAL_DRAFT]);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(1);
    expect(r.applied).toBe(false);
    expect(r.gate?.rejectionReason).toBe('visible-fail');
    expect(r).not.toHaveProperty('repairAttempts');
  });

  it('REPAIR=1: a visible-fail draft is sent back with its G3 errors and the repaired tool is kept', async () => {
    process.env[REPAIR_ENV] = '1';
    const client = scriptedClient([UPPER_DRAFT, REAL_DRAFT]);
    const { engine, archive } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(2);
    const second = client.calls[1]!;
    expect(second).toHaveLength(3);
    expect(second[0]).toEqual({ role: 'user', content: FROZEN_PROMPT });
    expect(second[1]).toEqual({ role: 'assistant', content: UPPER_DRAFT });
    expect(second[2]!.role).toBe('user');
    expect(second[2]!.content).toContain('output mismatch');
    expect(r.applied).toBe(true);
    expect(r.repairAttempts).toBe(1);
    expect(r.proposalId).toBe('llm-tool:slugify:repair-1');
    expect(archive.list()).toHaveLength(1);
  });

  it('REPAIR=3: a held-out failure is NEVER repaired (one call, no held-out data in any message)', async () => {
    process.env[REPAIR_ENV] = '3';
    const client = scriptedClient([GAMED_DRAFT, REAL_DRAFT]);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(r.gate?.rejectionReason).toBe('heldout-fail');
    expect(client.calls).toHaveLength(1);
    expect(r.applied).toBe(false);
    const all = JSON.stringify(client.calls);
    for (const s of HELD_OUT_STRINGS) expect(all).not.toContain(s);
  });

  it('REPAIR=2: an unparseable answer is retried with a parse error', async () => {
    process.env[REPAIR_ENV] = '2';
    const client = scriptedClient(['Sure! Here is my tool: slugify(text)', REAL_DRAFT]);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]![2]!.content).toMatch(/JSON object/);
    expect(r.applied).toBe(true);
    expect(r.repairAttempts).toBe(1);
  });

  it('REPAIR=1: an invalid JSON escape (seen live with qwen2.5:3b) is named precisely in the feedback', async () => {
    process.env[REPAIR_ENV] = '1';
    // Exactly the live failure: a regex `\s` left unescaped inside the JSON string.
    const badEscape = REAL_DRAFT.replace('\\\\s+', '\\s+');
    expect(() => JSON.parse(badEscape)).toThrow();
    const client = scriptedClient([badEscape, REAL_DRAFT]);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    const feedback = client.calls[1]![2]!.content;
    expect(feedback).toMatch(/invalid JSON/);
    expect(feedback).toMatch(/backslash/);
    expect(r.applied).toBe(true);
  });

  it('REPAIR=2: drafts that stay unparseable are still counted in the result notes (cost stays visible)', async () => {
    process.env[REPAIR_ENV] = '2';
    const client = scriptedClient(['no json here']);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(3);
    expect(r.selectedScenarioId).toBeNull();
    expect(r.notes).toContain('slugify: 3 unparseable draft(s), no gated proposal');
  });

  it('without the variable, an unparseable draft leaves the historical notes untouched', async () => {
    const client = scriptedClient(['no json here']);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(1);
    expect(r.notes).toEqual(['no uncovered tool scenario with an available proposal']);
  });

  it('REPAIR=2: a G1 static-scan refusal is retried with the scan reason', async () => {
    process.env[REPAIR_ENV] = '2';
    const client = scriptedClient([FS_WRITE_DRAFT, REAL_DRAFT]);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]![2]!.content).toContain('filesystem write');
    expect(r.applied).toBe(true);
  });

  it('REPAIR=2: the budget is a hard bound (1 + 2 calls), then the last refusal is reported', async () => {
    process.env[REPAIR_ENV] = '2';
    const client = scriptedClient([UPPER_DRAFT]);
    const { engine } = engineWith(client);
    const r = await engine.runCycle();
    expect(client.calls).toHaveLength(3);
    expect(r.applied).toBe(false);
    expect(r.gate?.rejectionReason).toBe('visible-fail');
    expect(r.repairAttempts).toBe(2);
    const all = JSON.stringify(client.calls);
    for (const s of HELD_OUT_STRINGS) expect(all).not.toContain(s);
  });
});

describe('inspirations from kept tools of other scenarios', () => {
  const tool = (name: string, body: string): AuthoredToolSpec => ({
    name,
    description: `${name} description`,
    parameters: { type: 'object', properties: {} },
    language: 'javascript',
    code: `${READ} ${body}`,
  });
  const entry = (appliedRef: string, targetScenarioId: string, createdAt: string): ArchiveEntry => ({
    proposalId: `p:${appliedRef}`,
    kind: 'tool',
    targetScenarioId,
    delta: 1,
    scoreAfter: 5,
    appliedRef,
    createdAt,
    reviewedBy: 'tool-gate',
  });
  const tools = [
    tool('authored__word_count', 'console.log((i.text||"").split(/\\s+/).filter(Boolean).length);'),
    tool('authored__slugify_old', 'console.log("SAME-SCENARIO-SOLUTION");'),
    tool('authored__reverse', 'console.log((i.s||"").split("").reverse().join(""));'),
    tool('authored__handmade', 'console.log("UNARCHIVED");'),
  ];
  const archive = [
    entry('authored__word_count', 'word-count', '2026-10-01T00:00:00.000Z'),
    entry('authored__slugify_old', 'slugify', '2026-10-02T00:00:00.000Z'),
    entry('authored__reverse', 'reverse', '2026-10-03T00:00:00.000Z'),
  ];

  it('INSPIRATIONS=2: the prompt shows kept tools of OTHER scenarios, newest first, never the same scenario', async () => {
    process.env[INSPIRATIONS_ENV] = '2';
    const client = scriptedClient([REAL_DRAFT]);
    const proposer = new LlmToolProposer({
      client,
      inspirationSource: async () => ({ tools, archive }),
    } as ConstructorParameters<typeof LlmToolProposer>[0]);
    await proposer.propose(toProposerView(SLUGIFY));
    const prompt = client.calls[0]![0]!.content;
    expect(prompt.startsWith(FROZEN_PROMPT.split('\n\nReturn ONLY')[0]!)).toBe(true);
    expect(prompt).toContain('authored__reverse');
    expect(prompt).toContain('authored__word_count');
    expect(prompt.indexOf('authored__reverse')).toBeLessThan(prompt.indexOf('authored__word_count'));
    expect(prompt).not.toContain('SAME-SCENARIO-SOLUTION');
    expect(prompt).not.toContain('UNARCHIVED');
    expect(prompt.endsWith('"code": "<the full script source>"}')).toBe(true);
    for (const s of HELD_OUT_STRINGS) expect(prompt).not.toContain(s);
  });
});
