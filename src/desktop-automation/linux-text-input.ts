import { execFileSync } from 'child_process';

/** libnut's X11 typing silently drops non-ASCII characters on some layouts.
 * xdotool maps Unicode keysyms instead. Pass text over stdin, never through a
 * shell or argv; leave the user's clipboard untouched. An unavailable/failing
 * backend must fail visibly, not fall back to lossy typing. */
export function typeUnicodeOnLinux(text: string, delayMs = 0): boolean {
  if (process.platform !== 'linux' || !Array.from(text).some(char => char.codePointAt(0)! > 127)) return false;
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error('Typing delay must be a non-negative finite number');
  // X11 clients must process keymap updates before temporary Unicode keycodes
  // are reused; short delays drop accents even when xdotool exits successfully.
  const delay = Math.max(120, Math.round(delayMs));
  const points = Array.from(text);
  for (let offset = 0; offset < points.length; offset += 500) {
    const chunk = points.slice(offset, offset + 500).join('');
    execFileSync('xdotool', ['type', '--clearmodifiers', '--delay', String(delay), '--file', '-'], {
      input: chunk,
      encoding: 'utf8',
      timeout: 10_000 + chunk.length * delay,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  return true;
}
