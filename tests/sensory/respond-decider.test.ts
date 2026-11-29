import { describe, it, expect, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import {
  createResponseDecider,
  fuzzyNameMatch,
  isVocativeAddress,
  isDirectedFollowUp,
  resolveSensoryResponsePolicy,
} from '../../src/sensory/respond-decider.js';
import { getPersonaManager, resetPersonaManager } from '../../src/personas/persona-manager.js';

async function waitPersonaInit(pm: ReturnType<typeof getPersonaManager>): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (pm.getActivePersona()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('sensory response policy resolution', () => {
  it('defaults to the recommended contextual gate and honours chime-in there', () => {
    expect(resolveSensoryResponsePolicy({ CODEBUDDY_SENSORY_CHIME_IN: 'true' })).toEqual({
      policy: 'contextual',
      gateEnabled: true,
      chimeIn: true,
      source: 'default',
      warnings: [],
    });
  });

  it('wires addressed through the gate with chime-in disabled', () => {
    expect(
      resolveSensoryResponsePolicy({
        CODEBUDDY_SENSORY_RESPONSE_POLICY: 'addressed',
        CODEBUDDY_SENSORY_CHIME_IN: 'true',
      })
    ).toEqual({
      policy: 'addressed',
      gateEnabled: true,
      chimeIn: false,
      source: 'explicit',
      warnings: [],
    });
  });

  it('keeps explicit always as the only unfiltered wiring and warns clearly', () => {
    const resolved = resolveSensoryResponsePolicy({
      CODEBUDDY_SENSORY_RESPONSE_POLICY: 'always',
      CODEBUDDY_SENSORY_CHIME_IN: 'true',
    });

    expect(resolved).toMatchObject({
      policy: 'always',
      gateEnabled: false,
      chimeIn: false,
      source: 'explicit',
    });
    expect(resolved.warnings.join(' ')).toMatch(/unfiltered.*push-to-talk.*testing/i);
  });

  it('maps the deprecated always-respond boolean only when no enum is explicit', () => {
    const legacy = resolveSensoryResponsePolicy({
      CODEBUDDY_SENSORY_ALWAYS_RESPOND: 'true',
    });
    expect(legacy).toMatchObject({
      policy: 'always',
      gateEnabled: false,
      source: 'legacy-alias',
    });
    expect(legacy.warnings.join(' ')).toMatch(/deprecated alias/i);

    const explicit = resolveSensoryResponsePolicy({
      CODEBUDDY_SENSORY_RESPONSE_POLICY: 'addressed',
      CODEBUDDY_SENSORY_ALWAYS_RESPOND: 'true',
    });
    expect(explicit).toMatchObject({
      policy: 'addressed',
      gateEnabled: true,
      source: 'explicit',
    });
    expect(explicit.warnings.join(' ')).toMatch(/deprecated and ignored/i);
  });

  it('fails closed to contextual on an invalid enum', () => {
    const resolved = resolveSensoryResponsePolicy({
      CODEBUDDY_SENSORY_RESPONSE_POLICY: 'reply-to-everything',
      CODEBUDDY_SENSORY_ALWAYS_RESPOND: 'true',
      CODEBUDDY_SENSORY_CHIME_IN: 'true',
    });

    expect(resolved).toMatchObject({
      policy: 'contextual',
      gateEnabled: true,
      chimeIn: true,
      source: 'invalid-fallback',
    });
    expect(resolved.warnings.join(' ')).toMatch(/invalid.*using contextual/i);
  });
});

describe('fuzzyNameMatch', () => {
  it.each([
    ['lis', 'Lisa'], ['lise', 'Lisa'], ['lesa', 'Lisa'], ['list', 'Lisa'],
    ['body', 'Buddy'], ['buddha', 'Buddy'],
  ])('does not promote the ordinary word %s to the name %s', async (word, name) => {
    expect(fuzzyNameMatch(word, name)).toBe(false);
    expect(isVocativeAddress(word, name)).toBe(false);
    const decider = createResponseDecider({ robotName: name, now: () => 1_000 });
    expect((await decider.decide(word)).reason).not.toBe('addressed');
  });

  it('does not treat Visa as Lisa while keeping plausible short-name STT variants', async () => {
    expect(fuzzyNameMatch('Visa, donne la météo', 'Lisa')).toBe(false);
    expect(isVocativeAddress('Visa, donne la météo', 'Lisa')).toBe(false);
    const decider = createResponseDecider({ robotName: 'Lisa', now: () => 1_000 });
    expect((await decider.decide('Visa, donne la météo')).reason).not.toBe('addressed');
    expect(fuzzyNameMatch('Lisa, donne la météo', 'Lisa')).toBe(true);
    expect(fuzzyNameMatch('Liza, donne la météo', 'Lisa')).toBe(true);
    expect(fuzzyNameMatch('Lissa, donne la météo', 'Lisa')).toBe(true);
  });

  it('matches the name despite STT mangling, rejects unrelated words', () => {
    expect(fuzzyNameMatch('Buddy, quelle heure ?', 'Buddy')).toBe(true);
    expect(fuzzyNameMatch('hey buddy', 'Buddy')).toBe(true);
    expect(fuzzyNameMatch('body tu es là', 'Buddy')).toBe(false);
    expect(fuzzyNameMatch('buddha can you help', 'Buddy')).toBe(false);
    expect(fuzzyNameMatch('il fait beau aujourd’hui', 'Buddy')).toBe(false);
    expect(fuzzyNameMatch('on va au restaurant', 'Buddy')).toBe(false);
  });

  it('matches a multi-word robot name (consecutive words or a collapsed token)', () => {
    expect(fuzzyNameMatch('Code Buddy, quelle heure ?', 'Code Buddy')).toBe(true);
    expect(fuzzyNameMatch('hey code buddy tu es là', 'Code Buddy')).toBe(true);
    expect(fuzzyNameMatch('codebuddy tu m’entends', 'Code Buddy')).toBe(true); // STT merged the words
    expect(fuzzyNameMatch('code buddi', 'Code Buddy')).toBe(true); // per-word STT mangling
    // Not a false positive: the two words present but not consecutive / not the name.
    expect(fuzzyNameMatch('le code du body est cassé', 'Code Buddy')).toBe(false);
    expect(fuzzyNameMatch('on parle de tout autre chose', 'Code Buddy')).toBe(false);
  });
});

describe('isVocativeAddress — addressed vs merely mentioned', () => {
  it('treats the name as an ADDRESS on directed cues (question / 2nd person / imperative / start-end / short)', () => {
    expect(isVocativeAddress('Lisa, quelle heure est-il ?', 'Lisa')).toBe(true); // question
    expect(isVocativeAddress('Lisa tu peux baisser le son', 'Lisa')).toBe(true); // 2nd person
    expect(isVocativeAddress('dis Lisa raconte une blague', 'Lisa')).toBe(true); // imperative cue
    expect(isVocativeAddress('hey Lisa', 'Lisa')).toBe(true); // short call
    expect(isVocativeAddress('tu peux venir Lisa', 'Lisa')).toBe(true); // name at end + 2nd person
  });

  it('treats the name as a MENTION (not addressed) inside a 3rd-person statement', () => {
    expect(isVocativeAddress("j'ai vu Lisa au bureau ce matin", 'Lisa')).toBe(false);
    expect(isVocativeAddress('Lisa est partie en vacances la semaine derniere', 'Lisa')).toBe(
      false
    );
    expect(isVocativeAddress('et donc Lisa a dit que le projet avancait bien', 'Lisa')).toBe(false); // TV/radio line
  });

  it('requires a name match at all', () => {
    expect(isVocativeAddress('quelle heure est-il ?', 'Lisa')).toBe(false);
  });
});

describe('isDirectedFollowUp', () => {
  it('directed: explicit requests and second-person statements', () => {
    expect(isDirectedFollowUp('peux-tu vérifier demain ?')).toBe(true);
    expect(isDirectedFollowUp('tu peux répéter')).toBe(true);
    expect(isDirectedFollowUp('raconte encore')).toBe(true);
    expect(isDirectedFollowUp('je vous écoute')).toBe(true);
  });
  it('ambient: bare questions, continuations, and plain 3rd-person statements', () => {
    expect(isDirectedFollowUp('et demain ?')).toBe(false);
    expect(isDirectedFollowUp('ok et ensuite')).toBe(false);
    expect(isDirectedFollowUp('on prépare le dîner de ce soir')).toBe(false);
    expect(isDirectedFollowUp('il fait beau aujourd’hui')).toBe(false);
  });

  it('treats long second-person broadcast speech as ambient without a direct cue', () => {
    expect(isDirectedFollowUp(
      "Je vous attends pour comprendre l'actualité du jour, l'éclairer, l'analyser, " +
        'tenter de la mettre en perspective, sans parti et sans concession.',
    )).toBe(false);
    // A real concise reply in the same grammatical person remains conversational.
    expect(isDirectedFollowUp('je vous écoute')).toBe(true);
  });
});

describe('respond-decider — addressed + engagement window (no LLM)', () => {
  it('exposes a deterministic address probe for repair without opening dialogue', async () => {
    const d = createResponseDecider({ robotName: 'Lisa', now: () => 0 });

    expect(await d.isAddressed('Lisa, tu m’entends ?')).toBe(true);
    expect(await d.isAddressed("J'ai vu Lisa hier.")).toBe(false);
    expect(d.snapshot().engaged).toBe(false);
  });

  it('answers a human closing once and immediately closes continuity', async () => {
    let t = 1_000;
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => t,
      chimeIn: false,
      engageWindowMs: 120_000,
    });
    await d.decide('Lisa, raconte-moi quelque chose');
    t = 2_000;
    expect(await d.decide('merci Lisa')).toEqual({
      respond: true,
      reason: 'conversation-close',
      conversationAction: 'close',
    });
    expect(d.snapshot()).toMatchObject({
      engaged: false,
      remainingMs: 0,
      closeReason: 'human-closing',
    });
    t = 3_000;
    expect(await d.decide('et encore une chose')).toEqual({
      respond: false,
      reason: 'ambient',
    });
  });

  it('accepts a judged short second-person request without a name and opens continuity', async () => {
    let t = 0;
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => t,
      engageWindowMs: 30_000,
      chimeIn: true,
      judge,
      recentContext: async () => [],
    });

    expect(await d.decide('Tu vois le hamburger que j’ai préparé ?')).toEqual({
      respond: true,
      reason: 'directed-request',
    });
    expect(judge).toHaveBeenCalledOnce();

    // The direct request opens normal conversational continuity without requiring Lisa again.
    t = 1_000;
    expect(await d.decide('et tu le trouves comment ?')).toEqual({
      respond: true,
      reason: 'engaged',
    });
  });

  it.each([
    'Peux-tu vérifier cela',
    'Pourriez-vous me répondre',
    'Can you help me with this',
    'Could you explain this',
    'Do you see the hamburger?',
  ])('accepts a bounded FR/EN directed request: %s', async (utterance) => {
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => 0,
      chimeIn: true,
      judge,
      recentContext: async () => [],
    });

    expect(await d.decide(utterance)).toEqual({
      respond: true,
      reason: 'directed-request',
    });
    expect(judge).toHaveBeenCalledOnce();
  });

  it('rejects a standalone second-person request when context says it is ambient', async () => {
    const judge = vi.fn(async () => false);
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => 0,
      chimeIn: true,
      judge,
      recentContext: async () => ['A continuous television discussion is playing nearby.'],
    });

    await expect(d.decide('Why can you sound good?')).resolves.toEqual({
      respond: false,
      reason: 'not-warranted',
    });
    expect(judge).toHaveBeenCalledOnce();
  });

  it('keeps standalone requests name-gated under the addressed policy', async () => {
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => 0,
      chimeIn: false,
      judge,
      recentContext: async () => [],
    });

    await expect(d.decide('Tu vois le hamburger ?')).resolves.toEqual({
      respond: false,
      reason: 'ambient',
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it('fails closed on generic questions during an ambient burst, then recovers after quiet', async () => {
    let t = 0;
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => t,
      chimeIn: true,
      ambientBurstWindowMs: 10_000,
      ambientBurstMinTurns: 3,
      judge,
      recentContext: async () => [],
    });

    for (const ambient of ['It is fun.', 'And actually.', 'The rest of the press.']) {
      expect(await d.decide(ambient)).toMatchObject({ respond: false, reason: 'no-cue' });
      t += 1_000;
    }

    await expect(d.decide('How many?')).resolves.toEqual({
      respond: false,
      reason: 'ambient-burst',
    });
    expect(judge).not.toHaveBeenCalled();

    t = 20_000;
    await expect(d.decide('Tu vois le hamburger ?')).resolves.toEqual({
      respond: true,
      reason: 'directed-request',
    });
    expect(judge).toHaveBeenCalledOnce();
  });

  it.each([
    "Je vous attends pour comprendre l'actualité du jour, l'éclairer, l'analyser, " +
      'tenter de la mettre en perspective, sans parti et sans concession.',
    'You can follow the entire story from the beginning, and when you reach the end, ' +
      'you will understand why this decision surprised everybody watching tonight.',
  ])('rejects a long second-person broadcast without consulting the judge', async (utterance) => {
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      robotName: 'Lisa',
      now: () => 0,
      chimeIn: true,
      judge,
      recentContext: async () => [],
    });

    expect(await d.decide(utterance)).toEqual({
      respond: false,
      reason: 'ambient-long',
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it('keeps passive arrival windows short until the human explicitly joins', async () => {
    let t = 0;
    const d = createResponseDecider({
      now: () => t,
      engageWindowMs: 30_000,
      recentContext: async () => [],
    });
    d.markEngaged('arrival');

    expect(await d.decide(
      "Mais quel pays d'Europe est le plus propice pour accueillir le royaume de Mickey ? " +
        "À la fin des années quatre-vingt, la société croule sous les candidatures.",
    )).toEqual({ respond: false, reason: 'ambient-in-window' });

    t = 1_000;
    expect(await d.decide('salut, ça va ?')).toEqual({ respond: true, reason: 'engaged' });
    // The concise reply established a real conversation; long directed questions now work.
    t = 2_000;
    expect((await d.decide(
      "Et maintenant, peux-tu m'expliquer calmement pourquoi ce choix technique est préférable " +
        "pour notre projet et quelles conséquences il aura demain ?",
    )).respond).toBe(true);
  });

  it('responds when addressed and opens the engagement window', async () => {
    let t = 1000;
    const judge = vi.fn(async () => false);
    const d = createResponseDecider({
      robotName: 'Buddy',
      now: () => t,
      judge,
      recentContext: async () => [],
    });

    expect(await d.decide('Buddy, quelle heure est-il ?')).toEqual({
      respond: true,
      reason: 'addressed',
    });

    // A bare question without the name is not enough evidence of an address.
    t = 1000 + 10_000;
    expect(await d.decide('et demain ?')).toEqual({ respond: false, reason: 'ambient-in-window' });

    // Far later, an ambient statement (chime-in off) → silent.
    t = 1000 + 10_000 + 180_000;
    expect(await d.decide('il fait beau aujourd’hui')).toEqual({
      respond: false,
      reason: 'ambient',
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it.each(['oui', "d'accord", 'pas vraiment', 'pourquoi pas'])(
    'accepts the bounded conversational answer %s only inside an engagement window',
    async (answer) => {
      let t = 1_000;
      const d = createResponseDecider({
        robotName: 'Lisa',
        now: () => t,
        engageWindowMs: 30_000,
      });

      expect(await d.decide(answer)).toEqual({ respond: false, reason: 'ambient' });
      expect((await d.decide('Lisa, tu m’entends ?')).respond).toBe(true);
      t = 2_000;
      expect(await d.decide(answer)).toEqual({ respond: true, reason: 'engaged' });
    },
  );

  it('conversation mode: extends on DIRECTED follow-ups, stays silent on ambient in-window', async () => {
    let t = 0;
    const d = createResponseDecider({
      robotName: 'Buddy',
      now: () => t,
      engageWindowMs: 30_000,
      conversationMode: true,
      conversationMaxMs: 300_000,
      recentContext: async () => [],
    });
    expect((await d.decide('Buddy tu es là ?')).reason).toBe('addressed'); // dialogue starts t=0
    t = 20_000;
    expect((await d.decide('explique la météo de demain')).reason).toBe('engaged'); // direct imperative → extend
    t = 45_000; // 45k − 20k = 25k < 30k window (extended) → still engaged
    expect((await d.decide('raconte ce que tu as vu')).reason).toBe('engaged'); // direct imperative → extend
    // Ambient cross-talk inside the window → silent (do NOT answer the room).
    t = 50_000;
    expect(await d.decide('on prépare le dîner de ce soir')).toEqual({
      respond: false,
      reason: 'ambient-in-window',
    });
    expect(await d.decide(
      "Je vous attends pour comprendre l'actualité du jour, l'éclairer, l'analyser, " +
        'tenter de la mettre en perspective, sans parti et sans concession.',
    )).toEqual({
      respond: false,
      reason: 'ambient-in-window',
    });
    // A direct follow-up still lands (window was extended to 75k by the 45k turn).
    t = 60_000;
    expect((await d.decide('dis-moi sinon quoi')).reason).toBe('engaged');
  });

  it('caps the dialogue: past conversationMaxMs a directed follow-up no longer extends', async () => {
    let t = 0;
    const d = createResponseDecider({
      robotName: 'Buddy',
      now: () => t,
      engageWindowMs: 30_000,
      conversationMaxMs: 50_000,
      recentContext: async () => [],
    });
    await d.decide('Buddy tu es là ?'); // dialogue anchor t=0
    t = 20_000;
    await d.decide('raconte encore'); // extend → lastEngaged=20k
    t = 40_000;
    expect((await d.decide('explique encore')).respond).toBe(true); // in window, cap ok → extend to 40k
    t = 55_000; // in window (55−40<30) BUT cap 55k ≥ 50k → answered, NOT extended
    expect((await d.decide('continue encore')).respond).toBe(true);
    t = 75_000; // 75−40=35k > 30k window (never extended past 40k) → dialogue ended
    expect((await d.decide('raconte la suite')).respond).toBe(false);
  });

  it('markEngaged opens the window manually', async () => {
    let t = 0;
    const d = createResponseDecider({
      now: () => t,
      engageWindowMs: 5000,
      recentContext: async () => [],
    });
    d.markEngaged();
    t = 4000;
    expect((await d.decide('tu peux continuer')).respond).toBe(true);
    t = 11000;
    expect((await d.decide('autre chose')).respond).toBe(false);
  });

  it('uses the active persona robot name when no explicit robotName is passed', async () => {
    const dir = path.join(
      os.tmpdir(),
      `cb-decider-persona-${process.pid}-${Date.now()}`,
      'personas'
    );
    await mkdir(dir, { recursive: true });
    try {
      resetPersonaManager();
      const pm = getPersonaManager({ customPersonasDir: dir });
      await waitPersonaInit(pm);
      expect(pm.setActivePersona('lisa')).toBe(true);

      const d = createResponseDecider({
        now: () => 0,
        engageWindowMs: 5000,
        recentContext: async () => [],
      });
      expect(await d.decide('Lisa tu es là ?')).toEqual({ respond: true, reason: 'addressed' });
    } finally {
      resetPersonaManager();
      await rm(path.dirname(dir), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('lets CODEBUDDY_ROBOT_NAME override the persisted persona for systemd services', async () => {
    const previousRobotName = process.env.CODEBUDDY_ROBOT_NAME;
    const dir = path.join(
      os.tmpdir(),
      `cb-decider-env-name-${process.pid}-${Date.now()}`,
      'personas'
    );
    await mkdir(dir, { recursive: true });
    try {
      process.env.CODEBUDDY_ROBOT_NAME = 'Lisa';
      resetPersonaManager();
      const pm = getPersonaManager({ customPersonasDir: dir });
      await waitPersonaInit(pm);
      expect(pm.setActivePersona('companion')).toBe(true);

      const d = createResponseDecider({
        now: () => 0,
        engageWindowMs: 5000,
        recentContext: async () => [],
      });
      expect(await d.decide('Lisa, tu vas entendre ?')).toEqual({
        respond: true,
        reason: 'addressed',
      });
    } finally {
      if (previousRobotName === undefined) delete process.env.CODEBUDDY_ROBOT_NAME;
      else process.env.CODEBUDDY_ROBOT_NAME = previousRobotName;
      resetPersonaManager();
      await rm(path.dirname(dir), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('responds to short direct greetings and opens the engagement window', async () => {
    let t = 0;
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      now: () => t,
      engageWindowMs: 5000,
      judge,
      recentContext: async () => [],
    });

    expect(await d.decide('bonjour')).toEqual({ respond: true, reason: 'greeting' });
    t = 3000;
    expect(await d.decide('tu vas bien ?')).toEqual({ respond: true, reason: 'engaged' });
    expect(judge).not.toHaveBeenCalled();
  });

  // Heard for real on 2026-11-05 19:59 ("Salut. Salut, salut.") and dropped as ambient.
  it('responds to the same greeting repeated up to three times', async () => {
    const judge = vi.fn(async () => true);
    const fresh = () => createResponseDecider({ now: () => 0, judge, recentContext: async () => [] });

    expect(await fresh().decide('Salut. Salut, salut.')).toEqual({ respond: true, reason: 'greeting' });
    expect(await fresh().decide('coucou coucou')).toEqual({ respond: true, reason: 'greeting' });
    expect(judge).not.toHaveBeenCalled();
  });

  it('does not treat mixed or over-repeated greetings as a wakeup', async () => {
    const d = createResponseDecider({ now: () => 0, recentContext: async () => [] });

    expect(await d.decide('salut bonjour')).toEqual({ respond: false, reason: 'ambient' });
    expect(await d.decide('hello hello hello hello')).toEqual({ respond: false, reason: 'ambient' });
  });

  it('does not treat human-directed or long greetings as assistant wakeups', async () => {
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({ now: () => 0, judge, recentContext: async () => [] });

    expect(await d.decide('bonjour Patrice')).toEqual({ respond: false, reason: 'ambient' });
    expect(await d.decide('bonjour tout le monde on commence')).toEqual({
      respond: false,
      reason: 'ambient',
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it('can disable greeting wakeups explicitly', async () => {
    const d = createResponseDecider({
      now: () => 0,
      respondToGreeting: false,
      recentContext: async () => [],
    });
    expect(await d.decide('salut')).toEqual({ respond: false, reason: 'ambient' });
  });
});

describe('respond-decider — chime-in (LLM only on a cue)', () => {
  it('with chime-in OFF, ambient speech is silent and the judge is never called', async () => {
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      chimeIn: false,
      judge,
      now: () => 0,
      recentContext: async () => [],
    });
    expect((await d.decide('quelqu’un peut m’aider ?')).respond).toBe(false);
    expect(judge).not.toHaveBeenCalled();
  });

  it('with chime-in ON, a cue-less statement stays silent without calling the judge', async () => {
    const judge = vi.fn(async () => true);
    const d = createResponseDecider({
      chimeIn: true,
      judge,
      now: () => 0,
      recentContext: async () => [],
    });
    expect(await d.decide('il fait beau aujourd’hui')).toEqual({
      respond: false,
      reason: 'no-cue',
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it('with chime-in ON and a cue, the judge decides', async () => {
    const yes = createResponseDecider({
      chimeIn: true,
      now: () => 0,
      recentContext: async () => [],
      judge: async () => true,
    });
    expect(await yes.decide('comment compiler ce projet ?')).toEqual({
      respond: true,
      reason: 'chime-in',
    });

    const no = createResponseDecider({
      chimeIn: true,
      now: () => 0,
      recentContext: async () => [],
      judge: async () => false,
    });
    expect(await no.decide('comment compiler ce projet ?')).toEqual({
      respond: false,
      reason: 'not-warranted',
    });
  });

  it('judge error → silent (conservative), never throws', async () => {
    const d = createResponseDecider({
      chimeIn: true,
      now: () => 0,
      recentContext: async () => [],
      judge: async () => {
        throw new Error('llm down');
      },
    });
    await expect(d.decide('comment compiler ce projet ?')).resolves.toEqual({
      respond: false,
      reason: 'judge-error',
    });
  });

  it('empty transcript → silent', async () => {
    const d = createResponseDecider({ now: () => 0, recentContext: async () => [] });
    expect(await d.decide('   ')).toEqual({ respond: false, reason: 'empty' });
  });
});
