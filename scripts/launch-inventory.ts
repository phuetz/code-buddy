import { processLaunchers } from './process-launchers.js';
import { checkSources, updateSources } from './source-reviews.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { pathToFileURL } from 'node:url';

// Inventory includes guarded calls and unrelated HTTP clients. A new call in an existing file must
// trigger review just as a new file does. Only production sources are scanned.
export interface Review {
  sites: string[];
  lines: number[];
  // Unverified until the entire signed-off row has been checked.
  checks: Set<string>[];
  evidence: string[];
}

function digest(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

export function calls(file: string, code: string, review?: Review, imports?: Set<string>): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  // The whole source includes imports, enclosing functions, options and tables.
  if (review) review.evidence.push(file, digest(code));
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
  const isLaunch = processLaunchers(source, imports);
  function visit(node: ts.Node): void {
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
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const expression = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
      const name = expression.getText(source);
      const root = name.split('.')[0]!;
      const member = ts.isPropertyAccessExpression(expression) && networkClient(expression.expression);
      const launch = isLaunch(expression);
      if (review && launch) {
        review.sites.push(name.replace(/\s+/g, ''));
        review.lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
        review.checks.push(new Set());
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
  return names.sort();
}

export function inventory(dir: string, reviews: Map<string, Review>, imports?: Set<string>): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return inventory(file, reviews, imports);
    if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(test|spec)\./.test(file)) return [];
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    const names = calls(file, fs.readFileSync(file, 'utf8'), review, imports);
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

// These are the shared inputs of the current certificates. Add a dependency
// here before relying on it in a reason. No paths are read from the ledger.
const dependencies = ['src/providers/model-egress.ts', 'src/providers/loopback.ts', 'src/utils/git-safety.ts'];

export function fingerprint(review: Review, decisions = ''): string {
  const inputs = decisions.includes(' | ')
    ? dependencies.map(file => [file, digest(fs.readFileSync(file, 'utf8'))]) : [];
  return digest(JSON.stringify([review.evidence, review.sites, decisions, inputs]));
}

export function checkReview(review: Review, row: string | undefined): string | undefined {
  for (const checks of review.checks) checks.clear();
  if (!row) return 'missing review';
  if (review.evidence.length !== 2) return 'missing or ambiguous source';
  const space = row.indexOf(' ');
  const decisions = row.slice(space + 1);
  const [sites, ...reasons] = decisions.split(' | ');
  const entries = sites!.split(' ');
  if (space < 0 || entries.length !== review.sites.length) return 'unclassified launcher';
  const certified = new Map<number, string>();
  for (const [i, name] of review.sites.entries()) {
    const entry = entries[i]!;
    if (!entry.startsWith(name + '=')) return 'launcher changed at ' + entry;
    const status = entry.slice(name.length + 1);
    // U notes preserve earlier review decisions, including host exceptions.
    // They never grant a certificate, even if they name a real guard.
    if (/^U(?::[\w.+-]+)?$/.test(status)) continue;
    if ((status !== 'local' && status !== 'controlled') || !reasons.shift()?.trim()) {
      return 'missing status or reason at ' + entry + ' line ' + review.lines[i];
    }
    certified.set(i, status);
  }
  if (reasons.length) return 'unused reason';
  const expected = fingerprint(review, decisions);
  if (row.slice(0, space) !== expected) return 'review changed, verify before recording ' + expected;
  for (const [i, status] of certified) review.checks[i]!.add(status);
  return undefined;
}

export function checkModules(imports: Set<string>): string[] {
  const approved = new Set(fs.readFileSync('tests/security/launch-modules.md', 'utf8')
    .split(/\r?\n/).filter(line => /^(?:module|dynamic|api|re-export) /.test(line)));
  const errors = [...imports].filter(line => !approved.has(line)).map(line => 'unreviewed ' + line);
  for (const line of approved) if (!imports.has(line)) errors.push('stale ' + line);
  return errors;
}

export const updateCommand = 'node --import tsx scripts/launch-inventory.ts --update';
const catalogue = 'tests/security/launch-reviews.md';
export function checkLaunchers(reviews: Map<string, Review>): string[] {
  const contents = fs.readFileSync(catalogue, 'utf8');
  const rows = new Map<string, string>();
  const errors: string[] = [];
  for (const line of contents.split(/\r?\n/).filter(line => /^(?:src|cowork)\//.test(line))) {
    const file = line.split(' ')[0]!;
    if (rows.has(file)) errors.push('duplicate review ' + file);
    rows.set(file, line.slice(file.length + 1));
  }
  for (const [file, review] of reviews) {
    const issue = review.evidence[0] !== file ? 'wrong source path' : checkReview(review, rows.get(file));
    if (issue) errors.push(file + ' ' + issue);
    rows.delete(file);
  }
  errors.push(...rows.keys());
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reviews = new Map<string, Review>();
  const imports = new Set<string>();
  const actual = [...inventory('src', reviews, imports), ...inventory('cowork/src/main', reviews, imports)].sort();
  const update = process.argv[2] === '--update';
  const errors = checkModules(imports);
  errors.push(...checkLaunchers(reviews));
  const file = 'tests/security/network-inventory.md';
  if (!errors.length && update) {
    fs.writeFileSync(file, actual.join('\n') + '\n');
    updateSources();
  }
  errors.push(...checkSources());
  if (actual.join('\n') !== fs.readFileSync(file, 'utf8').trim()) errors.push('Network inventory changed');
  if (errors.length) {
    console.error(errors.join('\n') + '\nReview the calls and classifications, then run ' + updateCommand);
    process.exitCode = 1;
  } else {
    const checks = [...reviews.values()].flatMap(review => review.checks);
    const certified = checks.filter(check => check.size).length;
    console.log('Launcher files:', reviews.size, 'certified:', certified, 'unverified:', checks.length - certified);
  }
}
