/** Static, value-free reference of environment reads in shipped sources and JSON config tables. */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface EnvironmentRead {
  name: string;
  sources: Array<{ file: string; line: number }>;
}

const ENV_PARAM_NAME = /^(?:env(?:ironment|Source)?|processEnv)$/i;
const ENV_READER_HELPERS = new Set([
  'readEnv',
  'readBooleanEnv',
  'readIntEnv',
  'setListProviderOption',
  'env',
  'envNum',
  'envInt',
  'envMs',
  'numericEnv',
  'truthyEnv',
  'conversationBudget',
  'envValue',
  'flagOn',
  'companionStore',
  'comfyDuration',
]);
const HELPER_ENV_NAME = /^(?:CODEBUDDY|BUDDY|OPENROUTER|COMFYUI|NOUS|AUXILIARY|GROK|OPENAI|ANTHROPIC|GEMINI|XAI|ELEVENLABS|CUSTOM_PROVIDER|SUPABASE)_[A-Z0-9_]+$/;
const UPPER_ENV_NAME = /^[A-Z][A-Z0-9_]{2,}$/;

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

function addEntry(entries: Map<string, EnvironmentRead>, name: string | undefined, file: string, line: number): void {
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
  const existing = entries.get(name);
  if (!existing) entries.set(name, { name, sources: [{ file, line }] });
  else if (!existing.sources.some(item => item.file === file && item.line === line)) {
    existing.sources.push({ file, line });
  }
}

function findJsonValueLine(lines: string[], value: string, startLine = 0): number {
  const needle = JSON.stringify(value);
  for (let i = startLine; i < lines.length; i++) {
    if (lines[i]?.includes(needle)) return i + 1;
  }
  return 1;
}

function collectJsonDataEnvTables(root: string, entries: Map<string, EnvironmentRead>): void {
  const registerJsonValues = (relFile: string, values: string[]): void => {
    const abs = path.join(root, relFile);
    if (!fs.existsSync(abs)) return;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/u);
    for (const val of values) {
      if (typeof val === 'string' && UPPER_ENV_NAME.test(val)) {
        addEntry(entries, val, relFile, findJsonValueLine(lines, val));
      }
    }
  };

  const clientRuntimePath = 'src/config/data/client-runtime.json';
  const clientRuntimeAbs = path.join(root, clientRuntimePath);
  if (fs.existsSync(clientRuntimeAbs)) {
    try {
      const data = JSON.parse(fs.readFileSync(clientRuntimeAbs, 'utf8')) as {
        locations?: { homeEnv?: string[] };
        env?: Record<string, string>;
        agentEnv?: Record<string, string>;
      };
      const lines = fs.readFileSync(clientRuntimeAbs, 'utf8').split(/\r?\n/u);
      const registerMap = (sectionKey: string, map: Record<string, string> | undefined): void => {
        if (!map) return;
        const sectionIdx = lines.findIndex(line => line.includes(`"${sectionKey}"`));
        for (const [k, v] of Object.entries(map)) {
          if (typeof v !== 'string' || !UPPER_ENV_NAME.test(v)) continue;
          const pairNeedle = `"${k}": "${v}"`;
          let lineNo = lines.findIndex((line, idx) => idx >= Math.max(0, sectionIdx) && line.includes(pairNeedle));
          if (lineNo < 0) lineNo = findJsonValueLine(lines, v, Math.max(0, sectionIdx)) - 1;
          addEntry(entries, v, clientRuntimePath, lineNo + 1);
        }
      };
      if (Array.isArray(data.locations?.homeEnv)) {
        registerJsonValues(clientRuntimePath, data.locations.homeEnv);
      }
      registerMap('env', data.env);
      registerMap('agentEnv', data.agentEnv);
    } catch {
      // Ignore malformed JSON in synthetic fixtures
    }
  }

  const advisorPath = 'src/config/data/advisor.json';
  const advisorAbs = path.join(root, advisorPath);
  if (fs.existsSync(advisorAbs)) {
    try {
      const data = JSON.parse(fs.readFileSync(advisorAbs, 'utf8')) as { api_key_env?: string };
      if (typeof data.api_key_env === 'string') registerJsonValues(advisorPath, [data.api_key_env]);
    } catch {
      // Ignore malformed JSON in synthetic fixtures
    }
  }

  const sessionCommandsPath = 'src/config/data/session-commands.json';
  const sessionCommandsAbs = path.join(root, sessionCommandsPath);
  if (fs.existsSync(sessionCommandsAbs)) {
    try {
      const data = JSON.parse(fs.readFileSync(sessionCommandsAbs, 'utf8')) as {
        locations?: { homeEnv?: string[] };
        providers?: Array<{ envVars?: string[] }>;
      };
      const vals: string[] = [];
      if (Array.isArray(data.locations?.homeEnv)) vals.push(...data.locations.homeEnv);
      if (Array.isArray(data.providers)) {
        for (const provider of data.providers) {
          if (Array.isArray(provider.envVars)) vals.push(...provider.envVars);
        }
      }
      registerJsonValues(sessionCommandsPath, vals);
    } catch {
      // Ignore malformed JSON in synthetic fixtures
    }
  }
}

/** Direct process.env, explicit ProcessEnv/EnvLike/named env Record parameters, env-reader helpers,
 * Zod env schemas, and JSON env tables in src/config/data/.
 * Local constant string keys and ternary keys are resolved; arbitrary computed keys are not guessed.
 * This is a source inventory, not proof that every feature or branch is enabled in a particular deployment.
 */
export function collectEnvironmentReads(root: string): EnvironmentRead[] {
  const entries = new Map<string, EnvironmentRead>();
  collectJsonDataEnvTables(root, entries);

  for (const file of sourceFiles(root, 'src')) {
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    type Binding = ts.VariableDeclaration | ts.ParameterDeclaration;
    const bindings = new Map<ts.Node, Map<string, Binding>>();
    const classEnvProps = new Set<string>();
    const zodObjectProps = new Map<string, Array<{ name: string; node: ts.Node }>>();

    const isProcessEnv = (node: ts.Node): boolean => ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression) && node.expression.text === 'process' && node.name.text === 'env';

    const isStringMapType = (type: ts.TypeNode): boolean => {
      if (ts.isParenthesizedTypeNode(type)) return isStringMapType(type.type);
      if (ts.isUnionTypeNode(type)) return type.types.some(isStringMapType);
      if (!ts.isTypeReferenceNode(type)) return false;
      const name = type.typeName.getText(source);
      if (name === 'Readonly' || name === 'Partial') {
        const inner = type.typeArguments?.[0];
        return inner !== undefined && isStringMapType(inner);
      }
      if (name !== 'Record') return false;
      const keyType = type.typeArguments?.[0]?.getText(source);
      const valType = type.typeArguments?.[1]?.getText(source).replace(/\s+/g, '');
      return keyType === 'string' && (valType === 'string|undefined' || valType === 'undefined|string' || valType === 'string');
    };

    const isEnvType = (type: ts.TypeNode, identifierName?: string): boolean => {
      if (ts.isParenthesizedTypeNode(type)) return isEnvType(type.type, identifierName);
      if (ts.isUnionTypeNode(type)) return type.types.some(part => isEnvType(part, identifierName));
      if (ts.isTypeReferenceNode(type) && /^(?:NodeJS\.)?ProcessEnv$|^EnvLike$/.test(type.typeName.getText(source))) {
        return true;
      }
      return identifierName !== undefined && ENV_PARAM_NAME.test(identifierName) && isStringMapType(type);
    };

    const gatherBindings = (node: ts.Node): void => {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
        let scope: ts.Node = node.parent;
        while (scope.parent && !ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isFunctionLike(scope)) scope = scope.parent;
        const names = bindings.get(scope) ?? new Map<string, Binding>();
        names.set(node.name.text, node);
        bindings.set(scope, names);

        // Track `const XSchema = z.object({ CODEBUDDY_...: ... })` for Zod env schema parsing
        if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
          const callee = node.initializer.expression;
          if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'object'
            && ts.isIdentifier(callee.expression) && callee.expression.text === 'z') {
            const firstArg = node.initializer.arguments[0];
            if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
              const props: Array<{ name: string; node: ts.Node }> = [];
              for (const prop of firstArg.properties) {
                if (ts.isPropertyAssignment(prop)) {
                  const propName = ts.isIdentifier(prop.name) ? prop.name.text : stringLiteral(prop.name);
                  if (propName && UPPER_ENV_NAME.test(propName)) props.push({ name: propName, node: prop.name });
                }
              }
              if (props.length > 0) zodObjectProps.set(node.name.text, props);
            }
          }
        }
      }
      if (ts.isPropertyDeclaration(node) && ts.isIdentifier(node.name) && ENV_PARAM_NAME.test(node.name.text)) {
        if ((node.type && isEnvType(node.type, node.name.text))
          || (node.initializer && isProcessEnv(node.initializer))) {
          classEnvProps.add(node.name.text);
        }
      }
      if (ts.isParameter(node) && ts.isIdentifier(node.name) && ENV_PARAM_NAME.test(node.name.text)
        && node.modifiers?.some(m => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ReadonlyKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword || m.kind === ts.SyntaxKind.PublicKeyword)) {
        if (node.type && isEnvType(node.type, node.name.text)) {
          classEnvProps.add(node.name.text);
        }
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

    const isEnv = (node: ts.Node, seen = new Set<Binding>()): boolean => {
      if (isProcessEnv(node)) return true;
      if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword
        && classEnvProps.has(node.name.text)) {
        return true;
      }
      // `options.env ?? process.env` and `env || process.env` alias the environment.
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isEnv(node.left, seen) || isEnv(node.right, seen);
      if (ts.isConditionalExpression(node)) return isEnv(node.whenTrue, seen) || isEnv(node.whenFalse, seen);
      if (ts.isParenthesizedExpression(node)) return isEnv(node.expression, seen);
      if (!ts.isIdentifier(node)) return false;
      const binding = bindingOf(node);
      if (!binding || seen.has(binding)) return false;
      seen.add(binding);
      if (ts.isParameter(binding) && binding.type && isEnvType(binding.type, binding.name.getText(source))) return true;
      return binding.initializer !== undefined && isEnv(binding.initializer, seen);
    };

    const literalKeys = (node: ts.Node): string[] => {
      while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
        node = node.expression;
      }
      if (ts.isConditionalExpression(node)) {
        return [...literalKeys(node.whenTrue), ...literalKeys(node.whenFalse)];
      }
      if (!ts.isIdentifier(node)) {
        const lit = stringLiteral(node);
        return lit ? [lit] : [];
      }
      const binding = bindingOf(node);
      if (binding && ts.isVariableDeclaration(binding) && ts.isVariableDeclarationList(binding.parent)
        && (binding.parent.flags & ts.NodeFlags.Const)) {
        const lit = stringLiteral(binding.initializer);
        return lit ? [lit] : [];
      }
      return [];
    };

    const add = (name: string | undefined, node: ts.Node): void => {
      if (!name) return;
      addEntry(entries, name, file, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    };

    const extractHelperEnvArgs = (arg: ts.Expression): void => {
      const lit = stringLiteral(arg);
      if (lit && HELPER_ENV_NAME.test(lit)) {
        add(lit, arg);
        return;
      }
      if (ts.isArrayLiteralExpression(arg)) {
        for (const el of arg.elements) {
          if (ts.isExpression(el)) extractHelperEnvArgs(el);
        }
      }
    };

    const visit = (node: ts.Node): void => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isEnv(node.expression)) {
        const parent = node.parent;
        const writeOnly = (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
          || ts.isDeleteExpression(parent);
        if (!writeOnly) {
          if (ts.isPropertyAccessExpression(node)) add(node.name.text, node);
          else for (const key of literalKeys(node.argumentExpression)) add(key, node);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isEnv(node.initializer)) {
        for (const element of node.name.elements) {
          if (element.dotDotDotToken) continue;
          const key = element.propertyName ?? element.name;
          add(ts.isIdentifier(key) ? key.text : stringLiteral(key), element);
        }
      }
      if (ts.isCallExpression(node)) {
        const calleeName = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : undefined;
        // Known env-reader helpers (`readEnv`, `readIntEnv`, `envNum`, `numericEnv`, etc.)
        if (calleeName && (ENV_READER_HELPERS.has(calleeName)
          || (calleeName === 'num' && file.endsWith('/elevenlabs-voice.ts')))) {
          for (const arg of node.arguments) extractHelperEnvArgs(arg);
        }
        // Zod env schema `.parse(env)` / `.safeParse(env)`
        if ((calleeName === 'parse' || calleeName === 'safeParse')
          && ts.isPropertyAccessExpression(node.expression)
          && ts.isIdentifier(node.expression.expression)
          && node.arguments[0] && isEnv(node.arguments[0])) {
          const props = zodObjectProps.get(node.expression.expression.text);
          if (props) {
            for (const prop of props) add(prop.name, prop.node);
          }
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
    'Périmètre : sources de `src/` et tables JSON de `src/config/data/`, lectures de `process.env`, alias directs, paramètres typés `ProcessEnv`/`EnvLike`/`Record<string, string | undefined>` nommés `env`, aides de lecture d’environnement, schémas Zod d’environnement et clés littérales (constantes locales et ternaires). Les clés calculées par préfixe dynamique et les environnements des programmes externes ne sont pas énumérés ici. Les références indiquent une lecture déclarée ; elles ne prouvent pas que sa branche est activée. Aucune valeur d’environnement n’est lue pour générer cette liste.', '',
    `Variables distinctes trouvées : **${entries.length}** (calculées par la commande ci-dessus).`, '',
    '| Variable | Sources de lecture |', '| --- | --- |'];
  for (const entry of entries) {
    lines.push(`| \`${entry.name}\` | ${entry.sources.map(source => `[${source.file}:${source.line}](${sourceBase}${source.file}#L${source.line})`).join(', ')} |`);
  }
  return [...lines, ENV_REFERENCE_END].join('\n');
}
