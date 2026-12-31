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
  if (!/git/i.test(text) && !text.includes('\\')) return { checked: 0, unguarded: [] };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const unguarded: string[] = [];
  let checked = 0;
  function unwrap(node?: ts.Expression): ts.Expression | undefined {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
        ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
    return node;
  }
  function literal(node?: ts.Expression): string {
    node = unwrap(node);
    if (node && ts.isStringLiteralLike(node)) return node.text;
    return node && ts.isTemplateExpression(node)
      ? node.head.text + node.templateSpans.map(span => '__VALUE__' + span.literal.text).join('') : '';
  }
  const projectLaunchers = new Set(['projectToolCommand', 'runProjectTool', 'launch']);
  const gitProgram = /^git(?:\.exe)?$/i;

  function directGuard(node?: ts.Expression): boolean {
    return !!node && ts.isCallExpression(node) && !node.questionDotToken &&
      ts.isIdentifier(node.expression) && node.expression.text === 'withGitSafety';
  }

  function localDeclaration(id: ts.Identifier, enclosing = false) {
    for (let block = id.parent; block; block = block.parent) {
      if (!ts.isBlock(block) && !ts.isSourceFile(block) && !ts.isCaseOrDefaultClause(block)) continue;
      for (const statement of block.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        const declarations = statement.declarationList;
        const variable = declarations.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === id.text);
        if (variable) return { block, declarations, initializer: variable.initializer };
      }
      // Only expand the search for reporting, never to approve a guard.
      if (!enclosing) break;
    }
    return undefined;
  }

  // A launcher can check the host between preparing the arguments and passing them on.
  function isGuarded(list?: ts.Expression): boolean {
    if (!list || !ts.isIdentifier(list)) return directGuard(list);
    const local = localDeclaration(list);
    if (!local || !ts.isBlock(local.block) || !(local.declarations.flags & ts.NodeFlags.Const) ||
        !directGuard(local.initializer)) return false;
    const name = list.text;
    let uses = 0;
    function count(node: ts.Node): void {
      if (ts.isIdentifier(node) && node.text === name) uses++;
      ts.forEachChild(node, count);
    }
    count(local.block);
    return uses === 2;
  }

  // Recognize indirect Git lists for reporting, but require an inline list for approval.
  function startsWithGit(list?: ts.Expression): boolean {
    const seen = new Set<ts.Expression>();
    while (list && !seen.has(list)) {
      seen.add(list);
      list = unwrap(list);
      if (!list) return false;
      if (ts.isIdentifier(list)) list = localDeclaration(list, true)?.initializer;
      else if (ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) &&
          list.expression.name.text === 'concat') list = list.expression.expression;
      else if (ts.isArrayLiteralExpression(list)) {
        const first = list.elements[0];
        if (!first || !ts.isSpreadElement(first)) return gitProgram.test(literal(first));
        list = first.expression;
      } else return false;
    }
    return false;
  }

  function isProjectLauncher(expression: ts.Expression, followAlias = true): boolean {
    const callee = unwrap(expression);
    if (!callee) return false;
    if (ts.isPropertyAccessExpression(callee)) return projectLaunchers.has(callee.name.text);
    if (ts.isElementAccessExpression(callee)) return projectLaunchers.has(literal(callee.argumentExpression));
    if (!ts.isIdentifier(callee)) return false;
    if (projectLaunchers.has(callee.text)) return true;
    const alias = followAlias && localDeclaration(callee, true)?.initializer;
    return !!alias && isProjectLauncher(alias, false);
  }

  function visit(node: ts.Node): void {
    if (ts.isImportSpecifier(node) && node.propertyName && projectLaunchers.has(node.propertyName.text)) {
      projectLaunchers.add(node.name.text);
    }
    // project-tool.ts appends files after the list, outside withGitSafety.
    if (ts.isCallExpression(node)) {
      const [, list, files] = node.arguments;
      if (list && startsWithGit(list) && isProjectLauncher(node.expression)) {
        checked++;
        const spread = ts.isArrayLiteralExpression(list) && list.elements.length === 2 &&
          gitProgram.test(literal(list.elements[0])) && list.elements[1];
        if (!spread || !ts.isSpreadElement(spread) || !directGuard(spread.expression) ||
            (files && (!ts.isArrayLiteralExpression(files) || files.elements.length !== 0))) {
          unguarded.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
    }
    if (ts.isCallExpression(node) && /exec|spawn|run.*command|integrationCommand|shell|capture/i.test(node.expression.getText(source))) {
      const first = unwrap(node.arguments[0]);
      const command = literal(first);
      const location = () => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
      if (/^git(?:\.exe)?(?:\s|$)/i.test(command)) {
        checked++;
        if (!gitProgram.test(command) || !isGuarded(node.arguments[1])) unguarded.push(location());
      }
      if (first && ts.isCallExpression(first) && first.expression.getText(source) === 'safeGitCommand') {
        checked++;
        const wrapped = literal(first.arguments[0]);
        // A wrapper is insufficient: validate the shell syntax of literal/template commands too.
        // Dynamic arguments are checked by safeGitCommand at runtime.
        if (first.questionDotToken) unguarded.push(location());
        else if (wrapped) {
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
  it('checks both guarded and unguarded integration commands', () => {
    const calls = [
      "integrationCommand('git status', { cwd })",
      "integrationCommand(safeGitCommand('git branch --show-current'), { cwd })",
      "integrationCommand(safeGitCommand('git status && git log'), { cwd })",
    ];
    expect(inspectSource('fixture.ts', calls.join(';\n'))).toEqual({
      checked: 3, unguarded: ['fixture.ts:1', 'fixture.ts:3'],
    });
  });
  it('still examines escaped Git literals', () => {
    expect(inspectSource('fixture.ts', String.raw`execFileSync('g\x69t', ['status'])`).unguarded).toEqual(['fixture.ts:1']);
  });
  it('does not count a compound command as protected merely because it is wrapped', () => {
    expect(inspectSource('fixture.ts', 'execSync(safeGitCommand(`git add -A && git commit -m "${nickname}"`))').unguarded).toEqual(['fixture.ts:1']);
    expect(inspectSource('fixture.ts', `execSync(safeGitCommand('git log --grep="A && B"'))`).unguarded).toEqual([]);
  });
  it('accepts only an unchanged const for the guarded arguments', () => {
    const inspect = (body: string) => inspectSource('fixture.ts', `function f() {\n${body}\n}`).unguarded;
    expect(inspect("const safe = withGitSafety(args, root); check(); exec('git', safe);")).toEqual([]);
    expect(inspect("let safe = withGitSafety(args, root); exec('git', safe);")).toEqual(['fixture.ts:2']);
    expect(inspect("const safe = withGitSafety(args, root); safe.push(x); exec('git', safe);")).toEqual(['fixture.ts:2']);
    expect(inspect("const safe = args; exec('git', safe);")).toEqual(['fixture.ts:2']);
    expect(inspect("exec('git', safe);")).toEqual(['fixture.ts:2']);
  });
  it('checks Git started through project-tool.ts', () => {
    expect(inspectSource('fixture.ts', "runProjectTool(root, ['git', ...withGitSafety(args, root)])")).toEqual({ checked: 1, unguarded: [] });
    expect(inspectSource('fixture.ts', "launch(root, ['git', ...withGitSafety(args, names)])")).toEqual({ checked: 1, unguarded: [] });
    expect(inspectSource('fixture.ts', "runProjectTool(root, ['git', ...withGitSafety(args), '--ext-diff'])")).toEqual({ checked: 1, unguarded: ['fixture.ts:1'] });
    expect(inspectSource('fixture.ts', "projectToolCommand(root, ['git', 'log'])")).toEqual({ checked: 1, unguarded: ['fixture.ts:1'] });
  });
  it.each([
    "runProjectTool(root, ['git', ...withGitSafety(args).concat('--ext-diff')])",
    "launch(root, ['git', ...withGitSafety(args) && other])",
    "projectToolCommand(root, ['git', ...withGitSafety(args) ? other : []])",
    "runProjectTool(root, ['git', ...withGitSafety?.(args)])",
    "execFileSync('git', withGitSafety(args).concat('--ext-diff'))",
    "function f() { const safe = withGitSafety(args).concat('more'); spawn('git', safe); }",
    "const tool = ['git', 'log']; runProjectTool(root, tool)",
    "const tool = ['git', 'log']; function f() { runProjectTool(root, tool); }",
    "function f() { const tool = ['git', 'log']; if (ok) { runProjectTool(root, tool); } }",
    "switch (x) { case 1: const tool = ['git']; runProjectTool(root, tool); }",
    "const base = ['git']; runProjectTool(root, base.concat(args))",
    "runProjectTool(root, ['git'].concat('log').concat('--ext-diff'))",
    "runProjectTool(root, [...['git'], 'log'])",
    "runProjectTool(root, ['git', 'log'] as string[])",
    "runProjectTool(root, (['git', 'log']))",
    "runProjectTool(root, ['git', 'log'] satisfies string[])",
    "spawn('git' as const, args)",
    "spawn(('git'), args)",
    "(runProjectTool as typeof runProjectTool)(root, ['git', 'log'])",
    "const run = projectTool.runProjectTool; run(root, ['git', 'log'])",
    "const run = runProjectTool; run(root, ['git', 'log'])",
    "projectTool['runProjectTool'](root, ['git', 'log'])",
    "execSync(safeGitCommand?.('git status'))",
    "execSync((safeGitCommand?.('git status') as string))",
    "runProjectTool(root, ['git'].concat(args))",
    "projectTool.runProjectTool(root, ['git', 'log'])",
    "import { runProjectTool as run } from './project-tool.js'; run(root, ['git', 'log'])",
    "runProjectTool(root, ['git.exe', 'log'])",
    "spawn('GIT.EXE', args)",
    "runProjectTool(root, ['git', ...withGitSafety(args)], [file])",
  ])('reports an unguarded Git call in %s', code => {
    expect(inspectSource('fixture.ts', code)).toEqual({ checked: 1, unguarded: ['fixture.ts:1'] });
  });
  it('respects nearer declarations and stops at cyclic list aliases', () => {
    const calls = [
      "const tool = ['git']; function f() { const tool = ['npm']; runProjectTool(root, tool); }",
      "const a = b, b = a; runProjectTool(root, a)",
    ];
    expect(inspectSource('fixture.ts', calls.join(';\n'))).toEqual({ checked: 0, unguarded: [] });
  });
  it('accepts a direct guard with comments and ignores other programs', () => {
    const calls = [
      "runProjectTool(root, ['git', ... /* reviewed */ withGitSafety (args)], [])",
      "execFileSync('git', withGitSafety /* reviewed */ (args))",
      "runProjectTool(root, ['npm', 'run', 'git'])",
    ];
    expect(inspectSource('fixture.ts', calls.join(';\n'))).toEqual({ checked: 2, unguarded: [] });
  });
  it('every explicit subprocess invocation uses the shared guard and valid single-command syntax', () => {
    const results = [...files('src'), ...files('cowork/src/main')].map(file => inspectSource(file, readFileSync(file, 'utf8')));
    // Include the eight JSON-RPC and MCP launches routed through integrationCommand.
    expect(results.reduce((count, result) => count + result.checked, 0)).toBeGreaterThanOrEqual(200);
    expect(results.flatMap(result => result.unguarded)).toEqual([]);
  });
});
