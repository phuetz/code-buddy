import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocumentTool } from '../../src/tools/document-tool.js';
import { DEFAULT_ODF_LIMITS, readOdf } from '../../src/tools/odf-reader.js';

const NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"';
const MIME = {
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
} as const;
const META =
  '<?xml version="1.0"?><office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0">' +
  '<office:meta><dc:title>Titre test</dc:title><dc:creator>Alice</dc:creator></office:meta></office:document-meta>';

const wrap = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS}>` +
  '<office:automatic-styles><text:p>STYLE-NE-PAS-LIRE</text:p></office:automatic-styles>' +
  `${body}</office:document-content>`;

const ODT_BODY = wrap(
  '<office:body><office:text>' +
    '<text:h text:outline-level="1">Titre &amp; sous-titre</text:h>' +
    '<text:p>Bonjour <text:span>le monde</text:span>,<text:s text:c="2"/>ça va<text:tab/>bien<text:line-break/>fin.</text:p>' +
    '<text:p>é &#233; &#x41;<office:annotation><text:p>COMMENTAIRE</text:p></office:annotation></text:p>' +
    '<text:tracked-changes><text:changed-region><text:deletion><text:p>SUPPRIME</text:p></text:deletion></text:changed-region></text:tracked-changes>' +
    '<table:table table:name="T1"><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell>' +
    '<table:table-cell><text:p>b</text:p></table:table-cell></table:table-row></table:table>' +
    '<text:list><text:list-item><text:p>item un</text:p></text:list-item></text:list>' +
    '</office:text></office:body>',
);
const ODS_BODY = wrap(
  '<office:body><office:spreadsheet>' +
    '<table:table table:name="Données"><table:table-row><table:table-cell office:value-type="string"><text:p>nom</text:p></table:table-cell>' +
    '<table:table-cell office:value-type="float" office:value="12"><text:p>12,00</text:p></table:table-cell></table:table-row>' +
    '<table:table-row table:number-rows-repeated="1"><table:table-cell table:number-columns-repeated="2"><text:p>x</text:p></table:table-cell></table:table-row>' +
    '<table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="1024"/></table:table-row></table:table>' +
    '<table:table table:name="Second"><table:table-row><table:table-cell><text:p>z</text:p></table:table-cell></table:table-row></table:table>' +
    '</office:spreadsheet></office:body>',
);
const ODP_BODY = wrap(
  '<office:body><office:presentation>' +
    '<draw:page draw:name="p1"><draw:frame presentation:class="title"><draw:text-box><text:p>Titre un</text:p></draw:text-box></draw:frame>' +
    '<draw:frame presentation:class="outline"><draw:text-box><text:list><text:list-item><text:p>point A</text:p></text:list-item></text:list></draw:text-box></draw:frame></draw:page>' +
    '<draw:page draw:name="p2"><draw:frame><draw:text-box><text:p>Deuxième</text:p></draw:text-box></draw:frame><presentation:notes><draw:frame><draw:text-box><text:p>NOTE-ORATEUR</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>' +
    '</office:presentation></office:body>',
);

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odf-test-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function build(name: string, kind: keyof typeof MIME, content: string, extra?: (z: AdmZip) => void): string {
  const zip = new AdmZip();
  zip.addFile('mimetype', Buffer.from(MIME[kind]));
  zip.addFile('content.xml', Buffer.from(content));
  zip.addFile('meta.xml', Buffer.from(META));
  extra?.(zip);
  const file = path.join(dir, name);
  zip.writeZip(file);
  return file;
}

describe('lecture ODF', () => {
  it('ODT : texte, tableau, métadonnées', async () => {
    const r = await new DocumentTool().readDocument(build('a.odt', 'odt', ODT_BODY));
    expect(r.success, r.error).toBe(true);
    const text = r.data?.text as string;
    expect(text).toContain('Titre & sous-titre');
    expect(text).toContain('Bonjour le monde,  ça va\tbien\nfin.');
    expect(text).toContain('é é A');
    expect(text).toContain('a\tb');
    expect(text).toContain('item un');
    expect(text).not.toContain('STYLE-NE-PAS-LIRE');
    expect(text).not.toContain('COMMENTAIRE');
    expect(text).not.toContain('SUPPRIME');
    expect(r.data?.type).toBe('odt');
    expect(r.data?.metadata.title).toBe('Titre test');
    expect(r.data?.metadata.author).toBe('Alice');
  });

  it('ODS : feuilles et cellules, répétitions bornées', async () => {
    const r = await new DocumentTool().readDocument(build('a.ods', 'ods', ODS_BODY));
    expect(r.success, r.error).toBe(true);
    expect(r.data?.sheets).toHaveLength(2);
    expect(r.data?.sheets?.[0]?.name).toBe('Données');
    expect(r.data?.sheets?.[0]?.data).toEqual([['nom', '12,00'], ['x', 'x']]);
    expect(r.data?.sheets?.[1]?.data).toEqual([['z']]);
    expect(r.data?.metadata.sheetCount).toBe(2);
    expect(r.data?.text).toContain('nom\t12,00');
  });

  it('ODP : diapositives et titres', async () => {
    const r = await new DocumentTool().readDocument(build('a.odp', 'odp', ODP_BODY));
    expect(r.success, r.error).toBe(true);
    expect(r.data?.slides).toHaveLength(2);
    expect(r.data?.slides?.[0]?.title).toBe('Titre un');
    expect(r.data?.slides?.[0]?.text).toContain('point A');
    expect(r.data?.slides?.[1]?.text).toBe('Deuxième');
    expect(r.data?.text).not.toContain('NOTE-ORATEUR');
    expect(r.data?.metadata.slideCount).toBe(2);
  });

  it('refuse DOCTYPE/ENTITY (XXE, billion laughs) sans résoudre', async () => {
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'CONTENU-SECRET');
    const xxe =
      `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file://${secret}">]>` +
      wrap('<office:body><office:text><text:p>&x;</text:p></office:text></office:body>').replace(/^<\?xml[^>]*>/, '');
    const r = await new DocumentTool().readDocument(build('xxe.odt', 'odt', xxe));
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/DOCTYPE|ENTITY/);
    expect(JSON.stringify(r)).not.toContain('CONTENU-SECRET');
  });

  it('refuse une zip bomb : taille déclarée mensongère', async () => {
    const big = Buffer.alloc(80 * 1024 * 1024, 0x61);
    const zip = new AdmZip();
    zip.addFile('mimetype', Buffer.from(MIME.odt));
    zip.addFile(
      'content.xml',
      Buffer.concat([Buffer.from(`<?xml version="1.0"?><office:document-content ${NS}><office:body><office:text><text:p>`), big]),
    );
    const file = path.join(dir, 'bomb.odt');
    const bytes = zip.toBuffer();
    // Falsifie la taille déclarée (en-tête central et local) à 10 octets.
    const cd = bytes.lastIndexOf(Buffer.from('content.xml')) - 46;
    expect(bytes.readUInt32LE(cd)).toBe(0x02014b50);
    const declared = bytes.readUInt32LE(cd + 24);
    expect(declared).toBeGreaterThan(80 * 1024 * 1024);
    bytes.writeUInt32LE(10, cd + 24);
    const local = bytes.readUInt32LE(cd + 42);
    bytes.writeUInt32LE(10, local + 22);
    fs.writeFileSync(file, bytes);
    const r = await new DocumentTool().readDocument(file);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/exceeds|too large/i);
  });

  it('refuse trop d’entrées et une imbrication trop profonde', async () => {
    const many = build('many.odt', 'odt', ODT_BODY, z => {
      for (let i = 0; i < 5100; i++) z.addFile(`f/${i}.txt`, Buffer.from('x'));
    });
    const r1 = await new DocumentTool().readDocument(many);
    expect(r1.success).toBe(false);
    expect(r1.error).toMatch(/too many entries/);

    const deep = wrap(`<office:body><office:text>${'<text:span>'.repeat(200)}x${'</text:span>'.repeat(200)}</office:text></office:body>`);
    const r2 = await new DocumentTool().readDocument(build('deep.odt', 'odt', deep));
    expect(r2.success).toBe(false);
    expect(r2.error).toMatch(/too deep/);
  });

  it('refuse un mimetype ou une extension incohérents', async () => {
    const r = await new DocumentTool().readDocument(build('wrong.ods', 'odt', ODT_BODY));
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/is ODT, but extension is \.ods/);
  });

  it('un zip sans content.xml ou un XML mal formé échoue proprement', async () => {
    const zip = new AdmZip();
    zip.addFile('mimetype', Buffer.from(MIME.odt));
    const f = path.join(dir, 'empty.odt');
    zip.writeZip(f);
    expect((await new DocumentTool().readDocument(f)).success).toBe(false);
    const r = await new DocumentTool().readDocument(build('bad.odt', 'odt', '<office:text><text:p>x</office:text>'));
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/malformed/);
  });

  describe('ODS : coordonnées exactes et budget d’allocation', () => {
    const sheet = (body: string): string =>
      wrap(`<office:body><office:spreadsheet><table:table table:name="T">${body}</table:table></office:spreadsheet></office:body>`);
    const marker = '<table:table-row><table:table-cell><text:p>MARKER</text:p></table:table-cell></table:table-row>';
    const read = async (name: string, body: string) => new DocumentTool().readDocument(build(name, 'ods', sheet(body)));

    it('1001 lignes vides avant MARKER : MARKER reste à la ligne 1002', async () => {
      const r = await read('rows-gap.ods', `<table:table-row table:number-rows-repeated="1001"><table:table-cell/></table:table-row>${marker}`);
      expect(r.success, r.error).toBe(true);
      const data = r.data?.sheets?.[0]?.data ?? [];
      expect(data).toHaveLength(1002);
      expect(data[1001]).toEqual(['MARKER']);
      expect(data.slice(0, 1001).every(x => x.length === 0)).toBe(true);
    });

    it('1001 colonnes vides avant MARKER : MARKER reste en colonne 1002', async () => {
      const r = await read(
        'cols-gap.ods',
        '<table:table-row><table:table-cell table:number-columns-repeated="1001"/><table:table-cell><text:p>MARKER</text:p></table:table-cell></table:table-row>',
      );
      expect(r.success, r.error).toBe(true);
      const row = r.data?.sheets?.[0]?.data[0] ?? [];
      expect(row).toHaveLength(1002);
      expect(row[1001]).toBe('MARKER');
    });

    it('valeur typée sans texte affiché : repli sur office:value', async () => {
      const r = await read(
        'value-only.ods',
        '<table:table-row><table:table-cell office:value-type="float" office:value="42"/>' +
          '<table:table-cell office:value-type="date" office:date-value="2026-11-16"/></table:table-row>',
      );
      expect(r.success, r.error).toBe(true);
      expect(r.data?.sheets?.[0]?.data).toEqual([['42', '2026-11-16']]);
    });

    it('3 millions de lignes vides avant une valeur : refus net, sans allocation', async () => {
      const row = '<table:table-row table:number-rows-repeated="1000"><table:table-cell/></table:table-row>';
      const before = process.memoryUsage().heapUsed;
      const r = await read('empty-rows.ods', row.repeat(3000) + marker);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/reading budget/);
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 1024 * 1024);
    });

    it('lignes vides en fin de feuille : jamais allouées', async () => {
      const row = '<table:table-row table:number-rows-repeated="1000"><table:table-cell/></table:table-row>';
      const r = await read('trailing.ods', marker + row.repeat(3000));
      expect(r.success, r.error).toBe(true);
      expect(r.data?.sheets?.[0]?.data).toEqual([['MARKER']]);
    });

    it('ligne non vide répétée à l’excès : refus', async () => {
      const r = await read(
        'repeat.ods',
        '<table:table-row table:number-rows-repeated="5000000"><table:table-cell><text:p>x</text:p></table:table-cell></table:table-row>',
      );
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/reading budget/);
    });

    it('colonnes au-delà du maximum : refus', async () => {
      const r = await read(
        'wide.ods',
        '<table:table-row><table:table-cell table:number-columns-repeated="20000"><text:p>x</text:p></table:table-cell></table:table-row>',
      );
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/column count|reading budget/);
    });
  });

  describe('budget de texte développé', () => {
    const readBounded = (kind: keyof typeof MIME, body: string, maxTextChars = 1000) => {
      const zip = new AdmZip();
      zip.addFile('content.xml', Buffer.from(wrap(`<office:body>${body}</office:body>`)));
      return readOdf(zip, kind, { ...DEFAULT_ODF_LIMITS, maxTextChars });
    };
    const table = (rows: string, name = 'T') => `<table:table table:name="${name}">${rows}</table:table>`;
    const cell = `<table:table-cell><text:p>${'é'.repeat(100)}</text:p></table:table-cell>`;

    it.each([
      ['lignes', `<table:table-row table:number-rows-repeated="20">${cell}</table:table-row>`],
      ['colonnes', `<table:table-row>${cell.replace('<table:table-cell>', '<table:table-cell table:number-columns-repeated="20">')}</table:table-row>`],
      ['produit lignes × colonnes', `<table:table-row table:number-rows-repeated="5">${cell.replace('<table:table-cell>', '<table:table-cell table:number-columns-repeated="5">')}</table:table-row>`],
      ['valeurs typées', `<table:table-row table:number-rows-repeated="20"><table:table-cell office:string-value="${'é'.repeat(100)}"/></table:table-row>`],
      ['séparateurs de cellules vides', '<table:table-row><table:table-cell table:number-columns-repeated="1500"/><table:table-cell><text:p>X</text:p></table:table-cell></table:table-row>'],
      ['séparateurs de lignes vides', '<table:table-row table:number-rows-repeated="1500"/><table:table-row><table:table-cell><text:p>X</text:p></table:table-cell></table:table-row>'],
    ])('refuse avant expansion : %s', (_name, rows) => {
      expect(() => readBounded('ods', `<office:spreadsheet>${table(rows)}</office:spreadsheet>`)).toThrow(/text budget/);
    });

    it('partage le budget entre feuilles, y compris leurs noms', () => {
      const rows = `<table:table-row>${cell}</table:table-row>`;
      expect(readBounded('ods', `<office:spreadsheet>${table(rows)}</office:spreadsheet>`).sheets?.[0]?.data).toEqual([['é'.repeat(100)]]);
      expect(() => readBounded('ods', `<office:spreadsheet>${table(rows).repeat(20)}</office:spreadsheet>`)).toThrow(/text budget/);
      expect(() => readBounded('ods', `<office:spreadsheet>${table('', 'N'.repeat(1200))}</office:spreadsheet>`)).toThrow(/text budget/);
    });

    it('borne aussi les concaténations du rendu final', () => {
      // Les cellules tiennent ; leurs rendus intermédiaires et final dépassent ensemble le budget.
      const body = `<office:spreadsheet>${table(`<table:table-row>${cell}</table:table-row>`)}</office:spreadsheet>`;
      expect(() => readBounded('ods', body, 500)).toThrow(/text budget/);
      expect(readBounded('ods', body, 1000).text).toBe(`[Sheet: T]\n${'é'.repeat(100)}`);
    });

    it('ne masque pas un dépassement de budget dans les métadonnées facultatives', () => {
      const zip = new AdmZip();
      zip.addFile('content.xml', Buffer.from(ODT_BODY));
      zip.addFile('meta.xml', Buffer.from(META.replace('Titre test', 'M'.repeat(1200))));
      expect(() => readOdf(zip, 'odt', { ...DEFAULT_ODF_LIMITS, maxTextChars: 1000 })).toThrow(/text budget/);
    });

    it.each(['odt', 'odp'] as const)('%s : borne les espaces avant répétition et garde un petit texte exact', kind => {
      const body = (text: string) => kind === 'odt'
        ? `<office:text><text:p>${text}</text:p></office:text>`
        : `<office:presentation><draw:page><draw:frame><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame></draw:page></office:presentation>`;
      expect(() => readBounded(kind, body('A<text:s text:c="2000"/>Z'))).toThrow(/text budget/);
      expect(readBounded(kind, body('A<text:s text:c="1001"/>Z'), 10000).text).toContain(`A${' '.repeat(1001)}Z`);
      expect(() => readBounded(kind, body('X'.repeat(1200)))).toThrow(/text budget/);
    });

    it('le cas de revue rend un ToolResult à 64 Mio ; une ligne reste lisible', () => {
      for (const repeats of [1, 5000]) {
        const body = wrap('<office:body><office:spreadsheet>' + table(
          `<table:table-row table:number-rows-repeated="${repeats}"><table:table-cell><text:p>${'A'.repeat(32768)}</text:p></table:table-cell></table:table-row>`,
        ) + '</office:spreadsheet></office:body>');
        const file = build(`memory-${repeats}.ods`, 'ods', body);
        const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--import', 'tsx', '--input-type=module', '--eval',
          `import { DocumentTool } from './src/tools/document-tool.ts';
           const r = await new DocumentTool().readDocument(${JSON.stringify(file)});
           process.stdout.write(JSON.stringify({success:r.success,error:r.error,rows:r.data?.sheets?.[0]?.rowCount,textLength:r.data?.text.length}));`,
        ], { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 20000 });
        expect(child.error).toBeUndefined();
        expect(child.signal, child.stderr).toBeNull();
        expect(child.status, child.stderr).toBe(0);
        const result = JSON.parse(child.stdout);
        if (repeats === 1) {
          expect(result.success).toBe(true);
          expect(result.rows).toBe(1);
          expect(result.textLength).toBeGreaterThan(32768);
        } else {
          expect(result.success).toBe(false);
          expect(result.error).toMatch(/text budget/);
        }
      }
    });
  });
});
