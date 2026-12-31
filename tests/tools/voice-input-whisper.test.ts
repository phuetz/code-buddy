import { afterEach, expect, it, vi } from 'vitest';
import { UnifiedVfsRouter } from '../../src/services/vfs/unified-vfs-router.js';
import { transcribeWithWhisperAPI } from '../../src/tools/voice-input.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['fr', undefined])('sends a decodable multipart file through native fetch (language %s)', async language => {
  const audio = Buffer.from([82, 73, 70, 70, 0, 255]);
  vi.spyOn(UnifiedVfsRouter.Instance, 'readFileBuffer').mockResolvedValue(audio);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    expect(request.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(request.redirect).toBe('manual');
    expect(request.headers.get('authorization')).toBe('Bearer offline');
    const form = await request.formData();
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('language')).toBe(language ?? null);
    const file = form.get('file') as File;
    expect(file.name).toBe('test.wav');
    expect(Buffer.from(await file.arrayBuffer())).toEqual(audio);
    return Response.json({ text: 'Bonjour' });
  });
  await expect(transcribeWithWhisperAPI('audio/test.wav', 'offline', language)).resolves.toBe('Bonjour');
});

it.each([400, 500])('rejects HTTP %i even with a transcript in the body', async status => {
  vi.spyOn(UnifiedVfsRouter.Instance, 'readFileBuffer').mockResolvedValue(Buffer.from('audio'));
  vi.stubGlobal('fetch', async () => Response.json({ text: 'ignore' }, { status }));
  await expect(transcribeWithWhisperAPI('test.wav', 'offline')).rejects.toThrow('Whisper API error: ' + status);
});
