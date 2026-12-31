import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LintProjectTool } from '../../src/tools/lint-project-tool.js';
import { TMP_RM_OPTIONS } from '../helpers/tmp.js';

// Chasse 2026-11-09 : quand ESLint plante (exit 2, stdout vide, message sur
// stderr), lint_project ne doit pas annoncer un projet propre.
const crashingEslint = `require("node:fs").writeSync(2, "Oops! Something went wrong! :(\\n\\nESLint: 9.0.0\\n\\nESLint couldn't find a configuration file.\\n");
process.exitCode = 2;
`;

describe('lint_project — plantage fatal d\'ESLint', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lint-project-crash-'));
    const binDir = path.join(root, 'node_modules', '.bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'eslint'), `#!/usr/bin/env node\n${crashingEslint}`, { mode: 0o755 });
    // L'outil cherche le lanceur, puis lance le script du paquet avec node.
    await fs.writeFile(path.join(binDir, 'eslint.cmd'), '@node "%~dp0..\\eslint\\bin\\eslint.js" %*\r\n');
    await fs.mkdir(path.join(root, 'node_modules', 'eslint', 'bin'), { recursive: true });
    await fs.writeFile(path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js'), crashingEslint);
    await fs.writeFile(path.join(root, 'node_modules', 'eslint', 'package.json'), '{"bin":{"eslint":"bin/eslint.js"}}');
  });

  afterEach(async () => {
    await fs.rm(root, TMP_RM_OPTIONS);
  });

  it('rend success:false avec l\'erreur d\'ESLint quand ESLint sort en code 2 sans rien analyser', async () => {
    const result = await new LintProjectTool().execute({ root, timeoutMs: 5000 });

    expect(result.success, `résultat reçu : ${JSON.stringify(result)}`).toBe(false);
    expect(result.error ?? '').toContain("couldn't find a configuration file");
  });
});
