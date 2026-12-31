import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { expect, it } from 'vitest';
import { DocumentTool } from '../../src/tools/document-tool.js';
it('preserves rich shared strings, empty strings, inline Unicode and cached numeric values', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-values-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Test" sheetId="1" r:id="rId1"/></sheets></workbook>'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'));
    zip.addFile('xl/sharedStrings.xml', Buffer.from('<sst><si><r><t>Bon</t></r><r><t>jour</t></r></si><si><t>MONDE</t></si><si><t/></si></sst>'));
    zip.addFile('xl/worksheets/sheet1.xml', Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><r><t>Été &amp; </t></r><r><t>hiver</t></r></is></c><c r="D1" t="s"><v>2</v></c><c r="F1"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>'));
    const file = path.join(dir, 'test.xlsx'); zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(true);
    expect(result.data?.sheets).toMatchObject([{ data: [['Bonjour', 'MONDE', 'Été & hiver', '', '', '2']] }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('uses workbook relationships for sheet names, order and membership', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-relations-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Second &amp; first" sheetId="17" r:id="rId2"/><sheet name="Autre" sheetId="4" r:id="rId1"/></sheets></workbook>'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/custom.xml"/></Relationships>'));
    for (const [name, value] of [['sheet1', 'B'], ['custom', 'A'], ['sheet3', 'ORPHAN']]) {
      zip.addFile(`xl/worksheets/${name}.xml`, Buffer.from(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`));
    }
    const file = path.join(dir, 'relations.xlsx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(true);
    expect(result.data?.sheets).toEqual([
      { name: 'Second & first', data: [['A']], rowCount: 1, colCount: 1 },
      { name: 'Autre', data: [['B']], rowCount: 1, colCount: 1 },
    ]);
    expect(result.data?.metadata.sheetCount).toBe(2);
    expect(result.data?.text).not.toContain('ORPHAN');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['missing', 'external', 'absent'])('refuses a %s worksheet relationship instead of returning wrong data', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-invalid-relations-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Test" sheetId="1" r:id="rId1"/></sheets></workbook>'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(`<Relationships>${mode === 'missing' ? '' : `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/missing.xml"${mode === 'external' ? ' TargetMode="External"' : ''}/>`}</Relationships>`));
    const file = path.join(dir, 'invalid.xlsx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/worksheet|relationship/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['chartsheet', 'macrosheet', 'dialogsheet'])('ignore un onglet %s et conserve les feuilles de cellules dans leur ordre', async type => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-other-sheets-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Avant" r:id="rId1"/><sheet name="Autre onglet" r:id="rId2"/><sheet name="Après" r:id="rId3"/></sheets></workbook>'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(`<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/avant.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${type}s/other.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/apres.xml"/></Relationships>`));
    for (const [name, value] of [['avant', 'A'], ['apres', 'B']]) {
      zip.addFile(`xl/worksheets/${name}.xml`, Buffer.from(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`));
    }
    const file = path.join(dir, 'mixed.xlsx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(true);
    expect(result.data?.sheets).toEqual([
      { name: 'Avant', data: [['A']], rowCount: 1, colCount: 1 },
      { name: 'Après', data: [['B']], rowCount: 1, colCount: 1 },
    ]);
    expect(result.data?.metadata.sheetCount).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps empty rows and self-closing cells without shifting cached values', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-empty-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Test" sheetId="1" r:id="rId1"/></sheets></workbook>'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'));
    zip.addFile('xl/worksheets/sheet1.xml', Buffer.from('<worksheet><sheetData><row r="1"/><row r="2"><c r="A2"/><c r="B2" s="1"><v>45292</v></c><c r="C2"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>'));
    const file = path.join(dir, 'empty.xlsx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(true);
    expect(result.data?.sheets).toMatchObject([{ data: [[], ['', '45292', '2']], rowCount: 2, colCount: 3 }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('reports an unreadable shared-string part instead of silently emptying cells', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-corrupt-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Test" sheetId="1" r:id="rId1"/></sheets></workbook>'));
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'));
    zip.addFile('xl/sharedStrings.xml', Buffer.from('<sst><si><t>Important</t></si></sst>'));
    zip.addFile('xl/worksheets/sheet1.xml', Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>'));
    const bytes = zip.toBuffer();
    const name = Buffer.from('xl/sharedStrings.xml');
    const nameOffset = bytes.indexOf(name);
    const headerOffset = nameOffset - 30;
    expect(bytes.readUInt32LE(headerOffset)).toBe(0x04034b50);
    const dataOffset = nameOffset + name.length + bytes.readUInt16LE(headerOffset + 28);
    bytes[dataOffset] = 0xff; // Invalid DEFLATE block in the existing ZIP member.
    const file = path.join(dir, 'corrupt.xlsx');
    fs.writeFileSync(file, bytes);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Failed to read document/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('lit encore un classeur sans xl/_rels/workbook.xml.rels comme le code antérieur', async () => {
  // Generateurs minimalistes : pas de relations du workbook. Le code antérieur
  // lisait xl/worksheets/sheetN.xml dans l'ordre N, noms pris par position.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-no-rels-'));
  try {
    const zip = new AdmZip();
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook><sheets><sheet name="Premier" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>'));
    for (const [name, value] of [['sheet2', 'deux'], ['sheet1', 'un'], ['sheet10', 'dix']]) {
      zip.addFile(`xl/worksheets/${name}.xml`, Buffer.from(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`));
    }
    const file = path.join(dir, 'sans-relations.xlsx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success, result.error).toBe(true);
    expect(result.data?.sheets).toEqual([
      { name: 'Premier', data: [['un']], rowCount: 1, colCount: 1 },
      { name: 'Second', data: [['deux']], rowCount: 1, colCount: 1 },
      { name: 'Sheet10', data: [['dix']], rowCount: 1, colCount: 1 },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
