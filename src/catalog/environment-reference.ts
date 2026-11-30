/** Static, value-free reference of literal environment reads in shipped sources. */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface EnvironmentRead {
  name: string;
  sources: Array<{ file: string; line: number }>;
}

function sourceFiles(root: string, directory: string): string[] {
  const dir = path.join(root, directory);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en')).flatMap(entry => {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(root, file);
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [file] : [];
  });
}

function stringLiteral(node: ts.Node | undefined): string | undefined {
  // `'NAME' as const` / `satisfies` keep a literal key (e.g. PROJECT_TRUST_ENV).
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node))) node = node.expression;
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

/** Direct process.env and explicit ProcessEnv/EnvLike parameters and aliases.
 * Local constant string keys are resolved; other computed keys are not guessed. This is a source inventory,
 * not proof that every feature or branch is enabled in a particular deployment.
 */
export function collectEnvironmentReads(root: string): EnvironmentRead[] {
  const entries = new Map<string, EnvironmentRead>();
  for (const file of sourceFiles(root, 'src')) {
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    type Binding = ts.VariableDeclaration | ts.ParameterDeclaration;
    const bindings = new Map<ts.Node, Map<string, Binding>>();
    const isProcessEnv = (node: ts.Node): boolean => ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression) && node.expression.text === 'process' && node.name.text === 'env';
    const gatherBindings = (node: ts.Node): void => {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
        let scope: ts.Node = node.parent;
        while (scope.parent && !ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isFunctionLike(scope)) scope = scope.parent;
        const names = bindings.get(scope) ?? new Map<string, Binding>();
        names.set(node.name.text, node);
        bindings.set(scope, names);
      }
      ts.forEachChild(node, gatherBindings);
    };
    gatherBindings(source);
    const bindingOf = (node: ts.Identifier): Binding | undefined => {
      for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
        const binding = bindings.get(scope)?.get(node.text);
        if (binding) return binding;
      }
      return undefined;
    };
    const isEnvType = (type: ts.TypeNode): boolean => {
      if (ts.isParenthesizedTypeNode(type)) return isEnvType(type.type);
      if (ts.isUnionTypeNode(type)) return type.types.some(isEnvType);
      return ts.isTypeReferenceNode(type) && /^(?:NodeJS\.)?ProcessEnv$|^EnvLike$/.test(type.typeName.getText(source));
    };
    const isEnv = (node: ts.Node, seen = new Set<Binding>()): boolean => {
      if (isProcessEnv(node)) return true;
      // `options.env ?? process.env` and `env || process.env` alias the environment.
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isEnv(node.left, seen) || isEnv(node.right, seen);
      if (ts.isParenthesizedExpression(node)) return isEnv(node.expression, seen);
      if (!ts.isIdentifier(node)) return false;
      const binding = bindingOf(node);
      if (!binding || seen.has(binding)) return false;
      seen.add(binding);
      if (ts.isParameter(binding) && binding.type && isEnvType(binding.type)) return true;
      return binding.initializer !== undefined && isEnv(binding.initializer, seen);
    };
    const literalKey = (node: ts.Node): string | undefined => {
      if (!ts.isIdentifier(node)) return stringLiteral(node);
      const binding = bindingOf(node);
      return binding && ts.isVariableDeclaration(binding) && ts.isVariableDeclarationList(binding.parent)
        && (binding.parent.flags & ts.NodeFlags.Const) ? stringLiteral(binding.initializer) : undefined;
    };
    const add = (name: string | undefined, node: ts.Node): void => {
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
      const location = { file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 };
      const existing = entries.get(name);
      if (!existing) entries.set(name, { name, sources: [location] });
      else if (!existing.sources.some(item => item.file === file && item.line === location.line)) existing.sources.push(location);
    };
    const visit = (node: ts.Node): void => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isEnv(node.expression)) {
        const parent = node.parent;
        const writeOnly = (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
          || ts.isDeleteExpression(parent);
        if (!writeOnly) add(ts.isPropertyAccessExpression(node) ? node.name.text : literalKey(node.argumentExpression), node);
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isEnv(node.initializer)) {
        for (const element of node.name.elements) {
          if (element.dotDotDotToken) continue;
          const key = element.propertyName ?? element.name;
          add(ts.isIdentifier(key) ? key.text : stringLiteral(key), element);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

export const ENV_REFERENCE_START = '<!-- BEGIN GENERATED ENV READS -->';
export const ENV_REFERENCE_END = '<!-- END GENERATED ENV READS -->';
export function renderEnvironmentReads(entries: EnvironmentRead[], sourceBase: string): string {
  const lines = [ENV_REFERENCE_START, '## Lectures littérales générées depuis le code', '',
    'Reproduire : `npx tsx scripts/generate-environment-reference.ts` ; vérifier sans écrire : même commande avec `--check`.', '',
    'Périmètre : sources de `src/`, lectures littérales de `process.env`, alias directs et paramètres typés `ProcessEnv`/`EnvLike` ; clés définies par une constante chaîne locale incluses. Les clés calculées dynamiquement et les environnements des programmes externes ne sont pas énumérés. Les références indiquent une lecture déclarée ; elles ne prouvent pas que sa branche est activée. Aucune valeur d’environnement n’est lue pour générer cette liste.', '',
    `Variables distinctes trouvées : **${entries.length}** (calculées par la commande ci-dessus).`, '',
    '| Variable | Sources de lecture |', '| --- | --- |'];
  for (const entry of entries) {
    lines.push(`| \`${entry.name}\` | ${entry.sources.map(source => `[${source.file}:${source.line}](${sourceBase}${source.file}#L${source.line})`).join(', ')} |`);
  }
  return [...lines, ENV_REFERENCE_END].join('\n');
}
