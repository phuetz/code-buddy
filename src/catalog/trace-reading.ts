/**
 * Reading of a proof trace, shared by the import recipe
 * (`proof-qualification.ts`) and the catalogue reader (`status.ts`), so that a
 * candidate declared importable is read the same way once it is in
 * `docs/preuves/`.
 *
 * An effect must be shown by an output of the path, not merely requested, and
 * the trace must say which text is that output. Only the JSON values read at
 * the top level of the trace (the whole trace, or each value opening a line)
 * hold outputs. Raw text outside them (a terminal transcript, a log, a pasted
 * note) is tied to no output: nothing in it tells what a program printed from
 * what was typed (an unusual prompt, a terminal without CR-LF, keys typed
 * ahead). A text output becomes readable once the import recipe wraps it with
 * the report of the canonical recipe (`<trace>.recette.json`), which vouches
 * for its bytes and for the exit code of the command.
 *
 * Inside those values the output view walks the trace once, string by string:
 * the value of an input key (`command`, `prompt`, `request`…) and any object
 * written by the user, the system or the developer (`"role": "user"`, any
 * case) are removed at any depth; each JSON string is decoded and read again
 * the same way (JSON serialized inside a string, PTY capture nested in a
 * report), up to four levels, and a string left past the fourth is tied to no
 * output (nothing tells its input from its output); a value left open at the
 * end of a truncated trace is removed to the end; a shell or REPL prompt line,
 * and the input box of the terminal interface with its wrapped lines, are
 * removed at every level.
 *
 * A terminal capture is never read as an output. A terminal echoes what is
 * typed among what the programs print, and only the look of the prompt tells
 * one from the other: a title written before the prompt, an unusual prompt or
 * keys typed ahead defeat that reading. A text is a terminal capture when it
 * holds a CR-LF line break (the line discipline of a terminal writes one for
 * each new line) or an escape other than colour (title, cursor move, bracketed
 * paste), at any level: the whole trace, or one decoded JSON string. Such a
 * text shows nothing; the proof needs an output written elsewhere (a JSON
 * field outside the capture, a file read again), or stays unknown. Colour
 * alone is what a program also writes to a pipe: it is removed and the text
 * read. A CR-LF written for another reason (HTTP headers, a Windows program)
 * makes a capture too: the effect stays unknown rather than certified.
 */

/* eslint-disable no-control-regex -- terminal escapes are matched on purpose */
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ESCAPED_ANSI = /\\u001b\[[0-?]*[ -/]*[@-~]/g;
// Colour (SGR), the one escape a program also writes to a pipe (`FORCE_COLOR`, `--color=always`).
const COLOUR = /\u001b\[[0-9;:]*m/g;
// Operating system command (terminal title, link) and the other string commands, ended by BEL or ST (or the line).
const STRING_COMMAND = /\u001b[\]P_^X][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?/g;
// Any other escape: intermediate bytes, then one final byte (`ESC ( B`, `ESC 7`, `ESC =`, `ESC M`), and a lone bell.
const OTHER_ESCAPE = /\u001b[ -/]*[0-~]?|\u0007/g;
/* eslint-enable no-control-regex */

/** The text without terminal escapes: titles, colours, cursor moves. */
function withoutEscapes(text: string): string {
  return text.replace(STRING_COMMAND, '').replace(ANSI, '').replace(OTHER_ESCAPE, '');
}

/** What a terminal shows, the typed input mixed with the output: a CR-LF line break or an escape other than colour. */
function isTerminalCapture(text: string): boolean {
  return text.includes('\r\n') || text.replace(COLOUR, '').includes('\u001b');
}
const ELLIPSIS = /\s*(?:…|\.\.\.)\s*/;
// A shell or REPL prompt line echoes the command that was typed. The prompt opens the line, after an optional
// `(venv) `: `$`, `❯`, `PS>`, `>>>`; `user@host:dir$` or `user@host dir %` (`$`, `#`, `%`, `>`); `[user@host dir]$`;
// `PS C:\dir>`; `~/dir ❯`; `In [3]:`. A bare `#`, `%`, `>` or `»` stays output (Markdown heading, quoted mail, percentage).
const COMMAND_LINE = new RegExp('^[ \\t]*(?:\\([^()\\n]{1,40}\\)[ \\t]+)?(?:'
  + '\\$|❯|PS>|>>>'
  + '|[\\w.-]+@[\\w.-]+(?::[^\\s$#%>]*|[ \\t]+[^\\s$#%>]+)?[ \\t]?[$#%>]'
  + '|\\[[^\\]\\n]{1,80}\\][$#%>]'
  + '|PS[ \\t]+[^\\n>]{1,200}>'
  + '|[^\\s❯]{1,80}[ \\t]+❯'
  + '|In[ \\t]+\\[\\d+\\]:'
  + ')[ \\t].*$', 'gm');
// Input box of the Code Buddy terminal interface: the `│ ❯` line and the wrapped lines of the box that follow it.
const INPUT_BOX = /^[ \t]*│[ \t]*❯.*(?:\n[ \t]*│.*)*$/gm;
const INPUT_KEYS = new Set(['command', 'cmd', 'argv', 'args', 'arguments', 'prompt', 'input', 'stdin', 'params', 'request']);
const INPUT_ROLES = new Set(['user', 'system', 'developer']);
const STREAMS = ['stdout', 'stderr', 'stderrTail'] as const;
const REPORT_KEYS = [...STREAMS, 'stdoutSha256', 'stdoutBytes'];
const CONTROL_KEYS = new Set([...REPORT_KEYS, 'expected', 'missing', 'exitCode', 'exit_code', 'signal', 'capture']);
const TERMINAL_KEYS = new Set(['pty', 'ptyoutput', 'terminal', 'terminaloutput', 'transcript', 'saisieterminal']);
const MAX_DEPTH = 4;

export function isExecutionReport(record: Record<string, unknown>): boolean {
  return REPORT_KEYS.some((key) => Object.hasOwn(record, key))
    || Object.hasOwn(record, 'missing') || record.capture === 'pipe' || record.capture === 'pty'
    || record.pty === true || record.tty === true;
}

/** A report may veto the evidence with its own control fields. */
export function reportControlProblem(record: Record<string, unknown>): string | null {
  if (record.missing !== undefined && (!Array.isArray(record.missing) || record.missing.length > 0)) {
    return 'le relevé déclare des effets attendus manquants ou un champ missing illisible';
  }
  if (record.signal != null || record.error != null) return 'le relevé indique un signal ou une erreur de lancement';
  if (!Number.isInteger(record.exitCode)) return 'le relevé doit porter un code de sortie entier (exitCode)';
  return null;
}

/** A role whose entries are input to the path (user, system, developer), whatever its case and its blanks. */
export function isInputRole(value: unknown): boolean {
  return typeof value === 'string' && INPUT_ROLES.has(value.trim().toLowerCase());
}

function normalized(value: string): string {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Quotes are not part of an effect: `"status": "degraded"` shows « status: degraded ». */
function unquoted(value: string): string {
  return normalized(value.replace(/["'`«»“”]/g, ''));
}

/** Readable forms of the whole trace: as written, without terminal escapes, and with JSON escapes decoded up to four levels. */
function rawForms(content: string): string[] {
  const forms = [content, withoutEscapes(content)];
  let current = forms[1]!;
  for (let level = 0; level < MAX_DEPTH; level++) {
    const next = current.replace(ESCAPED_ANSI, '').replace(/\\n/g, '\n').replace(/\\[rt]/g, ' ')
      .replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms;
}

/**
 * End (exclusive) of the JSON string literal opening at `start`, or -1 when
 * the quote opens no literal: a raw new line ends the line before any closing
 * quote (JSON strings hold no raw new line), or the text ends.
 */
function literalEnd(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') { index++; continue; }
    if (char === '"') return index + 1;
    if (char === '\n') return -1;
  }
  return -1;
}

/** End (exclusive) of the JSON value starting at `start`, or `text.length` when it is left open. */
function valueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') {
    const end = literalEnd(text, start);
    return end < 0 ? text.length : end;
  }
  if (first === '{' || first === '[') {
    let depth = 0;
    for (let index = start; index < text.length; index++) {
      const char = text[index];
      if (char === '"') {
        const end = literalEnd(text, index);
        if (end > 0) index = end - 1;
        continue;
      }
      if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') {
        depth--;
        if (depth === 0) return index + 1;
      }
    }
    return text.length;
  }
  const scalar = /^[^,}\]\r\n]*/.exec(text.slice(start));
  return start + (scalar?.[0].length ?? 0);
}

// The escapes of a string that is not strict JSON (raw tab, `\x1b`, `\e`), decoded by hand in one pass.
const LOOSE_ESCAPE = /\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|033|.)/gsu;
const LOOSE_CHARS: Record<string, string> = { n: '\n', r: '\r', t: '\t', e: '\u001b', b: '\b', f: '\f' };

function decodedLiteral(literal: string): string {
  try {
    const value: unknown = JSON.parse(literal);
    if (typeof value === 'string') return value;
  } catch { /* not strict JSON: decode the usual escapes by hand */ }
  return literal.slice(1, -1).replace(LOOSE_ESCAPE, (_escape, code: string) => {
    if (code.length === 1) return LOOSE_CHARS[code] ?? code;
    return String.fromCharCode(code === '033' ? 0x1b : Number.parseInt(code.slice(1), 16));
  });
}

/** Index of the first non-blank character from `start`. */
function skipBlank(text: string, start: number): number {
  let index = start;
  while (index < text.length && /\s/.test(text[index]!)) index++;
  return index;
}

/**
 * End (exclusive) of the balanced JSON object or array opening at `start`, or
 * -1 when none closes before the end of the text or the shared budget of
 * scanned characters runs out. Brackets inside strings do not count.
 */
function balancedEnd(text: string, start: number, budget: { left: number }): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    if ((budget.left -= 1) < 0) return -1;
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/** A JSON value read at the top level of a trace: its text, terminal escapes removed, and its parsed value. */
export interface TopLevelValue {
  text: string;
  value: unknown;
}

/**
 * The JSON values at the top level of a trace, terminal escapes removed: the
 * whole trace, or each value opening a line (JSON Lines, a pretty-printed
 * document after a command line), and the text left outside them. A value that
 * does not parse (truncated, invalid) stays outside; one that never closes, or
 * a scan past four times the length of the trace (linear cost), leaves the rest
 * of the trace outside. Shared by the output view and by the reading of the
 * result of the path (`proof-rules.ts`), so both see the same values.
 */
export function topLevelValues(content: string): { values: TopLevelValue[]; outside: string[] } {
  const text = withoutEscapes(content);
  const values: TopLevelValue[] = [];
  const outside: string[] = [];
  let cursor = 0;
  const budget = { left: text.length * 4 };
  const lineStart = /^[ \t]*[{[]/gmu;
  for (let match = lineStart.exec(text); match; match = lineStart.exec(text)) {
    const start = match.index + match[0].length - 1;
    if (start < cursor) continue;
    const end = balancedEnd(text, start, budget);
    if (end < 0) break;
    let value: unknown;
    try { value = JSON.parse(text.slice(start, end)); } catch { continue; }
    values.push({ text: text.slice(start, end), value });
    outside.push(text.slice(cursor, start));
    cursor = end;
    lineStart.lastIndex = end;
  }
  outside.push(text.slice(cursor));
  return { values, outside };
}

/**
 * `text` rewritten by `rewrite` without breaking its JSON (the masking of
 * personal data). Each strict JSON string literal is decoded and rewritten with
 * the strings it holds, down to the fourth level as the reading decodes them,
 * then encoded again only when it changed: an unchanged literal keeps its bytes.
 * A literal that is not strict JSON, and the text between literals, are
 * rewritten as written. A quote that opens no literal leaves the rest of its
 * line as written text, since no later quote of the line can open one.
 */
export function rewriteStrings(text: string, rewrite: (value: string) => string, depth = 0): string {
  return text.split('\n').map((line) => {
    let out = '';
    let copied = 0;
    for (let quote = line.indexOf('"'); quote >= 0; quote = line.indexOf('"', copied)) {
      const end = literalEnd(line, quote);
      if (end < 0) break;
      out += rewrite(line.slice(copied, quote)) + rewrittenLiteral(line.slice(quote, end), rewrite, depth);
      copied = end;
    }
    return out + rewrite(line.slice(copied));
  }).join('\n');
}

function rewrittenLiteral(literal: string, rewrite: (value: string) => string, depth: number): string {
  let value: string;
  // A literal opens and closes with a quote: when it parses, it is a string.
  try { value = JSON.parse(literal) as string; } catch { return rewrite(literal); }
  const next = depth < MAX_DEPTH ? rewriteStrings(value, rewrite, depth + 1) : rewrite(value);
  return next === value ? literal : JSON.stringify(next);
}

/**
 * A JSON text without the echo of its input, strings decoded and read again;
 * terminal captures set aside in `captures`, strings past the fourth level in
 * `unlabeled`.
 */
function outputView(content: string, captures: string[], unlabeled: string[], depth: number): string {
  if (isTerminalCapture(content)) {
    captures.push(content);
    return ' ';
  }
  const text = withoutEscapes(content).replace(INPUT_BOX, ' ').replace(COMMAND_LINE, ' ');
  let out = '';
  // Open objects and arrays, with where they start in `out` and whether a user, system or developer wrote them.
  const frames: Array<{ start: number; input: boolean }> = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      const end = literalEnd(text, index);
      if (end < 0) { out += char; index++; continue; }
      const value = decodedLiteral(text.slice(index, end));
      const colon = skipBlank(text, end);
      if (text[colon] === ':') {
        const valueStart = skipBlank(text, colon + 1);
        if (TERMINAL_KEYS.has(value.toLowerCase())) {
          index = valueEnd(text, valueStart);
          captures.push(text.slice(valueStart, index));
          out += ' ';
          continue;
        }
        if (CONTROL_KEYS.has(value)) {
          index = valueEnd(text, valueStart);
          out += ' ';
          continue;
        }
        if (INPUT_KEYS.has(value)) {
          out += `${value}: null`;
          index = valueEnd(text, valueStart);
          continue;
        }
        if (value === 'role' && text[valueStart] === '"') {
          const roleEnd = literalEnd(text, valueStart);
          const top = frames[frames.length - 1];
          if (roleEnd > 0 && top && isInputRole(decodedLiteral(text.slice(valueStart, roleEnd)))) top.input = true;
        }
        out += value;
      } else if (depth < MAX_DEPTH) {
        out += outputView(value, captures, unlabeled, depth + 1);
      } else if (isTerminalCapture(value)) {
        captures.push(value);
        out += ' ';
      } else {
        // Past the fourth level a string is tied to no output: nothing tells the input it may hold from an output.
        unlabeled.push(withoutEscapes(value));
        out += ' ';
      }
      index = end;
      continue;
    }
    if (char === '{' || char === '[') {
      frames.push({ start: out.length, input: false });
    } else if ((char === '}' || char === ']') && frames.length) {
      const frame = frames.pop()!;
      if (frame.input) {
        out = `${out.slice(0, frame.start)}null`;
        index++;
        continue;
      }
    }
    out += char;
    index++;
  }
  // An object written by the user and left open by a truncated trace runs to the end.
  const open = frames.find((frame) => frame.input);
  return open ? out.slice(0, open.start) : out;
}

/** Execution reports expose only their captured process streams. */
function valueOutput(entry: TopLevelValue, captures: string[], unlabeled: string[]): string {
  const { value, text } = entry;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const report = value as Record<string, unknown>;
    if (isExecutionReport(report)) {
      if (isInputRole(report.role) || reportControlProblem(report)) return ' ';
      const streams = STREAMS.map((key) => report[key]).filter((stream): stream is string => typeof stream === 'string');
      if (report.capture === 'pipe' && report.pty !== true && report.tty !== true) {
        return streams.map((stream) => outputView(stream, captures, unlabeled, 1)).join(' ');
      }
      const rejected = report.capture === 'pty' || report.pty === true || report.tty === true ? captures : unlabeled;
      rejected.push(...streams);
      return ' ';
    }
  }
  return outputView(text, captures, unlabeled, 0);
}

/**
 * The outputs of a trace: its top-level JSON values read by `outputView`. The
 * raw text outside them, prompt lines and input box removed, goes to
 * `unlabeled`; a whole trace that is a terminal capture goes to `captures`.
 */
function traceOutput(content: string, captures: string[], unlabeled: string[]): string {
  if (isTerminalCapture(content)) {
    captures.push(content);
    return ' ';
  }
  const { values, outside } = topLevelValues(content);
  for (const part of outside) {
    const text = part.replace(INPUT_BOX, ' ').replace(COMMAND_LINE, ' ');
    if (text.trim()) unlabeled.push(text);
  }
  return values.map((value) => valueOutput(value, captures, unlabeled)).join(' ');
}

export interface TraceReading {
  /** Normalized forms of the whole trace. */
  all: string[];
  /** Normalized outputs: the top-level JSON values without the echo of the input. */
  output: string[];
  /** Normalized terminal captures of the trace, which show no output. */
  captured: string[];
  /** Normalized texts tied to no output: raw text outside the top-level JSON values, strings past the fourth level. */
  unlabeled: string[];
}

export function readTrace(content: string): TraceReading {
  const text = content.normalize('NFC');
  const captures: string[] = [];
  const unlabeled: string[] = [];
  const output = unquoted(traceOutput(text, captures, unlabeled));
  return {
    all: [...new Set(rawForms(text).map(unquoted))],
    output: [output],
    captured: captures.flatMap((capture) => rawForms(capture).map(unquoted)),
    unlabeled: unlabeled.map(unquoted).filter((part) => part.length > 0),
  };
}

/** An excerpt with an ellipsis is shown when each of its parts appears, in order. */
function showsIn(forms: string[], excerpt: string): boolean {
  const parts = excerpt.split(ELLIPSIS).map(unquoted).filter((part) => part.length > 0);
  if (parts.length === 0) return false;
  return forms.some((form) => {
    let from = 0;
    for (const part of parts) {
      const at = form.indexOf(part, from);
      if (at < 0) return false;
      from = at + part.length;
    }
    return true;
  });
}

export interface EffectCheck {
  /** Excerpts absent from the outputs of the trace. */
  missing: string[];
  /** Subset of `missing` found elsewhere in the trace: in the echoed input, in a terminal capture or in a text tied to no output. */
  inputOnly: string[];
  /** Subset of `inputOnly` found in a terminal capture. */
  inCapture: string[];
  /** Subset of `inputOnly`, outside `inCapture`, found in a text tied to no output (`TraceReading.unlabeled`). */
  unlabeled: string[];
}

export function checkEffects(reading: TraceReading, excerpts: string[]): EffectCheck {
  const missing = excerpts.filter((excerpt) => !showsIn(reading.output, excerpt));
  const inCapture = missing.filter((excerpt) => showsIn(reading.captured, excerpt));
  const unlabeled = missing.filter((excerpt) => !inCapture.includes(excerpt) && showsIn(reading.unlabeled, excerpt));
  const inputOnly = missing.filter((excerpt) => inCapture.includes(excerpt) || unlabeled.includes(excerpt) || showsIn(reading.all, excerpt));
  return { missing, inputOnly, inCapture, unlabeled };
}

export function traceShowsEffects(content: string, excerpts: string[]): boolean {
  return excerpts.length > 0 && checkEffects(readTrace(content), excerpts.map(normalized)).missing.length === 0;
}
