import { stripVTControlCharacters } from 'node:util';
import { filterSecretBoundary } from '../security/secret-boundary.js';
import { sanitizeToolResult } from '../utils/sanitize.js';

// The boundary handles runtime values and identifiable token formats. Preview
// rows also have context (field names, flags and CSV column labels).
const sensitiveField = /(?:api|private|access|signing|encryption|client|ssh)[_ -]?key|\b(?:key|jwt|bearer)\b|token|password|passwd|secret|credential|authorization|cookie|\b_?auth\b/i;
const field = `(?:${sensitiveField.source})`;
const assignment = new RegExp(
  String.raw`(${field}["']?\s*[:=]\s*|--${field}\s+|(?:^|\s)-u\s+(?=\S+:))`, 'gi',
);

// Reserve literal exceptions for translation labels and source identifiers.
// Punctuation alone cannot distinguish a passphrase from a slug.
function translationKey(value: string): boolean {
  return /^[a-z]{1,15}(?:\.[a-z]{1,15}){1,3}$/.test(value);
}

function languageColumn(column: string): boolean {
  const name = column.trim();
  if (name === 'id' || !/^[a-z]{2}(?:[-_][A-Z]{2})?$/.test(name)) return false;
  return Intl.DateTimeFormat.supportedLocalesOf(name.replace('_', '-')).length > 0;
}

function ordinaryKey(prefix: string, field: string, value: string): boolean {
  if (!/^key["']?\s*[:=]/.test(field)) return false;
  if (/\s$/.test(prefix) && /^\{\s*[a-zA-Z_$][\w$]{0,15}(?:\.[\w$]{1,16})*\s*\}/.test(value)) return true;
  const before = prefix.trimEnd();
  const variable = before.length < prefix.length && /\b(?:const|let|var)$/.test(before.slice(-6));
  if (variable && /^(?:[a-zA-Z_$][\w$]{0,15}(?:\.[\w$]{1,16})*|\x60\$\{\w+\}(?::\$\{\w+\})*\x60)\s*(?:[;,]|$)/.test(value)) return true;
  if (!variable && !/[{,]$/.test(prefix.replace(/["']$/, '').trimEnd())) return false;
  const literal = /^(["'\x60])([^"'\x60]*)\1\s*(?:[;,}]|$)/.exec(value);
  if (!literal) return false;
  const label = literal[2]!;
  if (variable) return literal[1] === '\x60' && /^(?:name|title|id)$/.test(label);
  const following = value.slice(literal[0].length);
  const sibling = /^\s*["']?([\w-]+)["']?\s*:/.exec(following)?.[1];
  if (!sibling) return false;
  return (translationKey(label) && languageColumn(sibling)) ||
    (sibling === 'label' && /^(?:id|name|title)$/.test(label));
}

// Split only after a recognizable public authority. Quotes, slashes, even a
// second scheme can be part of malformed user info. Keep those until the last @.
const publicHost = /^(?:[a-z\d-]+(?:\.[a-z\d-]+)+|(?:localhost|\[[\da-f:.]+\])(?::\d+)?)$/i;
function publicPath(path: string, suffix: string): boolean {
  return /^(?:\/[\w./-]*)?[/#]$/.test(path) ||
    (/^(?:\/(?:[\w.-]+\/)*|\/?\?[\w-]+=)[\w.+-]+$/.test(path) && /^@[\w-]+(?:\.[\w-]+)+/.test(suffix)) ||
    (/^\/(?:[\w.-]+\/)*(?:@[\w.-]+\/)?[\w.-]+$/.test(path) && /^@(?:v?\d|latest\b|next\b|beta\b|canary\b)/.test(suffix));
}

function maskUrlUserInfo(text: string): string {
  return text.replace(/:\/\/\S+/g, token => {
    const at = token.lastIndexOf('@');
    if (at < 0) return token;
    let start = 0;
    for (let next = token.indexOf('://', 3); next >= 0 && next < at; next = token.indexOf('://', next + 3)) {
      const preceding = token.slice(start + 3, next);
      const host = preceding.split(/[/?#'"]/, 1)[0]!;
      const previousAt = preceding.lastIndexOf('@');
      if (!publicHost.test(host) ||
          (previousAt >= 0 && !publicPath(preceding.slice(host.length, previousAt), preceding.slice(previousAt))) ||
          !/(?:['"],(?:["'][\w-]+["']:|\w+=)?['"]|[?&][\w-]+=)[a-z][\w+.-]*$/i.test(preceding)) break;
      start = next;
    }
    const prefix = token.slice(start + 3, at);
    const boundary = prefix.search(/[/?#'"]/);
    if (boundary >= 0 && publicHost.test(prefix.slice(0, boundary))) {
      const path = prefix.slice(boundary);
      // A quoted literal can end before a neighbouring JSON field, HTML
      // element or mailto link. Never exempt a subsequent URL's authority.
      if (!path.includes('://') && (
        /['"](?:,|>)/.test(path) ||
        publicPath(path, token.slice(at))
      )) return token;
    }
    return token.slice(0, start) + '://[REDACTED]' + token.slice(at);
  });
}

// Consume each declaration once, even on a minified line with many fields.
function declarationContext(text: string) {
  const tokens = text.matchAll(/\b(?:interface|type)\s+\w+|[{}]/g);
  let next = tokens.next().value;
  let pending = false;
  let inside = false;
  return (offset: number): boolean => {
    while (next && next.index < offset) {
      if (next[0] === '}') inside = pending = false;
      else if (next[0] === '{') {
        inside ||= pending;
        pending = false;
      } else pending = true;
      next = tokens.next().value;
    }
    const prefix = text.slice(0, offset).trimEnd();
    return inside || (prefix.length < offset && /\btype$/.test(prefix.slice(-5)));
  };
}

export function cleanPreviewValue(text: string): string {
  text = stripVTControlCharacters(text);
  if (text.includes('-----BEGIN') || text.includes('-----END')) text = maskKeyLines(text.split('\n')).join('\n');
  const safe = maskUrlUserInfo(sanitizeToolResult(filterSecretBoundary(text).value));
  let declaration: ReturnType<typeof declarationContext> | undefined;
  for (const match of safe.matchAll(assignment)) {
    const end = match.index + match[0].length;
    // Leave type annotations intact, but keep looking for a subsequent value.
    const value = safe.slice(end);
    if (ordinaryKey(safe.slice(0, match.index), match[0], value)) continue;
    const type = /^(?:string|number|boolean|unknown|[A-Z]\w*(?:Token|Password|Key)|Token|Password)(?:\[\])?\s*(?:[;,})]|$)/;
    if (type.test(value) && ((/^string\b/.test(value) && /:\s*$/.test(match[0])) ||
        (declaration ??= declarationContext(safe))(match.index))) continue;
    if (match[0].startsWith('--') && /^<(?:value|password|token|key)>(?:\s|$)/i.test(value)) continue;
    return safe.slice(0, end) + '[REDACTED]';
  }
  return safe;
}

export const privateLine = '[REDACTED:private_key]';
const keyDelimiter = /-----(BEGIN|END)[A-Z\d ]*PRIVATE KEY-----/g;

// Keep state across chunks, including a closing and opening fence on one line.
export function keyLineMasker(onUnmatchedEnd?: () => void): (line: string) => string {
  // A quoted opening fence may introduce real material. Without a closing
  // fence keep masking to EOF, including when the opening is in a comment.
  let seenBegin = false;
  let depth = 0;
  return line => {
    let hidden = depth > 0;
    for (const match of stripVTControlCharacters(line).matchAll(keyDelimiter)) {
      hidden = true;
      if (match[1] === 'BEGIN') {
        seenBegin = true;
        depth++;
      } else if (depth) depth--;
      else if (!seenBegin) onUnmatchedEnd?.();
    }
    return hidden ? privateLine : line;
  };
}

// A tail may start inside a key. Only closing fences before the first opening protect the prefix.
export function maskKeyLines(lines: string[]): string[] {
  let prefix = 0;
  let index = 0;
  const mask = keyLineMasker(() => { prefix = index; });
  const masked = lines.map(line => {
    const safe = mask(line);
    index++;
    return safe;
  });
  return masked.fill(privateLine, 0, prefix);
}

// A failed request can quote part of any private line, even if a public
// candidate scores higher. Keep the candidate visible but omit uncertain input.
export function editPreview(request: string, content: string, original = content) {
  const lines = maskKeyLines(content.split(/\r?\n/));
  const privateContent = lines.includes(privateLine) ||
    (original !== content && maskKeyLines(original.split('\n')).includes(privateLine));
  return { lines, request: privateContent ? privateLine : cleanPreviewValue(request) };
}

export function previewLines(content: string): string[] {
  return maskKeyLines(content.split('\n')).map(cleanPreviewValue);
}

// CSV parsers must see the original quotes and delimiters. Carry the block
// state across cells and rows before computing any statistics or previews.
export function maskKeyCells(rows: string[][]): void {
  const cells = maskKeyLines(rows.flat());
  let index = 0;
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const safe = cells[index++]!;
      // Keep masked headers distinct in structured results. Preserve the
      // original column policy without exposing the label or hiding other rows.
      if (row === rows[0] && safe === privateLine) {
        const label = ToolPreview.sensitiveColumn(row[i]!) ? 'private_key' : 'column';
        row[i] = '[REDACTED:' + label + ' ' + (i + 1) + ']';
      } else row[i] = safe;
    }
  }
}

export function previewPrefix(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

/** A bounded text view only. Never trim or mutate the caller's structured data. */
export class ToolPreview {
  static sensitiveColumn(name: string, value?: string, columns: readonly string[] = []): boolean {
    if (/^key$/i.test(name.trim())) {
      return !value || !translationKey(value) || !columns.some(languageColumn);
    }
    if (/^primary[-_ ]?key$/i.test(name.trim())) return !value || !/^\d{1,9}$/.test(value);
    return sensitiveField.test(name);
  }

  static readonly maxRows = 40;
  private readonly rows: string[] = [];
  private length = 0;
  private clipped = false;

  get atCapacity(): boolean {
    return this.clipped || this.rows.length >= ToolPreview.maxRows || this.length >= 3200;
  }

  // Separators inside a script name (auth:build) are not assignments.
  // Sanitize each component before joining it to the other fields.
  static packageLabel(name: string, script: boolean): string {
    if (!script || !/^[\w.-]+(?::[\w.-]+)+$/.test(name)) return cleanPreviewValue(name);
    const parts = name.split(':');
    if (parts.slice(0, -1).some(part => sensitiveField.test(part.replace(/(?:^|[-.])auth$/i, '')))) {
      return cleanPreviewValue(name);
    }
    return parts.map(cleanPreviewValue).join(':');
  }

  addPackageEntry(section: string, name: string, value: string): void {
    this.append([cleanPreviewValue(section), ToolPreview.packageLabel(name, section === 'scripts'), cleanPreviewValue(value)].join(' | '), false);
  }

  add(row: string): void {
    this.append(row, true);
  }

  private append(row: string, filter: boolean): void {
    if (this.rows.length >= ToolPreview.maxRows || this.length >= 3200) {
      this.clipped = true;
      return;
    }
    const safe = row.length > 65536 ? '[Long line omitted]' : (filter ? cleanPreviewValue(row) : row).replace(/[\r\n]+/g, ' ');
    if (row.length > 65536) this.clipped = true;
    const limit = Math.min(512, 3200 - this.length);
    const line = safe.length > limit ? previewPrefix(safe, limit) + '…' : safe;
    if (line !== safe) this.clipped = true;
    this.rows.push(line);
    this.length += line.length + 1;
  }

  render(summary: string, hint: string, limited = false): string {
    const header = cleanPreviewValue(summary).replace(/[\r\n]+/g, ' ');
    const lines = [header.length > 640 ? previewPrefix(header, 640) + '…' : header, ...this.rows];
    if (this.clipped || limited || header.length > 640) lines.push(`[Truncated or limit reached. ${hint}]`);
    return lines.join('\n');
  }
}
