import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { listSourceFiles } from '../../scripts/check-no-hardcoded-models.js';
import { isChatGptSubscriptionModel } from '../../src/providers/chatgpt-models.js';
import { isChatGptSubscriptionModel as purePolicy } from '../../src/providers/chatgpt-subscription-model.js';

function localClassifiers(file: string, source: string): string[] {
  // Every matching identifier contains this prefix, including case variants.
  if (!/isChatGpt/i.test(source)) return [];
  const names: string[] = [];
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  function visit(node: ts.Node): void {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
      || ts.isMethodDeclaration(node) || ts.isVariableDeclaration(node))
      && node.name && /^isChatGpt.*Model$/i.test(node.name.getText(ast))) {
      names.push(node.name.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return names;
}

describe('single ChatGPT subscription policy', () => {
  it('re-exports the same function and loads policy only from the validated data module', () => {
    expect(isChatGptSubscriptionModel).toBe(purePolicy);
    const source = readFileSync(resolve(import.meta.dirname,
      '../../src/providers/chatgpt-subscription-model.ts'), 'utf8');
    const ast = ts.createSourceFile('policy.ts', source, ts.ScriptTarget.Latest, true);
    expect(ast.statements.filter(ts.isImportDeclaration).map(node => node.moduleSpecifier.getText(ast)))
      .toEqual(["'../config/chatgpt-subscription-data.js'"]);
  });
  it.each(['gpt-5.2', 'gpt-5.5-thinking', 'gpt-5.6-luna', 'gpt-6.1-terra',
    'gpt-6.2-sol', 'gpt-6.2-astra',
    'o1', 'codex', 'codex-1', 'codex-mini-latest', 'vendor-codex', ' CODEX '])(
    'retains the canonical classification for %s', model => {
      expect(isChatGptSubscriptionModel(model)).toBe(true);
    },
  );
  it.each(['', 'gpt-5', 'gpt-5.1', 'gpt-5.4', 'o9-preview', 'gpt-6.99', 'gpt-4o', 'gpt-50', 'gpt-60', 'o10', 'qwen3:4b', 'grok-code-fast-1'])(
    'does not classify %s as ChatGPT', model => {
      expect(isChatGptSubscriptionModel(model)).toBe(false);
    },
  );
  it('detects declarations, arrow functions and methods without matching comments or imports', () => {
    expect(localClassifiers('fixture.ts', `
      import { isChatGptSubscriptionModel } from './policy.js';
      // function isChatGptFakeModel() {}
      function isChatGptLocalModel() { return true; }
      function ISCHATGPTUpperModel() { return true; }
      const isChatGptArrowModel = () => true;
      class X { isChatGptMethodModel() { return true; } }
    `)).toEqual(['isChatGptLocalModel', 'ISCHATGPTUpperModel', 'isChatGptArrowModel', 'isChatGptMethodModel']);
  });
  it('keeps all local isChatGpt…Model definitions in the shared reference module', () => {
    const root = resolve(import.meta.dirname, '../..');
    const definitions = listSourceFiles(root)
      .filter(file => file.startsWith('src/'))
      .flatMap(file => localClassifiers(file, readFileSync(resolve(root, file), 'utf8'))
        .map(name => `${file}:${name}`));
    expect(definitions).toEqual([
      'src/providers/chatgpt-subscription-model.ts:isChatGptSubscriptionModel',
    ]);
    expect(readFileSync(resolve(root, 'src/config/data/model-prices.json'), 'utf8'))
      .not.toContain('subscriptionModelIds');
  });
});
