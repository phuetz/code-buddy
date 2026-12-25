import { resolveSessionPath, sessionDirectory } from '../workspace/workspace-isolation.js';
import { UnifiedVfsRouter } from '../services/vfs/unified-vfs-router.js';
import path from 'path';
import { ToolResult, getErrorMessage } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { readOdf } from './odf-reader.js';
import { checkSecretFileAccess, formatSecretRefusal } from '../security/secret-files.js';

export interface DocumentContent {
  text: string;
  type: 'docx' | 'xlsx' | 'pptx' | 'odt' | 'ods' | 'odp' | 'rtf' | 'csv';
  metadata: DocumentMetadata;
  sheets?: SheetContent[]; // For spreadsheets
  slides?: SlideContent[]; // For presentations
}

export interface DocumentMetadata {
  title?: string;
  author?: string;
  creator?: string;
  created?: string;
  modified?: string;
  lastModifiedBy?: string;
  pageCount?: number;
  wordCount?: number;
  embeddedImageCount?: number;
  sheetCount?: number;
  slideCount?: number;
}

export interface SheetContent {
  name: string;
  data: string[][];
  rowCount: number;
  colCount: number;
}

export interface SlideContent {
  number: number;
  title?: string;
  text: string;
}

export interface ExtractedDocumentImage {
  sourcePath: string;
  outputPath: string;
  markdownRef: string;
  size: number;
}

interface DocxImageRelationship {
  id: string;
  target: string;
  zipPath: string;
}

/**
 * Document Tool for reading Office documents (DOCX, XLSX, PPTX) and other formats
 * Uses ZIP-based extraction for Office Open XML formats
 */
export class DocumentTool {
  private readonly supportedFormats = ['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf', '.csv', '.tsv'];
  private readonly maxFileSizeMB = 100;
  private vfs = UnifiedVfsRouter.Instance;

  /**
   * Read document content
   */
  async readDocument(filePath: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'document');
      const secret = checkSecretFileAccess(resolvedPath, 'read');
      if (secret.secret) return { success: false, error: formatSecretRefusal(resolvedPath, secret) };

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Document not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      if (!this.supportedFormats.includes(ext)) {
        return {
          success: false,
          error: `Unsupported format: ${ext}. Supported: ${this.supportedFormats.join(', ')}`
        };
      }

      const stats = await this.vfs.stat(resolvedPath);
      const fileSizeMB = stats.size / (1024 * 1024);
      if (fileSizeMB > this.maxFileSizeMB) {
        return {
          success: false,
          error: `File too large: ${fileSizeMB.toFixed(2)}MB. Max: ${this.maxFileSizeMB}MB`
        };
      }

      let content: DocumentContent;

      switch (ext) {
        case '.docx':
          content = await this.readDocx(resolvedPath);
          break;
        case '.xlsx':
          content = await this.readXlsx(resolvedPath);
          break;
        case '.pptx':
          content = await this.readPptx(resolvedPath);
          break;
        case '.odt':
        case '.ods':
        case '.odp':
          content = await this.readOdf(resolvedPath, ext.slice(1) as 'odt' | 'ods' | 'odp');
          break;
        case '.csv':
        case '.tsv':
          content = await this.readCsv(resolvedPath, ext === '.tsv' ? '\t' : ',');
          break;
        case '.rtf':
          content = await this.readRtf(resolvedPath);
          break;
        default:
          return {
            success: false,
            error: `Format ${ext} is recognized but not yet fully implemented`
          };
      }

      return {
        success: true,
        output: this.formatOutput(content, filePath),
        data: content
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to read document: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Extract embedded DOCX images to a directory so downstream OCR or deliverable
   * generation can inspect screenshots instead of only seeing text markers.
   */
  async extractEmbeddedImages(filePath: string, outputDir?: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'document');
      const input = this.vfs.resolvePath(resolvedPath, sessionDirectory(), 'read');
      if (!input.valid) return { success: false, error: input.error };

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Document not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      if (ext !== '.docx') {
        return {
          success: false,
          error: 'Embedded image extraction currently supports DOCX files only'
        };
      }

      const stats = await this.vfs.stat(resolvedPath);
      const fileSizeMB = stats.size / (1024 * 1024);
      if (fileSizeMB > this.maxFileSizeMB) {
        return {
          success: false,
          error: `File too large: ${fileSizeMB.toFixed(2)}MB. Max: ${this.maxFileSizeMB}MB`
        };
      }

      const AdmZip = (await import('adm-zip')).default;
      const buffer = await this.vfs.readFileBuffer(resolvedPath);
      const zip = new AdmZip(buffer);
      const selectedImages = this.selectDocxImagesForExtraction(zip);
      const resolvedOutputDir = outputDir
        ? path.resolve(sessionDirectory(), outputDir)
        : path.join(path.dirname(resolvedPath), `${path.basename(resolvedPath, ext)}-images`);

      if (selectedImages.length === 0) {
        return {
          success: true,
          output: `No embedded images found in ${filePath}`,
          data: { images: [], outputDir: resolvedOutputDir }
        };
      }

      const validateDestination = (destination: string): void => {
        const validation = this.vfs.resolvePath(destination, sessionDirectory(), 'write');
        if (!validation.valid) throw new Error(validation.error);
      };
      validateDestination(resolvedOutputDir);
      // Preflight the whole selection before creating any outputs. Bound both
      // entry count and declared decompressed bytes before calling getData().
      if (selectedImages.length > 1000) throw new Error('Too many embedded images (max 1000)');
      let totalBytes = 0;
      const destinations = new Set<string>();
      for (const { entry } of selectedImages) {
        if (!/^word\/media\/[^/\\]+\.(png|jpe?g|gif|bmp|tiff?|webp|emf|wmf)$/i.test(entry.entryName)) {
          throw new Error(`Unsupported embedded image: ${entry.entryName}`);
        }
        totalBytes += zip.getEntry(entry.entryName)?.header.size ?? 0;
        if (totalBytes > this.maxFileSizeMB * 1024 * 1024) throw new Error('Embedded images exceed decompressed size limit');
        const destination = path.join(resolvedOutputDir, path.basename(entry.entryName));
        validateDestination(destination);
        if (destinations.has(destination) || await this.vfs.exists(destination)) {
          throw new Error(`Image output already exists: ${destination}`);
        }
        destinations.add(destination);
      }
      validateDestination(resolvedOutputDir);
      await this.vfs.ensureDir(resolvedOutputDir);

      const images: ExtractedDocumentImage[] = [];
      for (const selected of selectedImages) {
        const fileName = path.basename(selected.entry.entryName);
        if (!fileName) continue;
        const imageBuffer = selected.entry.getData();
        const outputPath = path.join(resolvedOutputDir, fileName);
        const markdownRef = `![Source screenshot - ${fileName}](${formatMarkdownPath(outputPath)})`;
        validateDestination(outputPath);
        if (await this.vfs.exists(outputPath)) throw new Error(`Image output already exists: ${outputPath}`);
        await this.vfs.writeFileBuffer(outputPath, imageBuffer);
        images.push({
          sourcePath: selected.entry.entryName,
          outputPath,
          markdownRef,
          size: imageBuffer.length
        });
      }

      return {
        success: true,
        output: [
          `Extracted ${images.length} embedded image(s) to ${resolvedOutputDir}`,
          ...images.map(image => `- ${image.outputPath} (${image.size} bytes)`),
          ...(images.length > 0
            ? [
                'Markdown references for generate_document:',
                ...images.map(image => `- ${image.markdownRef}`)
              ]
            : [])
        ].join('\n'),
        data: { images, outputDir: resolvedOutputDir }
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to extract embedded images: ${getErrorMessage(error)}`
      };
    }
  }

  private selectDocxImagesForExtraction(zip: {
    getEntries: () => Array<{ isDirectory: boolean; entryName: string; getData: () => Buffer }>;
    getEntry: (entryName: string) => { isDirectory: boolean; entryName: string; getData: () => Buffer } | null;
    readAsText: (path: string) => string;
  }): Array<{ relationshipId?: string; entry: { isDirectory: boolean; entryName: string; getData: () => Buffer } }> {
    const relationships = this.extractDocxImageRelationshipEntries(zip);
    const byId = new Map(relationships.map(relationship => [relationship.id, relationship]));
    const documentXml = safeReadZipText(zip, 'word/document.xml');
    const orderedRelationshipIds = documentXml
      ? this.extractDocxImageRelationshipIdsInDocumentOrder(documentXml)
      : [];
    const selectedRelationships = orderedRelationshipIds
      .map(id => byId.get(id))
      .filter((relationship): relationship is DocxImageRelationship => Boolean(relationship));
    const relationshipsToExtract = selectedRelationships.length > 0 ? selectedRelationships : relationships;

    if (relationshipsToExtract.length > 0) {
      const seen = new Set<string>();
      return relationshipsToExtract
        .filter(relationship => {
          if (seen.has(relationship.zipPath)) return false;
          seen.add(relationship.zipPath);
          return true;
        })
        .map(relationship => {
          const entry = zip.getEntry(relationship.zipPath);
          return entry && !entry.isDirectory
            ? { relationshipId: relationship.id, entry }
            : null;
        })
        .filter((image): image is { relationshipId: string; entry: { isDirectory: boolean; entryName: string; getData: () => Buffer } } => Boolean(image));
    }

    // Backward-compatible fallback for minimal synthetic DOCX files or unusual
    // packages that include media but omit document relationships.
    return zip.getEntries()
      .filter(entry => !entry.isDirectory && entry.entryName.startsWith('word/media/'))
      .map(entry => ({ entry }));
  }

  /**
   * Read DOCX file
   */
  private async readDocx(filePath: string): Promise<DocumentContent> {
    const AdmZip = (await import('adm-zip')).default;
    const buffer = await this.vfs.readFileBuffer(filePath);
    const zip = new AdmZip(buffer);

    // Read document.xml
    const documentXml = zip.readAsText('word/document.xml');

    const relationships = this.extractDocxRelationships(zip);

    // Extract text from XML while preserving paragraph, table, and image
    // positions. Question documents depend on those breaks to keep
    // analysis/context attached to the right question.
    const extraction = this.extractDocxText(documentXml, relationships);
    const { text } = extraction;

    // Try to read metadata from core.xml
    const metadata = this.extractDocxMetadata(zip);

    return {
      text,
      type: 'docx',
      metadata: {
        ...metadata,
        wordCount: text.split(/\s+/).filter(w => w.length > 0).length,
        embeddedImageCount: extraction.embeddedImageCount
      }
    };
  }

  /**
   * Read XLSX file with async processing to avoid blocking the event loop
   */
  private async readXlsx(filePath: string): Promise<DocumentContent> {
    const AdmZip = (await import('adm-zip')).default;
    const buffer = await this.vfs.readFileBuffer(filePath);
    const zip = new AdmZip(buffer);

    // Read shared strings asynchronously
    const sharedStrings = await this.parseSharedStringsAsync(zip);

    // Workbook order and names belong to relationships, not physical filenames.
    await this.yieldToEventLoop();
    const sheetEntries = zip.getEntry('xl/_rels/workbook.xml.rels')
      ? this.getReferencedOfficeParts(zip, 'xl/workbook.xml', 'sheet', 'worksheet')
      : this.getUnrelatedWorksheetParts(zip);

    // Process sheets in batches to avoid blocking
    const sheets: SheetContent[] = [];
    const parseErrors: string[] = [];
    const BATCH_SIZE = 3;

    for (let i = 0; i < sheetEntries.length; i += BATCH_SIZE) {
      // Yield to event loop between batches
      if (i > 0) {
        await this.yieldToEventLoop();
      }

      const batch = sheetEntries.slice(i, i + BATCH_SIZE);

      for (const { entryName, xml } of batch) {
        const sheetName = this.getXmlAttribute(xml, 'name') ?? `Sheet${sheets.length + 1}`;
        try {
          const sheetXml = zip.readAsText(entryName);
          const sheetData = this.parseSheetXml(sheetXml, sharedStrings);

          sheets.push({
            name: sheetName,
            data: sheetData.data,
            rowCount: sheetData.data.length,
            colCount: sheetData.maxCol
          });
        } catch (error) {
          // Log error and continue with remaining sheets
          const errorMsg = `Failed to parse ${sheetName}: ${getErrorMessage(error)}`;
          parseErrors.push(errorMsg);
          logger.error(`[DocumentTool] ${errorMsg}`);
        }
      }
    }

    // Combine all sheet text
    let text = sheets.map(s =>
      `[${s.name}]\n` + s.data.map(row => row.join('\t')).join('\n')
    ).join('\n\n');

    // Append parse errors if any occurred
    if (parseErrors.length > 0) {
      text += `\n\n[Parse Warnings]\n${parseErrors.join('\n')}`;
    }

    return {
      text,
      type: 'xlsx',
      metadata: {
        sheetCount: sheets.length
      },
      sheets
    };
  }

  /**
   * Parse shared strings XML asynchronously
   */
  private async parseSharedStringsAsync(zip: { readAsText: (path: string) => string; getEntry: (path: string) => unknown }): Promise<string[]> {
    const sharedStrings: string[] = [];
    // An absent part is normal; an unreadable existing part must fail visibly.
    if (!zip.getEntry('xl/sharedStrings.xml')) return sharedStrings;
    await this.yieldToEventLoop();
    const sharedStringsXml = zip.readAsText('xl/sharedStrings.xml');

    // Process in chunks if the XML is large
    const matches = sharedStringsXml.match(/<si\b[^>]*\/>|<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    const CHUNK_SIZE = 1000;

    for (let i = 0; i < matches.length; i += CHUNK_SIZE) {
      if (i > 0) {
        await this.yieldToEventLoop();
      }
      const chunk = matches.slice(i, i + CHUNK_SIZE);
      for (const match of chunk) {
        sharedStrings.push(this.extractSpreadsheetString(match));
      }
    }
    return sharedStrings;
  }

  /** One OOXML string item may contain several rich-text runs. */
  private extractSpreadsheetString(xml: string): string {
    const withoutPhonetics = xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
    return [...withoutPhonetics.matchAll(/<t(?:\s[^>]*[^/])?>([\s\S]*?)<\/t>/g)]
      .map(match => this.decodeXmlText(match[1] ?? ''))
      .join('');
  }

  /**
   * A workbook without `xl/_rels/workbook.xml.rels` (minimal generators) has
   * no sheet identity to follow. Keep the earlier reading: `sheetN.xml` in N
   * order, names taken by position. A present but broken relation still fails.
   */
  private getUnrelatedWorksheetParts(
    zip: { readAsText: (entryName: string) => string; getEntry: (entryName: string) => unknown; getEntries: () => Array<{ entryName: string }> }
  ): Array<{ entryName: string; xml: string }> {
    if (!zip.getEntry('xl/workbook.xml')) throw new Error('Missing Office part: xl/workbook.xml');
    const sheetTags = zip.readAsText('xl/workbook.xml').match(/<sheet\b[^>]*>/g) ?? [];
    return zip.getEntries()
      .map(entry => ({ entryName: entry.entryName, index: Number(/^xl\/worksheets\/sheet(\d+)\.xml$/.exec(entry.entryName)?.[1] ?? 0) }))
      .filter(entry => entry.index > 0)
      .sort((a, b) => a.index - b.index)
      .map(({ entryName, index }) => ({ entryName, xml: sheetTags[index - 1] ?? `<sheet name="Sheet${index}"/>` }));
  }

  /** Resolve only internal parts explicitly referenced by the owning document. */
  private getReferencedOfficeParts(
    zip: { readAsText: (entryName: string) => string; getEntry: (entryName: string) => unknown },
    partPath: string,
    tagName: string,
    relationshipType: string
  ): Array<{ entryName: string; xml: string }> {
    if (!zip.getEntry(partPath)) throw new Error(`Missing Office part: ${partPath}`);
    const partXml = zip.readAsText(partPath);
    const directory = path.posix.dirname(partPath);
    const relsPath = path.posix.join(directory, '_rels', `${path.posix.basename(partPath)}.rels`);
    const relationships = new Map<string, string>();
    const otherSheetIds = new Set<string>();
    const relsXml = zip.getEntry(relsPath) ? zip.readAsText(relsPath) : '';
    for (const xml of relsXml.match(/<Relationship\b[^>]*\/?>/g) ?? []) {
      const id = this.getXmlAttribute(xml, 'Id');
      const target = this.getXmlAttribute(xml, 'Target');
      const type = this.getXmlAttribute(xml, 'Type');
      // Workbook sheets also include chart, macro and dialog tabs. Only cell
      // sheets are extracted; their missing or broken relations still fail.
      if (relationshipType === 'worksheet' && id && type && !type.endsWith('/worksheet')) {
        otherSheetIds.add(id);
      }
      if (id && target && type?.endsWith(`/${relationshipType}`) && this.getXmlAttribute(xml, 'TargetMode') !== 'External') {
        const decodedTarget = decodeURIComponent(target);
        const entryName = path.posix.normalize(decodedTarget.startsWith('/')
          ? decodedTarget.slice(1)
          : path.posix.join(directory, decodedTarget));
        relationships.set(id, entryName);
      }
    }
    return [...partXml.matchAll(new RegExp(`<${tagName}\\b[^>]*>`, 'g'))].flatMap(match => {
      const xml = match[0];
      const id = this.getXmlAttribute(xml, 'r:id');
      if (id && otherSheetIds.has(id)) return [];
      const entryName = id ? relationships.get(id) : undefined;
      if (!entryName || !zip.getEntry(entryName)) {
        throw new Error(`Invalid ${relationshipType} relationship: ${id ?? '(missing r:id)'}`);
      }
      return [{ entryName, xml }];
    });
  }

  /**
   * Yield to the event loop to prevent blocking
   */
  private yieldToEventLoop(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
  }

  /**
   * Parse Excel sheet XML
   */
  private parseSheetXml(xml: string, sharedStrings: string[]): { data: string[][]; maxCol: number } {
    const data: string[][] = [];
    let maxCol = 0;

    // Find all rows
    const rowMatches = xml.match(/<row\b[^>]*\/>|<row\b[^>]*>[\s\S]*?<\/row>/g) || [];

    for (const rowXml of rowMatches) {
      const rowNumMatch = rowXml.match(/r="(\d+)"/);
      const rowNum = rowNumMatch?.[1] !== undefined ? parseInt(rowNumMatch[1]) - 1 : data.length;

      // Ensure row exists
      while (data.length <= rowNum) {
        data.push([]);
      }

      // Find all cells in row
      const cellMatches = rowXml.match(/<c\b[^>]*\/>|<c\b[^>]*>[\s\S]*?<\/c>/g) || [];

      for (const cellXml of cellMatches) {
        const refMatch = cellXml.match(/r="([A-Z]+)(\d+)"/);
        const colStr = refMatch?.[1];
        if (colStr === undefined) continue;

        const colIndex = this.colStringToIndex(colStr);
        maxCol = Math.max(maxCol, colIndex + 1);

        // Ensure row has enough columns
        const row = data[rowNum];
        if (row === undefined) continue;
        while (row.length <= colIndex) {
          row.push('');
        }

        // Get cell value
        const valueMatch = cellXml.match(/<v>([^<]*)<\/v>/);
        let value = valueMatch?.[1] ?? '';

        // Check if it's a shared string reference
        if (/\bt="inlineStr"/.test(cellXml)) {
          value = this.extractSpreadsheetString(cellXml);
        } else if (/\bt="s"/.test(cellXml)) {
          value = sharedStrings[parseInt(value)] ?? '';
        } else {
          value = this.decodeXmlText(value);
        }

        row[colIndex] = value;
      }
    }

    return { data, maxCol };
  }

  /**
   * Convert Excel column string to index (A=0, B=1, ..., AA=26, etc.)
   */
  private colStringToIndex(col: string): number {
    let index = 0;
    for (let i = 0; i < col.length; i++) {
      index = index * 26 + (col.charCodeAt(i) - 64);
    }
    return index - 1;
  }

  /**
   * Read PPTX file
   */
  private async readPptx(filePath: string): Promise<DocumentContent> {
    const AdmZip = (await import('adm-zip')).default;
    const buffer = await this.vfs.readFileBuffer(filePath);
    const zip = new AdmZip(buffer);

    const slides: SlideContent[] = [];
    const slideEntries = this.getReferencedOfficeParts(zip, 'ppt/presentation.xml', 'p:sldId', 'slide');
    if (slideEntries.length > 10000) throw new Error('PPTX exceeds maximum slide count (10000)');

    for (const { entryName } of slideEntries) {
      const slideXml = zip.readAsText(entryName);
      const text = this.extractTextFromXml(slideXml, 'a:t');
      const titleMatch = slideXml.match(/<p:sp[^>]*>[\s\S]*?<p:txBody>[\s\S]*?<a:p>[\s\S]*?<a:t>([^<]+)<\/a:t>/);
      slides.push({ number: slides.length + 1, title: titleMatch?.[1], text });
    }

    const text = slides.map(s =>
      `[Slide ${s.number}${s.title ? ': ' + s.title : ''}]\n${s.text}`
    ).join('\n\n');

    return {
      text,
      type: 'pptx',
      metadata: {
        slideCount: slides.length
      },
      slides
    };
  }

  /**
   * Read ODT/ODS/ODP (OpenDocument) with bounded zip and XML parsing.
   */
  private async readOdf(filePath: string, kind: 'odt' | 'ods' | 'odp'): Promise<DocumentContent> {
    const AdmZip = (await import('adm-zip')).default;
    const buffer = await this.vfs.readFileBuffer(filePath);
    const result = readOdf(new AdmZip(buffer), kind);
    const metadata: DocumentMetadata = { ...result.metadata };
    if (kind === 'odt') metadata.wordCount = result.text.split(/\s+/).filter(w => w.length > 0).length;
    const content: DocumentContent = { text: result.text, type: kind, metadata };
    if (result.sheets) {
      content.sheets = result.sheets.map(s => ({
        name: s.name,
        data: s.data,
        rowCount: s.data.length,
        colCount: s.data.reduce((m, r) => Math.max(m, r.length), 0)
      }));
      metadata.sheetCount = result.sheets.length;
    }
    if (result.slides) {
      content.slides = result.slides.map((s, i) => ({ number: i + 1, title: s.title, text: s.text }));
      metadata.slideCount = result.slides.length;
    }
    return content;
  }

  /**
   * Read CSV/TSV file
   */
  private async readCsv(filePath: string, delimiter: string): Promise<DocumentContent> {
    const content = await this.vfs.readFile(filePath, 'utf8');
    const data = this.parseCsv(content, delimiter);

    const text = data.map(row => row.join('\t')).join('\n');

    return {
      text,
      type: 'csv',
      metadata: {},
      sheets: [{
        name: 'Data',
        data,
        rowCount: data.length,
        colCount: data[0]?.length || 0
      }]
    };
  }

  /** Parse logical records; quoted fields can span physical lines. */
  private parseCsv(content: string, delimiter: string): string[][] {
    const rows: string[][] = [];
    let cells: string[] = [];
    let current = '';
    let inQuotes = false;
    let quoted = false;
    const finishCell = (): void => {
      cells.push(quoted ? current : current.trim());
      current = '';
      quoted = false;
    };
    const finishRow = (): void => {
      if (cells.length || quoted || current.trim()) {
        finishCell();
        rows.push(cells);
      }
      cells = [];
      current = '';
      quoted = false;
    };
    for (let i = 0; i < content.length; i++) {
      const char = content[i];
      if (char === '"') {
        if (inQuotes && content[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
          quoted = true;
        }
      } else if (!inQuotes && char === delimiter) {
        finishCell();
      } else if (!inQuotes && (char === '\n' || char === '\r')) {
        finishRow();
        if (char === '\r' && content[i + 1] === '\n') i++;
      } else {
        current += char;
      }
    }
    if (inQuotes) throw new Error('Unterminated quoted CSV field');
    finishRow();
    return rows;
  }

  /**
   * Read RTF file
   */
  private async readRtf(filePath: string): Promise<DocumentContent> {
    const buffer = await this.vfs.readFileBuffer(filePath);
    const text = this.extractRtfText(buffer);

    return {
      text,
      type: 'rtf',
      metadata: {
        wordCount: text.split(/\s+/).filter(w => w.length > 0).length
      }
    };
  }

  /** Extract body text with group-scoped state; binary payloads never become syntax. */
  private extractRtfText(buffer: Buffer): string {
    if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      buffer = buffer.subarray(3);
    }
    // Latin-1 keeps a one-to-one byte index for hex escapes and binary lengths.
    const content = buffer.toString('latin1');
    if (!/^\{\\rtf\d+\b/.test(content)) throw new Error('Invalid RTF header');
    // Without any \ansicpg, editors that write UTF-8 bytes were read as UTF-8
    // by the earlier reader. Keep that for literal bytes only when the whole
    // file is valid UTF-8; hex escapes keep the ANSI code page.
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    let rawUtf8 = !/\\ansicpg/i.test(content) && /[\x80-\xff]/.test(content);
    if (rawUtf8) {
      try { utf8.decode(buffer); } catch { rawUtf8 = false; }
    }
    // Some Node builds map CP1252 bytes directly to Latin-1. Only the
    // C1 range differs. Decode it explicitly for both literals and hex escapes.
    const windowsPunctuation = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
    const decodeAnsi = (bytes: Uint8Array): string => state.encoding === 'windows-1252'
      ? Buffer.from(bytes).toString('latin1').replace(/[\x80-\x9f]/g, c => windowsPunctuation[c.charCodeAt(0) - 128]!)
      : state.decoder.decode(bytes);
    const decodeRaw = (bytes: Uint8Array): string => {
      if (rawUtf8) {
        try { return utf8.decode(bytes); } catch { /* a skipped fallback byte split a sequence */ }
      }
      return decodeAnsi(bytes);
    };
    let state = { ignored: false, unicodeFallback: 1, encoding: 'windows-1252', decoder: new TextDecoder('windows-1252', { fatal: true }) };
    // Only groups that change decoding state need a snapshot. Bare nested braces
    // consume a depth counter, rather than one heap object per input byte.
    let depth = 0;
    let rootClosed = false;
    const stack: Array<{ depth: number; state: typeof state }> = [];
    const updateState = (patch: Partial<typeof state>): void => {
      if (stack.at(-1)?.depth !== depth) stack.push({ depth, state });
      state = { ...state, ...patch };
    };
    const text: string[] = [];
    let fallback = 0;
    const destinations = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata', 'fldinst', 'listtable', 'listoverridetable', 'datastore', 'themedata']);
    const symbols: Record<string, string> = {
      par: ' ', line: ' ', tab: ' ', emdash: '—', endash: '–', bullet: '•',
      lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”',
    };
    const control = /([a-z]+)(-?\d+)? ?/gy;
    const emit = (value: string): void => {
      if (fallback > 0) fallback--;
      else if (!state.ignored) text.push(value);
    };

    for (let i = 0; i < content.length;) {
      const char = content[i++];
      if (rootClosed) {
        if (!char || !/\s/.test(char)) throw new Error('Content outside the RTF root group');
      } else if (char === '{') {
        depth++;
        fallback = 0;
      } else if (char === '}') {
        if (depth === 0) throw new Error('Unbalanced RTF groups');
        if (stack.at(-1)?.depth === depth) state = stack.pop()!.state;
        depth--;
        rootClosed = depth === 0;
        fallback = 0;
      } else if (char === '\\') {
        const symbol = content[i++];
        if (symbol === undefined) throw new Error('Incomplete RTF escape');
        if (symbol === "'") {
          const bytes: number[] = [];
          // Decode consecutive escaped bytes together (including UTF-8 runs).
          do {
            const hex = content.slice(i, i + 2);
            if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error('Invalid RTF hex escape');
            const byte = parseInt(hex, 16);
            if (fallback > 0) fallback--;
            else if (!state.ignored) bytes.push(byte);
            i += 2;
            if (content[i] !== '\\' || content[i + 1] !== "'") break;
            i += 2;
          } while (i < content.length);
          if (bytes.length) text.push(decodeAnsi(Uint8Array.from(bytes)));
        } else if (/[a-z]/.test(symbol)) {
          control.lastIndex = i - 1;
          const match = control.exec(content);
          if (!match) throw new Error('Invalid RTF control word');
          i = control.lastIndex;
          const word = match[1] ?? '';
          const parameter = match[2] === undefined ? undefined : Number(match[2]);
          if (parameter !== undefined && !Number.isSafeInteger(parameter)) throw new Error('Invalid RTF parameter');
          if (word === 'bin') {
            if (parameter === undefined || parameter < 0 || parameter > content.length - i) throw new Error('Invalid RTF binary length');
            i += parameter;
            if (fallback > 0) fallback--;
          } else if (fallback > 0) {
            // Every control word counts as one ANSI fallback character.
            fallback--;
          } else if (destinations.has(word)) {
            if (!state.ignored) updateState({ ignored: true });
          } else if (word === 'uc') {
            if (parameter === undefined || parameter < 0) throw new Error('Invalid RTF Unicode fallback length');
            if (state.unicodeFallback !== parameter) updateState({ unicodeFallback: parameter });
          } else if (word === 'u') {
            if (parameter === undefined || parameter < -32768 || parameter > 65535) throw new Error('Invalid RTF Unicode value');
            if (!state.ignored) text.push(String.fromCharCode(parameter & 0xffff));
            fallback = state.unicodeFallback;
          } else if (word === 'ansicpg') {
            const encoding = parameter === 65001 ? 'utf-8' : `windows-${parameter}`;
            if (state.encoding !== encoding) updateState({ encoding, decoder: new TextDecoder(encoding, { fatal: true }) });
          } else if (symbols[word] !== undefined) {
            emit(symbols[word]);
          }
        } else if (fallback > 0) {
          fallback--;
        } else if (symbol === '*') {
          if (!state.ignored) updateState({ ignored: true });
        } else if (symbol === '\\' || symbol === '{' || symbol === '}') {
          emit(symbol);
        } else if (symbol === '~') {
          emit(' ');
        } else if (symbol === '_') {
          emit('‑');
        }
      } else if (char !== '\r' && char !== '\n') {
        const start = i - 1;
        while (i < content.length && !/[{}\\\r\n]/.test(content[i] ?? '')) i++;
        const skip = Math.min(fallback, i - start);
        fallback -= skip;
        if (!state.ignored && start + skip < i) {
          text.push(decodeRaw(buffer.subarray(start + skip, i)));
        }
      }
    }
    if (depth) throw new Error('Unbalanced RTF groups');
    // Preserve the existing plain-text whitespace normalization contract.
    return text.join('').replace(/\s+/g, ' ').trim();
  }

  /**
   * Extract text from XML content
   */
  private extractTextFromXml(xml: string, tagName: string): string {
    return this.extractTextRunsFromXml(xml, tagName)
      .map(text => text.trim())
      .filter(Boolean)
      .join(' ');
  }

  private extractDocxText(
    documentXml: string,
    relationships: Map<string, string> = new Map()
  ): { text: string; embeddedImageCount: number } {
    const bodyMatch = documentXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
    const sourceXml = bodyMatch?.[1] || documentXml;
    const blocks = this.extractXmlBlocks(sourceXml, ['w:p', 'w:tbl']);

    if (blocks.length === 0) {
      const text = this.extractTextFromXml(documentXml, 'w:t');
      const imageMarkers = this.extractDocxImageMarkers(documentXml, relationships);
      return {
        text: [text, ...imageMarkers].filter(Boolean).join('\n'),
        embeddedImageCount: imageMarkers.length
      };
    }

    const lines: string[] = [];
    let embeddedImageCount = 0;

    for (const block of blocks) {
      if (block.tagName === 'w:tbl') {
        const table = this.extractDocxTableText(block.xml, relationships);
        if (table.lines.length > 0) {
          lines.push('[Table]', ...table.lines);
        }
        embeddedImageCount += table.embeddedImageCount;
        continue;
      }

      const paragraph = this.extractDocxParagraphText(block.xml, relationships);
      if (paragraph.lines.length > 0) {
        lines.push(...paragraph.lines);
      }
      embeddedImageCount += paragraph.embeddedImageCount;
    }

    return {
      text: lines.filter(Boolean).join('\n'),
      embeddedImageCount
    };
  }

  private extractXmlBlocks(xml: string, tagNames: string[]): Array<{ tagName: string; xml: string }> {
    const pattern = tagNames.map(tag => tag.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|');
    const regex = new RegExp(`<(${pattern})\\b[^>]*>[\\s\\S]*?</\\1>`, 'g');
    const blocks: Array<{ tagName: string; xml: string }> = [];
    let match: RegExpExecArray | null;

    while ((match = regex.exec(xml)) !== null) {
      blocks.push({ tagName: match[1] ?? '', xml: match[0] });
    }

    return blocks;
  }

  private extractDocxTableText(
    tableXml: string,
    relationships: Map<string, string>
  ): { lines: string[]; embeddedImageCount: number } {
    const rows = this.extractXmlBlocks(tableXml, ['w:tr']);
    const lines: string[] = [];
    let embeddedImageCount = 0;

    for (const row of rows) {
      const cells = this.extractXmlBlocks(row.xml, ['w:tc']);
      const cellTexts: string[] = [];

      for (const cell of cells) {
        const paragraphs = this.extractXmlBlocks(cell.xml, ['w:p']);
        const paragraphLines: string[] = [];

        for (const paragraphXml of paragraphs) {
          const paragraph = this.extractDocxParagraphText(paragraphXml.xml, relationships);
          paragraphLines.push(...paragraph.lines);
          embeddedImageCount += paragraph.embeddedImageCount;
        }

        if (paragraphs.length === 0) {
          const paragraph = this.extractDocxParagraphText(cell.xml, relationships);
          paragraphLines.push(...paragraph.lines);
          embeddedImageCount += paragraph.embeddedImageCount;
        }

        cellTexts.push(paragraphLines.join(' / ').replace(/\s*\n\s*/g, ' / ').trim());
      }

      const rowText = cellTexts.join('\t').trim();
      if (rowText) {
        lines.push(rowText);
      }
    }

    return { lines, embeddedImageCount };
  }

  private extractDocxParagraphText(
    paragraphXml: string,
    relationships: Map<string, string>
  ): { lines: string[]; embeddedImageCount: number } {
    const text = this.extractTextRunsFromXml(paragraphXml, 'w:t').join('').trim();
    const imageMarkers = this.extractDocxImageMarkers(paragraphXml, relationships);

    return {
      lines: [text, ...imageMarkers].filter(Boolean),
      embeddedImageCount: imageMarkers.length
    };
  }

  private extractDocxImageMarkers(paragraphXml: string, relationships: Map<string, string>): string[] {
    const relIds = new Set<string>();
    const relRegex = /\br:(?:embed|link|id)=["']([^"']+)["']/g;
    let match: RegExpExecArray | null;
    const hasImageMarkup = /<(?:w:drawing|w:pict|pic:pic|v:imagedata)\b/.test(paragraphXml);

    while ((match = relRegex.exec(paragraphXml)) !== null) {
      relIds.add(this.decodeXmlText(match[1] ?? ''));
    }

    const markers = [...relIds]
      .map(relId => relationships.get(relId))
      .filter((target): target is string => Boolean(target))
      .map(target => `[Embedded image: ${target}]`);

    if (markers.length === 0 && hasImageMarkup) {
      markers.push('[Embedded image]');
    }

    return markers;
  }

  private extractTextRunsFromXml(xml: string, tagName: string): string[] {
    const regex = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'g');
    const texts: string[] = [];
    let match: RegExpExecArray | null;

    while ((match = regex.exec(xml)) !== null) {
      texts.push(this.decodeXmlText(match[1] ?? ''));
    }

    return texts;
  }

  private decodeXmlText(text: string): string {
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");
  }

  private extractDocxRelationships(zip: { readAsText: (path: string) => string }): Map<string, string> {
    const relationships = new Map<string, string>();
    for (const relationship of this.extractDocxImageRelationshipEntries(zip)) {
      relationships.set(relationship.id, relationship.target);
    }
    return relationships;
  }

  private extractDocxImageRelationshipEntries(zip: { readAsText: (path: string) => string }): DocxImageRelationship[] {
    const relationships: DocxImageRelationship[] = [];
    try {
      const relsXml = zip.readAsText('word/_rels/document.xml.rels');
      const relMatches = relsXml.match(/<Relationship\b[^>]*\/?>/g) || [];

      for (const relXml of relMatches) {
        const id = this.getXmlAttribute(relXml, 'Id');
        const type = this.getXmlAttribute(relXml, 'Type');
        const target = this.getXmlAttribute(relXml, 'Target');
        const targetMode = this.getXmlAttribute(relXml, 'TargetMode');

        if (id && target && targetMode !== 'External' && type?.endsWith('/image')) {
          const zipPath = resolveDocxImageTargetToZipPath(target);
          if (zipPath) {
            relationships.push({ id, target, zipPath });
          }
        }
      }
    } catch {
      // Relationship extraction is best-effort; text extraction can continue.
    }

    return relationships;
  }

  private extractDocxImageRelationshipIdsInDocumentOrder(documentXml: string): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const relRegex = /\br:(?:embed|link)=["']([^"']+)["']/g;
    let match: RegExpExecArray | null;

    while ((match = relRegex.exec(documentXml)) !== null) {
      const id = this.decodeXmlText(match[1] ?? '');
      if (!seen.has(id)) {
        ids.push(id);
        seen.add(id);
      }
    }

    return ids;
  }

  private getXmlAttribute(xml: string, attributeName: string): string | undefined {
    const match = xml.match(new RegExp(`\\b${attributeName}=(["'])(.*?)\\1`));
    return match ? this.decodeXmlText(match[2] ?? '') : undefined;
  }

  /**
   * Extract DOCX metadata
   */
  private extractDocxMetadata(zip: { readAsText: (path: string) => string }): DocumentMetadata {
    const metadata: DocumentMetadata = {};

    try {
      const coreXml = zip.readAsText('docProps/core.xml');

      const titleMatch = coreXml.match(/<dc:title>([^<]*)<\/dc:title>/);
      if (titleMatch) metadata.title = titleMatch[1];

      const creatorMatch = coreXml.match(/<dc:creator>([^<]*)<\/dc:creator>/);
      if (creatorMatch) metadata.author = creatorMatch[1];

      const createdMatch = coreXml.match(/<dcterms:created[^>]*>([^<]*)<\/dcterms:created>/);
      if (createdMatch) metadata.created = createdMatch[1];

      const modifiedMatch = coreXml.match(/<dcterms:modified[^>]*>([^<]*)<\/dcterms:modified>/);
      if (modifiedMatch) metadata.modified = modifiedMatch[1];

      const lastModifiedByMatch = coreXml.match(/<cp:lastModifiedBy>([^<]*)<\/cp:lastModifiedBy>/);
      if (lastModifiedByMatch) metadata.lastModifiedBy = lastModifiedByMatch[1];
    } catch {
      // Metadata extraction failed
    }

    return metadata;
  }

  /**
   * Format output for display
   */
  private formatOutput(content: DocumentContent, filePath: string): string {
    const lines: string[] = [];
    const typeEmoji = {
      docx: '📝',
      xlsx: '📊',
      pptx: '📽️',
      csv: '📊',
      rtf: '📝',
      odt: '📝',
      ods: '📊',
      odp: '📽️'
    };

    lines.push(`${typeEmoji[content.type] || '📄'} ${content.type.toUpperCase()}: ${path.basename(filePath)}`);

    if (content.metadata.title) {
      lines.push(`   Title: ${content.metadata.title}`);
    }
    if (content.metadata.author) {
      lines.push(`   Author: ${content.metadata.author}`);
    }
    if (content.metadata.wordCount) {
      lines.push(`   Words: ${content.metadata.wordCount}`);
    }
    if (content.metadata.embeddedImageCount) {
      lines.push(`   Images: ${content.metadata.embeddedImageCount}`);
    }
    if (content.metadata.sheetCount) {
      lines.push(`   Sheets: ${content.metadata.sheetCount}`);
    }
    if (content.metadata.slideCount) {
      lines.push(`   Slides: ${content.metadata.slideCount}`);
    }

    lines.push('');
    lines.push('--- Content ---');
    lines.push(content.text.slice(0, 5000));

    if (content.text.length > 5000) {
      lines.push(`\n... [truncated, ${content.text.length - 5000} more characters]`);
    }

    return lines.join('\n');
  }

  /**
   * List supported documents in directory
   */
  async listDocuments(dirPath: string = '.'): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(dirPath, 'document');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Directory not found: ${dirPath}`
        };
      }

      const entries = await this.vfs.readDirectory(resolvedPath);
      const docs = entries.filter(e => {
        if (!e.isFile) return false;
        const ext = path.extname(e.name).toLowerCase();
        return this.supportedFormats.includes(ext);
      });

      if (docs.length === 0) {
        return {
          success: true,
          output: `No supported documents found in ${dirPath}`
        };
      }

      const docListPromises = docs.map(async doc => {
        const fullPath = path.join(resolvedPath, doc.name);
        const stats = await this.vfs.stat(fullPath);
        const ext = path.extname(doc.name).toLowerCase();
        const emoji = ext.includes('doc') ? '📝' : ext.includes('xls') || ext === '.csv' ? '📊' : '📽️';
        return `  ${emoji} ${doc.name} (${this.formatSize(stats.size)})`;
      });

      const docList = (await Promise.all(docListPromises)).join('\n');

      return {
        success: true,
        output: `Documents in ${dirPath}:\n${docList}`
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to list documents: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Check if file is a supported document
   */
  isDocument(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    return this.supportedFormats.includes(ext);
  }

  /**
   * Format file size
   */
  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
}

function safeReadZipText(zip: { readAsText: (path: string) => string }, entryName: string): string | null {
  try {
    return zip.readAsText(entryName);
  } catch {
    return null;
  }
}

function resolveDocxImageTargetToZipPath(target: string): string | null {
  const normalized = target.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..')) {
    return null;
  }

  const zipPath = normalized.startsWith('word/')
    ? normalized
    : path.posix.join('word', normalized);

  return zipPath.startsWith('word/media/') ? zipPath : null;
}

function formatMarkdownPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}
