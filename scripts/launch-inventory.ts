import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { pathToFileURL } from 'node:url';

// Inventory includes guarded calls and unrelated HTTP clients. A new call in an existing file must
// trigger review just as a new file does. Only production sources are scanned.
const launcher = /^(?:(?:childProcess|child_process|cp)\.)?(?:spawn|spawnSync|execFile|execFileSync|execSync|execAsync|execFileAsync|openModule\.default|shell\.openExternal|Stagehand|resolveYtdlp|runNpm)$/;

export interface Review {
  sites: string[];
  evidence: string[];
  checks: Set<string>[];
  lines: number[];
}

const processModule = /^(?:node:)?child_process$/;
const processMethod = /^(?:exec|execFile|execSync|execFileSync|spawn|spawnSync|fork)$/;
const control = /^(?:checkAutomaticNetwork|checkRequestAddress|checkGitNetwork|assertAddressAllowed|isLocalOnly|isLoopbackHostOrAddress|withGitSafety|safeGitCommand|codexLoginInteractive|xai\.beginLogin)$/;

// Inline callbacks belong to the enclosing operation. A separately declared
// helper (including a named variable) must have its own check.
function operation(node: ts.Node): ts.Node {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isSourceFile(parent)) return parent;
    if (!ts.isFunctionLike(parent)) continue;
    if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
        (ts.isCallExpression(parent.parent) || ts.isNewExpression(parent.parent))) continue;
    return parent;
  }
  return node;
}

function contains(scope: ts.Node, node: ts.Node): boolean {
  return scope.pos <= node.pos && scope.end >= node.end;
}

function inScope(guard: ts.Node, launch: ts.Node): boolean {
  if (operation(guard) !== operation(launch)) return false;
  for (let parent = guard.parent; parent; parent = parent.parent) {
    // A single conditional check has the same scope with or without braces.
    // Keep an unrelated boolean flag from certifying an unconditional launch.
    if (ts.isExpressionStatement(parent) && parent.expression === guard) {
      const arm = ts.isBlock(parent.parent) && parent.parent.statements.length === 1 ? parent.parent : parent;
      const branch = arm.parent;
      if (ts.isIfStatement(branch) && !contains(arm, launch)) {
        if (contains(branch, launch)) return false;
        const test = branch.expression;
        if (!ts.isBinaryExpression(test) && !ts.isCallExpression(test) &&
            !(ts.isCallExpression(guard) && guard.arguments.some(arg => arg.getText() === test.getText()))) return false;
        parent = branch;
        continue;
      }
    }
    if (ts.isBlock(parent) && ts.isTryStatement(parent.parent) && parent === parent.parent.tryBlock) {
      // A refused operation can also be translated into a failed result.
      const handler = parent.parent.catchClause?.block.statements.at(-1);
      if (handler && ts.isReturnStatement(handler) && handler.expression?.kind === ts.SyntaxKind.NullKeyword) return false;
      if (handler && (ts.isReturnStatement(handler) || ts.isThrowStatement(handler) ||
          (ts.isExpressionStatement(handler) && ts.isCallExpression(handler.expression) &&
          handler.expression.expression.getText() === 'fail'))) continue;
    }
    if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isFunctionLike(parent)) return contains(parent, launch);
  }
  return false;
}

const printer = ts.createPrinter({ removeComments: true });
function evidence(node: ts.Node, source: ts.SourceFile, launch: boolean): string {
  const owner = operation(node);
  const scope = ts.isFunctionLike(owner) ? owner.name?.getText(source) ??
    (ts.isVariableDeclaration(owner.parent) ? owner.parent.name.getText(source) : 'anonymous') : 'module';
  let target = node;
  if (!launch) {
    while (target.parent && !ts.isStatement(target) && !ts.isFunctionLike(target)) target = target.parent;
    if (ts.isIfStatement(target)) {
      target = ts.factory.updateIfStatement(target, target.expression, target.thenStatement, undefined);
    }
  }
  // Preserve the branch containing a check, without hashing sibling work.
  const branches: string[] = [];
  for (let cursor = node.parent; cursor && cursor !== owner; cursor = cursor.parent) {
    if (ts.isIfStatement(cursor) && !contains(cursor.expression, node)) {
      const arm = contains(cursor.thenStatement, node) ? 'then' : 'else';
      branches.push(arm + ' ' + printer.printNode(ts.EmitHint.Expression, cursor.expression, source));
    }
  }
  const normalized = ts.transform(target, [context => root => {
    const visit = (part: ts.Node): ts.Node => {
      if (ts.isObjectLiteralExpression(part)) {
        const properties = part.properties.filter(prop => !ts.isPropertyAssignment(prop) ||
          !((ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && ['timeout', 'maxBuffer'].includes(prop.name.text)));
        return ts.factory.updateObjectLiteralExpression(part, properties.map(prop => ts.visitEachChild(prop, visit, context)));
      }
      return ts.visitEachChild(part, visit, context);
    };
    return visit(root);
  }]);
  try { return [scope, ...branches].join(' ') + ' ' + printer.printNode(ts.EmitHint.Unspecified, normalized.transformed[0]!, source); }
  finally { normalized.dispose(); }
}

export function calls(file: string, code: string, review?: Review): string[] {
  const pattern = /\b(child_process|spawnImpl|fetch|fetchImpl|fetcher|doFetch|fetchFn|axios|OpenAI|Anthropic|GoogleGenerativeAI|WebSocket|https?|net|tls|dns|dgram|http2|undici|completeSimple|piSession|modelFetch|guardedModelFetch|integrationFetch|modelHttp|withModelTransport|checkRequestAddress|checkAutomaticNetwork|openai|ws|spawn|spawnSync|execFile|execFileSync|execSync|execAsync|execFileAsync|openModule|openExternal|Stagehand|resolveYtdlp|runNpm)\b/;
  if (!pattern.test(code)) return [];
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const guards: ts.CallExpression[] = [];
  const sites: ts.Node[] = [];
  const aliases = new Set<string>();
  const clients = new Set<string>();
  const networkModule = /^(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?|axios|undici|node-fetch|openai|@anthropic-ai\/sdk|ws)$/;
  function networkClient(node: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return networkClient(node.expression);
    if (ts.isConditionalExpression(node)) return networkClient(node.whenTrue) || networkClient(node.whenFalse);
    if (ts.isIdentifier(node)) return clients.has(node.text);
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'default') return networkClient(node.expression);
    if (!ts.isCallExpression(node) || !['require', 'import'].includes(node.expression.getText(source))) return false;
    const target = node.arguments[0];
    return !!target && ts.isStringLiteralLike(target) && networkModule.test(target.text);
  }
  const launchAliases = new Set<string>();
  const namespaces = new Set<string>();
  function processClient(node: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return processClient(node.expression);
    if (ts.isIdentifier(node)) return namespaces.has(node.text);
    const arg = ts.isCallExpression(node) && node.arguments[0];
    return !!arg && ts.isStringLiteralLike(arg) && processModule.test(arg.text);
  }
  function isLaunch(expr: ts.Expression): boolean {
    const name = expr.getText(source);
    if (ts.isParenthesizedExpression(expr)) return isLaunch(expr.expression);
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      return isLaunch(expr.left) || isLaunch(expr.right);
    }
    if (launcher.test(name) || launchAliases.has(name) || /(?:^|\.)spawnImpl$/.test(name)) return true;
    if (ts.isPropertyAccessExpression(expr)) return processClient(expr.expression) && processMethod.test(expr.name.text);
    if (ts.isElementAccessExpression(expr) && processClient(expr.expression)) return true;
    return false;
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && processModule.test(node.moduleSpecifier.text)) {
      const imports = node.importClause?.namedBindings;
      if (node.importClause?.name) namespaces.add(node.importClause.name.text);
      if (imports && ts.isNamespaceImport(imports)) namespaces.add(imports.name.text);
      if (imports && ts.isNamedImports(imports)) for (const spec of imports.elements) {
        if (processMethod.test((spec.propertyName ?? spec.name).text)) launchAliases.add(spec.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (processClient(node.initializer)) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        if (ts.isObjectBindingPattern(node.name)) for (const binding of node.name.elements) {
          if (processMethod.test((binding.propertyName ?? binding.name).getText(source))) launchAliases.add(binding.name.getText(source));
        }
      } else if (ts.isIdentifier(node.name) && (isLaunch(node.initializer) ||
        (ts.isCallExpression(node.initializer) && /promisify$/.test(node.initializer.expression.getText(source)) &&
          node.initializer.arguments[0] && isLaunch(node.initializer.arguments[0])))) launchAliases.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && networkClient(node.initializer)) {
      if (ts.isIdentifier(node.name)) {
        clients.add(node.name.text);
        aliases.add(node.name.text);
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const binding of node.name.elements) aliases.add(binding.name.getText(source));
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && /^(globalThis\.)?fetch$/.test(node.initializer.getText(source))) {
      aliases.add(node.name.getText(source));
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && networkModule.test(node.moduleSpecifier.text)) {
      const imports = node.importClause?.namedBindings;
      const name = node.importClause?.name;
      if (name) { clients.add(name.text); aliases.add(name.text); }
      if (imports && ts.isNamespaceImport(imports)) clients.add(imports.name.text);
      if (imports && ts.isNamedImports(imports)) for (const spec of imports.elements) {
        if (/^(?:request|get|connect|createConnection|fetch|lookup|WebSocket|OpenAI|Anthropic|GoogleGenerativeAI)$/.test((spec.propertyName ?? spec.name).text)) aliases.add(spec.name.text);
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = node.expression.getText(source);
      const root = name.split('.')[0]!;
      const member = ts.isPropertyAccessExpression(node.expression) && networkClient(node.expression.expression);
      const launch = isLaunch(node.expression);
      if (review && (launch || control.test(name))) {
        if (launch) {
          review.sites.push(name.replace(/\s+/g, ''));
          review.lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
          sites.push(node);
        } else if (ts.isCallExpression(node)) guards.push(node);
        review.evidence.push(evidence(node, source, launch));
      }
      if (launch || aliases.has(name) || ((member || clients.has(root)) && /\.(?:get|post|request|connect|createConnection|lookup|fetch|create|put|delete|patch|createSocket|resolve\w*|reverse|send)$/.test(name))
        || /^(?:completeSimple|piSession\.prompt|modelFetch|guardedModelFetch|integrationFetch|modelHttp\.(?:get|post)|withModelTransport|checkRequestAddress|checkAutomaticNetwork)$/.test(name)
        || /^(?:(?:globalThis|window|this|ctx|options|context|deps|runtime)\.)?(?:fetch|fetchImpl|doFetch|fetchFn|fetcher)$/.test(name)
        || /^(?:axios|https?|net|tls|dns(?:\.promises)?|undici)\.(?:get|post|request|connect|createConnection|lookup|fetch)$/.test(name)
        || /^\(.*\?\? (?:globalThis\.)?fetch\)$/.test(name)
        || (ts.isNewExpression(node) && /^(?:OpenAI|Anthropic|WebSocket|GoogleGenerativeAI)$/.test(name))) {
        names.push(name);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (review) for (const site of sites) {
    // Includes argument checks, which the AST visits after their enclosing call.
    const matches = guards.filter(guard => {
      if (!inScope(guard, site)) return false;
      if (contains(site, guard)) return true;
      if (guard.pos >= site.pos) return false;
      // A check used as an argument belongs only to that particular call.
      return !sites.some(other => contains(other, guard));
    });
    review.checks.push(new Set(matches.map(guard => guard.expression.getText(source))));
  }
  return names.sort();
}

export function inventory(dir: string, reviews: Map<string, Review>): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return inventory(file, reviews);
    if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(test|spec)\./.test(file)) return [];
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    const names = calls(file, fs.readFileSync(file, 'utf8'), review);
    if (review.sites.length) reviews.set(file, review);
    // An address check beside a raw client is not proof of control flow.
    const guarded = names.filter(name => /^(?:modelFetch|guardedModelFetch|integrationFetch|modelHttp\.|withModelTransport|checkRequestAddress|checkAutomaticNetwork)/.test(name));
    const launches = review.sites.slice().sort();
    const direct = names.filter(name => !guarded.includes(name) && !launches.includes(name.replace(/\s+/g, '')));
    return [
      ...(guarded.length ? ['guard ' + file + ' ' + guarded.join(' ')] : []),
      ...(launches.length ? ['launch ' + file + ' ' + launches.join(' ')] : []),
      ...(direct.length ? ['direct ' + file + ' ' + direct.join(' ')] : []),
    ];
  });
}

export function fingerprint(review: Review) {
  return createHash('sha256').update(JSON.stringify(review.evidence)).digest('hex').slice(0, 16);
}

export function checkReview(review: Review, row: string | undefined): string | undefined {
  if (!row) return 'missing review';
  const [signature, ...entries] = row.split(' ');
  if (entries.length !== review.sites.length) return 'unclassified launcher';
  for (const [i, name] of review.sites.entries()) {
    const entry = entries[i]!;
    if (!entry.startsWith(name + '=')) return 'launcher changed at ' + entry;
    const reason = entry.slice(name.length + 1);
    if (/^(?:L-(?:os|git|probe|files|media|helper)|P-(?:open|worker|command|project))$/.test(reason)) continue;
    if (!reason.startsWith('R-') || !review.checks[i]?.has(reason.slice(2))) return 'missing guard or reason at ' + entry + ' line ' + review.lines[i];
  }
  if (signature !== fingerprint(review)) return 'review changed calls or guards, new fingerprint ' + fingerprint(review);
}

export const updateCommand = 'node --import tsx scripts/launch-inventory.ts --update';
const catalogue = 'tests/security/launch-reviews.md';
export function checkLaunchers(reviews: Map<string, Review>, update = false): string[] {
  const contents = fs.readFileSync(catalogue, 'utf8');
  const rows = new Map<string, string>();
  const errors: string[] = [];
  for (const line of contents.split('\n').filter(line => /^(?:src|cowork)\//.test(line))) {
    const file = line.split(' ')[0]!;
    if (rows.has(file)) errors.push('duplicate review ' + file);
    rows.set(file, line.slice(file.length + 1));
  }
  const lines: string[] = [];
  for (const [file, review] of reviews) {
    const row = rows.get(file);
    const entries = row?.split(' ').slice(1) ?? [];
    const updated = [fingerprint(review), ...entries].join(' ');
    const issue = checkReview(review, update ? updated : row);
    if (issue) errors.push(file + ' ' + issue);
    lines.push(file + ' ' + updated);
    rows.delete(file);
  }
  errors.push(...rows.keys());
  if (update && !errors.length) {
    fs.writeFileSync(catalogue, contents.replace(/^`{3}text[\s\S]*?^`{3}/m, () =>
      ['```text', ...lines.sort(), '```'].join('\n')));
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reviews = new Map<string, Review>();
  const actual = [...inventory('src', reviews), ...inventory('cowork/src/main', reviews)].sort();
  const update = process.argv[2] === '--update';
  const errors = checkLaunchers(reviews, update);
  const file = 'tests/security/network-inventory.md';
  if (!errors.length && update) fs.writeFileSync(file, actual.join('\n') + '\n');
  if (actual.join('\n') !== fs.readFileSync(file, 'utf8').trim()) errors.push('Network inventory changed');
  if (errors.length) {
    console.error(errors.join('\n') + '\nReview the calls and classifications, then run ' + updateCommand);
    process.exitCode = 1;
  } else console.log('Reviewed launcher files:', reviews.size);
}
