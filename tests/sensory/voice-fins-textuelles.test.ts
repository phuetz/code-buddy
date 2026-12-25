import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { planConversationResponse } from '../../src/conversation/discourse-planner.js';
import { RelationshipSafetyStreamGuard } from '../../src/conversation/relationship-safety.js';
import { streamCompanionReply } from '../../src/sensory/voice-loop.js';
import { SentenceAssembler, SpokenReplyBuffer, streamToSpeech } from '../../src/sensory/voice-stream.js';

const heard = 'Raconte une petite histoire de chien dans le jardin.';
const complete = 'Hier, le chien a fait un tour dans le jardin.';

beforeEach(() => {
  vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_MODEL', 'voice-test');
  vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_BASE_URL', 'http://127.0.0.1:59999/v1');
  vi.stubEnv('CODEBUDDY_VOICE_MAX_TOKENS', '48');
  vi.stubEnv('CODEBUDDY_COMPANION_RELATIONAL', 'false');
  vi.stubEnv('CODEBUDDY_CONVERSATION_PERSIST', 'false');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('fins textuelles du flux parlé', () => {
  it('aligne le plan injecté sur les 48 tokens envoyés au fournisseur', async () => {
    const provider = vi.spyOn(CodeBuddyClient.prototype, 'chatStream').mockImplementation(async function* () {
      yield { choices: [{ delta: { content: complete }, finish_reason: 'stop' }] } as never;
    });
    for await (const _delta of streamCompanionReply(heard, [], { relationshipEvolutionHandled: true })) { /* drain */ }
    const call = provider.mock.calls[0]!;
    expect(call[2]?.maxTokens).toBe(48);
    const prompt = String(call[0][0]?.content);
    expect(prompt).toContain('48 tokens');
    expect(prompt).toContain('1 à 1 phrases');
  });

  it.each([1, 7, 200])('retient l’amorce tronquée avant TTS, même par blocs de %i caractères', async (size) => {
    const text = `${complete} Il a vu un`;
    const provider = vi.spyOn(CodeBuddyClient.prototype, 'chatStream').mockImplementation(async function* () {
      for (let i = 0; i < text.length; i += size) {
        yield { choices: [{ delta: { content: text.slice(i, i + size) }, finish_reason: null }] } as never;
      }
      yield { choices: [{ delta: {}, finish_reason: 'length' }] } as never;
    });
    const guard = new RelationshipSafetyStreamGuard();
    async function* guarded() {
      for await (const delta of streamCompanionReply(heard, [], { relationshipEvolutionHandled: true })) {
        yield* guard.push(delta);
      }
      yield* guard.finish();
    }
    const texts: string[] = [];
    const result = await streamToSpeech({
      stream: guarded(),
      synth: async () => { throw new Error('Le chemin natif doit être utilisé'); },
      play: async () => {},
      streamSpeak: async (text) => { texts.push(text); return true; },
      guard: async (fn) => fn(),
    });
    expect(result.spoken).toBe(complete);
    expect(texts.join(' ')).not.toContain('Il a vu un');
    const call = provider.mock.calls[0]!;
    expect(call[2]?.maxTokens).toBe(48);
    const prompt = String(call[0][0]?.content);
    expect(prompt).toContain('48 tokens');
    expect(prompt).toContain('1 à 1 phrases');
  });

  it.each(['stop', null])('conserve une fin sans ponctuation pour un arrêt normal %s', async (reason) => {
    vi.spyOn(CodeBuddyClient.prototype, 'chatStream').mockImplementation(async function* () {
      yield { choices: [{ delta: { content: `${complete} Tout va bien` }, finish_reason: reason }] } as never;
    });
    let text = '';
    for await (const delta of streamCompanionReply(heard, [], { relationshipEvolutionHandled: true })) text += delta;
    expect(text).toBe(`${complete} Tout va bien`);
  });

  it.each([1, 7, 200])('conserve guillemets et chiffres à la limite, blocs de %i caractères', async (size) => {
    const text = `${complete} Il répond : « Il est 3.14 ! »`;
    vi.spyOn(CodeBuddyClient.prototype, 'chatStream').mockImplementation(async function* () {
      for (let i = 0; i < text.length; i += size) {
        yield { choices: [{ delta: { content: text.slice(i, i + size) }, finish_reason: null }] } as never;
      }
      yield { choices: [{ delta: {}, finish_reason: 'length' }] } as never;
    });
    let result = '';
    for await (const delta of streamCompanionReply(heard, [], { relationshipEvolutionHandled: true })) result += delta;
    expect(result).toBe(text);
  });

  it('conserve le texte brut si aucune phrase complète ne précède la limite', () => {
    const buffer = new SpokenReplyBuffer();
    expect(buffer.push('Une réponse sans ponctuation')).toBe('');
    expect(buffer.finish(true)).toBe('Une réponse sans ponctuation');
  });

  it('ne libère pas une citation inachevée après un préfixe déjà dit', () => {
    const buffer = new SpokenReplyBuffer(true);
    expect(buffer.push('Il ajoute : « un exemple. ')).toBe('');
    expect(buffer.finish(true)).toBe('');
  });

  it('émet la première phrase complète avant la fin du fournisseur', () => {
    const buffer = new SpokenReplyBuffer();
    expect(buffer.push(`${complete} La suite`)).toBe(`${complete} `);
    expect(buffer.push(' est utile. ')).toBe('La suite est utile. ');
    expect(buffer.finish(false)).toBe('');
  });

  it('garde le plan automatique intact sans plafond', () => {
    const plan = planConversationResponse(heard);
    expect(plan.targetTokens).toBeGreaterThan(48);
    expect(plan.guidance).not.toContain('48 tokens');
  });
});

describe('découpage et pauses des phrases longues', () => {
  it.each([',', ';', ':', '–', '—'])('préfère %s après le premier segment quand le plafond approche', (mark) => {
    const a = new SentenceAssembler(96);
    const clause = `Le premier point de cette longue présentation${mark}`;
    const text = `Bonjour. ${clause} ${'la suite reste utile et claire '.repeat(4)}.`;
    const out = [...a.push(text), ...a.flush()];
    expect(out[1]).toBe(clause);
    expect(out.join(' ')).toBe(text);
  });

  it('préfère une ponctuation hors guillemets et ne coupe pas le nombre décimal', () => {
    const a = new SentenceAssembler(96);
    const text = 'Bonjour. Voici une citation importante : « Une réponse détaillée, avec le nombre 3.14 et des explications supplémentaires pour tout comprendre ». ';
    const out = [...a.push(text), ...a.flush()];
    expect(out[1]).toBe('Voici une citation importante :');
    expect(out.join(' ')).toBe(text.trim());
    expect(out.some((s) => s.endsWith('détaillée,'))).toBe(false);
    expect(out.some((s) => s.endsWith('3.'))).toBe(false);
  });

  it.each(['natif', 'wav', 'repli'] as const)('aucune pause de phrase après une coupure forcée — %s', async (mode) => {
    const text = `Bonjour. ${'une longue suite sans ponctuation '.repeat(7)}fin.`;
    async function* stream() { yield text; }
    const played: Array<{ text: string; gap: boolean }> = [];
    const result = await streamToSpeech({
      stream: stream(), cap: 96, sanitize: (s) => s,
      synth: async (s) => s,
      play: async (s, opts) => { played.push({ text: s, gap: opts?.prependInterSentenceSilence === true }); },
      ...(mode !== 'wav' ? { streamSpeak: async (s: string, opts?: { prependInterSentenceSilence?: boolean }) => {
        if (mode === 'repli') return false;
        played.push({ text: s, gap: opts?.prependInterSentenceSilence === true });
        return true;
      } } : {}),
      guard: async (fn) => fn(), unlink: async () => {},
    });
    expect(result.spoken).toBe(text);
    expect(played.length).toBeGreaterThan(2);
    expect(played[1]?.gap).toBe(true);
    expect(played.slice(2).every((p) => !p.gap)).toBe(true);
  });
});
