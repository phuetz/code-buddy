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

export function explainEditMismatch(content: string, search: string): string {
  const lines = content.split(/\r?\n/);
  const expected = search.split(/\r?\n/).find(line => line.trim()) ?? '';
  const tokens = new Set(expected.trim().split(/\W+/).filter(Boolean));
  let best = 0;
  let bestScore = -1;
  // Linear bounded work; diagnostics must not add quadratic fuzzy matching on
  // a potentially huge file or return an unbounded source excerpt.
  for (let i = 0; i < lines.length; i++) {
    const candidate = lines[i] ?? '';
    const words = new Set(candidate.slice(0, 2000).trim().split(/\W+/).filter(Boolean));
    const common = [...tokens].filter(token => words.has(token)).length;
    const score = common / Math.max(1, tokens.size + words.size - common);
    if (score > bestScore) { best = i; bestScore = score; }
  }
  const actual = lines[best] ?? '';
  const indent = (line: string): string => JSON.stringify(line.match(/^[\t ]*/)?.[0] ?? '');
  const eol = (text: string): string => text.includes('\r\n') ? 'CRLF' : 'LF';
  return `Closest candidate: line ${best + 1} (source context for comparison)\n`
    + `Expected: ${JSON.stringify(expected.slice(0, 300))}\n`
    + `Actual:   ${JSON.stringify(actual.slice(0, 300))}\n`
    + `Indentation: requested ${indent(expected)}, file ${indent(actual)}. `
    + `Line endings: requested ${eol(search)}, file ${eol(content)}. `
    + `Read this region with view_file before retrying.`;
}
