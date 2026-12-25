import { mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, expect, it, vi } from 'vitest';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';
import { PromptBuilder } from '../../src/services/prompt-builder.js';

afterEach(() => vi.unstubAllEnvs());

it('keeps whole real persistent facts and marks omissions under local compact pressure', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'compact-memory-'));
  try {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
    vi.stubEnv('CODEBUDDY_PROMPT_COMPACT', 'true');
    const memory = new PersistentMemoryManager({ projectMemoryPath: path.join(cwd, 'memory.md'), userMemoryPath: path.join(cwd, 'user.md'), projectCharLimit: 4000 });
    await memory.initialize();
    await memory.remember('short', 'blue lamp');
    await memory.remember('long', 'z'.repeat(2000));
    const cache = { cacheSystemPrompt: vi.fn() } as unknown as ConstructorParameters<typeof PromptBuilder>[1];
    const builder = new PromptBuilder({ yoloMode: false, memoryEnabled: true, morphEditorEnabled: false, cwd }, cache, undefined, undefined, memory);
    const prompt = await builder.buildForQuery('Inspecte le projet', undefined, 'qwen3.6:27b', null);
    expect(prompt).toContain('short: blue lamp');
    expect(prompt).not.toContain('long: ' + 'z'.repeat(50));
    expect(prompt).toContain('Some memories omitted due to budget');
    expect(prompt.length).toBeLessThanOrEqual(6000);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
