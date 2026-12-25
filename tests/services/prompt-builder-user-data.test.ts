import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptBuilder } from '../../src/services/prompt-builder.js';
import { PromptCacheManager } from '../../src/optimization/prompt-cache.js';

// Real assembly, including compact gating and whole-block budget selection.
// A code request describing a future data mutation must not authorize running
// that mutation against the user's original data during verification.
const request = 'Ajoute dans liste.mjs une commande : node liste.mjs ajouter lait ' +
  'doit ajouter la ligne lait a la fin de courses.txt. Ajoute un test temporaire.';

describe('user data preservation on the production prompt path', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-data-prompt-'));
    fs.writeFileSync(path.join(cwd, 'courses.txt'), 'pain\nbeurre\npommes\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it.each([
    { label: 'local compact', model: 'qwen3.8-ctx32k:latest', compact: true, promptId: undefined },
    { label: 'full', model: 'gpt-5.5', compact: false, promptId: undefined },
    { label: 'external minimal', model: 'gpt-5.5', compact: false, promptId: 'minimal' },
    { label: 'YOLO compact', model: 'qwen3.8-ctx32k:latest', compact: true, promptId: undefined, yolo: true },
  ])('$label preserves the isolation requirement despite gating and truncation', async ({ model, compact, promptId, yolo }) => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
    vi.stubEnv('CODEBUDDY_PROMPT_COMPACT', String(compact));
    const builder = new PromptBuilder({
      cwd, yoloMode: yolo ?? false, memoryEnabled: false, morphEditorEnabled: false,
    }, new PromptCacheManager());
    const prompt = await builder.buildForQuery(request, promptId, model, null);

    expect(prompt).toContain('Implementing or testing code does not authorize changing existing user data.');
    expect(prompt).toContain('For BOTH automated tests and manual verification, use temporary fixtures or disposable copies');
    expect(prompt).toContain('Never test against originals and then restore them');
    expect(prompt).toContain('compare their hashes afterwards');
    expect(prompt.match(/<user_data_preservation>/g)).toHaveLength(1);
    expect(prompt).toContain('</user_data_preservation>');
    expect(fs.readFileSync(path.join(cwd, 'courses.txt'), 'utf8')).toBe('pain\nbeurre\npommes\n');
  });
});
