import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { expect, it } from 'vitest';
import { DocumentTool } from '../../src/tools/document-tool.js';
it.each([0, 1, 2])('terminates explicitly for %i existing slides', async count => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pptx-end-'));
  try {
    const zip = new AdmZip();
    zip.addFile('ppt/presentation.xml', Buffer.from(`<p:presentation><p:sldIdLst>${Array.from({ length: count }, (_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`));
    zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from(`<Relationships>${Array.from({ length: count }, (_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('')}</Relationships>`));
    for (let i = 1; i <= count; i++) zip.addFile(`ppt/slides/slide${i}.xml`, Buffer.from(`<p:sld><a:t>Page ${i}</a:t></p:sld>`));
    const file = path.join(dir, 'test.pptx'); zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(true);
    expect(result.data?.metadata.slideCount).toBe(count);
    if (count) expect(result.data?.text).toContain(`Page ${count}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('returns only slides referenced by the presentation, in presentation order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pptx-relations-'));
  try {
    const zip = new AdmZip();
    zip.addFile('ppt/presentation.xml', Buffer.from('<p:presentation><p:sldIdLst><p:sldId id="258" r:id="rId2"/><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'));
    zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide10.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/custom.xml"/></Relationships>'));
    for (const [name, value] of [['custom', 'First'], ['slide10', 'Second'], ['slide1', 'ORPHAN']]) {
      zip.addFile(`ppt/slides/${name}.xml`, Buffer.from(`<p:sld><a:t>${value}</a:t></p:sld>`));
    }
    const file = path.join(dir, 'relations.pptx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(true);
    expect(result.data?.slides).toEqual([
      { number: 1, text: 'First' },
      { number: 2, text: 'Second' },
    ]);
    expect(result.data?.metadata.slideCount).toBe(2);
    expect(result.data?.text).not.toContain('ORPHAN');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['missing', 'external', 'absent'])('refuses a %s slide relationship instead of succeeding with partial slides', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pptx-invalid-relations-'));
  try {
    const zip = new AdmZip();
    zip.addFile('ppt/presentation.xml', Buffer.from('<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'));
    zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from(`<Relationships>${mode === 'missing' ? '' : `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/missing.xml"${mode === 'external' ? ' TargetMode="External"' : ''}/>`}</Relationships>`));
    const file = path.join(dir, 'invalid.pptx');
    zip.writeZip(file);
    const result = await new DocumentTool().readDocument(file);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/slide relationship/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
