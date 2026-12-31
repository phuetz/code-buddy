import { cleanPreviewValue, editPreview, previewPrefix } from '../tools/tool-preview.js';

/** Read-only evidence for failed or retried string replacements. */
export function hasAppliedBlock(content: string, oldText: string, newText: string): boolean {
  if (!newText || oldText === newText || content.includes(oldText)) return false;
  const index = content.indexOf(newText);
  if (index < 0 || content.indexOf(newText, index + 1) >= 0) return false;
  const before = oldText.split('\n');
  const after = newText.split('\n');
  // A fresh editor has no position history. Require unchanged complete lines
  // on both sides of the change, not merely newText somewhere in the file.
  return before.length >= 3 && after.length >= 3
    && Boolean(before[0]?.trim()) && Boolean(before.at(-1)?.trim())
    && before[0] === after[0] && before.at(-1) === after.at(-1);
}

export function explainEditMismatch(content: string, search: string, offset?: number): string {
  return editMismatchEvidence(content, search, offset).diagnostic;
}

// Break zero-word-overlap ties for a single misspelled identifier. This
// score is diagnostic only and never decides which bytes to edit or show.
function trigrams(text: string): Set<string> {
  const result = new Set<string>();
  for (let i = 2; i < text.length; i++) result.add(text.slice(i - 2, i + 1));
  return result;
}

export function editMismatchEvidence(content: string, search: string, offset?: number) {
  const lines = content.split(/\r?\n/);
  const expected = search.split(/\r?\n/).find(line => line.trim()) ?? '';
  const target = expected.trim().slice(0, 2000);
  const tokens = new Set(target.split(/\W+/).filter(Boolean));
  const fragments = tokens.size === 1 ? trigrams(target) : undefined;
  let bestOverlap = 0;
  let best = -1;
  // A recovered span can start on the preceding line's CRLF.
  let start = 0;
  if (offset !== undefined) {
    const first = content.slice(offset).search(/\S/);
    start = first < 0 ? lines.length : content.slice(0, offset + first).split('\n').length - 1;
  }
  let bestScore = -1;
  // Linear bounded work; diagnostics must not add quadratic fuzzy matching on
  // a potentially huge file or return an unbounded source excerpt.
  for (let i = start; i < lines.length; i++) {
    const candidate = lines[i]!.trim().slice(0, 2000);
    if (!candidate) continue;
    if (offset !== undefined) { best = i; break; }
    const words = new Set(candidate.split(/\W+/).filter(Boolean));
    const common = [...tokens].filter(token => words.has(token)).length;
    const score = common / Math.max(1, tokens.size + words.size - common);
    if (score > bestScore) { best = i; bestScore = score; }
    if (bestScore === 0 && fragments?.size) {
      const parts = trigrams(candidate);
      const hits = [...parts].filter(part => fragments.has(part)).length;
      const overlap = hits / (fragments.size + parts.size - hits);
      if (overlap > bestOverlap) { best = i; bestOverlap = overlap; }
    }
  }
  const actual = lines[best] ?? '';
  const { lines: masked, request } = editPreview(search, content);
  if (best < 0) return { diagnostic: 'No non-empty candidate line.', request };
  const shown = masked[best] ?? '';
  const requested = request.split(/\r?\n/).find(line => line.trim()) ?? '';
  const indent = (line: string): string => JSON.stringify(line.match(/^[\t ]*/)?.[0] ?? '');
  const eol = (text: string): string => text.includes('\r\n') ? 'CRLF' : 'LF';
  const diagnostic = `Closest candidate: line ${best + 1} (source context for comparison)\n`
    + `Expected: ${JSON.stringify(previewPrefix(cleanPreviewValue(requested), 300))}\n`
    + `Actual:   ${JSON.stringify(previewPrefix(cleanPreviewValue(shown), 300))}\n`
    + `Indentation: requested ${indent(expected)}, file ${indent(actual)}. `
    + `Line endings: requested ${eol(search)}, file ${eol(content)}. `
    + `Read this region with view_file before retrying.`;
  return { diagnostic, request };
}
