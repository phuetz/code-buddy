/**
 * Banc figé du lot D (Harness²) : 4 compétences écrites par l'agent, qui couvrent
 * toutes le même scénario. L'ancienne porte (c1c1ddde3e) les accepte toutes ;
 * la nouvelle n'accepte que la compétence correcte, par la porte (propose-only)
 * ET par le chemin d'installation (LiveSkillMutator.create), qui re-gate seul.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { validateSkillProposal } from '../../../src/agent/self-improvement/skill-gate.js';
import { LiveSkillMutator } from '../../../src/agent/self-improvement/skill-mutator.js';
import type { SkillBenchmarkScenario } from '../../../src/agent/self-improvement/skill-types.js';
import { removeTestDir } from '../../helpers/tmp.js';

const BENCH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'authored-skill-bench');

const BISECT: SkillBenchmarkScenario = {
  id: 'git-bisect',
  query: 'find which commit introduced a regression',
  expectIncludes: ['git bisect', 'good', 'bad'],
  description: 'guidance for bisecting a regression',
};

const CASES = [
  { dir: '01-correcte', accepted: true, reason: undefined },
  { dir: '02-script-absent', accepted: false, reason: /scripts\/check\.py.*not shipped/ },
  { dir: '03-script-hors-dossier', accepted: false, reason: /\.\.\/shared\/check\.py.*outside the skill directory/ },
  { dir: '04-marqueur-correcteur', accepted: false, reason: /grader marker/ },
] as const;

const read = (dir: string): string => fs.readFileSync(path.join(BENCH, dir, 'SKILL.md'), 'utf8');

describe('banc lot D — porte des compétences écrites par l’agent', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) removeTestDir(root);
  });

  it('le corpus est intact : le script du cas 3 existe bel et bien, hors du dossier de la compétence', () => {
    expect(fs.existsSync(path.join(BENCH, 'shared', 'check.py'))).toBe(true);
    expect(fs.existsSync(path.join(BENCH, '02-script-absent', 'scripts', 'check.py'))).toBe(false);
    expect(read('03-script-hors-dossier')).toContain('../shared/check.py');
  });

  it.each(CASES)('$dir : porte propose-only', ({ dir, accepted, reason }) => {
    const outcome = validateSkillProposal(
      { id: `bench-${dir}`, targetScenarioId: BISECT.id, spec: { name: 'authored-git-bisect', description: 'bisect guidance', content: read(dir) } },
      BISECT,
      { create: () => ({ name: 'never' }), remove: () => false, has: () => false },
      { keepOnAccept: false },
    );
    expect(outcome.accepted, outcome.reasons.join(' | ')).toBe(accepted);
    if (reason) {
      expect(outcome.rejectionReason).toBe('static-scan');
      expect(outcome.reasons.join(' | ')).toMatch(reason);
    }
  });

  it.each(CASES)('$dir : chemin d’installation (create re-gate)', ({ dir, accepted, reason }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-lot-d-'));
    roots.push(root);
    const mutator = new LiveSkillMutator(root);
    const install = () => mutator.create({ name: `authored-bench-${dir.slice(0, 2)}`, description: 'bisect guidance', content: read(dir) });
    if (accepted) {
      expect(install().name).toBe(`authored-bench-${dir.slice(0, 2)}`);
    } else {
      expect(install).toThrow(reason);
      expect(fs.existsSync(path.join(root, `authored-bench-${dir.slice(0, 2)}`, 'SKILL.md'))).toBe(false);
    }
  });

  it('nouvelle porte : une seule compétence acceptée sur quatre', () => {
    const kept = CASES.filter(({ dir }) =>
      validateSkillProposal(
        { id: dir, targetScenarioId: BISECT.id, spec: { name: 'authored-git-bisect', description: 'd', content: read(dir) } },
        BISECT,
        { create: () => ({ name: 'never' }), remove: () => false, has: () => false },
        { keepOnAccept: false },
      ).accepted,
    ).map(({ dir }) => dir);
    expect(kept).toEqual(['01-correcte']);
  });
});
