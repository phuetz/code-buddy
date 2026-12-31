/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : `agenticCodingEditSchema` déclare `find: trimmedString`
 * (`z.string().trim().min(1)`, src/agent/autonomous/agentic-coding-contract.ts:4
 * et :42) alors que `replace: z.string()` (:43) n'est pas trimé. Le `.trim()`
 * de zod transforme la valeur : la proposition validée perd l'indentation de
 * tête et le saut de ligne final du `find`, puis `applyDeclaredEdits`
 * (agentic-coding-edits.ts:115) fait `split(find).join(replace)` et double
 * l'indentation de la première ligne.
 *
 * Ce test affirme le comportement CORRECT : `find` reste tel que le LLM l'a
 * écrit (le prompt lui demande « exact existing text to replace »), et le
 * fichier Python édité garde son indentation.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import {
  validateAgenticCodingEditProposal,
  validateAgenticCodingTaskContract,
} from '../../src/agent/autonomous/agentic-coding-contract.js';
import { applyDeclaredEdits } from '../../src/agent/autonomous/agentic-coding-edits.js';

const FIND = '    a = 1\n    b = 2\n';
const REPLACE = '    a = 1\n    b = 3\n';
const ORIGINAL = 'def f():\n    a = 1\n    b = 2\n';
const EXPECTED = 'def f():\n    a = 1\n    b = 3\n';

describe('schéma des éditions agentic-coding : find non trimé', () => {
  let repo: string;

  beforeEach(() => {
    repo = makeTmpDir('cb-chasse-find-trim-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.py'), ORIGINAL, 'utf8');
  });

  afterEach(async () => {
    await removeTestDir(repo);
  });

  it('garde le find exact dans une proposition validée', () => {
    const validation = validateAgenticCodingEditProposal({
      summary: 's',
      edits: [{ type: 'replace_text', path: 'src/a.py', find: FIND, replace: REPLACE }],
    });

    expect(validation.success).toBe(true);
    if (!validation.success) throw new Error(validation.errors.join('\n'));

    expect(validation.proposal.edits[0]?.find).toBe(FIND);
    expect(validation.proposal.edits[0]?.replace).toBe(REPLACE);
  });

  it('applique la proposition validée sans corrompre l indentation', async () => {
    const proposal = validateAgenticCodingEditProposal({
      summary: 's',
      edits: [{ type: 'replace_text', path: 'src/a.py', find: FIND, replace: REPLACE }],
    });
    if (!proposal.success) throw new Error(proposal.errors.join('\n'));

    const contract = validateAgenticCodingTaskContract({
      repo,
      task: 'Changer b.',
      allowedPaths: ['src/a.py'],
      verification: ['true'],
      riskLevel: 'low',
      edits: proposal.proposal.edits,
    });
    if (!contract.success) throw new Error(contract.errors.join('\n'));

    const results = await applyDeclaredEdits(contract.contract);

    expect(results).toEqual([{ occurrences: 1, path: 'src/a.py', status: 'applied' }]);
    expect(fs.readFileSync(path.join(repo, 'src', 'a.py'), 'utf8')).toBe(EXPECTED);
  });
});
