import ts from 'typescript';

// Runtime APIs and local process adapters. Keep package names separate from
// binding names: require(), createRequire(), dynamic imports and ESM can all
// rename the same capability.
const modules = /^(?:(?:node:)?(?:child_process|worker_threads|cluster|process)|node-pty|cross-spawn|execa|open|shelljs|tinyexec|zx|electron|electron-updater|tesseract\.js|(?:playwright|puppeteer)(?:-core)?|@browserbasehq\/stagehand|@modelcontextprotocol\/sdk\/client\/stdio(?:\.js)?|(?:.*\/)?(?:child-timeout|hook-process|host-command|killable-spawn)(?:\.[cm]?[jt]s)?)$/;
const callable = /^(?:open|cross-spawn|execa|tinyexec)$/;
const methods = /^(?:exec|execFile|execSync|execFileSync|execve|spawn|spawnTimed|runWindowsCommandSync|spawnSync|fork|Worker|ChildProcess|spawnHook|integrationCommand|integrationSearch|spawnKillable|execa|execaSync|execaCommand|execaCommandSync|execaNode|\$|openApp|StdioClientTransport|Stagehand|createWorker|launch|launchServer|launchPersistentContext|BrowserWindow|WebContentsView|openExternal|openPath|showItemInFolder|quitAndInstall|relaunch)$/;
const direct = /^(?:(?:childProcess|child_process|cp|runtime|Bun|pty|deps|options|process)\.)?(?:spawn|spawnHook|integrationCommand|integrationSearch|spawnTimed|spawnKillable|runWindowsCommandSync|spawnSync|execFile|execFileSync|execSync|execAsync|execFileAsync|execve|openModule\.default|Stagehand|StdioClientTransport|resolveYtdlp|runNpm|startStdio)$/;
const injected = /(?:^|\.)(?:(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|fork)(?:Impl|Fn)|spawn(?:Sync)?Process|doSpawn)$/;
const delegates = /(?:^|\.)(?:openExternal|openPath|showItemInFolder|quitAndInstall|relaunch|launchPersistentContext|launchServer|execve)$/;

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function property(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}

export function processLaunchers(source: ts.SourceFile, imports?: Set<string>) {
  const aliases = new Set<string>();
  const namespaces = new Map<string, string>();
  const strings = new Map<string, string>();
  const loaders = new Set(['require', 'import', 'module.require', 'process.getBuiltinModule']);
  const factories = new Set(['createRequire', 'module.createRequire']);
  const declarations: ts.Node[] = [];
  const objectMethods = new Set<string>();
  const text = (node: ts.Node) => node.getText(source);
  // The set of dependencies is closed, independently of call detection.
  // Also record how third-party process SDKs are loaded: adding another API
  // from a known SDK must trigger review even if its name is unfamiliar.
  const external = (name: string, node: ts.Node) => {
    if (/^(?:(?:node:)?(?:child_process|worker_threads|cluster|process)|@mariozechner\/pi-coding-agent|@browserbasehq\/stagehand|@modelcontextprotocol\/sdk\/client\/stdio(?:\.js)?|tesseract\.js|playwright(?:-core)?|node-pty|electron(?:-updater)?|open|cross-spawn|execa)$/.test(name)) {
      imports?.add('api ' + source.fileName + ' ' + text(node).replace(/\s+/g, ' '));
    }
    if (!name.startsWith('.') && !name.startsWith('/')) imports?.add('module ' + name);
  };
  function specifier(value: ts.Expression): string | undefined {
    const node = unwrap(value);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return strings.get(node.text);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = specifier(node.left), right = specifier(node.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
  }
  function isLoader(node: ts.Expression) {
    return loaders.has(text(node)) || (ts.isCallExpression(node) && factories.has(text(node.expression)));
  }
  function client(value: ts.Expression): string | undefined {
    const node = unwrap(value);
    if (ts.isIdentifier(node)) return namespaces.get(node.text);
    if (ts.isConditionalExpression(node)) return client(node.whenTrue) ?? client(node.whenFalse);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (/^(?:default|chromium|webkit|firefox|shell|utilityProcess|app|autoUpdater)$/.test(property(node) ?? '')) {
        return client(node.expression);
      }
    }
    if (!ts.isCallExpression(node)) return;
    if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch') {
      return client(node.expression.expression);
    }
    // Optional peer loaders also accept a module literal. Preserve that
    // conservative match even when a wrapper's name is not known here.
    if (!node.arguments[0]) return;
    const name = specifier(node.arguments[0]);
    if (name && modules.test(name)) return name;
  }
  function isLaunch(value: ts.Expression): boolean {
    const expr = unwrap(value);
    const name = text(expr);
    if (ts.isConditionalExpression(expr)) return isLaunch(expr.whenTrue) || isLaunch(expr.whenFalse);
    if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.CommaToken].includes(expr.operatorToken.kind)) return isLaunch(expr.left) || isLaunch(expr.right);
    if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === 'then' && client(expr.expression.expression)) {
      const fn = expr.arguments[0];
      if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
        if (!ts.isBlock(fn.body)) return isLaunch(fn.body);
        return fn.body.statements.some(statement => ts.isReturnStatement(statement) &&
          !!statement.expression && isLaunch(statement.expression));
      }
    }
    if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === 'bind') return isLaunch(expr.expression.expression);
    if (ts.isCallExpression(expr) && /promisify$/.test(text(expr.expression))) {
      return !!expr.arguments[0] && isLaunch(expr.arguments[0]);
    }
    if (direct.test(name) || aliases.has(name) || injected.test(name) || delegates.test(name)) return true;
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const key = property(expr);
      if (key && /^(?:call|apply|bind)$/.test(key)) return isLaunch(expr.expression);
      if (key && (objectMethods.has(key) || injected.test(key) || key === 'StdioClientTransport')) return true;
      if (key === 'launch' && !/^(?:this|entry)$/.test(text(expr.expression))) return true;
      if (key === 'createWorker' && /tesseract/i.test(source.text)) return true;
      const module = client(expr.expression);
      if (module && (ts.isElementAccessExpression(expr) || !key || methods.test(key) || (key === 'sync' && callable.test(module)))) return true;
    }
    if (/(?:^|\.)stagehand\.init$/.test(name)) return true;
    if (name === 'originalExecute' && source.text.includes('@mariozechner/pi-coding-agent')) return true;
    if (name === 'createWorker' && /tesseract/i.test(source.text)) return true;
    if (name === 'utilityProcess.fork' || name === 'cluster.fork' || name === 'Deno.Command') return true;
    const module = client(expr);
    return !!module && callable.test(module);
  }
  function bind(name: ts.BindingName, module: string) {
    if (ts.isIdentifier(name)) {
      namespaces.set(name.text, module);
      if (callable.test(module)) aliases.add(name.text);
    } else if (ts.isObjectBindingPattern(name)) {
      for (const binding of name.elements) {
        const key = (binding.propertyName ?? binding.name).getText(source).replace(/^['"]|['"]$/g, '');
        if (methods.test(key) || key === 'default') aliases.add(text(binding.name));
        if (!methods.test(key)) bind(binding.name, module);
      }
    }
  }
  function collect(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)) {
      const module = node.moduleSpecifier.text;
      if (ts.isExportDeclaration(node)) {
        if (!node.isTypeOnly) external(module, node);
        if (!node.isTypeOnly && modules.test(module)) imports?.add('re-export ' + source.fileName + ' ' + module);
      } else if (!node.importClause?.isTypeOnly) {
        external(module, node);
        const names = node.importClause?.namedBindings;
        if (/^(?:node:)?module$/.test(module) && names && ts.isNamedImports(names)) {
          for (const spec of names.elements) {
            if ((spec.propertyName ?? spec.name).text === 'createRequire') factories.add(spec.name.text);
          }
        }
        if (modules.test(module)) {
          if (node.importClause?.name) bind(node.importClause.name, module);
          if (names && ts.isNamespaceImport(names)) namespaces.set(names.name.text, module);
          if (names && ts.isNamedImports(names)) for (const spec of names.elements) {
            if (spec.isTypeOnly) continue;
            const key = (spec.propertyName ?? spec.name).text;
            if (methods.test(key)) aliases.add(spec.name.text);
            else bind(spec.name, module);
          }
        }
      }
    }
    if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      const arg = node.moduleReference.expression;
      if (ts.isStringLiteralLike(arg)) {
        external(arg.text, node);
        if (modules.test(arg.text)) bind(node.name, arg.text);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const init = unwrap(node.initializer);
      if (ts.isCallExpression(init) && factories.has(text(init.expression))) loaders.add(node.name.text);
      if (ts.isStringLiteralLike(init) && ts.isVariableDeclarationList(node.parent) &&
          (node.parent.flags & ts.NodeFlags.Const)) strings.set(node.name.text, init.text);
    }
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) ||
        ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ||
        ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
        ts.isCallExpression(node)) declarations.push(node);
    ts.forEachChild(node, collect);
  }
  collect(source);
  function assign(name: ts.BindingName | ts.Expression, value: ts.Expression) {
    const module = client(value);
    if (module && (ts.isIdentifier(name) || ts.isObjectBindingPattern(name))) bind(name, module);
    if (isLaunch(value)) aliases.add(text(name));
    const init = unwrap(value);
    if (ts.isIdentifier(name) && isLoader(init)) loaders.add(name.text);
    if (ts.isArrayBindingPattern(name) && ts.isCallExpression(init) && text(init.expression) === 'Promise.all' &&
        init.arguments[0] && ts.isArrayLiteralExpression(init.arguments[0])) {
      const entries = init.arguments[0].elements;
      name.elements.forEach((element, index) => {
        if (ts.isBindingElement(element) && entries[index]) assign(element.name, entries[index]);
      });
    }
  }
  // Hoisted imports and references in callbacks can occur after their use.
  let previous: number;
  do {
    previous = namespaces.size + aliases.size + objectMethods.size + loaders.size;
    for (const node of declarations) {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (isLoader(expr) && node.arguments[0]) {
          const name = specifier(node.arguments[0]);
          if (name !== undefined) external(name, node);
          if (!ts.isStringLiteralLike(unwrap(node.arguments[0]))) imports?.add('dynamic ' + source.fileName + ' ' + text(node).replace(/\s+/g, ' '));
        }
        if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'then') {
          const module = client(expr.expression);
          const fn = node.arguments[0];
          if (module && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[0]) {
            bind(fn.parameters[0].name, module);
          }
        }
      } else if (ts.isShorthandPropertyAssignment(node)) {
        if (isLaunch(node.name)) objectMethods.add(node.name.text);
      } else if (ts.isPropertyAssignment(node)) {
        if (isLaunch(node.initializer)) objectMethods.add(text(node.name));
      } else if (ts.isBinaryExpression(node)) assign(node.left, node.right);
      else if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node)) && node.initializer) {
        assign(node.name as ts.BindingName, node.initializer);
        const field = ts.isPropertyDeclaration(node) || ts.isParameter(node) && ts.isConstructorDeclaration(node.parent);
        if (field && isLaunch(node.initializer)) aliases.add('this.' + text(node.name));
      }
    }
  } while (previous !== namespaces.size + aliases.size + objectMethods.size + loaders.size);
  return isLaunch;
}
