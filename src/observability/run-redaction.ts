import { filterSecretBoundary } from '../security/secret-boundary.js';
import { runtimeSecretValues } from '../security/runtime-secrets.js';
import { redactCredentials } from '../fleet/privacy-lint.js';
import { maskKeyLines } from '../tools/tool-preview.js';

const hidden = '[REDACTED]';
const privateName = /password|passwd|passphrase|secret|credential|(?:api|private|access|client|signing|ssh|encryption|master|session|hmac)[_ -]?key|(?:^|[_ -])key$|token(?:$|[_ .-])|authorization|cookie|^_?auth$/i;
const assignment = /(?<![\w.-])(--)?([\w.-]+)(["']?\s*[:=]\s*|(?<=\w)[ \t]+(?=\S))/g;
const literal = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\[REDACTED[^\]]*\]|(?:bearer|basic)\s+[^\s,;]+|[^\s,;&}"']+/iy;

function privateField(key: string, value: unknown): boolean {
  if (typeof value === 'boolean' && /^is[A-Z]/.test(key)) return false;
  if (value === '' || (typeof value === 'number' && /^(?:first|last)Token$/.test(key))) return false;
  // A bare structural key can be a short label. Qualified keys, CLI
  // credentials and actual runtime values are checked independently.
  if (key === 'key' && typeof value === 'string' && /^[a-z]{1,16}(?:\.[a-z]{1,16})*$/.test(value)) return false;
  return privateName.test(key) || /[a-z\d]Key$|[tT]oken[A-Z]/.test(key);
}

// Keep the original framing, including quotes and neighbours on the same line.
function maskAssignments(raw: string): string {
  let out = '';
  let cursor = 0;
  for (const match of raw.matchAll(assignment)) {
    if (match.index < cursor || (!match[1] && !/[:=]/.test(match[3]!))) continue;
    const name = match[2]!;
    if (name === 'key' && match[1] && /\bsort\s+$/.test(raw.slice(0, match.index))) continue;
    const start = match.index + match[0].length;
    literal.lastIndex = start;
    const value = literal.exec(raw)?.[0];
    if (!value) {
      if (privateField(name, undefined) && start < raw.length && /^["']/.test(raw[start]!)) {
        return out + raw.slice(cursor, start) + hidden;
      }
      continue;
    }
    const quote = /^["']/.test(value) ? value[0]! : '';
    const data = quote ? value.slice(1, -1) : value;
    if ((!privateField(name, data) && !(match[1] && name === 'key')) || /^\[REDACTED(?::[\w-]+)?\]$/.test(data)) continue;
    out += raw.slice(cursor, start) + quote + hidden + quote;
    cursor = start + value.length;
  }
  return out + raw.slice(cursor);
}

export function filterRunOutput<T>(value: T, counted?: (count: number) => void): T {
  const short = runtimeSecretValues().filter(secret => secret.length < 8);
  let count = 0;
  const text = (raw: string, depth: number): string => {
    // Decode before testing field names, including JSON inside diagnostic text.
    if (/^\s*[[{"]/.test(raw)) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { /* ordinary text */ }
      if (parsed !== undefined) {
        const before = count;
        const safe = filterSecretBoundary(visit(parsed, depth + 1));
        count += safe.redactionCount;
        return count !== before ? JSON.stringify(safe.value) : raw;
      }
    }
    let safe = raw;
    if (safe.includes('\\"')) {
      safe = safe.replace(/"(?:\\[\s\S]|[^"\\])*"/g, token => {
        let decoded: string;
        try { decoded = JSON.parse(token); } catch { return token; }
        if (!decoded.includes('"')) return token;
        const filtered = visit(decoded, depth + 1);
        return filtered === decoded ? token : JSON.stringify(filtered);
      });
      // Some transports include the escaped object but omit its outer quotes.
      safe = safe.replace(/\{\s*\\"(?:\\.|[^"\\{}])*\}/g, token => {
        let decoded: string;
        try { decoded = JSON.parse('"' + token + '"'); } catch { return token; }
        const filtered = visit(decoded, depth + 1);
        return filtered === decoded ? token : JSON.stringify(filtered).slice(1, -1);
      });
    }
    if (safe.includes('-----')) {
      const parts = safe.split(/(?=-----BEGIN[A-Z\d ]*PRIVATE KEY-----)|(?<=-----END[A-Z\d ]*PRIVATE KEY-----)/);
      safe = maskKeyLines(parts).join('');
    }
    safe = maskAssignments(safe)
      .replace(/:\/\/[^/\s?#@]+@/g, '://' + hidden + '@')
      .replace(/\b(Bearer\s+)[\w.~+/=-]+/gi, '$1' + hidden)
      .replace(/\b(Basic\s+)(?=[\w+/.-]*[\d+/=._-])[\w.~+/=-]+/gi, '$1' + hidden);
    for (const secret of short) {
      safe = safe.replaceAll(secret, (part, at: number) =>
        /[\p{L}\d]/u.test(safe[at - 1] ?? '') || /[\p{L}\d]/u.test(safe[at + part.length] ?? '') ? part : hidden);
    }
    safe = redactCredentials(safe);
    if (safe !== raw) count++;
    return safe;
  };

  const decode = (input: unknown) => input instanceof Uint8Array ? Buffer.from(input).toString('utf8') : input;
  const visit = (input: unknown, depth: number): unknown => {
    const item = decode(input);
    if (depth > 64) throw new Error('Secret boundary blocked output');
    if (typeof item === 'string') return text(item, depth);
    if (!item || typeof item !== 'object' || item instanceof Date) return item;
    if (item instanceof Error) {
      return visit({ ...item, message: item.message, stack: item.stack, cause: item.cause }, depth + 1);
    }
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    if (!array && proto !== Object.prototype && proto !== null) throw new Error('Secret boundary blocked output');
    const result: Record<string, unknown> | unknown[] = array ? [] : {};
    const keys = Object.keys(item);
    const entries = keys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !('value' in descriptor)) throw new Error('Secret boundary blocked output');
      return [key, decode(descriptor.value)] as const;
    });
    const lines = array && entries.some(([, data]) => typeof data === 'string' && data.includes('-----')) &&
      entries.every(([, data]) => typeof data === 'string')
      ? maskKeyLines(entries.map(([, data]) => data as string)) : undefined;
    for (const [index, [key, original]] of entries.entries()) {
      const data = lines?.[index] ?? original;
      if (data !== original) count++;
      const sensitive = !array && privateField(key, data);
      const safeKey = array ? key : text(key.replace(/^((?:api|private|access|client)[_-]key[_-])(?!v?\d+$).+/i, '$1' + hidden), depth);
      if (Object.hasOwn(result, safeKey)) throw new Error('Secret boundary blocked output');
      if (sensitive && data !== hidden) count++;
      Object.defineProperty(result, safeKey, {
        enumerable: true, value: sensitive ? hidden : visit(data, depth + 1),
      });
    }
    return result;
  };

  const clean = filterSecretBoundary(visit(value, 0) as T);
  counted?.(count + clean.redactionCount);
  return clean.value;
}

export function filterRunArtifact(name: string, content: string, counted?: (count: number) => void): string {
  if (/\.jsonl?$/i.test(name)) {
    const json = (line: string): string => {
      let parsed: unknown;
      try { parsed = JSON.parse(line); }
      catch { counted?.(1); return JSON.stringify(hidden); }
      return JSON.stringify(filterRunOutput(parsed, counted), null, /\.jsonl$/i.test(name) ? undefined : 2);
    };
    return /\.jsonl$/i.test(name) ? content.replace(/[^\r\n]+/g, json) : json(content);
  }
  return filterRunOutput(content, counted);
}
