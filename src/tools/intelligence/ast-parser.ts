/**
 * AST Parser Tool
 *
 * Multi-language Abstract Syntax Tree parser for extracting code structure.
 * Supports TypeScript, JavaScript, Python, and more.
 *
 * Inspired by hurry-mode's AST parsing capabilities.
 */

import type * as TS from 'typescript';
import { createRequire } from 'node:module';
import { cleanPreviewValue, maskKeyLines } from '../tool-preview.js';
import * as path from "path";
import { UnifiedVfsRouter } from "../../services/vfs/unified-vfs-router.js";
import {
  SupportedLanguage,
  CodeSymbol,
  ImportInfo,
  ImportSpecifier,
  ExportInfo,
  ASTParseResult,
  ParseError,
  SourceRange,
  ParameterInfo,
} from "./types.js";
import { getErrorMessage } from "../../types/index.js";

// Run the symbol patterns only on structural text. Keep UTF-16 offsets and
// newlines until ranges have been recorded, then collapse each run to one sign.
function blank(text: string, sign = ' '): string {
  return text.replace(/[^\r\n]/g, sign);
}

// Each string owns its delimiter. Inside a replacement field, quotes start
// new strings, even if they match the outer delimiter (PEP 701).
function pythonStringEnd(text: string, start: number, depth = 0): number {
  if (depth >= 32) return text.length;
  const quote = text.charAt(start);
  const close = text.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  const prefix = /(?:^|\W)([ft]r?|r[ft])$/i.exec(text.slice(Math.max(0, start - 3), start))?.[1];
  let i = start + close.length;
  // A format specifier is literal text again, with its own nested fields.
  const fields: number[] = [];
  while (i < text.length) {
    const ch = text.charAt(i);
    const level = fields.length - 1;
    const nesting = fields[level];
    if (nesting !== undefined && nesting >= 0) {
      if (ch === '"' || ch === "'") { i = pythonStringEnd(text, i, depth + 1); continue; }
      if (ch === '#') {
        while (i < text.length && !/[\r\n]/.test(text.charAt(i))) i++;
        continue;
      }
      if (ch === '}' && nesting === 0) fields.pop();
      else if (ch === ':' && nesting === 0) fields[level] = -1;
      else if ('([{'.includes(ch)) fields[level] = nesting + 1;
      else if (')]}'.includes(ch)) fields[level] = nesting - 1;
    } else if (level >= 0 && ch === '}') {
      fields.pop();
    } else if (prefix && level < 0 && ch === '{' && text[i + 1] === '{') {
      // Closing braces outside fields are ordinary text already.
      i++;
    } else if (prefix && ch === '{') {
      if (fields.length >= 32) return text.length;
      fields.push(0);
    } else if (text.startsWith(close, i)) {
      return i + close.length;
    } else if (close.length === 1 && /[\r\n]/.test(ch)) {
      return i;
    } else if (ch === '\\' && !/[{}]/.test(text.charAt(i + 1))) {
      i += text.startsWith('\r\n', i + 1) ? 2 : 1;
    }
    i++;
  }
  return text.length;
}

function maskDelimited(text: string, language: SupportedLanguage): string {
  const opening = language === 'python' ? /#|"""|'''|"|'/g
    : language === 'rust' ? /\/\/|\/\*|b?r#*"|"|'(?![a-zA-Z_]\w*\b(?!'))/g
      : /\/\/|\/\*|`|"|'/g;
  const parts: string[] = [];
  let from = 0;
  let match;
  while ((match = opening.exec(text))) {
    const token = match[0];
    const start = match.index;
    parts.push(text.slice(from, start));
    let end = opening.lastIndex;
    const comment = token === '#' || token.startsWith('/');
    if (token === '/*') {
      let depth = 1;
      while (depth && end < text.length) {
        if (text.startsWith('*/', end)) { depth--; end += 2; }
        else if (language === 'rust' && text.startsWith('/*', end)) { depth++; end += 2; }
        else end++;
      }
    } else if (comment) {
      while (end < text.length && !/[\r\n]/.test(text[end]!)) end++;
    } else if (language === 'python') {
      end = pythonStringEnd(text, start);
    } else {
      const raw = language === 'rust' && token.endsWith('"') && token !== '"';
      const close = raw ? '"' + token.slice(token.indexOf('r') + 1, -1) : token;
      const line = close.length === 1 && language === 'go' && close !== '`';
      while (end < text.length) {
        if (line && /[\r\n]/.test(text[end]!)) break;
        if (text.startsWith(close, end)) { end += close.length; break; }
        if (!raw && close !== '`' && text[end] === '\\') {
          end++;
          if (text.startsWith('\r\n', end)) end++;
        }
        end++;
      }
    }
    parts.push(blank(text.slice(start, end), comment ? ' ' : '…'));
    opening.lastIndex = from = end;
  }
  return (parts.join('') + text.slice(from))
    .replace(/(?<![\w$])(?:\.\d|\d)[\w.]*(?:[+-]\d[\d_]*)?/g, value => blank(value, '…'));
}

function cleanParseResult(result: ASTParseResult): ASTParseResult {
  function visit(node: object): void {
    const fields = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'string') {
        const compact = key === 'filePath' ? value : value.replace(/…[…\s]*…/g, '…');
        fields[key] = cleanPreviewValue(compact);
      } else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(result);
  return result;
}

/**
 * Language detection by file extension
 */
const EXTENSION_TO_LANGUAGE: Record<string, SupportedLanguage> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".c": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".h": "c",
  ".hpp": "cpp",
};

// Index only names and simple headers outside the compiler languages.
// Stop at a new line rather than guessing where a broken declaration ends.
const headers = {
  python: /^[ \t]*(?:async[ \t]+)?(def|class)[ \t]+(\w+)|^([A-Za-z_]\w*)(?=[ \t]*(?::[ \t]*TypeAlias)?[ \t]*=[ \t]*(?:TypeVar|Union|Optional|List|Dict|Tuple|Callable)\b)|^([A-Z][A-Z0-9_]*)[ \t]*(?::[ \t]*([^=;#\r\n]+))?[ \t]*=(?!=)/gm,
  go: /^[ \t]*(func|type|const)[ \t]+(?:\([^()\n]*\)[ \t]+)?(\w+)/gm,
  rust: /(?:^|[;\]])[ \t]*(?:pub(?:\(\w+\))?[ \t]+)?(?:async[ \t]+)?(fn|struct|type|enum|const)[ \t]+(\w+)/gm,
};

/**
 * AST Parser Tool
 */
export class ASTParser {
  private cache: Map<string, { result: ASTParseResult; mtime: number }> = new Map();
  private cacheTimeout = 5 * 60 * 1000; // 5 minutes
  private vfs = UnifiedVfsRouter.Instance;

  /**
   * Parse a file and extract symbols
   */
  async parseFile(filePath: string, useCache = true): Promise<ASTParseResult> {
    const startTime = Date.now();

    // Check cache
    if (useCache) {
      const cached = this.cache.get(filePath);
      if (cached) {
        try {
          const stats = await this.vfs.stat(filePath);
          if (stats.mtime.getTime() <= cached.mtime && Date.now() - cached.mtime < this.cacheTimeout) {
            return cached.result;
          }
        } catch {
          // File might not exist, continue with parsing
        }
      }
    }

    // Detect language
    const language = this.detectLanguage(filePath);

    // Read file content
    let content: string;
    try {
      content = await this.vfs.readFile(filePath, "utf-8");
    } catch (error) {
      return cleanParseResult({
        filePath,
        language,
        symbols: [],
        imports: [],
        exports: [],
        errors: [{ message: getErrorMessage(error), severity: "error" }],
        parseTime: Date.now() - startTime,
        metadata: { lineCount: 0, hasErrors: true },
      });
    }

    // Parse content
    const result = this.parseContent(content, filePath, language);
    result.parseTime = Date.now() - startTime;

    // Update cache
    if (useCache) {
      try {
        const stats = await this.vfs.stat(filePath);
        this.cache.set(filePath, { result, mtime: stats.mtime.getTime() });
      } catch {
        // Ignore cache update errors
      }
    }

    return result;
  }

  /**
   * Parse content string directly
   */
  parseContent(
    content: string,
    filePath: string,
    language?: SupportedLanguage
  ): ASTParseResult {
    const startTime = Date.now();
    const detectedLanguage = language || this.detectLanguage(filePath);
    const lines = content.split("\n");
    // Omit private definitions before indexing and keep source offsets stable.
    const masked = maskKeyLines(lines);
    content = lines.map((line, i) => line === masked[i] ? line : ' '.repeat(line.length)).join('\n');

    const symbols: CodeSymbol[] = [];
    const imports: ImportInfo[] = [];
    const exports: ExportInfo[] = [];
    const errors: ParseError[] = [];

    try {
      if (detectedLanguage === 'python' || detectedLanguage === 'go' || detectedLanguage === 'rust') {
        content = this.indexHeaders(content, filePath, detectedLanguage, symbols, imports);
      } else {
        content = this.indexScript(content, filePath, detectedLanguage, symbols, imports, exports);
      }
    } catch {
      // Parser exceptions may quote the input.
      errors.push({ message: 'Cannot index source', severity: "error" });
    }

    return cleanParseResult({
      filePath,
      language: detectedLanguage,
      symbols,
      imports,
      exports,
      errors,
      parseTime: Date.now() - startTime,
      metadata: {
        lineCount: lines.length,
        hasErrors: errors.length > 0,
        complexity: this.calculateComplexity(content),
      },
    });
  }

  /**
   * Detect language from file extension
   */
  detectLanguage(filePath: string): SupportedLanguage {
    const ext = path.extname(filePath).toLowerCase();
    return EXTENSION_TO_LANGUAGE[ext] || "unknown";
  }

  private indexScript(
    text: string, filePath: string, language: SupportedLanguage,
    symbols: CodeSymbol[], imports: ImportInfo[], exports: ExportInfo[],
  ): string {
    const ts = createRequire(import.meta.url)('typescript') as typeof TS;
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false);
    // Copy only tokens the parser recognized. Never copy trivia or skipped input.
    const output = blank(text).split('');
    function render(node: TS.Node, parent?: TS.Node): void {
      if (ts.isJSDoc(node) || ts.isDecorator(node)) return;
      const hidden = ts.isLiteralExpression(node) || ts.isTemplateExpression(node) || ts.isTemplateLiteralTypeNode(node)
        || ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)
        || (parent && ts.isParameter(parent) && parent.initializer === node)
        || (parent && ts.isBindingElement(parent) && parent.initializer === node);
      if (!hidden && node.kind > ts.SyntaxKind.LastToken) {
        for (const child of node.getChildren(source)) render(child, node);
      } else {
        for (let i = node.getStart(source); i < node.end; i++) {
          if (output[i] === ' ') output[i] = hidden ? '…' : text[i]!;
        }
      }
    }
    render(source);
    const safe = output.join('');
    const read = (node: TS.Node) => safe.slice(node.getStart(source), node.end).trim();
    const position = (offset: number) => {
      const { line, character } = source.getLineAndCharacterOfPosition(offset);
      return { line: line + 1, column: character, offset };
    };
    const rangeOf = (node: TS.Node, end = node.end) => ({ start: position(node.getStart(source)), end: position(end) });
    const add = (node: TS.Node, name: string, type: CodeSymbol['type'], end = node.end, owner?: CodeSymbol) => {
      const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
      const has = (kind: TS.SyntaxKind) => modifiers?.some(m => m.kind === kind);
      const exported = has(ts.SyntaxKind.ExportKeyword);
      const range = rangeOf(node, end);
      const symbol: CodeSymbol = {
        id: this.createId(type), type, name, filePath, language, range, metadata: {},
        visibility: has(ts.SyntaxKind.PrivateKeyword) ? 'private' : has(ts.SyntaxKind.ProtectedKeyword) ? 'protected'
          : owner || exported || type === 'interface' ? 'public' : 'internal',
        scope: owner ? 'class' : 'module', parentId: owner?.id,
      };
      owner?.children?.push(symbol.id);
      if (exported) exports.push({ name, range, isDefault: !!has(ts.SyntaxKind.DefaultKeyword), isReExport: false });
      symbols.push(symbol);
      return symbol;
    };
    const callable = (node: TS.FunctionDeclaration | TS.MethodDeclaration | TS.MethodSignature, owner?: CodeSymbol) => {
      if (!node.name || !ts.isIdentifier(node.name)) return;
      const end = ('body' in node && node.body ? node.body.getStart(source) : node.end);
      const symbol = add(node, read(node.name), ts.isFunctionDeclaration(node) ? 'function' : 'method', end, owner);
      if (owner && symbol.type === 'function') symbol.scope = 'function';
      symbol.signature = safe.slice(node.getStart(source), end).trim().replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/;$/, '');
      symbol.parameters = node.parameters.map(p => ({
        name: read(p.name), type: p.type && read(p.type), defaultValue: p.initializer && '…',
        isOptional: !!(p.questionToken || p.initializer), isRest: !!p.dotDotDotToken,
      }));
      symbol.returnType = node.type && read(node.type);
      symbol.metadata = {
        isAsync: !!node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword),
        isGenerator: 'asteriskToken' in node && !!node.asteriskToken,
      };
      if ('body' in node && node.body) {
        for (const child of node.body.statements) {
          if (!ts.isFunctionDeclaration(child)) continue;
          symbol.children ??= [];
          callable(child, symbol);
        }
      }
    };
    for (const node of source.statements) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const specifiers: ImportSpecifier[] = [];
        if (clause?.name) specifiers.push({ name: read(clause.name), isDefault: true, isNamespace: false });
        if (bindings && ts.isNamespaceImport(bindings)) {
          specifiers.push({ name: read(bindings.name), isDefault: false, isNamespace: true });
        } else if (bindings) {
          for (const item of bindings.elements) specifiers.push({
            name: read(item.propertyName ?? item.name), alias: item.propertyName && read(item.name),
            isDefault: false, isNamespace: false,
          });
        }
        imports.push({ source: '…', specifiers, isTypeOnly: !!clause?.isTypeOnly, isDynamic: false, range: rangeOf(node) });
      } else if (ts.isExportDeclaration(node)) {
        const info = { range: rangeOf(node), isReExport: !!node.moduleSpecifier, source: node.moduleSpecifier && '…' };
        const clause = node.exportClause;
        if (clause && ts.isNamedExports(clause)) {
          for (const item of clause.elements) exports.push({
            ...info, name: read(item.name), localName: read(item.propertyName ?? item.name), isDefault: item.name.text === 'default',
          });
        } else exports.push({ ...info, name: clause ? read(clause.name) : '*', isDefault: false });
      } else if (ts.isFunctionDeclaration(node)) callable(node);
      else if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name) {
        const end = node.members.pos - 1;
        const owner = add(node, read(node.name), ts.isClassDeclaration(node) ? 'class' : 'interface', end);
        owner.signature = safe.slice(node.getStart(source), end).trim();
        owner.children = [];
        for (const clause of node.heritageClauses ?? []) {
          const names = clause.types.map(read);
          if (clause.token === ts.SyntaxKind.ImplementsKeyword) owner.metadata.implements = names;
          else owner.metadata.extends = ts.isClassDeclaration(node) ? names[0] : names;
        }
        for (const member of node.members) if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member)) callable(member, owner);
      } else if (ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
        add(node, read(node.name), ts.isEnumDeclaration(node) ? 'enum' : 'type');
      } else if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const)) {
        for (const decl of node.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const symbol = add(node, read(decl.name), 'constant', decl.end);
          symbol.range = rangeOf(decl);
          symbol.metadata.valueType = decl.type && read(decl.type);
        }
      }
    }
    return safe;
  }

  private indexHeaders(
    text: string, filePath: string, language: keyof typeof headers, symbols: CodeSymbol[], imports: ImportInfo[],
  ): string {
    const safe = maskDelimited(text, language);
    for (const match of safe.matchAll(headers[language])) {
      const [, keyword, id, alias, constant, valueType] = match;
      const name = id ?? alias ?? constant!;
      const start = match.index + match[0].search(/\w/);
      const offset = match.index + match[0].length;
      const newline = safe.indexOf('\n', offset);
      const end = newline < 0 ? safe.length : newline;
      const line = safe.slice(offset, end).trim();
      // Decide from the whole source line, independently of the mask and its offsets within a header.
      const original = text.slice(text.lastIndexOf('\n', start - 1) + 1, end);
      const plain = !/['"`#]|\/[/*]/.test(original);
      const type = alias ? 'type' : keyword === 'def' || keyword === 'func' || keyword === 'fn' ? 'function'
        : keyword === 'class' || keyword === 'struct' || /^struct\b/.test(line) ? 'class'
        : keyword === 'enum' ? 'enum' : keyword === 'type' ? (/^interface\b/.test(line) ? 'interface' : 'type') : 'constant';
      const symbol: CodeSymbol = {
        id: this.createId(type), name, type, language, filePath, scope: 'module',
        range: this.getRange(safe, start, offset - start),
        visibility: language === 'go' ? (/^[A-Z]/.test(name) ? 'public' : 'private')
          : language === 'python' ? (name.startsWith('__') ? 'private' : name.startsWith('_') ? 'protected' : 'public')
            : match[0].includes('pub ') ? 'public' : 'internal',
        metadata: { valueType: plain && /^[\w.…]+$/.test(line) ? valueType?.trim() : undefined },
      };
      symbols.push(symbol);
      if (type === 'class' || type === 'interface') symbol.signature = safe.slice(start, offset);
      if (plain && keyword === 'class' && line.startsWith('(')) {
        const base = /^\(([\w.]+)\)/.exec(line)?.[1];
        symbol.metadata.extends = base;
        symbol.signature += '(' + (base ?? '…') + ')';
      }
      if (type !== 'function') continue;
      symbol.parameters = [];
      symbol.signature = keyword + ' ' + name + '(…)';
      symbol.metadata.isAsync = match[0].includes('async ');
      // Only a flat, complete list is eligible. No guessing at nested
      // expressions, comparisons, strings, or the end of a multiline header.
      if (!plain || !(language === 'python' ? /\)\s*(?:->[^:]+)?:/ : /[{;]/).test(line)) continue;
      const params = /^\(([^()]*)\)/.exec(line);
      if (!params || /[<>!]|==|:=/.test(params[1]!)) continue;
      const open = safe.indexOf('(', offset);
      if (/[[\]{}]/.test(params[1]!) && params[1]!.includes(',')) continue;
      const parts = params[1]!.split(',').map(p => p.trim()).filter(Boolean);
      const parameters: ParameterInfo[] = [];
      const declarations: string[] = [];
      for (const part of parts) {
        const parsed = language === 'go' ? /^(\w+)\s+(.+)$/.exec(part)
          : /^(\*{0,2}\w+)(?:\s*:\s*([^=]+?))?(?:\s*(=)\s*[\w…]+)?$/.exec(part);
        if (!parsed) break;
        const [, param, annotation, init] = parsed;
        declarations.push(part.split('=')[0]!.trim() + (init ? ' = …' : ''));
        if (param !== 'self') parameters.push({
          name: param!, type: annotation?.trim(), isRest: param!.startsWith('*'), isOptional: !!init, defaultValue: init && '…',
        });
      }
      if (declarations.length !== parts.length) continue;
      symbol.parameters = parameters;
      const tail = line.slice(params[0].length).trim();
      symbol.returnType = (language === 'go' ? tail.split('{')[0] : /^->\s*([^:{;]+)/.exec(tail)?.[1])?.trim() || undefined;
      symbol.signature = safe.slice(start, offset) + '(' + declarations.join(', ') + ')' +
        (symbol.returnType ? (language === 'go' ? ' ' : ' -> ') + symbol.returnType : '');
      symbol.range = this.getRange(safe, start, open - start + params[0].length);
    }
    const pattern = language === 'python' ? /^[ \t]*(?:from\s+(\S+)\s+)?import[ \t]+([^\n]+)/gm : /^\s*import\s+\(?\s*(…+)/gm;
    for (const match of safe.matchAll(pattern)) {
      const specifiers: ImportSpecifier[] = [];
      for (const item of match[2]?.split(',') ?? []) {
        const [name, alias] = item.trim().split(/\s+as\s+/);
        if (name) specifiers.push({ name, alias, isDefault: false, isNamespace: false });
      }
      imports.push({ source: match[1] ?? specifiers[0]?.name ?? '…', specifiers, isTypeOnly: false, isDynamic: false,
        range: this.getRange(safe, match.index, match[0].length) });
    }
    return safe;
  }

  /**
   * Get source range from offset
   */
  private getRange(content: string, offset: number, length: number): SourceRange {
    const before = content.slice(0, offset);
    const lines = before.split("\n");
    const startLine = lines.length;
    const startColumn = (lines[lines.length - 1] ?? "").length;

    const matchContent = content.slice(offset, offset + length);
    const matchLines = matchContent.split("\n");
    const endLine = startLine + matchLines.length - 1;
    const endColumn = matchLines.length > 1
      ? (matchLines[matchLines.length - 1] ?? "").length
      : startColumn + length;

    return {
      start: { line: startLine, column: startColumn, offset },
      end: { line: endLine, column: endColumn, offset: offset + length },
    };
  }

  /**
   * Calculate basic complexity metric
   */
  private calculateComplexity(content: string): number {
    let complexity = 1;

    // Count decision points
    const patterns = [
      /\bif\b/g,
      /\belse\b/g,
      /\bfor\b/g,
      /\bwhile\b/g,
      /\bswitch\b/g,
      /\bcase\b/g,
      /\bcatch\b/g,
      /\?.*:/g, // ternary
      /&&/g,
      /\|\|/g,
    ];

    for (const pattern of patterns) {
      const matches = content.match(pattern);
      if (matches) {
        complexity += matches.length;
      }
    }

    return complexity;
  }

  /**
   * Create unique ID
   */
  private createId(prefix: string): string {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Get cache stats
   */
  getCacheStats(): { size: number; entries: string[] } {
    return {
      size: this.cache.size,
      entries: Array.from(this.cache.keys()),
    };
  }
}

/**
 * Create an AST parser instance
 */
export function createASTParser(): ASTParser {
  return new ASTParser();
}

// Singleton instance
let astParserInstance: ASTParser | null = null;

export function getASTParser(): ASTParser {
  if (!astParserInstance) {
    astParserInstance = createASTParser();
  }
  return astParserInstance;
}

export function resetASTParser(): void {
  astParserInstance = null;
}
