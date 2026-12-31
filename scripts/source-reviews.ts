import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

// Call detection can only name forms that it knows. This register works the other
// way round: a source is recorded whole unless everything it can reach is known
// to stay inside the process. An unknown module or loader is recorded by default.
const inert = new Set([
  'assert', 'async_hooks', 'buffer', 'crypto', 'events', 'fs', 'fs/promises', 'original-fs', 'os', 'path', 'perf_hooks',
  'querystring', 'readline', 'readline/promises', 'stream', 'stream/promises', 'string_decoder', 'timers',
  'timers/promises', 'tty', 'url', 'util', 'v8', 'zlib',
  '@iarna/toml', 'chalk', 'cli-highlight', 'commander', 'diff-match-patch', 'entities', 'fs-extra', 'highlight.js',
  'ignore', 'ink', 'js-yaml', 'marked', 'marked-terminal', 'react', 'semver', 'string-width', 'uuid', 'wrap-ansi',
  'yaml', 'zod', 'zustand', 'zustand/react/shallow', 'framer-motion', 'i18next', 'lucide-react', 'react-dom',
  'react-dom/client', 'react-i18next', 'typescript',
]);

// Any mention matters, whatever its form (property, brackets, destructuring,
// argument of another call). These names give access to the network, to a loader
// or to code evaluation.
const capabilities = new Set([
  'fetch', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource', 'XMLHttpRequest', 'RTCPeerConnection', 'sendBeacon',
  'require', 'createRequire', 'getBuiltinModule', '_load', '_linkedBinding', 'dlopen',
  'eval', 'Function', 'Reflect', 'WebAssembly', 'Worker', 'SharedWorker', 'importScripts',
  'global', 'globalThis', 'Bun', 'Deno',
]);

const script = /\.(?:py|ps1|sh|bash|zsh|cmd|bat|[cm]?[jt]sx?)$/i;

/** False only when no name, module or loader in the source leads outside. */
export function reachesOutside(file: string, code: string): boolean {
  const module = (node: ts.Node | undefined): boolean =>
    !!node && (!ts.isStringLiteralLike(node) || !/^\.\.?\/|^@codebuddy\/|\.css$/.test(node.text) && !inert.has(node.text.replace(/^node:/, '')));
  function visit(node: ts.Node): boolean {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return false;
    if ((ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && !node.isTypeOnly) &&
        module(node.moduleSpecifier)) return true;
    if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) return true;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        module(node.arguments[0])) return true;
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && capabilities.has(node.text)) return true;
    // 'process' is followed only through ordinary property access. A property
    // named 'constructor' can lead to Function unless only its name is read.
    if (ts.isIdentifier(node) && node.text === 'process') {
      const { parent } = node;
      const name = 'name' in parent && parent.name === node || ts.isPropertyAssignment(parent) && parent.name === node;
      const property = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : undefined;
      if (!name && !ts.isTypeOfExpression(parent) && (!property || property === 'binding')) return true;
    }
    if ((ts.isPropertyAccessExpression(node) && node.name.text === 'constructor' ||
         ts.isElementAccessExpression(node) && node.argumentExpression.getText().includes('constructor')) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'name')) return true;
    return !!ts.forEachChild(node, child => visit(child) || undefined);
  }
  return visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true));
}

function files(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(file => path.posix.join(root, file.split(path.sep).join('/')))
    .filter(file => script.test(file) && !/(?:^|\/)(?:node_modules|__pycache__)\/|\.(?:test|spec)\./.test(file));
}

/** Relative imports, resolved to the files of the repository. */
function neighbours(file: string, code: string): string[] {
  return ts.preProcessFile(code, true, true).importedFiles.filter(entry => entry.fileName.startsWith('.')).flatMap(entry => {
    const base = path.posix.join(path.posix.dirname(file), entry.fileName);
    const stem = base.replace(/\.[cm]?js$/, '');
    return [base, stem + '.ts', stem + '.tsx', stem + '/index.ts'].filter(name => fs.existsSync(name) && fs.statSync(name).isFile()).slice(0, 1);
  });
}

const roots = ['src', 'cowork/src/main', 'cowork/src/preload', 'cowork/src/shared', 'cowork/src/renderer',
  ...fs.readdirSync('packages').map(name => 'packages/' + name + '/src')];

// Shared decisions which contain no launch or request of their own.
const guards = /^src\/(?:security\/|hooks\/(?:project-hook-config|hook-process)\.|utils\/git-safety\.|providers\/(?:model-egress|address-key|key-destination)\.)/;

/** Every source that needs a review, with the digest of its whole content. */
export function sourceRows(read = (file: string): string => fs.readFileSync(file, 'utf8')): string[] {
  // Injected clients and wrappers are known to the inventory by their names.
  const selected = new Set(fs.readFileSync('tests/security/network-inventory.md', 'utf8').split(/\r?\n/)
    .flatMap(line => /^(?:guard|launch|direct) (\S+)/.exec(line)?.[1] ?? []).filter(file => fs.existsSync(file)));
  const named = new Set<string>();
  const helpers = new Map(files('scripts').map(file => [path.posix.basename(file), file]));
  for (const file of roots.flatMap(files)) {
    const code = read(file);
    if (!/\.[cm]?[jt]sx?$/.test(file) || guards.test(file) || reachesOutside(file, code)) selected.add(file);
    for (const [name] of code.matchAll(/[\w.-]+\.(?:py|ps1|sh|[cm]?js)(?=['"`])/g)) named.add(name);
    if (guards.test(file)) neighbours(file, code).forEach(name => selected.add(name));
  }
  // Repository scripts named by a source, and scripts shipped in the package.
  for (const [name, file] of helpers) if (named.has(name)) selected.add(file);
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { files: string[] };
  for (const pattern of manifest.files.filter(entry => script.test(entry) && !entry.startsWith('!'))) {
    for (const file of fs.globSync(pattern)) selected.add(file.split(path.sep).join('/'));
  }
  // What a certified launcher imports is part of the certificate.
  for (const row of fs.readFileSync('tests/security/launch-reviews.md', 'utf8').split(/\r?\n/)) {
    const file = row.split(' ')[0]!;
    if (/^(?:src|cowork)\//.test(file) && row.includes(' | ')) neighbours(file, read(file)).forEach(name => selected.add(name));
  }
  return [...selected].sort().map(file =>
    file + ' ' + createHash('sha256').update(read(file).replace(/\r\n/g, '\n')).digest('hex'));
}

const sourceReviews = 'tests/security/source-reviews.md';

/** Differences with the recorded review, named by file. */
export function checkSources(rows = sourceRows()): string[] {
  const recorded = new Set(fs.readFileSync(sourceReviews, 'utf8').split(/\r?\n/).filter(line => /^\S+ [\da-f]{64}$/.test(line)));
  const errors = rows.filter(row => !recorded.has(row)).map(row => 'unreviewed source ' + row.split(' ')[0]);
  const current = new Set(rows.map(row => row.split(' ')[0]));
  for (const row of recorded) if (!current.has(row.split(' ')[0])) errors.push('stale source ' + row.split(' ')[0]);
  return errors;
}

export function updateSources(): void {
  const heading = fs.readFileSync(sourceReviews, 'utf8').split('```text')[0];
  fs.writeFileSync(sourceReviews, heading + '```text\n' + sourceRows().join('\n') + '\n```\n');
}
