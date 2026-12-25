import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { localWhisperAvailable, transcribeFileDetailed } from '../../src/voice/local-whisper.js';
import { candidateComfyRoots, resolveComfyLorasDir } from '../../src/lora/install-comfy.js';
import { writeLocalTrainPlan } from '../../src/lora/local-plan.js';
import { resolveBuddyMemoryBin } from '../../src/memory/buddy-memory-client.js';
import { resolveLmResizerBin } from '../../src/context/lm-resizer-compressor.js';

let root: string;
async function put(relative: string): Promise<string> {
  const file = join(root, relative);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, 'fixture');
  return file;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'publication-paths-'));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  for (const key of ['CODEBUDDY_VOICE_CONTRACT', 'CODEBUDDY_VOICE_PYTHON', 'COWORK_VOICE_PYTHON', 'COMFYUI_ROOT', 'CODEBUDDY_BUDDY_MEMORY_BIN', 'CODEBUDDY_LM_RESIZER_BIN']) {
    vi.stubEnv(key, '');
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('portable local installations', () => {
  it('disables Whisper with instructions instead of selecting a development checkout', async () => {
    expect(homedir()).toBe(root);
    const devPython = await put('DEV/ai-stack/voice/.venv/bin/python');
    expect(localWhisperAvailable()).toBe(false);
    const audio = await put('clip.wav');
    await expect(transcribeFileDetailed(audio)).rejects.toThrow('Set CODEBUDDY_VOICE_PYTHON');
    vi.stubEnv('CODEBUDDY_VOICE_PYTHON', devPython);
    expect(localWhisperAvailable()).toBe(true);
  });

  it('does not install LoRAs into a development checkout', async () => {
    await mkdir(join(root, 'DEV', 'ComfyUI'), { recursive: true });
    expect(await resolveComfyLorasDir()).toBeNull();
  });

  it('does not select an external development memory engine', async () => {
    await put('DEV/buddy-memory/target/release/buddy-memory');
    expect(resolveBuddyMemoryBin() ?? '').not.toContain(join(root, 'DEV'));
  });

  it('does not select a development compressor outside PATH', async () => {
    await put('DEV/lm-resizer/target/release/lm-resizer');
    vi.stubEnv('PATH', '');
    expect(resolveLmResizerBin()).toBe('lm-resizer');
  });

  it('keeps explicit external installs and neutral defaults available', async () => {
    const python = await put('.codebuddy/voice/.venv/bin/python');
    expect(localWhisperAvailable()).toBe(true);
    const comfy = join(root, 'ComfyUI');
    await mkdir(comfy);
    expect(await resolveComfyLorasDir()).toBe(join(comfy, 'models', 'loras'));
    const external = join(root, 'custom-comfy');
    await mkdir(external);
    vi.stubEnv('COMFYUI_ROOT', external);
    expect(candidateComfyRoots()[0]).toBe(external);
    expect(await resolveComfyLorasDir()).toBe(join(external, 'models', 'loras'));
    vi.stubEnv('CODEBUDDY_BUDDY_MEMORY_BIN', python);
    vi.stubEnv('CODEBUDDY_LM_RESIZER_BIN', python);
    expect(resolveBuddyMemoryBin()).toBe(python);
    expect(resolveLmResizerBin()).toBe(python);
  });

  it('writes a training plan with an explicit trainer setting', async () => {
    const project = join(root, 'training');
    await mkdir(project);
    const plan = await writeLocalTrainPlan(project);
    const script = await readFile(plan.scriptPath, 'utf8');
    expect(script).toContain('AI_TOOLKIT_DIR');
    expect(script).not.toContain('$HOME/DEV/');
    expect(script).toContain('No local AI-Toolkit found.');
  });
});
