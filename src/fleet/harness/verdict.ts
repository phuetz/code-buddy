/** Compatible with the reference verdicts.py, including historical headings. */
const WORDS = ['PRÊT À FUSIONNER', 'PRÊT À MONTRER', 'NON LIVRÉ', 'NON PRÊT',
  'À REPRENDRE', 'A REPRENDRE', 'À REJETER', 'PARTIELLEMENT', 'PARTIEL',
  'LIVRÉ', 'FUSIONNABLE', 'INTÉGRABLE', 'VALIDÉ', 'PUBLIABLE', 'EXPLOITABLE',
  'CONFIRMÉ', 'PRÊT', 'VENDABLE', 'SOUS RÉSERVE', 'SOUS RESERVE', 'RÉSERVES', 'RESERVES'];
const ALIASES: Record<string, string> = {
  'A REPRENDRE': 'À REPRENDRE', PARTIELLEMENT: 'PARTIEL',
  'SOUS RESERVE': 'SOUS RÉSERVE', RESERVES: 'RÉSERVES',
};
function word(line: string): string {
  const value = line.trim().replace(/^[*_` ]+|[*_` ]+$/g, '').toUpperCase();
  const match = WORDS.find(w => value.startsWith(w) && !/[\p{L}\p{N}_]/u.test(value[w.length] ?? ''));
  return match ? ALIASES[match] ?? match : '';
}
export function readVerdict(text: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r\n|\n|\r/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (marker) { fence = fence === marker ? undefined : fence ?? marker; continue; }
    if (!fence) lines.push(line);
  }
  for (const [i, line] of lines.entries()) {
    const heading = /^\s*#+\s*Verdict\b(?:\s+(?:global|final)\b)?(.*)/i.exec(line);
    if (heading) {
      const inline = (heading[1] ?? '').replace(/^[ :*—–-]+|[ :*—–-]+$/g, '');
      return word(inline || lines.slice(i + 1).find(l => l.trim()) || '');
    }
  }
  for (const line of lines) {
    const match = /^\s*(?:\*\*)?Verdict(?:\s+(?:global|final))?\s*[:—–-]\s*(.*)/i.exec(line);
    if (match && word(match[1] ?? '')) return word(match[1] ?? '');
  }
  return '';
}
export const POSITIVE_REVIEWS = new Set(['PRÊT', 'PRÊT À FUSIONNER', 'PRÊT À MONTRER',
  'FUSIONNABLE', 'INTÉGRABLE', 'VALIDÉ', 'PUBLIABLE', 'EXPLOITABLE', 'CONFIRMÉ', 'VENDABLE']);
export const NEGATIVE_REVIEWS = new Set(['NON PRÊT', 'À REPRENDRE', 'À REJETER',
  'PARTIEL', 'NON LIVRÉ', 'SOUS RÉSERVE', 'RÉSERVES']);
