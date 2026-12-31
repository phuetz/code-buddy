import { describe, expect, it } from 'vitest';
import { parseAudioDurationMs } from '../../src/server/mobile/voice-note.js';

const element = (id: number[], data: Buffer) =>
  Buffer.concat([Buffer.from(id), Buffer.from([0x80 | data.length]), data]);

describe('WebM voice note duration', () => {
  it('reads Segment > Info > Duration', () => {
    const duration = Buffer.alloc(8);
    duration.writeDoubleBE(200_000);
    const info = element([0x15, 0x49, 0xa9, 0x66], Buffer.concat([
      element([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])),
      element([0x44, 0x89], duration),
    ]));
    const file = Buffer.concat([
      element([0x1a, 0x45, 0xdf, 0xa3], Buffer.alloc(0)),
      element([0x18, 0x53, 0x80, 0x67], info),
    ]);
    expect(parseAudioDurationMs(file)).toBe(200_000);
  });
});
