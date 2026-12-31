import { cleanPreviewValue, previewPrefix } from './tool-preview.js';
import { matchGlob } from '../utils/glob-matcher.js';
import { diagnoseEmptySearch, missingSearchDirectory, searchFilterArgs, searchPatterns, searchPreview } from './search-diagnostics.js';
import { spawn } from "child_process";
import { getRipgrepPath } from '../utils/ripgrep-path.js';
import { ToolResult } from "../types/index.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import * as path from "path";
import * as fs from "fs";
import { SEARCH_CONFIG } from "../config/constants.js";
import { loadSearchOutputConfig, type SearchOutputConfig } from "../config/search-output-data.js";
import { Cache, createCacheKey } from "../utils/cache.js";
import { getEnhancedSearch, SearchMatch, SymbolMatch } from "./enhanced-search.js";
import { UnifiedVfsRouter } from "../services/vfs/unified-vfs-router.js";
import { logger } from "../utils/logger.js";

export interface SearchResult {
  file: string;
  line: number;
  column: number;
  text: string;
  match: string;
}

export interface TextSearchOptions {
  includeHidden?: boolean;
  includePattern?: string;
  excludePattern?: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  maxResults?: number;
  fileTypes?: string[];
  excludeFiles?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface FileSearchResult {
  path: string;
  name: string;
  score: number;
}

export interface UnifiedSearchResult {
  type: "text" | "file";
  file: string;
  line?: number;
  column?: number;
  text?: string;
  match?: string;
  score?: number;
}

/** What the cache keeps: the full result list and whether it is known to be incomplete. */
interface CachedSearch {
  results: UnifiedSearchResult[];
  /** ripgrep output exceeded the capture limit: completeness is unknown. */
  textTruncated: boolean;
  /** the file-name enumeration stopped at its ceiling. */
  namesCapped: boolean;
  namesLimit: number;
}

export class SearchTool {
  private _confirmationService = ConfirmationService.getInstance();
  private currentDirectory: string = process.cwd();
  private searchCache = new Cache<CachedSearch>(SEARCH_CONFIG.CACHE_TTL);
  private vfs = UnifiedVfsRouter.Instance;

  /**
   * Unified search method that can search for text content or find files
   */
  async search(
    query: string,
    options: {
      searchType?: "text" | "files" | "both";
      includePattern?: string;
      excludePattern?: string;
      caseSensitive?: boolean;
      wholeWord?: boolean;
      regex?: boolean;
      maxResults?: number;
      fileTypes?: string[];
      excludeFiles?: string[];
      includeHidden?: boolean;
      /** Index of the first result line to show (pagination). */
      offset?: number;
    } = {}
  ): Promise<ToolResult> {
    try {
      const searchType = options.searchType || "both";
      if (missingSearchDirectory(this.currentDirectory)) {
        return { success: false, error: `Directory does not exist: ${this.currentDirectory}` };
      }

      const outputConfig = loadSearchOutputConfig();
      // Create cache key from enumeration parameters, independent of the page.
      const cacheKey = createCacheKey(
        'search',
        this.canonicalDirectory(),
        query,
        searchType,
        options.includePattern,
        options.excludePattern,
        options.caseSensitive,
        options.wholeWord,
        options.regex,
        outputConfig.fileNameLimit,
        options.fileTypes?.join(','),
        options.excludeFiles?.join(','),
        options.includeHidden
      );

      // Check cache first
      const cachedResults = this.searchCache.get(cacheKey);
      if (cachedResults) {
        const formattedOutput = this.formatUnifiedResults(
          cachedResults,
          query,
          outputConfig,
          options.offset,
          options.maxResults
        );
        return {
          success: true,
          output: formattedOutput + '\n\n[Cached result]',
        };
      }

      const results: UnifiedSearchResult[] = [];
      let textTruncated = false;
      let textError = false;
      let namesCapped = false;

      // Search for text content if requested
      if (searchType === "text" || searchType === "both") {
        // Cache the captured matches; paginate at format time without rerunning
        // ripgrep. Incomplete captures remain explicitly flagged on every page.
        const capture = { truncated: false, failed: false };
        const textResults = await this.executeRipgrep(query, { ...options, maxResults: undefined }, capture);
        textTruncated = capture.truncated;
        textError = capture.failed || (capture.truncated && !textResults.length);
        results.push(
          ...textResults.map((r) => ({
            type: "text" as const,
            file: r.file,
            line: r.line,
            column: r.column,
            text: r.text,
            match: r.match,
          }))
        );
      }

      // Search for files if requested
      if (searchType === "files" || searchType === "both") {
        // The enumeration ceiling is separate from the page size: paging must
        // never shrink the total (and the ceiling is announced when reached).
        const fileResults = await this.findFilesByPattern(query, {
          ...options,
          maxResults: outputConfig.fileNameLimit,
        });
        namesCapped = fileResults.length >= outputConfig.fileNameLimit;
        results.push(
          ...fileResults.map((r) => ({
            type: "file" as const,
            file: r.path,
            score: r.score,
          }))
        );
      }

      if (results.length === 0 && !textTruncated && !namesCapped) {
        return {
          success: true,
          output: `No results found for "${query}"\n${await diagnoseEmptySearch(this.currentDirectory, options)}`,
        };
      }

      // Cache the results
      const cached: CachedSearch = {
        results,
        textTruncated,
        namesCapped,
        namesLimit: outputConfig.fileNameLimit,
      };
      if (!textError) this.searchCache.set(cacheKey, cached);

      const formattedOutput = this.formatUnifiedResults(
        cached,
        query,
        outputConfig,
        options.offset,
        options.maxResults
      );

      return {
        success: !textError,
        ...(textError ? { error: 'Incomplete search. Check file access or narrow the query.' } : {}),
        output: textError ? 'Incomplete search.\n' + formattedOutput : formattedOutput,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Search error: ${errorMessage}`,
      };
    }
  }

  /**
   * Run the existing ripgrep text-search engine and return structured matches.
   * This is the reusable primitive for bounded callers such as multi-repo search.
   */
  async searchText(query: string, options: TextSearchOptions = {}): Promise<SearchResult[]> {
    const capture = { truncated: false, failed: false };
    const results = await this.executeRipgrep(query, options, capture);
    // Structured callers have no place to carry a warning alongside the matches.
    if (capture.failed) throw new Error('Incomplete search. Check file access.');
    if (capture.truncated) throw new Error('Search exceeded the capture limit. Narrow the search.');
    return options.maxResults === undefined
      ? results
      : results.slice(0, Math.max(0, options.maxResults));
  }

  /**
   * Execute ripgrep command with specified options
   */
  private async executeRipgrep(
    query: string,
    options: TextSearchOptions,
    capture: { truncated: boolean; failed: boolean },
  ): Promise<SearchResult[]> {
    return new Promise((resolve, reject) => {
      const args = [
        "--json",
        "--with-filename",
        "--line-number",
        "--column",
        "--no-heading",
        "--color=never",
        // The caller selected this directory explicitly. On Windows, ripgrep
        // otherwise applies ignore files from repository parents and can skip
        // the complete search root (for example an ignored temp workspace).
        // Ignore files inside the selected directory still apply.
        "--no-ignore-parent",
      ];
      args.push(...searchFilterArgs(options));
      const multiline = query.includes('\\n') || query.includes('\n');
      const pattern = multiline && !options.regex
        ? query.split(/\\n|\r?\n/)
          .map(line => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\r?\\n')
        : query;
      if (multiline) args.push('--multiline');

      // Add case sensitivity
      if (!options.caseSensitive) {
        args.push("--ignore-case");
      }

      // Add whole word matching
      if (options.wholeWord) {
        args.push("--word-regexp");
      }

      // Add regex mode
      if (!options.regex && !multiline) {
        args.push("--fixed-strings");
      }

      // Anchor globs at the child cwd even when its spelling contains a symlink.
      const directory = path.resolve(this.currentDirectory);
      args.push(...searchPatterns(pattern));

      // Use bundled ripgrep binary from @vscode/ripgrep
      const rgBinary = path.resolve(getRipgrepPath()).replace(/\.asar([\\/])/, '.asar.unpacked$1');
      const rg = spawn(rgBinary, args, { cwd: directory });
      let output = "";
      let errorOutput = "";
      let timedOut = false;
      let aborted = false;

      // Add timeout to prevent hanging on slow filesystems
      const SEARCH_TIMEOUT = options.timeoutMs ?? 30000;
      const timeout = setTimeout(() => {
        timedOut = true;
        rg.kill("SIGKILL");
      }, SEARCH_TIMEOUT);
      const onAbort = () => {
        aborted = true;
        rg.kill('SIGKILL');
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', onAbort);
      };

      rg.stdout.setEncoding?.('utf8');
      rg.stdout.on("data", (data) => {
        const chunk = data.toString();
        const remaining = Math.max(0, 5_000_000 - output.length);
        output += chunk.slice(0, remaining);
        if (chunk.length > remaining) capture.truncated = true;
      });

      rg.stderr.on("data", (data) => {
        if (errorOutput.length < 100_000) errorOutput += data.toString();
      });

      rg.on("close", (code) => {
        cleanup();
        if (aborted) {
          reject(new Error('Search aborted'));
        } else if (timedOut) {
          reject(new Error(`Search timed out after ${SEARCH_TIMEOUT / 1000} seconds`));
        } else if (code === 0 || code === 1) {
          // 0 = found, 1 = not found
          const results = this.parseRipgrepOutput(output, directory, options);
          resolve(results);
        } else if (code === 2) {
          // 2 = an error occurred (e.g. an unreadable file) but ripgrep still
          // reports every match it found: keep them instead of losing them all.
          const results = this.parseRipgrepOutput(output, directory, options);
          if (results.length > 0) {
            capture.failed = true;
            logger.warn(`Ripgrep reported errors, returning partial results: ${errorOutput.trim()}`);
            resolve(results);
          } else {
            reject(new Error(`Ripgrep failed with code ${code}: ${errorOutput}`));
          }
        } else {
          reject(new Error(`Ripgrep failed with code ${code}: ${errorOutput}`));
        }
      });

      rg.on("error", (error) => {
        cleanup();
        reject(error);
      });
    });
  }

  /**
   * Parse ripgrep JSON output into SearchResult objects
   */
  private parseRipgrepOutput(output: string, directory: string, options: TextSearchOptions): SearchResult[] {
    const preview = searchPreview(directory);
    const results: SearchResult[] = [];
    const lines = output
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);

    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === 'end') preview.end(parsed.data.path.text);
        if (parsed.type === "match") {
          const data = parsed.data;
          const hit = {
            file: path.resolve(directory, data.path.text),
            line: data.line_number,
            column: data.submatches[0]?.start || 0,
            text: data.lines.text ?? Buffer.from(data.lines.bytes, 'base64').toString('utf8'),
            match: data.submatches[0]?.match?.text || "",
          };
          if (preview.accept(hit)) results.push(hit);
          if (options.maxResults && results.length >= options.maxResults) break;
        }
      } catch (_e) {
        // Skip invalid JSON lines
        continue;
      }
    }

    return results;
  }

  /**
   * Find files by pattern using a simple file walking approach
   */
  private async findFilesByPattern(
    pattern: string,
    options: {
      maxResults?: number;
      includeHidden?: boolean;
      excludePattern?: string;
    }
  ): Promise<FileSearchResult[]> {
    const files: FileSearchResult[] = [];
    const maxResults = options.maxResults || 50;
    const searchPattern = pattern.toLowerCase();

    const walkDir = async (dir: string, depth: number = 0): Promise<void> => {
      if (depth > SEARCH_CONFIG.MAX_DEPTH || files.length >= maxResults) return; // Prevent infinite recursion and limit results

      try {
        const entries = await this.vfs.readDirectory(dir);

        for (const entry of entries) {
          if (files.length >= maxResults) break;

          const fullPath = path.join(dir, entry.name);
          const relativePath = path.relative(this.currentDirectory, fullPath);

          // Skip hidden files unless explicitly included
          if (!options.includeHidden && entry.name.startsWith(".")) {
            continue;
          }

          // Skip common directories
          if (
            entry.isDirectory &&
            [
              "node_modules",
              ".git",
              ".svn",
              ".hg",
              "dist",
              "build",
              ".next",
              ".cache",
            ].includes(entry.name)
          ) {
            continue;
          }

          // Apply exclude pattern
          if (
            options.excludePattern &&
            (/[*?[{]/.test(options.excludePattern)
              ? matchGlob(entry.name, options.excludePattern) || matchGlob(relativePath.split(path.sep).join('/'), options.excludePattern)
              : relativePath.includes(options.excludePattern))
          ) {
            continue;
          }

          if (entry.isFile) {
            const score = this.calculateFileScore(
              entry.name,
              relativePath,
              searchPattern
            );
            if (score > 0) {
              files.push({
                path: relativePath,
                name: entry.name,
                score,
              });
            }
          } else if (entry.isDirectory) {
            await walkDir(fullPath, depth + 1);
          }
        }
      } catch (_error) {
        // Skip directories we can't read
      }
    };

    await walkDir(this.currentDirectory);

    // Sort by score (descending) and return top results
    return files.sort((a, b) => b.score - a.score).slice(0, maxResults);
  }

  /**
   * Calculate fuzzy match score for file names
   */
  private calculateFileScore(
    fileName: string,
    filePath: string,
    pattern: string
  ): number {
    const lowerFileName = fileName.toLowerCase();
    const lowerFilePath = filePath.toLowerCase();

    // Exact matches get highest score
    if (lowerFileName === pattern) return 100;
    if (lowerFileName.includes(pattern)) return 80;

    // Path matches get medium score
    if (lowerFilePath.includes(pattern)) return 60;

    // Fuzzy matching - check if all characters of pattern exist in order
    let patternIndex = 0;
    for (
      let i = 0;
      i < lowerFileName.length && patternIndex < pattern.length;
      i++
    ) {
      if (lowerFileName[i] === pattern[patternIndex]) {
        patternIndex++;
      }
    }

    if (patternIndex === pattern.length) {
      // All characters found in order - score based on how close they are
      return Math.max(10, 40 - (fileName.length - pattern.length));
    }

    return 0;
  }

  /**
   * Format unified search results for display
   */
  private formatUnifiedResults(
    cached: CachedSearch,
    query: string,
    config: SearchOutputConfig,
    offset?: number,
    pageSize?: number
  ): string {
    const { results } = cached;
    if (results.length === 0 && !cached.textTruncated && !cached.namesCapped) {
      return `No results found for "${query}"`;
    }

    // Text matches first (file:line: excerpt), then name-only matches. Paths
    // are compared in absolute form: text results use absolute paths, the name
    // walk reports relative ones.
    const absolute = (file: string) => path.resolve(this.currentDirectory, file);
    const textResults = results.filter((r) => r.type === "text");
    const textFiles = new Set(textResults.map((r) => absolute(r.file)));
    const nameOnly = results.filter(
      (r) => r.type === "file" && !textFiles.has(absolute(r.file))
    );
    const ordered = [...textResults, ...nameOnly];

    const total = ordered.length;
    const requestedOffset = Math.max(
      0,
      Math.floor(Number.isFinite(offset) ? (offset as number) : 0)
    );
    const size = Math.min(
      Math.max(1, Math.floor(pageSize && Number.isFinite(pageSize) ? pageSize : config.pageSize)),
      SEARCH_CONFIG.MAX_RESULTS
    );

    const parts: string[] = [];
    if (textResults.length > 0) {
      parts.push(`${textResults.length} matches in ${textFiles.size} files`);
    }
    if (nameOnly.length > 0) {
      parts.push(`${nameOnly.length} file names`);
    }
    let output = `Search results for "${query}": ${parts.join(", ")}`;

    if (total === 0) {
      output += `0 captured matches. The search is incomplete.\n`;
    } else if (requestedOffset >= total) {
      output += `\nNo results at offset=${requestedOffset}: the list ends at ${total} (last valid offset=${total - 1}).\n`;
    } else {
      const page = ordered.slice(requestedOffset, requestedOffset + size);
      output += ` (showing ${requestedOffset + 1}-${requestedOffset + page.length} of ${total})\n`;
      for (const result of page) {
        const rel = this.displayPath(result.file);
        if (result.type === "text") {
          output += `${rel}:${result.line ?? 0}: ${this.excerpt(result.text ?? "", config.excerptMaxChars)}\n`;
        } else {
          output += `${rel}\n`;
        }
      }
      const next = requestedOffset + page.length;
      if (next < total) {
        output += `... ${total - next} more; continue with offset=${next}\n`;
      }
    }

    if (cached.textTruncated) {
      output +=
        `Note: ripgrep output exceeded the capture limit, so the total above is a lower bound ` +
        `and further matches may be missing. Narrow the search (include_pattern, file_types, a more specific query).\n`;
    }
    if (cached.namesCapped) {
      output += `Note: file-name matches are capped at ${cached.namesLimit}; the name list may be incomplete.\n`;
    }

    return output.trim();
  }

  private excerpt(text: string, max: number): string {
    const flat = cleanPreviewValue(text).replace(/\s+/g, " ").trim();
    return flat.length > max ? `${previewPrefix(flat, max)}…` : flat;
  }

  private displayPath(file: string): string {
    if (!path.isAbsolute(file)) return file;
    const rel = path.relative(this.currentDirectory, file);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
  }

  private canonicalOf(directory: string): string {
    try {
      return fs.realpathSync.native(directory);
    } catch {
      return path.resolve(directory);
    }
  }

  /** Canonical (realpath) spelling of the search directory, used in the cache key. */
  private canonicalDirectory(): string {
    return this.canonicalOf(this.currentDirectory);
  }

  /**
   * Update current working directory
   */
  setCurrentDirectory(directory: string): void {
    const changed = this.canonicalOf(directory) !== this.canonicalDirectory();
    this.currentDirectory = directory;
    // Cached results belong to the previous directory: drop them on change.
    if (changed) this.searchCache.clear();
    // Also update enhanced search workdir
    getEnhancedSearch(directory);
  }

  /**
   * Get current working directory
   */
  getCurrentDirectory(): string {
    return this.currentDirectory;
  }

  // ==========================================================================
  // Enhanced Search Methods (using @vscode/ripgrep)
  // ==========================================================================

  /**
   * Find symbols (functions, classes, interfaces, etc.)
   */
  async findSymbols(
    name: string,
    options: {
      types?: ('function' | 'class' | 'interface' | 'type' | 'const' | 'variable' | 'method')[];
      exportedOnly?: boolean;
    } = {}
  ): Promise<ToolResult> {
    try {
      const enhancedSearch = getEnhancedSearch(this.currentDirectory);
      const symbols = await enhancedSearch.findSymbols(name, options);

      if (symbols.length === 0) {
        return {
          success: true,
          output: `No symbols found matching "${name}"`,
        };
      }

      const output = this.formatSymbolResults(symbols, name);
      return {
        success: true,
        output,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Symbol search error: ${errorMessage}`,
      };
    }
  }

  /**
   * Find all references to a symbol
   */
  async findReferences(symbolName: string, contextLines: number = 2): Promise<ToolResult> {
    try {
      const enhancedSearch = getEnhancedSearch(this.currentDirectory);
      const references = await enhancedSearch.findReferences(symbolName, { contextLines });

      if (references.length === 0) {
        return {
          success: true,
          output: `No references found for "${symbolName}"`,
        };
      }

      const output = this.formatReferenceResults(references, symbolName);
      return {
        success: true,
        output,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Reference search error: ${errorMessage}`,
      };
    }
  }

  /**
   * Find definition of a symbol
   */
  async findDefinition(symbolName: string): Promise<ToolResult> {
    try {
      const enhancedSearch = getEnhancedSearch(this.currentDirectory);
      const definition = await enhancedSearch.findDefinition(symbolName);

      if (!definition) {
        return {
          success: true,
          output: `No definition found for "${symbolName}"`,
        };
      }

      const output = `Definition of "${symbolName}":\n` +
        `  ${definition.type} ${definition.name}\n` +
        `  File: ${definition.file}:${definition.line}\n` +
        `  ${definition.exported ? '[exported]' : '[private]'}\n` +
        `  Signature: ${definition.signature}`;

      return {
        success: true,
        output,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Definition search error: ${errorMessage}`,
      };
    }
  }

  /**
   * Search for multiple patterns (OR or AND)
   */
  async searchMultiple(
    patterns: string[],
    operator: 'OR' | 'AND' = 'OR'
  ): Promise<ToolResult> {
    try {
      const enhancedSearch = getEnhancedSearch(this.currentDirectory);
      const results = await enhancedSearch.searchMultiple(patterns, { operator });

      if (results.size === 0) {
        return {
          success: true,
          output: `No results found for patterns: ${patterns.join(', ')}`,
        };
      }

      let output = `Search results (${operator}):\n\n`;

      for (const [pattern, matches] of results) {
        output += `Pattern: "${pattern}" (${matches.length} matches)\n`;
        const uniqueFiles = [...new Set(matches.map(m => m.file))];
        uniqueFiles.slice(0, 5).forEach(file => {
          const fileMatches = matches.filter(m => m.file === file);
          output += `  ${file} (${fileMatches.length} matches)\n`;
        });
        if (uniqueFiles.length > 5) {
          output += `  ... +${uniqueFiles.length - 5} more files\n`;
        }
        output += '\n';
      }

      return {
        success: true,
        output: output.trim(),
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `Multi-pattern search error: ${errorMessage}`,
      };
    }
  }

  /**
   * Get search cache statistics
   */
  getCacheStats(): { searchCache: number; symbolCache: number } {
    const enhancedSearch = getEnhancedSearch(this.currentDirectory);
    return enhancedSearch.getCacheStats();
  }

  /**
   * Clear search caches
   */
  clearCaches(): void {
    this.searchCache.clear();
    const enhancedSearch = getEnhancedSearch(this.currentDirectory);
    enhancedSearch.clearCache();
  }

  // ==========================================================================
  // Formatting helpers for enhanced search results
  // ==========================================================================

  private formatSymbolResults(symbols: SymbolMatch[], query: string): string {
    let output = `Symbols matching "${query}":\n\n`;

    // Group by type
    const byType = new Map<string, SymbolMatch[]>();
    for (const symbol of symbols) {
      if (!byType.has(symbol.type)) {
        byType.set(symbol.type, []);
      }
      byType.get(symbol.type)!.push(symbol);
    }

    for (const [type, typeSymbols] of byType) {
      output += `${type.charAt(0).toUpperCase() + type.slice(1)}s:\n`;
      for (const symbol of typeSymbols.slice(0, 10)) {
        const exportMarker = symbol.exported ? '⬛' : '⬜';
        output += `  ${exportMarker} ${symbol.name} - ${symbol.file}:${symbol.line}\n`;
      }
      if (typeSymbols.length > 10) {
        output += `  ... +${typeSymbols.length - 10} more\n`;
      }
      output += '\n';
    }

    return output.trim();
  }

  private formatReferenceResults(references: SearchMatch[], symbolName: string): string {
    let output = `References to "${symbolName}" (${references.length} found):\n\n`;

    // Group by file
    const byFile = new Map<string, SearchMatch[]>();
    for (const ref of references) {
      if (!byFile.has(ref.file)) {
        byFile.set(ref.file, []);
      }
      byFile.get(ref.file)!.push(ref);
    }

    for (const [file, fileRefs] of byFile) {
      output += `${file}:\n`;
      for (const ref of fileRefs.slice(0, 5)) {
        const safe = cleanPreviewValue(ref.text);
        output += `  L${ref.line}: ${previewPrefix(safe, 80)}${safe.length > 80 ? '...' : ''}\n`;
      }
      if (fileRefs.length > 5) {
        output += `  ... +${fileRefs.length - 5} more in this file\n`;
      }
      output += '\n';
    }

    return output.trim();
  }
}
