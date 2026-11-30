/**
 * tiktoken's `encode(text)` refuses special-token strings by default
 * (`disallowed_special = 'all'`) and THROWS on `<|endoftext|>`,
 * `<|fim_prefix|>`… A file, a log or a pasted prompt containing one ends up
 * in a message; the agent counts the whole transcript at the start of every
 * turn (agent-executor, outside the turn's try) so the session failed on
 * every following turn. Message content is data: special-token strings must
 * be counted as ordinary text, never rejected.
 *
 * Under vitest `require` exists, so the canonical counter really loads
 * tiktoken here (the first assertion pins that precondition).
 */
import { describe, it, expect } from 'vitest';
import { createTokenCounter } from '../../src/utils/token-counter.js';

describe('token counter never throws on special-token strings', () => {
  it('counts them as ordinary text', () => {
    const counter = createTokenCounter('gpt-4');
    expect(counter.countTokens('plain text')).toBe(2); // tiktoken, not the length/4 estimate
    expect(() => counter.countTokens('x <|endoftext|> y')).not.toThrow();
    expect(counter.countTokens('x <|endoftext|> y')).toBeGreaterThan(3);
    expect(() => counter.countTokens('<|fim_prefix|>a<|fim_suffix|>b<|fim_middle|>')).not.toThrow();
    counter.dispose();
  });

  it('counts a transcript whose tool result quotes a special token', () => {
    const counter = createTokenCounter('gpt-4');
    const messages = [
      { role: 'user', content: 'read the sanitizer' },
      { role: 'tool', content: "const LEAKS = ['<|endoftext|>', '<|im_start|>'];" },
    ];
    expect(() => counter.countMessageTokens(messages)).not.toThrow();
    expect(counter.countMessageTokens(messages)).toBeGreaterThan(10);
    counter.dispose();
  });
});
