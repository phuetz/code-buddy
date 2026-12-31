/**
 * Secret Scrubber
 *
 * Centralised, hot-path-safe redaction of secrets from any text that is about
 * to leave the process: logs, Sentry events, OTEL span attributes, breadcrumbs.
 *
 * Design goals:
 * - ONE source of truth for known token shapes — reuses `SECRET_PATTERNS` from
 *   `secrets-detector.ts` (the static scanner) plus a handful of runtime-only
 *   formats (OpenAI/Anthropic `sk-…`, generic `Bearer …`, full PEM blocks,
 *   broader Slack tokens).
 * - PERF: the logger is extremely hot, so a single fast `SENTINEL_RE.test()`
 *   short-circuits every string that carries no tell-tale secret prefix. On the
 *   overwhelmingly common secret-free line the cost is one regex test.
 * - Idempotent: scrub(scrub(x)) === scrub(x). Placeholders carry no secret body.
 * - Never-throws legacy API: errors return the original unless the boundary
 *   opt-in is active, when diagnostics become a constant blocked-output notice.
 * - Reference-preserving without the opt-in: a clean value comes back byte- AND
 *   reference-identical, so structured logs / span attrs are untouched (no false
 *   positives, no needless allocation).
 */

import { SECRET_PATTERNS } from './secret-patterns.js';
import { isSecretBoundaryEnabled, runtimeSecretValues } from './runtime-secrets.js';

// ============================================================================
// Fast-path sentinel
// ============================================================================

/**
 * Ultra-cheap pre-check. If none of these tell-tale prefixes appear, the string
 * cannot contain any secret we recognise, so we return immediately without
 * running the (comparatively expensive) pattern battery.
 */
const SENTINEL_RE =
  /sk-|sk_|xox|AKIA|ghp_|github_pat_|glpat-|AIza|-----BEGIN|Bearer |eyJ|xai-|hf_|dop_v1_|SG\.|npm_|pypi-|(?:SK|AC)[0-9a-fA-F]{32}|vc[piark]_|sb_|AccountKey=/;

// ============================================================================
// Scrub patterns
// ============================================================================

interface ScrubPattern {
  /** Global-flagged regex (required for String.replace to redact every hit). */
  regex: RegExp;
  /** Static placeholder OR a `Bearer …`-style prefixed replacement. */
  replacement: string;
}

/** Ensure a regex has the global flag (needed to replace all occurrences). */
function globalize(re: RegExp): RegExp {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
  return new RegExp(re.source, flags);
}

/**
 * Self-identifying types from the static scanner that are safe to redact
 * globally at runtime (no context anchor, negligible false-positive rate).
 * Context-anchored types (aws_secret, password_in_code, connection_string,
 * generic_api_key) are intentionally excluded — they need a surrounding
 * assignment to be meaningful and would over-match in free-form log prose.
 */
const REUSED_PLACEHOLDER: Record<string, string> = {
  aws_key: '[REDACTED:aws_key]',
  github_token: '[REDACTED:github_token]',
  gitlab_token: '[REDACTED:gitlab_token]',
  slack_token: '[REDACTED:slack_token]',
  stripe_key: '[REDACTED:stripe_key]',
  google_api_key: '[REDACTED:google_api_key]',
  jwt_secret: '[REDACTED:jwt]',
  private_key: '[REDACTED:private_key]',
  xai_key: '[REDACTED:xai_key]',
  huggingface_token: '[REDACTED:huggingface_token]',
  digitalocean_token: '[REDACTED:digitalocean_token]',
  sendgrid_key: '[REDACTED:sendgrid_key]',
  npm_token: '[REDACTED:npm_token]',
  pypi_token: '[REDACTED:pypi_token]',
  twilio_key: '[REDACTED:twilio_key]',
  vercel_token: '[REDACTED:vercel_token]',
  supabase_key: '[REDACTED:supabase_key]',
  azure_key: '[REDACTED:azure_key]',
};

// Reused straight from the shared pattern leaf — same regex source, made global.
const REUSED: ScrubPattern[] = SECRET_PATTERNS.filter(
  (p) => p.type in REUSED_PLACEHOLDER,
).map((p) => ({
  regex: globalize(p.pattern),
  replacement: REUSED_PLACEHOLDER[p.type]!,
}));

/**
 * Runtime-only formats not covered (or only partially covered) by the static
 * scanner. Ordered strong→weak; the full PEM block MUST precede the header-only
 * reused pattern so an entire private key is redacted, not just its `BEGIN`
 * line. `sk-ant-` / `sk-proj-` precede the generic `sk-` for accurate labels.
 *
 * The `(?<![A-Za-z0-9-])` look-behind anchors `sk-` at a boundary so ordinary
 * words ("risk-management-…", "task-oriented-…") are never mistaken for keys.
 */
const ADDED: ScrubPattern[] = [
  // Whole PEM private-key block (redact body, not just the header line).
  {
    regex: /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:private_key]',
  },
  // Anthropic API key.
  {
    regex: /(?<![A-Za-z0-9-])sk-ant-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:anthropic_key]',
  },
  // OpenAI project-scoped key.
  {
    regex: /(?<![A-Za-z0-9-])sk-proj-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:openai_key]',
  },
  // OpenAI classic secret key (alphanumeric body — no internal hyphen).
  {
    regex: /(?<![A-Za-z0-9-])sk-[A-Za-z0-9]{20,}/g,
    replacement: '[REDACTED:openai_key]',
  },
  // Slack app/refresh tokens beyond xox[bpors] (xoxa, xoxr, …).
  {
    regex: /xox[a-z]-[A-Za-z0-9-]{10,}/g,
    replacement: '[REDACTED:slack_token]',
  },
  // Generic long Bearer token — keep the scheme, drop the credential.
  {
    regex: /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
    replacement: 'Bearer [REDACTED:bearer_token]',
  },
];

// Full pattern list: ADDED (strong→weak) first so the full PEM block and the
// specific sk-ant-/sk-proj- keys win before the reused header-only / generic ones.
const SCRUB_PATTERNS: ScrubPattern[] = [...ADDED, ...REUSED];

/** Bound recursion so a cyclic / pathological object can never hang. */
const MAX_DEPTH = 6;

// ============================================================================
// Public API
// ============================================================================

/**
 * Redact every recognised secret in `text`. Secret-free input is returned
 * unchanged (value-identical). Never throws.
 */
export function scrubSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  try {
    if (isSecretBoundaryEnabled()) return scrubBoundaryValue(text).value;
    // Fast path: no tell-tale prefix ⇒ nothing to do.
    if (!SENTINEL_RE.test(text)) return text;

    let out = text;
    for (const { regex, replacement } of SCRUB_PATTERNS) {
      regex.lastIndex = 0; // defensive — global regexes are module-shared
      out = out.replace(regex, replacement);
    }
    return out;
  } catch {
    // A malformed input or engine hiccup must never break logging/telemetry.
    return isSecretBoundaryEnabled() ? '[Secret boundary blocked output]' : text;
  }
}

/**
 * Recursively scrub all string descendants of an arbitrary value (object,
 * array, or primitive). Depth-bounded, never-throws. Returns the SAME reference
 * when nothing was redacted, so secret-free structured payloads are untouched.
 */
export function scrubValue(value: unknown, depth = 0): unknown {
  return scrubNested(value, depth);
}

// Carry the error context through plain objects and arrays as well.
function scrubNested(value: unknown, depth: number, seen?: Map<Error, Error>): unknown {
  try {
    if (isSecretBoundaryEnabled()) return scrubBoundaryValue(value).value;
    if (typeof value === 'string') return scrubSecrets(value);
    if (value === null || typeof value !== 'object') return value;
    // Before the depth bound: an error is never handed back unread.
    if (value instanceof Error) {
      seen ??= new Map<Error, Error>();
      return scrubError(value, depth, seen);
    }
    if (depth >= MAX_DEPTH) return seen ? '[cause not shown]' : value;

    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const s = scrubNested(item, depth + 1, seen);
        if (s !== item) changed = true;
        return s;
      });
      return changed ? out : value;
    }

    // Plain-ish object: walk own enumerable string/array/object props.
    const src = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      const v = src[key];
      const s = scrubNested(v, depth + 1, seen);
      if (s !== v) changed = true;
      out[key] = s;
    }
    return changed ? out : value;
  } catch {
    if (seen) return '[cause not shown]';
    return isSecretBoundaryEnabled() ? '[Secret boundary blocked output]' : value;
  }
}


/**
 * `message`, `stack`, `cause` and `errors` are not enumerable: every own name is
 * read. `seen` keeps the copy of an error that points back to itself.
 */
function scrubError(error: Error, depth: number, seen: Map<Error, Error>): Error {
  const known = seen.get(error);
  if (known) return known;
  if (depth >= MAX_DEPTH) return new Error('[cause not shown]');
  const copy = Object.create(Object.getPrototypeOf(error)) as Error;
  seen.set(error, copy);
  const source = error as unknown as Record<string, unknown>;
  let changed = false;
  for (const name of Object.getOwnPropertyNames(error)) {
    const value = source[name];
    let cleaned: unknown;
    if (Array.isArray(value)) {
      const items = value.map((item) => scrubNested(item, depth + 1, seen));
      cleaned = items.some((item, index) => item !== value[index]) ? items : value;
    } else {
      cleaned = scrubNested(value, depth + 1, seen);
    }
    if (cleaned !== value) changed = true;
    Object.defineProperty(copy, name, {
      value: cleaned, writable: true, configurable: true, enumerable: Object.prototype.propertyIsEnumerable.call(error, name),
    });
  }
  if (changed) return copy;
  seen.set(error, error);
  return error;
}

/** Strict boundary variant: no sentinel, depth escape, or original-on-error fallback. */
export function scrubBoundaryValue<T>(value: T): { value: T; redactionCount: number } {
  try {
    // Short values cause pervasive false matches and placeholder collisions.
    // Pattern-based redaction remains active regardless of this threshold.
    const secrets = runtimeSecretValues().filter(secret => secret.length >= 8);
    let redactionCount = 0;
    const ancestors = new Set<object>();
    const text = (raw: string): string => {
      // One pass over the original avoids replacements themselves matching a short secret.
      let out = '';
      for (let i = 0; i < raw.length;) {
        const match = secrets.find(secret => raw.startsWith(secret, i));
        if (match) {
          out += '[REDACTED:runtime]';
          redactionCount++;
          i += match.length;
        } else {
          out += raw[i++];
        }
      }
      for (const { regex, replacement } of SCRUB_PATTERNS) {
        regex.lastIndex = 0;
        out = out.replace(regex, () => { redactionCount++; return replacement; });
      }
      if (secrets.some(secret => out.includes(secret))) throw new Error('placeholder collision');
      return out;
    };
    const visit = (item: unknown, depth: number): unknown => {
      if (depth > 64) throw new Error('depth');
      if (typeof item === 'string') return text(item);
      if (item === null || item === undefined || typeof item === 'boolean' || typeof item === 'number') return item;
      if (typeof item !== 'object' || ancestors.has(item)) throw new Error('unsupported');
      if (item instanceof Date) return new Date(item.getTime());
      const proto = Object.getPrototypeOf(item);
      if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) throw new Error('unsupported');
      ancestors.add(item);
      const out: Record<string, unknown> | unknown[] = Array.isArray(item) ? [] : {};
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !('value' in descriptor)) throw new Error('accessor');
        const safeKey = Array.isArray(item) ? key : text(key);
        if (Object.hasOwn(out, safeKey)) throw new Error('key collision');
        Object.defineProperty(out, safeKey, {
          value: visit(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true,
        });
      }
      ancestors.delete(item);
      return out;
    };
    return { value: visit(value, 0) as T, redactionCount };
  } catch {
    // Never attach a cause, argument, path or original exception to this error.
    throw new Error('Secret boundary blocked output');
  }
}
