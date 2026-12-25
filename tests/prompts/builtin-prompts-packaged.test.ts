import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditPackContents } from '../../src/security/pack-contents-policy.js';
import { PromptManager } from '../../src/prompts/prompt-manager.js';
import { logger } from '../../src/utils/logger.js';

// Vérification de la doc du 21/11 : `--help-all` annonce code-reviewer et
// architect, mais le paquet ne livrait pas prompts/ et `--list-prompts` ne
// montrait que les trois prompts intégrés au code. Un identifiant inconnu
// retombait en silence sur le prompt par défaut.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { files: string[] };

describe('built-in prompts', () => {
  const previousCwd = process.cwd();
  afterEach(() => {
    process.chdir(previousCwd);
    vi.restoreAllMocks();
  });

  it('ships prompts/*.md in the npm package and the pack policy admits them', () => {
    expect(packageJson.files).toContain('prompts/*.md');
    const result = auditPackContents(['package.json', 'prompts/architect.md', 'prompts/code-reviewer.md']);
    expect(result.violations).toEqual([]);
  });

  it('finds architect and code-reviewer from a working directory without prompts/', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-cwd-'));
    process.chdir(elsewhere);
    const manager = new PromptManager();
    const ids = (await manager.listPrompts()).map((prompt) => prompt.id);
    expect(ids).toEqual(expect.arrayContaining(['default', 'minimal', 'secure', 'architect', 'code-reviewer']));
    const architect = await manager.loadPrompt('architect');
    expect(architect).toBe(fs.readFileSync(path.join(repoRoot, 'prompts', 'architect.md'), 'utf8').replace(/^---[\s\S]*?---\s*/, ''));
  });

  it('warns when an unknown prompt id falls back to the default prompt', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const manager = new PromptManager();
    await manager.loadPrompt('zzz-nonexistent');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('zzz-nonexistent'));
    warn.mockClear();
    await manager.loadPrompt('minimal');
    expect(warn).not.toHaveBeenCalled();
  });
});
