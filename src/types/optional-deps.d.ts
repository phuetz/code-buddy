/**
 * Type declarations for optional dependencies
 * These modules may or may not be installed
 */

// tree-sitter is optional; callers already fall back when its import fails.
declare module 'tree-sitter' {
  export default class Parser {
    setLanguage(language: unknown): this;
    parse(input: string): unknown;
  }
}

// node-llama-cpp (optional)
declare module 'node-llama-cpp' {
  export class LlamaModel {
    constructor(options: { modelPath: string; gpuLayers?: number });
  }

  export class LlamaContext {
    constructor(options: { model: LlamaModel; contextSize?: number });
  }

  export class LlamaChatSession {
    constructor(options: { context: LlamaContext; systemPrompt?: string });
    prompt(
      message: string,
      options?: { maxTokens?: number; temperature?: number; onToken?: unknown }
    ): Promise<string>;
  }
}

// alasql (optional)
declare module 'alasql' {
  const alasql: {
    (sql: string, params?: unknown[]): unknown;
    promise(sql: string, params?: unknown[]): Promise<unknown>;
    tables: Record<string, unknown>;
  };
  export default alasql;
}

// adm-zip (optional)
declare module 'adm-zip' {
  interface ZipEntry {
    entryName: string;
    isDirectory: boolean;
    header: {
      size: number;
      compressedSize: number;
      time: Date;
      attr: number;
    };
    getData(): Buffer;
  }
  class AdmZip {
    constructor(filePath?: string | Buffer);
    getEntries(): ZipEntry[];
    getEntry(name: string): ZipEntry | null;
    readAsText(entry: string | ZipEntry, encoding?: string): string;
    extractAllTo(targetPath: string, overwrite?: boolean): void;
    extractEntryTo(entryName: string, targetPath: string, maintainEntryPath?: boolean, overwrite?: boolean): boolean;
    addFile(entryName: string, content: Buffer, comment?: string, attr?: number): void;
    addLocalFile(localPath: string, zipPath?: string, zipName?: string): void;
    addLocalFolder(localPath: string, zipPath?: string, filter?: (entryPath: string) => boolean): void;
    writeZip(targetFileName?: string): void;
    toBuffer(): Buffer;
  }
  export default AdmZip;
}

// xlsx (optional)
declare module 'xlsx' {
  interface Sheet {
    [key: string]: unknown;
  }
  interface WorkBook {
    SheetNames: string[];
    Sheets: Record<string, Sheet>;
  }
  function readFile(filename: string, options?: unknown): WorkBook;
  function read(data: Buffer | ArrayBuffer | string, options?: unknown): WorkBook;
  const utils: {
    sheet_to_json<T = unknown>(sheet: Sheet, options?: unknown): T[];
    json_to_sheet(data: unknown[], options?: unknown): Sheet;
    book_new(): WorkBook;
    book_append_sheet(workbook: WorkBook, sheet: Sheet, name: string): void;
  };
  function writeFile(workbook: WorkBook, filename: string, options?: unknown): void;
}

// tar / sharp (optional) — typed-`any` fallback so
// `tsc --noEmit` passes when CI's `npm ci` omits optional deps.
//
// ATTENTION — ne PAS étendre cette forme abrégée à un paquet qui porte ses
// propres types. Une déclaration `declare module 'x';` sans corps ÉCRASE les
// types réels, elle ne s'efface pas devant eux. Mesuré le 21/09/2026 : ajouter
// `declare module 'playwright';` à ce fichier fait passer le typecheck de 0 à
// 6 erreurs TS2709 (« Cannot use namespace 'Browser' as a type ») dans
// hermes-browser-backends.ts. Le commentaire précédent affirmait ici que « les
// types réels prennent le dessus (vérifié dans les deux sens) » : c'est faux,
// et la vérification n'avait pas eu lieu.
//
// `tar` et `sharp` restent sûrs car ni l'un ni l'autre n'expose de namespace
// utilisé comme type dans ce dépôt. Pour tout autre paquet, écrire un corps de
// module explicite (voir `node-llama-cpp` ou `xlsx` plus haut).
declare module 'tar';
declare module 'sharp';

// @mlc-ai/web-llm (optional)
declare module '@mlc-ai/web-llm' {
  export class MLCEngine {
    reload(
      model: string,
      options?: { initProgressCallback?: (progress: { progress: number; text: string }) => void }
    ): Promise<void>;

    chat: {
      completions: {
        create(options: {
          messages: Array<{ role: string; content: string }>;
          max_tokens?: number;
          temperature?: number;
          stream?: boolean;
        }): Promise<{
          choices: Array<{
            message?: { content: string };
            delta?: { content?: string };
          }>;
          usage?: { total_tokens: number };
        }>;
      };
    };
  }
}
