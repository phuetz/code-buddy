import { DataRedactionEngine } from '../security/data-redaction.js';

// A dedicated, enabled engine: a global UI preference must not disable this boundary.
const engine = new DataRedactionEngine({ enabled: true, logRedactions: false });

function redactPlain(text: string): string {
  const assignments = text.replace(
    /(["']?[\w.-]*(?:token|secret|password|passwd|api[_-]?key|credential|authorization|private[_-]?key)[\w.-]*["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
    '$1"[REDACTED]"',
  );
  const tokens = assignments.replace(/\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xai-)[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  return engine.redact(tokens).redacted;
}

// High-confidence shapes only. The assignment rule and ENV_SECRET swallow
// ordinary wording ("token: JWT", "password: bcrypt") and must not touch
// the idea, the answers, the questions or the plan.
const PROSE_SECRET = [
  /\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xai-)[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9\-_.~+/=]{20,512}/gi,
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{0,8000}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
  /postgres(?:ql)?:\/\/[^:@\s]{1,128}:[^@\s]{1,256}@[^\s]{1,512}/gi,
  /mysql:\/\/[^:@\s]{1,128}:[^@\s]{1,256}@[^\s]{1,512}/gi,
  /mongodb(?:\+srv)?:\/\/[^:@\s]{1,128}:[^@\s]{1,256}@[^\s]{1,512}/gi,
  /redis:\/\/[^:@\s]{0,128}:[^@\s]{1,256}@[^\s]{1,512}/gi,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
];

/** Mask pasted credentials in interview prose without rewriting ordinary words. */
export function redactGrillProse(text: string): string {
  let out = text;
  for (const pattern of PROSE_SECRET) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

/** Preserve JSON syntax while masking values; never turn a secret into invalid protocol JSON. */
export function redactGrillText(text: string): string {
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') return redactPlain(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, /(?:token|secret|password|credential|authorization|api[_-]?key|private[_-]?key)/i.test(key) ? '[REDACTED]' : visit(item)]));
    return value;
  };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return JSON.stringify(visit(parsed));
  } catch { /* Plain text or invalid model JSON: still redact before any output. */ }
  return redactPlain(text);
}
