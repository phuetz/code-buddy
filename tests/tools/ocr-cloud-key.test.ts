/**
 * Last resort of the OCR tool: a vision model. The image goes to the provider of
 * the session (or to the only one configured), with the key of that provider, and
 * nowhere in local-only mode. The client is a recorder: nothing is sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSessionLlmRoute } from '../../src/providers/session-llm-route.js';
import { OCRTool } from '../../src/tools/ocr-tool.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const clientOptions = vi.fn();
const calls: Array<{ apiKey: string; model?: string; baseURL?: string }> = [];
vi.mock('../../src/codebuddy/client.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CodeBuddyClient: class {
    private readonly target: { apiKey: string; model?: string; baseURL?: string };
    constructor(apiKey: string, model?: string, baseURL?: string, options?: unknown) {
      this.target = { apiKey, model, baseURL };
      clientOptions(options);
    }
    async chat() {
      calls.push(this.target);
      return { choices: [{ message: { content: 'texte lu' } }] };
    }
  },
}));

let dir: string;
beforeEach(() => {
  dir = makeTmpDir('ocr-cle-');
  fs.writeFileSync(path.join(dir, 'a.png'), 'image');
  calls.length = 0;
  clientOptions.mockClear();
  for (const name of Object.keys(process.env)) if (/_(?:API_KEY|TOKEN)$/.test(name)) vi.stubEnv(name, '');
  for (const name of ['CODEBUDDY_LOCAL_ONLY', 'CODEBUDDY_LLM_LOCAL_ONLY', 'GROK_MODEL', 'CODEBUDDY_VISION_MODEL', 'CODEBUDDY_MODEL_VISION']) vi.stubEnv(name, '');
});
afterEach(async () => { setSessionLlmRoute(null); vi.unstubAllEnvs(); await removeTmpDirAsync(dir); });

/** Every local engine is missing. */
const read = () => new OCRTool({
  platform: 'linux',
  execSync: (() => { throw new Error('absent'); }) as never,
  loadTesseractJs: async () => { throw new Error('absent'); },
}).extractText(path.join(dir, 'a.png'));

const HOME_OF: Array<[string, string]> = [
  ['OPENAI_API_KEY', 'https://api.openai.com/v1'],
  ['ANTHROPIC_API_KEY', 'https://api.anthropic.com'],
  ['GEMINI_API_KEY', 'https://generativelanguage.googleapis.com'],
];

describe('OCR by a vision model', () => {
  it.each(HOME_OF)('%s only goes to its own service', async (name, address) => {
    vi.stubEnv(name, 'cle-factice');
    const result = await read();
    expect(result.success, result.error).toBe(true);
    expect(calls).toHaveLength(1);
    expect(clientOptions).toHaveBeenCalledExactlyOnceWith({ enableFallbacks: false });
    expect(calls[0]).toMatchObject({ apiKey: 'cle-factice' });
    expect(calls[0]!.baseURL!.startsWith(address)).toBe(true);
  });

  it('a key found for another service does not take the image away from the session', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'cle-openai-factice');
    setSessionLlmRoute({ apiKey: 'ollama', model: 'modele-sans-image:8b', baseURL: 'http://127.0.0.1:11434/v1' });
    expect((await read()).success).toBe(true);
    expect(calls).toEqual([{ apiKey: 'ollama', model: 'moondream', baseURL: 'http://127.0.0.1:11434/v1' }]);
    calls.length = 0;
    vi.stubEnv('CODEBUDDY_VISION_MODEL', 'mon-modele-image:7b');
    await read();
    expect(calls[0]?.model).toBe('mon-modele-image:7b');
    expect(clientOptions.mock.calls).toEqual([[{ enableFallbacks: false }], [{ enableFallbacks: false }]]);
  });

  it('without a vision model, says what to set and sends nothing', async () => {
    vi.stubEnv('GROK_API_KEY', 'cle-factice');
    const result = await read();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/All OCR engines failed.*CODEBUDDY_MODEL_VISION/);
    expect(calls).toEqual([]);
  });

  it.each(['CODEBUDDY_LOCAL_ONLY', 'CODEBUDDY_LLM_LOCAL_ONLY'])('sends nothing with %s=true', async (name) => {
    vi.stubEnv('OPENAI_API_KEY', 'cle-openai-factice');
    vi.stubEnv(name, 'true');
    const result = await read();
    expect(result.success).toBe(false);
    expect(result.error).toContain('All OCR engines failed');
    expect(calls).toEqual([]);
  });
});
