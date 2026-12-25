/**
 * Cowork E7 — « une seule langue par écran » : lecture de ce qu'un utilisateur voit, et
 * détecteurs de l'autre langue. Utilisé par les tests de rendu fr/en d'App Studio.
 *
 * `readable` lit le texte ET les attributs `title`, `aria-label`, `placeholder`, `alt`.
 * Les mots-outils ne sont jamais ceux d'une phrase de l'autre langue par accident : un mot
 * d'une liste fermée, hors identifiants (`-`, `_` et `/` collent au mot : « serif/sans »), qui n'existe pas dans
 * l'autre langue.
 */
import { expect } from 'vitest';

/** Mots-outils anglais qu'aucune phrase française n'emploie. */
export const ENGLISH_FUNCTION_WORDS =
  /(?<![\p{L}_/-])(the|is|are|not|can|will|with|when|your|this|that|from|has|have|was|were|of|to|and|for|nothing|otherwise|locally|installed)(?![\p{L}_/-])/iu;
/** Mots-outils français qu'aucune phrase anglaise n'emploie. */
export const FRENCH_FUNCTION_WORDS =
  /(?<![\p{L}_/-])(le|la|les|des|une|du|de|pour|avec|sans|est|pas|dans|vous|votre|sur|cette|que|qui|aux)(?![\p{L}_/-])/iu;
/** Lettres et signes propres au français : absents d'un écran anglais. */
export const FRENCH_MARKS = /[àâäçéèêëîïôöûùüÿœæ«»]/i;

export function containsWord(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}])${escaped}(?![\\p{L}])`, 'u').test(haystack);
}

/** Texte visible + attributs lus par l'utilisateur ou par le lecteur d'écran. */
export function readable(root: Element, exclude: string[] = []): string[] {
  const clone = root.cloneNode(true) as Element;
  for (const testId of exclude) clone.querySelectorAll(`[data-testid="${testId}"]`).forEach((n) => n.remove());
  const out: string[] = [];
  const walker = clone.ownerDocument.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.trim();
    if (text) out.push(text);
  }
  for (const el of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
    for (const attr of ['title', 'aria-label', 'placeholder', 'alt']) {
      const value = el.getAttribute(attr);
      if (value) out.push(value);
    }
  }
  return out;
}

export const offenders = (strings: string[], forbidden: string[]): string[] =>
  forbidden.filter((needle) => strings.some((s) => containsWord(s, needle)));

/**
 * Une seule langue, deux garde-fous : la liste de ce qui s'affichait dans l'autre langue avant
 * la correction (la preuve que le test rougit), et le repérage de mots-outils (ce que la liste
 * oublie). Passer `forbiddenEnglish` / `forbiddenFrench` propres au composant testé.
 */
export function expectFrench(strings: string[], forbiddenEnglish: string[]): void {
  expect(offenders(strings, forbiddenEnglish)).toEqual([]);
  expect(strings.filter((s) => ENGLISH_FUNCTION_WORDS.test(s))).toEqual([]);
}
export function expectEnglish(strings: string[], forbiddenFrench: string[]): void {
  expect(offenders(strings, forbiddenFrench)).toEqual([]);
  expect(strings.filter((s) => FRENCH_MARKS.test(s))).toEqual([]);
  expect(strings.filter((s) => FRENCH_FUNCTION_WORDS.test(s))).toEqual([]);
}
