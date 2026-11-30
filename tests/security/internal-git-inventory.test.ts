import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeGitCommand } from '../../src/utils/git-safety.js';

function files(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const name = join(root, entry.name);
    return entry.isDirectory() ? files(name) : /\.tsx?$/.test(name) ? [name] : [];
  });
}

function inspectSource(file: string, text: string): { checked: number; unguarded: string[] } {
  // A literal can spell "git" with escapes, so keep those sources eligible.
  if (!text.includes('git') && !text.includes('\\')) return { checked: 0, unguarded: [] };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const unguarded: string[] = [];
  let checked = 0;
  const literal = (node?: ts.Expression): string => node && ts.isStringLiteralLike(node) ? node.text
    : node && ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map(span => '__VALUE__' + span.literal.text).join('') : '';
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && /exec|spawn|run.*command|shell|capture/i.test(node.expression.getText(source))) {
      const first = node.arguments[0];
      const command = literal(first);
      const location = () => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
      if (/^git(?:\s|$)/.test(command)) {
        checked++;
        if (command !== 'git' || !node.arguments[1]?.getText(source).startsWith('withGitSafety(')) unguarded.push(location());
      }
      if (first && ts.isCallExpression(first) && first.expression.getText(source) === 'safeGitCommand') {
        checked++;
        const wrapped = literal(first.arguments[0]);
        // A wrapper is insufficient: validate the shell syntax of literal/template commands too.
        // Dynamic arguments are checked by safeGitCommand at runtime.
        if (wrapped) {
          try { safeGitCommand(wrapped); } catch { unguarded.push(location()); }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { checked, unguarded };
}

describe('internal git call sites', () => {
  it('still examines escaped Git literals', () => {
    expect(inspectSource('fixture.ts', String.raw`execFileSync('g\x69t', ['status'])`).unguarded).toEqual(['fixture.ts:1']);
  });
  it('does not count a compound command as protected merely because it is wrapped', () => {
    expect(inspectSource('fixture.ts', 'execSync(safeGitCommand(`git add -A && git commit -m "${nickname}"`))').unguarded).toEqual(['fixture.ts:1']);
    expect(inspectSource('fixture.ts', `execSync(safeGitCommand('git log --grep="A && B"'))`).unguarded).toEqual([]);
  });
  it('every explicit subprocess invocation uses the shared guard and valid single-command syntax', () => {
    const results = [...files('src'), ...files('cowork/src/main')].map(file => inspectSource(file, readFileSync(file, 'utf8')));
    // Les chemins CLI interactif et headless partagent désormais huit appels auparavant dupliqués.
    expect(results.reduce((count, result) => count + result.checked, 0)).toBeGreaterThanOrEqual(195);
    expect(results.flatMap(result => result.unguarded)).toEqual([]);
  });
});
