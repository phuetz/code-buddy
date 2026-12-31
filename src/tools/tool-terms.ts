/**
 * Words that carry no intent. Dropped from queries and selector keywords: a French request
 * ("voir le contenu du fichier") otherwise spends half its weight on "le",
 * "du", which match whatever description happens to contain them.
 */
const QUERY_STOPWORDS = new Set([
  'can', 'from', 'faire', 'tes', 'mes', 'ses', 'sais',
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'd', 'l',
  'dans', 'sur', 'pour', 'avec', 'par', 'ce', 'cet', 'cette', 'ces',
  'mon', 'ton', 'son', 'notre', 'votre', 'leur', 'en', 'au', 'aux',
  'et', 'ou', 'qui', 'que', 'quoi', 'dont', 'est', 'sont',
  'je', 'tu', 'il', 'elle', 'nous', 'vous', 'ils', 'elles', 'ai', 'as', 'avait', 'moi', 'toi', 'nos', 'vos',
  'me', 'te', 'si', 'qu', 'ne', 'this', 'that', 'how', 'what', 'which', 'your', 'you', 'we', 'my', 'our',
  'do', 'did', 'does', 'have', 'it', 'the', 'an', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'is', 'are',
]);

/**
 * Tokenize text into searchable terms.
 */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export function queryTerms(text: string): string[] {
  const phrase = tokenize(text).join(' ')
    .replace(/\bwhat can (?:you|it) do\b/g, 'capabilities')
    .replace(/\b(?:que (?:sais tu|peux tu|savez vous|pouvez vous)|tu (?:sais|peux)|vous (?:savez|pouvez)) faire\b/g, 'capacites')
    // Keep "out" in phrasal verbs, without matching "check out" to speech.
    .replace(/\bout loud\b/g, 'loud')
    // A suffix alone is ambiguous ("comment header", "comment here").
    .replace(/\bcomment (?=(?:les?|la|l|s en|fonctionne|faire|utiliser|activer|lancer|modifier|connaitre)\b|[a-z]+(?:er|ir|re) (?:les?|la|un|une|des|du|ce|ces|cet|cette|mes|mon|plusieurs|en|sur)\b)/g, '');
  return phrase.split(' ').filter(term => (term === 'x' || term.length > 1) && !QUERY_STOPWORDS.has(term));
}

// Keep the original first. Only the first matching form scores in the selector.
export function termVariants(term: string): string[] {
  const forms = [term];
  if (term.length >= 4 && term.endsWith('s') && !['news', 'windows', 'temps'].includes(term)) {
    forms.push(term.slice(0, -1));
  }
  const verb = term.match(/^(.{3,}?)(?:ing|ed)$/);
  if (verb) {
    const stem = verb[1]!;
    forms.push(stem, stem + 'e');
    if (/([^aeiou])\1$/.test(stem)) forms.push(stem.slice(0, -1));
  }
  const french = term.replace(/(?:ez|ent)$/, 'er');
  if (french !== term) forms.push(french);
  return forms;
}
