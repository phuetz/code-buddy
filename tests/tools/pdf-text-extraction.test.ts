import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PDFTool, type PDFContent } from '../../src/tools/pdf-tool.js';

it('extracts only displayed PDF text without duplicate stream operators', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-text-'));
  try {
    const file = join(dir, 'sample.pdf');
    await writeFile(file, '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Length 56 >>\nstream\nBT /F1 16 Tf 20 100 Td (PDF_O1 Alice 20) Tj ET\nendstream\nendobj\n%%EOF');
    const result = await new PDFTool().extractText(file);
    expect(result.success).toBe(true);
    expect((result.data as PDFContent).text).toBe('PDF_O1 Alice 20');
    expect(result.output).toContain('Words: 3');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
