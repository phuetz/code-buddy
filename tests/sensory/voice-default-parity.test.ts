import { it, expect, vi } from 'vitest';
import { makeVoiceReply } from '../../src/sensory/voice-loop.js';
import { makeAgentReply } from '../../src/sensory/agent-reply.js';
import { wireSpeechReaction } from '../../src/sensory/speech-reaction.js';
import { getGlobalEventBus } from '../../src/events/event-bus.js';
import { _resetVoiceActivityForTests } from '../../src/sensory/voice-activity.js';

vi.mock('../../src/sensory/realtime-controller.js', () => {
  throw new Error('The default voice path must not load the realtime controller');
});

it('preserves the exact default voice payload bytes without new flags', async () => {
  for (const flag of ['SINGLE_ENDPOINT', 'ACT_SHORT', 'BARGE_STAGED', 'LOCAL_PRESENCE', 'HOST_BENCH', 'REACHY', 'REALTIME', 'REALTIME_CONFIG']) {
    vi.stubEnv(`CODEBUDDY_VOICE_${flag}`, undefined);
  }
  const observed: unknown[] = [];
  const act = makeAgentReply({ agentRunner: async text => { observed.push(['act', text]); return 'Il reste trois fichiers.'; },
    summarize: async () => { throw new Error('Unexpected summary'); }, permissionMode: 'plan' });
  const voice = makeVoiceReply({ replyFn: text => act(text), avatarEnabled: true,
    synth: async text => { observed.push(['synth', text]); return '/synthetic.wav'; },
    play: async (_wav, opts) => { observed.push(['play-options', Object.keys(opts ?? {}).sort()]); return true; },
    onAvatarEvent: event => observed.push(['avatar', event.type]),
  });
  const unwire = wireSpeechReaction({ debounceMs: 0, env: {},
    onHeard: async text => { observed.push(['heard', text]); },
  });
  try {
    _resetVoiceActivityForTests();
    getGlobalEventBus().emit('sensory:perception', { source: 'parity', metadata: {
      modality: 'audio', kind: 'transcript_final', payload: { text: 'Bonjour Lisa.' },
    } });
    await vi.waitFor(() => expect(observed).toContainEqual(['heard', 'Bonjour Lisa.']));
    await voice('Combien de fichiers ?');
    console.log('VOICE_DEFAULT_BYTES=' + JSON.stringify(observed));
    expect(JSON.stringify(observed)).toBe('[["heard","Bonjour Lisa."],["avatar","avatar.turn.started"],["act","Combien de fichiers ?"],["avatar","avatar.speech.prepared"],["synth","Il reste trois fichiers."],["avatar","avatar.speech.started"],["play-options",["alreadyNormalized","delivery","onPlaybackObserved","signal"]],["avatar","avatar.speech.completed"]]');
    expect(observed).toContainEqual(['synth', 'Il reste trois fichiers.']);
  } finally { unwire(); act.dispose(); vi.unstubAllEnvs(); _resetVoiceActivityForTests(); }
});
