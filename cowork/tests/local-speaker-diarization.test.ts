import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalSpeakerDiarizer } from '../src/main/meeting/local-speaker-diarization';

// Only redirect our two test executables. Use real processes, pipes and
// output files on both Windows and POSIX, without a shell or executable bits.
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn(command: string, args: string[], options: import('child_process').SpawnOptions) {
      return command.endsWith('.fixture.cjs')
        ? actual.spawn(process.execPath, [command, ...args], options)
        : actual.spawn(command, args, options);
    },
  };
});

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('LocalSpeakerDiarizer', () => {
  it('fails the capability probe honestly when local models are absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'diarization-missing-'));
    roots.push(root);
    const diarizer = new LocalSpeakerDiarizer({
      segmentationModel: join(root, 'missing-segmentation.onnx'),
      embeddingModel: join(root, 'missing-embedding.onnx'),
    });

    await expect(diarizer.probe()).resolves.toMatchObject({
      available: false,
      provider: 'sherpa-onnx',
    });
  });

  it('runs the bounded ffmpeg→Sherpa worker contract and validates speaker turns', async () => {
    const root = await mkdtemp(join(tmpdir(), 'diarization-worker-'));
    roots.push(root);
    const segmentation = join(root, 'segmentation.onnx');
    const embedding = join(root, 'embedding.onnx');
    const audio = join(root, 'audio.webm');
    const python = join(root, 'python.fixture.cjs');
    const ffmpeg = join(root, 'ffmpeg.fixture.cjs');
    await Promise.all([
      writeFile(segmentation, 'model', { mode: 0o600 }),
      writeFile(embedding, 'model', { mode: 0o600 }),
      writeFile(audio, 'audio', { mode: 0o600 }),
      writeFile(python, `
        const args = process.argv.slice(2);
        if (args.length === 2) console.log('1.13.3');
        else {
          if (args.length !== 5 || args[0] !== '-c') throw Error('unexpected worker arguments');
          for (const input of args.slice(2)) require('fs').accessSync(input);
          console.log(JSON.stringify({segments: [
            {startSeconds:0,endSeconds:1.5,speaker:0},
            {startSeconds:1.5,endSeconds:3,speaker:1},
          ],speakerCount:2}));
        }
      `),
      writeFile(ffmpeg, `
        if (process.argv[2] === '-version') console.log('ffmpeg-test');
        else require('fs').writeFileSync(process.argv.at(-1), '');
      `),
    ]);
    const diarizer = new LocalSpeakerDiarizer({
      python,
      ffmpeg,
      segmentationModel: segmentation,
      embeddingModel: embedding,
      timeoutMs: 5_000,
    });

    await expect(diarizer.probe()).resolves.toMatchObject({ available: true });
    await expect(diarizer.diarize(audio)).resolves.toEqual({
      segments: [
        { startSeconds: 0, endSeconds: 1.5, speaker: 0 },
        { startSeconds: 1.5, endSeconds: 3, speaker: 1 },
      ],
      speakerCount: 2,
    });
  });
});
