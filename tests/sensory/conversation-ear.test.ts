import { pythonExecutable } from '../setup/platform-fixtures.js';
import { execFileSync } from 'child_process';
import { describe, it, expect } from 'vitest';

describe('resident conversation capture', () => {
  it.each(['', 'false'])('keeps the historical VAD when the flag is %j', flag => {
    const events = JSON.parse(execFileSync(pythonExecutable, ['-B', 'tests/sensory/fixtures/ear-conversation.py'], {
      env: { ...process.env, CODEBUDDY_VOICE_CONVERSATION: flag, QA_PAUSE_MS: '1000' }, encoding: 'utf8',
    })) as Array<{ kind: string }>;
    expect(events.filter(e => e.kind === 'speech_end')).toHaveLength(2);
    expect(events.filter(e => e.kind === 'conversation_pcm')).toHaveLength(0);
  });

  it.each([700, 1000, 1800])('keeps a %i ms hesitation under the TS turn authority', (pause) => {
    const events = JSON.parse(execFileSync(pythonExecutable, ['-B', 'tests/sensory/fixtures/ear-conversation.py'], {
      env: { ...process.env, CODEBUDDY_VOICE_CONVERSATION: 'true', QA_PAUSE_MS: String(pause) },
      encoding: 'utf8',
    })) as Array<{ kind: string; payload: { pcm?: string } }>;
    // The Python sidecar must preserve PCM, never cut a turn on its old 700 ms rule.
    expect(events.filter(e => e.kind === 'speech_end')).toHaveLength(0);
    expect(events.filter(e => e.kind === 'conversation_pcm').length).toBeGreaterThan(30);
  });
});
