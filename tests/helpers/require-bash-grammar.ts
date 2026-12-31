import { createRequire } from 'node:module';

/** Exercise the native ABI too. Resolving a package alone does not load it. */
export function requireBashGrammar(): void {
  const load = createRequire(import.meta.url);
  try {
    const Parser = load('tree-sitter');
    new Parser().setLanguage(load('tree-sitter-bash'));
  } catch (cause) {
    throw new Error(
      'These tests require tree-sitter and tree-sitter-bash built for ' +
      process.platform + ' ' + process.arch + ' Node ' + process.version + '. ' + String(cause),
      { cause },
    );
  }
}
