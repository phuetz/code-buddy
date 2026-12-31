/**
 * Tool calls that a small model writes as text instead of sending them as
 * structured calls.
 *
 * A quoted example must never run. Text gives no reliable way to tell an
 * example from a request once prose surrounds it, so the rule is all or
 * nothing: the message must contain calls and nothing else. Prose, a code
 * fence, inline code or a quote anywhere leaves the whole message as text.
 */

export interface TextToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Closed reasoning blocks at the start, including the Harmony analysis channel. */
const LEADING_REASONING = /^(?:\s*(?:<(think|reasoning)>[\s\S]*?<\/\1>|(?:<\|start\|>assistant\s*)?<\|channel\|>analysis\s*<\|message\|>[\s\S]*?<\|end\|>))+/i;
const CONTROL_TOKENS = /(?:<\|[^|>]+\|>\s*(?:assistant\s*(?=<\|))?)*/iy;
const COMMENTARY_HEADER = /commentary\s+to=(?:functions\.)?([\w.-]+)\s*(?:<\|[^|>]+\|>\s*)*(?:json\s*)?(?:<\|[^|>]+\|>\s*)*(?=\{)/iy;
const DIRECT_HEADER = /([A-Za-z_][\w.-]*)\s*(?=\{)/y;
const TAG_OPEN = /<tool_call>\s*(?=\{)/iy;
const TAG_CLOSE = /\s*(?:<\/tool_call>|$)/iy;
const CALL_KEYS = new Set(['name', 'arguments', 'parameters', 'id', 'type']);

/** End index (exclusive) of the balanced `{…}` starting at `start`, or -1. */
export function findJsonObjectEnd(text: string, start: number): number {
  if (text[start] !== '{') return -1;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return index + 1;
  }
  return -1;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * `{"name": …, "arguments": {…}}`; arguments may be a JSON string (OpenAI shape).
 * A call without arguments needs a mark of intent: the tag, or the key itself.
 * A bare `{"name": "view_file"}` is ordinary data and stays text.
 */
function parseNamedCall(value: Record<string, unknown> | null, tagged = false): TextToolCall | null {
  if (!value || typeof value.name !== 'string') return null;
  if (Object.keys(value).some(key => !CALL_KEYS.has(key))) return null;
  const raw = value.arguments ?? value.parameters;
  const empty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
  if (empty) {
    return tagged || 'arguments' in value || 'parameters' in value ? { name: value.name, arguments: {} } : null;
  }
  const args = typeof raw === 'string'
    ? parseObject(raw)
    : typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : null;
  return args ? { name: value.name, arguments: args } : null;
}

/**
 * Calls of a message made only of calls to `allowedNames`; otherwise `[]`.
 * Accepted: `<tool_call>{…}</tool_call>`, `{"name","arguments"}`,
 * `commentary to=name {…}` and `name {…}`.
 */
export function extractTextToolCalls(content: string, allowedNames: Iterable<string>): TextToolCall[] {
  const allowed = new Set(allowedNames);
  const text = content.replace(LEADING_REASONING, '').trim();
  const calls: TextToolCall[] = [];
  let position = 0;

  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = position;
    const found = pattern.exec(text);
    if (found) position = pattern.lastIndex;
    return found;
  };
  const readObject = (): Record<string, unknown> | null => {
    const end = findJsonObjectEnd(text, position);
    if (end < 0) return null;
    const value = parseObject(text.slice(position, end));
    position = end;
    return value;
  };

  while (position < text.length) {
    match(CONTROL_TOKENS);
    if (position >= text.length) break;
    let call: TextToolCall | null;
    if (match(TAG_OPEN)) {
      call = parseNamedCall(readObject(), true);
      if (!match(TAG_CLOSE)) return [];
    } else if (text[position] === '{') {
      call = parseNamedCall(readObject());
    } else {
      const name = (match(COMMENTARY_HEADER) ?? match(DIRECT_HEADER))?.[1];
      const args = name === undefined ? null : readObject();
      call = name !== undefined && args ? { name, arguments: args } : null;
    }
    if (!call || !allowed.has(call.name)) return [];
    calls.push(call);
    while (/\s/.test(text[position] ?? '')) position++;
  }
  return calls;
}

// Harmony prints its role name before the channel; the control tokens are gone here.
const TEXT_CALL_OPENINGS = ['<tool_call>', 'commentary to=', 'assistantcommentary to='];
/** First keys that make an object worth waiting for; ordinary JSON is shown at once. */
const CALL_OBJECT_OPENINGS = ['{"name"', '{"arguments"', '{"parameters"', '{"type":"function"', '{"id":"'];
/** `view_file {`: a lone lower-case word is held until the next one starts. */
const DIRECT_OPENING = /^[a-z_][\w.-]*\s*(?:\{[\s\S]*)?$/;

/**
 * Whether a message that starts like this can still turn out to be calls only.
 * Used while streaming, to keep a raw call off the screen until it is known.
 */
export function mayBecomeTextToolCall(textSoFar: string): boolean {
  const text = textSoFar.trimStart();
  const lower = text.toLowerCase();
  const compact = lower.replace(/^\{\s+/, '{').replace(/^(\{"\w+")\s*(:?)\s*/, '$1$2');
  const matches = (value: string) => (opening: string) => opening.startsWith(value) || value.startsWith(opening);
  return TEXT_CALL_OPENINGS.some(matches(lower)) || CALL_OBJECT_OPENINGS.some(matches(compact)) || DIRECT_OPENING.test(text);
}
