#!/usr/bin/env node
/**
 * Copy the bundled SKILL.md files into dist/ after tsc (which only emits JS).
 * getBundledSkillsPath() resolves them relative to the compiled module
 * (dist/skills/index.js → dist/skills/bundled/), so a built or published
 * package ships the same bundled tier a source checkout loads from
 * src/skills/bundled/.
 */
import { mkdirSync, readdirSync, copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src', 'skills', 'bundled');
const outDir = join(root, 'dist', 'skills', 'bundled');

mkdirSync(outDir, { recursive: true });
let copied = 0;
for (const entry of readdirSync(srcDir)) {
  const srcPath = join(srcDir, entry);
  const outPath = join(outDir, entry);
  if (entry.endsWith('.md')) {
    copyFileSync(srcPath, outPath);
    copied++;
  } else {
    // Skill-creator and the cross-client SKILL.md standard use one directory
    // per skill so UI metadata and future references/assets travel together.
    // Keep supporting the historical flat *.skill.md files as well.
    cpSync(srcPath, outPath, { recursive: true });
    copied++;
  }
}
console.log(`copy-bundled-skills: ${copied} skill package(s) → dist/skills/bundled/`);

// Ship the standalone CLI skill under dist, within the npm contents policy.
// Its helper lives at the skill root: the package excludes scripts/ directories.
const cliSkillDir = join(root, '.claude', 'skills', 'code-buddy');
const cliOutDir = join(root, 'dist', 'skills', 'code-buddy');
mkdirSync(cliOutDir, { recursive: true });
cpSync(join(cliSkillDir, 'references'), join(cliOutDir, 'references'), { recursive: true });
copyFileSync(join(cliSkillDir, 'scripts', 'buddy-local.sh'), join(cliOutDir, 'buddy-local.sh'));
writeFileSync(
  join(cliOutDir, 'SKILL.md'),
  readFileSync(join(cliSkillDir, 'SKILL.md'), 'utf8').replaceAll('scripts/buddy-local.sh', 'buddy-local.sh'),
);
console.log('copy-bundled-skills: Code Buddy CLI skill → dist/skills/code-buddy/');
