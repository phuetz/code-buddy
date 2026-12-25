/** Hide the CLI accounting footer in messages saved by older engine builds.
 * Keep the stored transcript intact, and leave code examples alone.
 */
export function assistantDisplayText(text: string): string {
  if (/^[ \t]*(?:```|~~~)/m.test(text)) return text;
  return text.replace(
    /\s*\[tokens: [\d,]+ in \/ [\d,]+ out \| cost: \$\d+\.\d+\]\s*$/,
    '',
  );
}
