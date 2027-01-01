import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// Keep each expression, including repeated uses in the same function. Moving a
// line is harmless. Adding a reader or changing its operands requires review.
function restrictions(file: string, text: string): string[] {
  if (!/path-comparison|restrictionPath/.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const uses: string[] = [];
  function visit(node: ts.Node, owner: string) {
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
      owner = node.name.getText(source);
    }
    if (ts.isStringLiteralLike(node) && /(?:^|\/)path-comparison(?:\.[cm]?[jt]s)?$/.test(node.text)) {
      const parent = node.parent;
      const bindings = ts.isImportDeclaration(parent) && parent.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) throw new Error(file + ': use a direct named import');
    }
    // isOutside also returns false on read errors. Only its positive uses
    // are reviewed, including the caller and operands in the same inventory.
    if (file === 'src/security/project-tool.ts' && ts.isIdentifier(node) && node.text === 'isOutside') {
      const call = node.parent;
      if (ts.isFunctionDeclaration(call) && call.name === node) return;
      if (!ts.isCallExpression(call) || call.expression !== node || !ts.isBinaryExpression(call.parent) ||
          ![ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(call.parent.operatorToken.kind)) {
        throw new Error(file + ': negated or indirect use of isOutside in ' + owner);
      }
      uses.push([file, owner, call.getText(source)].join('\t'));
    }
    if (ts.isIdentifier(node) && node.text === 'restrictionPath') {
      const parent = node.parent;
      if (file === 'src/security/path-comparison.ts' && ts.isFunctionDeclaration(parent) && parent.name === node) return;
      if (ts.isImportSpecifier(parent) && !parent.propertyName) return;
      if (!ts.isCallExpression(parent) || parent.expression !== node || !ts.isPropertyAccessExpression(parent.parent)) {
        throw new Error(file + ': indirect use of restrictionPath');
      }
      const access = parent.parent;
      const expression = ts.isCallExpression(access.parent) && access.parent.expression === access ? access.parent : access;
      uses.push([file, owner, expression.getText(source)].join('\t'));
    }
    ts.forEachChild(node, child => visit(child, owner));
  }
  visit(source, 'module');
  return uses;
}

it('limits wide comparisons to the reviewed restrictions', () => {
  const files = fs.readdirSync('src', { recursive: true, encoding: 'utf8' })
    .map(name => 'src/' + name.split(path.sep).join('/'))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file));
  const actual = files.flatMap(file => restrictions(file, fs.readFileSync(file, 'utf8'))).sort();
  const reviewed = fs.readFileSync('tests/security/path-restrictions.tsv', 'utf8').trimEnd().split(/\r?\n/);
  expect(actual).toEqual(reviewed);
});

it('counts another use even in a reviewed function and refuses indirect imports', () => {
  const code = "import { restrictionPath } from './path-comparison.js';";
  const call = 'restrictionPath(file).inside(root);';
  expect(restrictions('a.ts', code + call + call)).toHaveLength(2);
  const own = 'export function restrictionPath(file: string) {}';
  expect(restrictions('src/security/path-comparison.ts', own + call)).toHaveLength(1);
  expect(() => restrictions('a.ts', code.replace('restrictionPath', 'restrictionPath as wide'))).toThrow();
  expect(() => restrictions('a.ts', "import * as p from './path-comparison.js';")).toThrow();
  expect(() => restrictions('a.ts', code + 'const wide = restrictionPath;')).toThrow();
});
