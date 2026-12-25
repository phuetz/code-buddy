import { afterEach, describe, expect, it, vi } from 'vitest';
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAlexaResponseWriter, shortAlexaText } from '../../src/sensory/alexa-responses.js';
import { makeAlexaConversation } from '../../src/sensory/alexa-conversation.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'alexa-responses-'));
  directories.push(dir);
  return join(dir, 'reponses.jsonl');
}

describe('Alexa prepared responses', () => {
  it('removes markup, links, SSML, controls and limits Unicode characters', () => {
    expect(shortAlexaText('# **Bonjour** <speak>Patrice</speak> [ici](https://example.test)\n- `prêt`')).toBe('Bonjour Patrice ici. prêt');
    expect(shortAlexaText('😀'.repeat(350))).toBe('');
    const text = shortAlexaText('é'.repeat(350));
    expect([...text]).toHaveLength(300);
    expect(text).not.toContain('\ufffd');
    expect(shortAlexaText('&lt;audio src="x"/&gt; **ok**\x00')).toBe('ok');
  });

  it('opt-out leaves existing bytes and file absence unchanged', async () => {
    const path = await fixture();
    expect(createAlexaResponseWriter({ CODEBUDDY_ALEXA_RESPONSES_PATH: path })).toBeUndefined();
    await writeFile(path, 'unchanged\n');
    expect(createAlexaResponseWriter({ CODEBUDDY_ALEXA_RESPONSES: 'false', CODEBUDDY_ALEXA_RESPONSES_PATH: path })).toBeUndefined();
    expect(await readFile(path, 'utf8')).toBe('unchanged\n');
  });

  it('writes atomic snapshots keyed by requete, serializes updates and deduplicates across restart', async () => {
    const path = await fixture();
    const env = { CODEBUDDY_ALEXA_RESPONSES: 'true', CODEBUDDY_ALEXA_RESPONSES_PATH: path };
    const save = createAlexaResponseWriter(env)!;
    await Promise.all([save('a', '**Première**'), save('b', '<speak>Deuxième</speak>')]);
    const before = await readFile(path, 'utf8');
    expect(before.trim().split('\n').map(l => JSON.parse(l))).toEqual([
      { a: { texte: 'Première', ordre: 1 } }, { b: { texte: 'Deuxième', ordre: 2 } },
    ]);
    await createAlexaResponseWriter(env)!('a', 'Ne pas remplacer');
    expect(await readFile(path, 'utf8')).toBe(before);
    expect((await stat(path)).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    await writeFile(path, before + '{"tronquée":');
    await save('c', 'Troisième');
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(3);
  });

  it('saves the answer before a failed other delivery without generating twice', async () => {
    const path = await fixture();
    const publish = createAlexaResponseWriter({ CODEBUDDY_ALEXA_RESPONSES: 'true', CODEBUDDY_ALEXA_RESPONSES_PATH: path })!;
    const think = vi.fn(async () => '**Réponse**');
    const respond = makeAlexaConversation({ think, publish, voiceActive: async () => false,
      speak: async () => false, telegram: async () => false, remember: async () => {} }, 'telegram');
    await expect(respond({ requete: 'id', texte: 'Question', source: 'alexa:lisa-maison' })).rejects.toThrow('delivery failed');
    expect(JSON.parse((await readFile(path, 'utf8')).trim())).toEqual({ id: { texte: 'Réponse', ordre: 1 } });
    expect(think).toHaveBeenCalledTimes(1);
  });

  it('refuses inbox/state aliases and leaves the inbox bytes intact', async () => {
    const path = await fixture();
    await writeFile(path, 'boite intacte\n');
    const env = { CODEBUDDY_ALEXA_RESPONSES: 'true', CODEBUDDY_ALEXA_INBOX_PATH: path, CODEBUDDY_ALEXA_RESPONSES_PATH: path };
    expect(() => createAlexaResponseWriter(env)).toThrow('must differ');
    const alias = `${path}.link`;
    await link(path, alias);
    const save = createAlexaResponseWriter({ ...env, CODEBUDDY_ALEXA_RESPONSES_PATH: alias })!;
    await expect(save('a', 'réponse')).rejects.toThrow('alias');
    expect(await readFile(path, 'utf8')).toBe('boite intacte\n');
  });
});
