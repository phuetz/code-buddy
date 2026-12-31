/**
 * Lecture bornée des documents OpenDocument (ODT, ODS, ODP).
 *
 * - Zip : nombre d'entrées, taille déclarée et taille réellement décompressée
 *   sont bornées (la décompression elle-même est plafonnée, l'en-tête du zip
 *   pouvant mentir).
 * - XML : analyseur à balayage sans résolution d'entités. Toute déclaration
 *   DOCTYPE / ENTITY est refusée (pas de XXE, pas de « billion laughs »),
 *   la profondeur d'imbrication et le nombre de jetons sont plafonnés.
 * - Texte : budget global des caractères UTF-16 construits, y compris les
 *   copies logiques des cellules répétées, les séparateurs et le rendu final.
 *   Vérifié avant expansion/concaténation ; dépassement = refus, jamais coupe.
 * - Aucune dépendance nouvelle : adm-zip et zlib sont déjà présents.
 */
import zlib from 'zlib';

export interface OdfLimits {
  maxZipEntries: number;
  maxXmlBytes: number;
  maxXmlDepth: number;
  maxTokens: number;
  maxCells: number;
  maxCols: number;
  maxTextChars: number;
}

export const DEFAULT_ODF_LIMITS: OdfLimits = {
  maxZipEntries: 5000,
  maxXmlBytes: 64 * 1024 * 1024,
  maxXmlDepth: 100,
  maxTokens: 5_000_000,
  maxCells: 1_000_000,
  maxCols: 16384,
  maxTextChars: 4 * 1024 * 1024,
};

export interface OdfMetadata {
  title?: string;
  author?: string;
  creator?: string;
  created?: string;
  modified?: string;
}

export interface OdfSheet {
  name: string;
  data: string[][];
}

export interface OdfSlide {
  name?: string;
  title?: string;
  text: string;
}

export interface OdfResult {
  kind: 'odt' | 'ods' | 'odp';
  text: string;
  metadata: OdfMetadata;
  sheets?: OdfSheet[];
  slides?: OdfSlide[];
}

interface ZipEntryLike {
  entryName: string;
  isDirectory: boolean;
  header: { size: number; method: number };
  getCompressedData(): Buffer;
}

interface ZipLike {
  // adm-zip type its entries loosely; the members used here are checked at the cast below.
  getEntries(): unknown[];
}

const MIME_BY_KIND: Record<string, 'odt' | 'ods' | 'odp'> = {
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
};

/** Décompresse une entrée en plafonnant la taille réellement produite. */
function readEntryBounded(entry: ZipEntryLike, maxBytes: number): string {
  if (entry.header.size > maxBytes) {
    throw new Error(`ODF entry ${entry.entryName} too large (${entry.header.size} bytes, max ${maxBytes})`);
  }
  const raw = entry.getCompressedData();
  let out: Buffer;
  if (entry.header.method === 0) {
    out = raw;
  } else if (entry.header.method === 8) {
    try {
      out = zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error(`ODF entry ${entry.entryName} exceeds ${maxBytes} bytes once decompressed`);
      }
      throw error;
    }
  } else {
    throw new Error(`ODF entry ${entry.entryName}: unsupported compression method ${entry.header.method}`);
  }
  if (out.length > maxBytes) {
    throw new Error(`ODF entry ${entry.entryName} exceeds ${maxBytes} bytes`);
  }
  return out.toString('utf8');
}

/* ---------------------------------------------------------------- XML */

type XmlEvent =
  | { t: 'open'; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { t: 'close'; name: string }
  | { t: 'text'; text: string };

const ENTITY_MAP: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Décode uniquement les cinq entités prédéfinies et les références numériques. */
export function decodeXmlEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x')) return safeCodePoint(parseInt(body.slice(2), 16), whole);
    if (body.startsWith('#')) return safeCodePoint(parseInt(body.slice(1), 10), whole);
    return ENTITY_MAP[body] ?? whole;
  });
}

function safeCodePoint(n: number, fallback: string): string {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return fallback;
  return String.fromCodePoint(n);
}

const ATTR_RE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(src: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(src)) !== null) {
    attrs[m[1] as string] = decodeXmlEntities((m[2] ?? m[3]) ?? '');
  }
  return attrs;
}

/**
 * Balayage du XML. Lève une erreur sur DOCTYPE/ENTITY, dépassement de
 * profondeur ou de nombre de jetons, imbrication incohérente.
 */
export function scanXml(xml: string, limits: OdfLimits, onEvent: (e: XmlEvent) => void): void {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error('XML refused: DOCTYPE/ENTITY declarations are not allowed');
  }
  const stack: string[] = [];
  let tokens = 0;
  let i = 0;
  const n = xml.length;
  while (i < n) {
    if (++tokens > limits.maxTokens) throw new Error('XML too complex (token limit)');
    if (xml.charCodeAt(i) !== 60 /* < */) {
      const next = xml.indexOf('<', i);
      const end = next === -1 ? n : next;
      onEvent({ t: 'text', text: decodeXmlEntities(xml.slice(i, end)) });
      i = end;
      continue;
    }
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      if (end === -1) throw new Error('XML malformed: unterminated comment');
      i = end + 3;
    } else if (xml.startsWith('<![CDATA[', i)) {
      const end = xml.indexOf(']]>', i + 9);
      if (end === -1) throw new Error('XML malformed: unterminated CDATA');
      onEvent({ t: 'text', text: xml.slice(i + 9, end) });
      i = end + 3;
    } else if (xml.startsWith('<?', i)) {
      const end = xml.indexOf('?>', i + 2);
      if (end === -1) throw new Error('XML malformed: unterminated processing instruction');
      i = end + 2;
    } else if (xml.startsWith('</', i)) {
      const end = xml.indexOf('>', i + 2);
      if (end === -1) throw new Error('XML malformed: unterminated end tag');
      const name = xml.slice(i + 2, end).trim();
      const top = stack.pop();
      if (top !== name) throw new Error(`XML malformed: </${name}> does not match <${top ?? ''}>`);
      onEvent({ t: 'close', name });
      i = end + 1;
    } else {
      // Fin de balise en tenant compte des guillemets des attributs.
      let j = i + 1;
      let quote = 0;
      while (j < n) {
        const c = xml.charCodeAt(j);
        if (quote) {
          if (c === quote) quote = 0;
        } else if (c === 34 || c === 39) {
          quote = c;
        } else if (c === 62) {
          break;
        }
        j++;
      }
      if (j >= n) throw new Error('XML malformed: unterminated tag');
      let inner = xml.slice(i + 1, j);
      const selfClosing = inner.endsWith('/');
      if (selfClosing) inner = inner.slice(0, -1);
      const sp = inner.search(/\s/);
      const name = sp === -1 ? inner : inner.slice(0, sp);
      if (!name) throw new Error('XML malformed: empty tag name');
      const attrs = sp === -1 ? {} : parseAttrs(inner.slice(sp));
      if (!selfClosing) {
        stack.push(name);
        if (stack.length > limits.maxXmlDepth) throw new Error(`XML too deep (max ${limits.maxXmlDepth})`);
      }
      onEvent({ t: 'open', name, attrs, selfClosing });
      if (selfClosing) onEvent({ t: 'close', name });
      i = j + 1;
    }
  }
  if (stack.length > 0) throw new Error(`XML malformed: <${stack[stack.length - 1]}> not closed`);
}

/* ---------------------------------------------------------- Métadonnées */

class OdfTextBudgetError extends Error {}

/** Budget cumulatif, volontairement conservateur : les intermédiaires comptent aussi. */
class TextBudget {
  private used = 0;

  constructor(private readonly max: number) {
    if (!Number.isSafeInteger(max) || max < 1) throw new Error('Invalid ODF text budget');
  }

  spend(chars: number): void {
    if (!Number.isSafeInteger(chars) || chars < 0 || chars > this.max - this.used) {
      throw new OdfTextBudgetError(`ODF exceeds the text budget (${this.max} UTF-16 characters including intermediate text)`);
    }
    this.used += chars;
  }

  join(parts: string[], separator: string): string {
    this.spend(parts.reduce((sum, part) => sum + part.length, 0) + Math.max(0, parts.length - 1) * separator.length);
    return parts.join(separator);
  }
}

function readMeta(xml: string | null, limits: OdfLimits, textBudget: TextBudget): OdfMetadata {
  const meta: OdfMetadata = {};
  if (!xml) return meta;
  let current: string | null = null;
  let buf = '';
  try {
    scanXml(xml, limits, e => {
      if (e.t === 'open') {
        current = e.name;
        buf = '';
      } else if (e.t === 'text' && current) {
        textBudget.spend(e.text.length);
        buf += e.text;
      } else if (e.t === 'close' && current === e.name) {
        const v = buf.trim();
        if (v) {
          if (e.name === 'dc:title') meta.title = v;
          else if (e.name === 'dc:creator') meta.author = v;
          else if (e.name === 'meta:initial-creator') meta.creator = v;
          else if (e.name === 'meta:creation-date') meta.created = v;
          else if (e.name === 'dc:date') meta.modified = v;
        }
        current = null;
      }
    });
  } catch (error) {
    if (error instanceof OdfTextBudgetError) throw error;
    // Métadonnées illisibles : le contenu reste lisible.
  }
  return meta;
}

/* -------------------------------------------------------------- Contenu */

const SKIPPED = new Set(['text:tracked-changes', 'presentation:notes', 'office:annotation', 'office:forms', 'text:note-citation', 'text:sequence-decls', 'text:user-field-decls', 'text:variable-decls']);

/** Parcours du corps : gère les compteurs de saut (skip) et le texte de paragraphe. */
class BodyWalker {
  skipDepth = 0;
  private skipName = '';
  depth = 0;
  /** Texte du paragraphe courant (null hors paragraphe). */
  para: string | null = null;
  private paraDepth = 0;

  constructor(private readonly textBudget: TextBudget, private readonly onParagraph: (text: string) => void) {}

  private append(text: string): void {
    this.textBudget.spend(text.length);
    this.para += text;
  }

  /** Retourne true si l'événement a été consommé par le traitement de texte. */
  handle(e: XmlEvent): void {
    if (e.t === 'open') {
      this.depth++;
      if (this.skipDepth === 0 && SKIPPED.has(e.name)) {
        this.skipDepth = this.depth;
        this.skipName = e.name;
        return;
      }
      if (this.skipDepth > 0) return;
      if (e.name === 'text:p' || e.name === 'text:h') {
        if (this.para === null) {
          this.para = '';
          this.paraDepth = this.depth;
        }
      } else if (this.para !== null) {
        if (e.name === 'text:s') {
          const c = Number(e.attrs['text:c'] ?? '1');
          this.textBudget.spend(c);
          this.para += ' '.repeat(c);
        } else if (e.name === 'text:tab') this.append('\t');
        else if (e.name === 'text:line-break') this.append('\n');
      }
    } else if (e.t === 'close') {
      if (this.skipDepth > 0) {
        if (this.depth === this.skipDepth && e.name === this.skipName) this.skipDepth = 0;
        this.depth--;
        return;
      }
      if (this.para !== null && this.depth === this.paraDepth && (e.name === 'text:p' || e.name === 'text:h')) {
        const t = this.para;
        this.para = null;
        this.onParagraph(t);
      }
      this.depth--;
    } else if (this.skipDepth === 0 && this.para !== null) {
      this.append(e.text);
    }
  }
}

function readOdt(xml: string, limits: OdfLimits, textBudget: TextBudget): { text: string } {
  const out: string[] = [];
  // Pile de tableaux : les cellules d'une ligne sont jointes par tabulation.
  const tableStack: { rows: string[]; row: string[] | null; cell: string[] | null }[] = [];
  let inBody = false;
  const emit = (line: string): void => {
    const top = tableStack[tableStack.length - 1];
    if (top?.cell) top.cell.push(line);
    else out.push(line);
  };
  const walker = new BodyWalker(textBudget, t => emit(t));
  scanXml(xml, limits, e => {
    if (e.t === 'open' && e.name === 'office:text') inBody = true;
    if (!inBody) return;
    if (e.t === 'open' && walker.skipDepth === 0 && walker.para === null) {
      if (e.name === 'table:table') tableStack.push({ rows: [], row: null, cell: null });
      else if (e.name === 'table:table-row') {
        const top = tableStack[tableStack.length - 1];
        if (top) top.row = [];
      } else if (e.name === 'table:table-cell' || e.name === 'table:covered-table-cell') {
        const top = tableStack[tableStack.length - 1];
        if (top) top.cell = [];
      }
    }
    const wasSkipping = walker.skipDepth > 0;
    const inPara = walker.para !== null;
    walker.handle(e);
    if (e.t === 'close' && !wasSkipping && !inPara) {
      const top = tableStack[tableStack.length - 1];
      if (e.name === 'table:table-cell' || e.name === 'table:covered-table-cell') {
        if (top?.row && top.cell) {
          top.row.push(textBudget.join(top.cell, '\n'));
          top.cell = null;
        }
      } else if (e.name === 'table:table-row') {
        if (top?.row) {
          top.rows.push(textBudget.join(top.row, '\t'));
          top.row = null;
        }
      } else if (e.name === 'table:table') {
        const done = tableStack.pop();
        if (done) done.rows.forEach(r => emit(r));
      }
    }
  });
  return { text: textBudget.join(out, '\n') };
}

/** Valeur typée de repli quand la cellule n'a pas de texte affiché. */
function typedCellValue(attrs: Record<string, string>): string {
  return (
    attrs['office:value'] ??
    attrs['office:date-value'] ??
    attrs['office:time-value'] ??
    attrs['office:boolean-value'] ??
    attrs['office:string-value'] ??
    ''
  );
}

function readOds(xml: string, limits: OdfLimits, textBudget: TextBudget): OdfSheet[] {
  const sheets: OdfSheet[] = [];
  let inBody = false;
  let tableDepth = 0;
  // Budget global d'allocations (cellules + une unité par ligne), vérifié AVANT chaque expansion.
  let budget = 0;
  const spend = (n: number): void => {
    budget += n;
    if (budget > limits.maxCells) {
      throw new Error(`ODS exceeds the reading budget (${limits.maxCells} cells/rows once expanded)`);
    }
  };
  let sheet: OdfSheet | null = null;
  let pendingEmptyRows = 0; // lignes vides différées : matérialisées seulement si une ligne non vide suit
  let row: string[] | null = null;
  let rowChars = 0;
  let pendingEmptyCells = 0; // cellules vides différées au sein de la ligne
  let rowRepeat = 1;
  let cell: string[] | null = null;
  let cellRepeat = 1;
  let cellAttrs: Record<string, string> = {};
  const walker = new BodyWalker(textBudget, t => {
    if (cell && tableDepth === 1) cell.push(t);
  });

  const flushRow = (): void => {
    if (!sheet || !row) return;
    if (row.length === 0) {
      pendingEmptyRows += rowRepeat;
    } else {
      spend(pendingEmptyRows + rowRepeat * (row.length + 1));
      // Les cellules ont déjà été comptées une fois ; compter les copies et
      // les sauts de ligne AVANT de matérialiser la moindre ligne différée.
      textBudget.spend((rowRepeat - 1) * rowChars + pendingEmptyRows + rowRepeat - 1);
      // Coordonnées exactes : les lignes vides qui précèdent sont matérialisées (budget vérifié avant).
      for (let k = 0; k < pendingEmptyRows; k++) sheet.data.push([]);
      pendingEmptyRows = 0;
      for (let r = 0; r < rowRepeat; r++) sheet.data.push(r === 0 ? row : [...row]);
    }
    row = null;
    pendingEmptyCells = 0;
  };

  scanXml(xml, limits, e => {
    if (e.t === 'open' && e.name === 'office:spreadsheet') inBody = true;
    if (!inBody) return;
    const wasSkipping = walker.skipDepth > 0;
    const inPara = walker.para !== null;
    if (e.t === 'open' && !wasSkipping && !inPara) {
      if (e.name === 'table:table') {
        tableDepth++;
        if (tableDepth === 1) {
          sheet = { name: e.attrs['table:name'] ?? `Sheet${sheets.length + 1}`, data: [] };
          textBudget.spend(sheet.name.length);
          sheets.push(sheet);
          pendingEmptyRows = 0;
        }
      } else if (tableDepth === 1 && e.name === 'table:table-row') {
        row = [];
        rowChars = 0;
        pendingEmptyCells = 0;
        rowRepeat = Math.max(1, Number(e.attrs['table:number-rows-repeated'] ?? '1') || 1);
      } else if (tableDepth === 1 && row && (e.name === 'table:table-cell' || e.name === 'table:covered-table-cell')) {
        cell = [];
        cellAttrs = e.attrs;
        cellRepeat = Math.max(1, Number(e.attrs['table:number-columns-repeated'] ?? '1') || 1);
      }
    }
    walker.handle(e);
    if (e.t === 'close' && !wasSkipping && !inPara) {
      if ((e.name === 'table:table-cell' || e.name === 'table:covered-table-cell') && tableDepth === 1 && row && cell) {
        let value = textBudget.join(cell, '\n');
        if (value === '') value = typedCellValue(cellAttrs);
        if (value === '') {
          pendingEmptyCells += cellRepeat;
        } else {
          if (row.length + pendingEmptyCells + cellRepeat > limits.maxCols) {
            throw new Error(`ODS exceeds the maximum column count (${limits.maxCols})`);
          }
          spend(pendingEmptyCells + cellRepeat);
          const chars = value.length * cellRepeat + pendingEmptyCells + cellRepeat - (row.length === 0 ? 1 : 0);
          textBudget.spend(chars);
          rowChars += chars;
          for (let k = 0; k < pendingEmptyCells; k++) row.push('');
          pendingEmptyCells = 0;
          for (let k = 0; k < cellRepeat; k++) row.push(value);
        }
        cell = null;
      } else if (e.name === 'table:table-row' && tableDepth === 1) {
        flushRow();
      } else if (e.name === 'table:table') {
        // Les lignes vides de fin de feuille restent différées : jamais allouées.
        tableDepth--;
        if (tableDepth === 0) pendingEmptyRows = 0;
      }
    }
  });
  return sheets;
}

function readOdp(xml: string, limits: OdfLimits, textBudget: TextBudget): OdfSlide[] {
  const slides: OdfSlide[] = [];
  let inBody = false;
  let pageDepth = 0;
  let depth = 0;
  let current: { name?: string; paras: string[]; title?: string } | null = null;
  let titleFrameDepth = 0;
  const walker = new BodyWalker(textBudget, t => {
    if (!current) return;
    current.paras.push(t);
    if (titleFrameDepth > 0 && !current.title && t.trim()) current.title = t.trim();
  });
  scanXml(xml, limits, e => {
    if (e.t === 'open' && e.name === 'office:presentation') inBody = true;
    if (!inBody) return;
    if (e.t === 'open') {
      depth++;
      if (e.name === 'draw:page' && pageDepth === 0) {
        pageDepth = depth;
        current = { paras: [] };
        if (e.attrs['draw:name']) {
          textBudget.spend(e.attrs['draw:name'].length);
          current.name = e.attrs['draw:name'];
        }
      } else if (current && e.name === 'draw:frame' && titleFrameDepth === 0 && e.attrs['presentation:class'] === 'title') {
        titleFrameDepth = depth;
      }
    }
    walker.handle(e);
    if (e.t === 'close') {
      if (titleFrameDepth > 0 && depth === titleFrameDepth) titleFrameDepth = 0;
      if (pageDepth > 0 && depth === pageDepth && e.name === 'draw:page' && current) {
        const slide: OdfSlide = { text: textBudget.join(current.paras, '\n') };
        if (current.name) slide.name = current.name;
        if (current.title) slide.title = current.title;
        slides.push(slide);
        current = null;
        pageDepth = 0;
      }
      depth--;
    }
  });
  return slides;
}

/* ------------------------------------------------------------- Entrée */

export function readOdf(
  zip: ZipLike,
  expected: 'odt' | 'ods' | 'odp',
  limits: OdfLimits = DEFAULT_ODF_LIMITS,
): OdfResult {
  const entries = zip.getEntries() as ZipEntryLike[];
  if (entries.length > limits.maxZipEntries) {
    throw new Error(`ODF archive has too many entries (${entries.length}, max ${limits.maxZipEntries})`);
  }
  const byName = new Map<string, ZipEntryLike>();
  for (const entry of entries) {
    if (!entry.isDirectory) byName.set(entry.entryName, entry);
  }
  const mimeEntry = byName.get('mimetype');
  if (mimeEntry) {
    const mime = readEntryBounded(mimeEntry, 1024).trim();
    const kind = MIME_BY_KIND[mime];
    if (!kind) throw new Error(`Not an OpenDocument text/spreadsheet/presentation file (mimetype "${mime.slice(0, 80)}")`);
    if (kind !== expected) throw new Error(`File content is ${kind.toUpperCase()}, but extension is .${expected}`);
  }
  const content = byName.get('content.xml');
  if (!content) throw new Error('ODF archive has no content.xml');
  const xml = readEntryBounded(content, limits.maxXmlBytes);
  const metaEntry = byName.get('meta.xml');
  const textBudget = new TextBudget(limits.maxTextChars);
  const metadata = readMeta(metaEntry ? readEntryBounded(metaEntry, limits.maxXmlBytes) : null, limits, textBudget);

  if (expected === 'odt') {
    return { kind: 'odt', text: readOdt(xml, limits, textBudget).text, metadata };
  }
  if (expected === 'ods') {
    const sheets = readOds(xml, limits, textBudget);
    const text = textBudget.join(sheets.map(s => textBudget.join([
      '[Sheet: ', s.name, ']\n', textBudget.join(s.data.map(r => textBudget.join(r, '\t')), '\n'),
    ], '')), '\n\n');
    return { kind: 'ods', text, metadata, sheets };
  }
  const slides = readOdp(xml, limits, textBudget);
  const text = textBudget.join(slides.map((s, i) => textBudget.join([
    '[Slide ', String(i + 1), s.title ? ': ' : '', s.title ?? '', ']\n', s.text,
  ], '')), '\n\n');
  return { kind: 'odp', text, metadata, slides };
}
