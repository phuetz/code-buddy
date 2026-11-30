import { expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pilotProvenance } from '../../scripts/qa/computer-use-provenance.mjs';

it('does not assign the enclosing worktree revision to a source archive', () => {
  mkdirSync('_qa', { recursive: true });
  const root = mkdtempSync('_qa/provenance-test-');
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/index.ts'), 'before');
    const before = pilotProvenance(root);
    expect(before).toMatchObject({ revision: null, sourceFiles: 1, revisionSource: 'archive-without-git-metadata' });
    expect(pilotProvenance(root).sourceSha256).toBe(before.sourceSha256);
    writeFileSync(join(root, 'src/index.ts'), 'after');
    expect(pilotProvenance(root).sourceSha256).not.toBe(before.sourceSha256);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
