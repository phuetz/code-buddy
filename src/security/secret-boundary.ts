import { scrubBoundaryValue } from './secret-scrubber.js';
import { isSecretBoundaryEnabled } from './runtime-secrets.js';

/** Apply only to final output envelopes, before serialization, truncation or fan-out. */
export function secretBoundary<T>(value: T): T {
  if (!isSecretBoundaryEnabled()) return value;
  return filterSecretBoundary(value).value;
}

export function filterSecretBoundary<T>(value: T): { value: T; redactionCount: number } {
  try { return scrubBoundaryValue(value); }
  catch { throw new Error('Secret boundary blocked output'); }
}

/** Diagnostics must remain safe even when the boundary itself is broken. */
export function boundaryDiagnostic(error: unknown): string {
  try {
    return secretBoundary(error instanceof Error ? error.message : String(error));
  } catch {
    return 'Secret boundary blocked output';
  }
}
