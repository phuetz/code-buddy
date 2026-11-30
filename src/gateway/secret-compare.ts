import { timingSafeEqual } from 'node:crypto';

/**
 * Compare two operator secrets without returning at the first differing byte.
 * A length mismatch still runs a compare so the early false is not the only
 * signal, then returns false.
 */
export function secretsEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}
