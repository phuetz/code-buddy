import { expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanPreviewValue } from '../../src/tools/tool-preview.js';
import { CsvPreviewTool } from '../../src/tools/csv-preview-tool.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

it.each([
  '<Row key={id} label={name} />', 'const key = item.id;', 'const key = `name`;', 'const key = `${kind}:${real}`;',
  "{ key: 'title', label: 'Titre' }", '{"key":"home.title","en":"Title"}',
  'interface Row { key: string; }',
])('keeps ordinary key expressions %s', text => {
  expect(cleanPreviewValue(text)).toBe(text);
});

const opaque = 'ABC123'.repeat(6);
it.each([
  'key=tail-marker', '--key tail-marker', 'ssh-key=tail-marker', 'api_key=tail-marker',
  '<Row key={id} token=tail-marker />', 'key=' + opaque, 'const key = "' + opaque + '";',
  '{"key":"' + opaque + '"}', '<Row key={"' + opaque + '"} />',
])('still protects sensitive values in %s', text => {
  expect(cleanPreviewValue(text)).not.toMatch(/tail-marker|ABC123/);
});

it('preserves localization keys while filtering opaque cells and named key columns', async () => {
  const root = makeTmpDir('preview-key-');
  try {
    const file = join(root, 'rows.csv');
    await writeFile(file, 'key,en,fr,primary-key,ssh_key,apiKey\nhome.title,Title,Titre,42,marker,marker\n' +
      opaque + ',Hello,Bonjour,' + opaque + ',marker,marker');
    const result = await new CsvPreviewTool().execute({ file });
    expect(result.data).toMatchObject({ preview: [
      { key: 'home.title', 'primary-key': '42', en: 'Title', fr: 'Titre' },
      { key: '[REDACTED]', 'primary-key': '[REDACTED]' },
    ] });
    expect(result.output).toContain('home.title');
    expect(JSON.stringify(result)).not.toMatch(/marker|ABC123/);
  } finally {
    await removeTmpDirAsync(root);
  }
});
