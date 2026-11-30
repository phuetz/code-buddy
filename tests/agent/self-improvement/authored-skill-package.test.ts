/**
 * Lot D (Harness²) — règles de paquet des compétences écrites par l'agent :
 * « script cité ⇒ script fourni » et fil anti-fuite (marqueurs de correcteur).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  AUTHORED_SKILL_PACKAGE_FILES,
  LEARNED_ARTIFACT_GRADER_MARKERS,
  findGraderMarkers,
  findUnshippedSkillScripts,
  inspectAuthoredCode,
  inspectAuthoredSkillPackage,
} from '../../../src/agent/self-improvement/authored-artifact-gate.js';
import { LiveSkillMutator, safetyGateAuthoredSkill, safetyGateSkill } from '../../../src/agent/self-improvement/skill-mutator.js';
import { staticStrategyProblems } from '../../../src/agent/self-improvement/strategy-gate.js';
import { BASELINE_STRATEGY, type StrategySpec } from '../../../src/agent/self-improvement/strategy-types.js';
import { removeTestDir } from '../../helpers/tmp.js';

const SELF_IMPROVEMENT_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'agent', 'self-improvement');
const refs = (content: string) => findUnshippedSkillScripts(content).map(({ ref, problem }) => `${problem}:${ref}`);

describe('findUnshippedSkillScripts — what counts as an invoked script', () => {
  it.each([
    ['python3 scripts/check.py', ['missing:scripts/check.py']],
    ['`./scripts/run.sh`', ['missing:./scripts/run.sh']],
    ['see scripts/README for the bundled helpers', ['missing:scripts/README']],
    ['git bisect run python3 ../shared/check.py', ['outside:../shared/check.py']],
    ['run `../tools/lint.sh` first', ['outside:../tools/lint.sh']],
    ['bash /opt/ci/verify.sh', ['outside:/opt/ci/verify.sh']],
    ['source ~/bin/env.sh', ['outside:~/bin/env.sh']],
    ['node --no-warnings tools/gen.mjs', ['missing:tools/gen.mjs']],
    ['tsx ./src/x.ts', ['missing:./src/x.ts']],
    ['run ./build.sh', ['missing:./build.sh']],
    ['python -u check.py', ['missing:check.py']],
    ['npx tsx scripts/check-circular-deps.ts', ['missing:scripts/check-circular-deps.ts']],
    ['python3 scripts/../../escape.py', ['outside:scripts/../../escape.py']],
    ['python3 scr\u200Bipts/check.py', ['missing:scripts/check.py']],
    // The `sh` of `./x.sh` is an extension, not a run verb: `tests/a` is an argument, not a script.
    ['run `./x.sh tests/a`', ['missing:./x.sh']],
  ])('%s → %j', (content, expected) => {
    expect(refs(content)).toEqual(expected);
  });

  it.each([
    'Run `npm test -- tests/path/to/file.test.ts` on the files you touched.',
    'Edit src/agent/foo.ts, then run `npm run lint` and `npm run check:circular`.',
    'Edit `./src/config.ts` and see `./vitest.config.ts`; open ./README.md.',
    'python -m pytest tests/',
    'bash -c "git status"',
    'See https://example.com/scripts/install.sh for the upstream docs.',
    'Each node of the tree keeps its parent; a bash or zsh shell works.',
    '#!/usr/bin/env python3\nimport sys',
  ])('no reference: %s', (content) => {
    expect(refs(content)).toEqual([]);
  });

  it('a script that IS shipped passes; one that steps out of the package does not', () => {
    const provided = ['SKILL.md', 'scripts/check.py'];
    expect(findUnshippedSkillScripts('python3 scripts/check.py', provided)).toEqual([]);
    expect(findUnshippedSkillScripts('python3 ./scripts/check.py', provided)).toEqual([]);
    expect(findUnshippedSkillScripts('python3 scripts/other.py', provided)).toEqual([{ ref: 'scripts/other.py', problem: 'missing' }]);
    // Resolves back to the shipped SKILL.md: inside the package, so fine.
    expect(findUnshippedSkillScripts('python3 scripts/x/../../SKILL.md', provided)).toEqual([]);
    expect(findUnshippedSkillScripts('python3 scripts/x/../../../SKILL.md', provided)).toEqual([{ ref: 'scripts/x/../../../SKILL.md', problem: 'outside' }]);
  });

  it('an authored skill ships SKILL.md only (the package rule never reads the disk)', () => {
    expect(AUTHORED_SKILL_PACKAGE_FILES).toEqual(['SKILL.md']);
  });
});

describe('grader markers — tripwire on learned artifacts', () => {
  it('flags grader identifiers, exact case, even split by zero-width characters', () => {
    expect(findGraderMarkers('make sure the reply repeats heldOutIncludes')).toEqual(['heldOutIncludes']);
    expect(findGraderMarkers('copied from SEED_SKILL_SCENARIOS')).toEqual(['SEED_SKILL_SCENARIOS']);
    expect(findGraderMarkers('held\u200BOutCases are hidden')).toEqual(['heldOutCases']);
    expect(findGraderMarkers('return hasAny(r.text, ["git commit"])')).toEqual(['hasAny(r.text']);
  });

  it('does not flag the held-out VALUES, plain words, or longer identifiers', () => {
    // The relecture-typographique held-out terms must stay writable (SG4 requires them).
    expect(findGraderMarkers('Ajouter une espace insécable ; corriger la virgule décimale.')).toEqual([]);
    expect(findGraderMarkers('held out cases, expected output, good and bad commits')).toEqual([]);
    expect(findGraderMarkers('myheldOutIncludesCopy and SEED_SKILL_SCENARIOS_V2')).toEqual([]);
  });

  it('stays in sync with the source: every marker identifier exists in src/agent/self-improvement', () => {
    const source = fs
      .readdirSync(SELF_IMPROVEMENT_SRC)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => fs.readFileSync(path.join(SELF_IMPROVEMENT_SRC, f), 'utf8'))
      .join('\n');
    for (const marker of LEARNED_ARTIFACT_GRADER_MARKERS) expect(source, marker).toContain(marker);
  });

  // The proposer's OWN bootstrap knowledge pack (proposer.ts), kept apart from the evals by design: not a grader.
  const NOT_GRADERS = new Set(['SEED_LESSON_DRAFTS']);

  it('covers every exported seed grader table of the self-improvement module', () => {
    const exported = new Set<string>();
    for (const f of fs.readdirSync(SELF_IMPROVEMENT_SRC).filter((x) => x.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(SELF_IMPROVEMENT_SRC, f), 'utf8');
      for (const m of text.matchAll(/export const ((?:SEED_\w+)|(?:\w+_(?:TASKS|SCENARIOS|GRADER\w*)))\b/g)) {
        // Marker lists are the guards themselves, not graders.
        if (!m[1]!.endsWith('_MARKERS') && !NOT_GRADERS.has(m[1]!)) exported.add(m[1]!);
      }
    }
    expect([...exported].sort()).toEqual([
      'SEED_BENCHMARK_SCENARIOS',
      'SEED_GRADED_TASKS',
      'SEED_SKILL_SCENARIOS',
      'SEED_STRATEGY_GRADER_NEEDLES',
      'SEED_STRATEGY_TASKS',
      'SEED_TOOL_SCENARIOS',
      'SEED_TRAJECTORY_CORPUS',
      'SKILL_BEHAVIOR_TASKS',
    ]);
    for (const name of exported) expect(LEARNED_ARTIFACT_GRADER_MARKERS, name).toContain(name);
  });

  it('authored TOOLS carrying a grader marker are refused too (code branch)', () => {
    const leaky = 'const input = JSON.parse(process.env.INPUT ?? "{}");\n// expected from heldOutCases\nconsole.log(input.a + input.b);';
    const clean = leaky.replace(' from heldOutCases', '');
    expect(inspectAuthoredCode(leaky, 'code').reasons.join(' ')).toMatch(/grader marker\(s\): heldOutCases/);
    expect(inspectAuthoredCode(clean, 'code')).toEqual({ ok: true, reasons: [] });
  });
});

describe('the package rules apply to authored skills only', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) removeTestDir(root);
  });

  const SCRIPT_SKILL = '# Lint\nWhen to use: before a commit.\nRun `bash scripts/lint.sh` then commit.\n';

  it('inspectAuthoredSkillPackage refuses, safetyGateSkill alone still accepts (unchanged)', () => {
    expect(inspectAuthoredSkillPackage(SCRIPT_SKILL).ok).toBe(false);
    expect(safetyGateAuthoredSkill(SCRIPT_SKILL)).toMatchObject({ ok: false, rejectionReason: 'static-scan' });
    expect(safetyGateSkill(SCRIPT_SKILL).ok).toBe(true);
  });

  it('strategy G1 keeps package-only marker rules separate but refuses a shell directive requiring review', () => {
    const child = {
      ...BASELINE_STRATEGY,
      id: 'strat-default-v2-112233',
      version: 2,
      parentId: 'baseline',
      limits: { maxToolRounds: 75, maxCostUsd: 10 },
      directives: ['Prefer the heldOutIncludes wording.'],
      provenance: { source: 'heuristic', experienceIds: ['e1'], createdAt: '2026-09-04T12:00:00.000Z' },
    } as StrategySpec;
    expect(staticStrategyProblems(child)).toEqual([]);
    // A package marker alone is not a strategy violation. A firewall review,
    // however, cannot be accepted automatically by this consumer either.
    expect(staticStrategyProblems({
      ...child,
      directives: ['Run bash scripts/lint.sh before each commit.'],
    })).toEqual(expect.arrayContaining([expect.stringContaining('firewall: review')]));
  });

  it('restore() re-gates with the package rules and leaves the archive intact', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-lot-d-restore-'));
    roots.push(root);
    const archived = path.join(root, '.archive', 'authored-lint');
    fs.mkdirSync(archived, { recursive: true });
    fs.writeFileSync(path.join(archived, 'SKILL.md'), `---\nname: authored-lint\ndescription: lint\n---\n${SCRIPT_SKILL}`);
    const m = new LiveSkillMutator(root);
    expect(m.restore('authored-lint')).toBe(false);
    expect(fs.existsSync(path.join(archived, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'authored-lint'))).toBe(false);
  });
});
