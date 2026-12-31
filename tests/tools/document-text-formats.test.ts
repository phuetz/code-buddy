import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DocumentTool } from '../../src/tools/document-tool.js';
async function read(ext: string, content: string | Buffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'document-text-'));
  try { const file = path.join(dir, `test.${ext}`); fs.writeFileSync(file, content); return await new DocumentTool().readDocument(file); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
it('preserves a minimal RTF body', async () => {
  const result = await read('rtf', String.raw`{\rtf1\ansi Bonjour monde}`);
  expect(result.success).toBe(true); expect(result.data?.text).toBe('Bonjour monde');
});
it('preserves CSV multiline quoted fields, escaped quotes and Unicode', async () => {
  const result = await read('csv', 'name,text\r\nAlice,"ligne 1\r\nligne 2"\r\nÉlodie," dit ""oui"" "\r\n');
  expect(result.success).toBe(true);
  expect(result.data?.sheets).toMatchObject([{ data: [['name', 'text'], ['Alice', 'ligne 1\r\nligne 2'], ['Élodie', ' dit "oui" ']] }]);
});
it('refuses an unterminated quoted CSV field', async () => {
  expect((await read('csv', 'a,"unfinished\nvalue')).success).toBe(false);
});
it('preserves TSV multiline fields', async () => {
  const result = await read('tsv', 'a\t"b\nc"');
  expect(result.data?.sheets).toMatchObject([{ data: [['a', 'b\nc']] }]);
});

it.each([
  [String.raw`{\rtf1\ansi\uc1 Caf\u233? \u-10179?\u-8704?}`, 'Café 😀'],
  [String.raw`{\rtf1\uc1 A\u233?{\uc0 B\u233?}C\u233?}`, 'AéBé?Cé'],
  [String.raw`{\rtf1\uc1 X\u233\'3fY}`, 'XéY'],
  [String.raw`{\rtf1\uc2 X\u233??Y}`, 'XéY'],
  [String.raw`{\rtf1\uc1 X\u233\b Y}`, 'XéY'],
  [String.raw`{\rtf1\uc1 X\u233\-Y}`, 'XéY'],
  [String.raw`{\rtf1\uc1 X\u233\bin3 abcY}`, 'XéY'],
  [String.raw`{\rtf1\uc1 X\u233{?}Y}`, 'Xé?Y'],
  [String.raw`{\rtf1 Visible \{brace\} \\ slash\par Next\line Third\tab End}`, String.raw`Visible {brace} \ slash Next Third End`],
  [String.raw`{\rtf1{\fonttbl{\f0 Arial;}}{\colortbl;\red255\green0\blue0;}{\*\generator SECRET;}Visible {\field{\*\fldinst HYPERLINK "x"}{\fldrslt link}}}`, 'Visible link'],
  [String.raw`{\rtf1\ansi\ansicpg1252 Euro \'80 et caf\'e9}`, 'Euro € et café'],
  [String.raw`{\rtf1 before {\pict\bin6 {}\abc} after}`, 'before after'],
  [String.raw`{\rtf1\ansi\ansicpg65001\uc2 X\u233éY}`, 'XéY'],
  [String.raw`{\rtf1\ansi\ansicpg65001\uc2 X\u233\'c3\'a9Y}`, 'XéY'],
])('preserves RTF body text and skips formatting in %s', async (content, expected) => {
  const result = await read('rtf', content);
  expect(result.success).toBe(true);
  expect(result.data?.text).toBe(expected);
});

it.each([
  String.raw`{\rtf1 unfinished`,
  String.raw`{\rtf1 extra}}`,
  String.raw`{\rtf1\bin100 short}`,
  String.raw`{\rtf1\bin-1 bad}`,
  String.raw`{\rtf1\bin9007199254740992 bad}`,
  '{\\rtf1 truncated\\',
  "{\\rtf1 truncated\\'a",
  String.raw`{\rtf1 ok}TAIL`,
  String.raw`{\rtf1 ok}{tail}`,
  String.raw`{\rtf1\ansi\ansicpg65001\uc1 X\u233éY}`,
  String.raw`{\rtf1\ansi\ansicpg99999 unsupported}`,
])('refuses structurally incomplete RTF %s', async content => {
  expect((await read('rtf', content)).success).toBe(false);
});

it('decodes literal and escaped bytes in an explicitly declared UTF-8 RTF', async () => {
  const result = await read('rtf', String.raw`{\rtf1\ansi\ansicpg65001 Été \'c3\'a9 😀}`);
  expect(result.success).toBe(true);
  expect(result.data?.text).toBe('Été é 😀');
});

it('decodes literal Windows-1252 bytes without assuming UTF-8', async () => {
  const result = await read('rtf', Buffer.concat([
    Buffer.from(String.raw`{\rtf1\ansi\ansicpg1252 Caf`),
    Buffer.from([0xe9]),
    Buffer.from('}'),
  ]));
  expect(result.success).toBe(true);
  expect(result.data?.text).toBe('Café');
});

it.each([
  [Buffer.from(String.raw`{\rtf1\ansi Caf\'e9}`), 'Café'],
  [Buffer.from(String.raw`{\rtf1\ansi\ansicpg65001 Café été €}`), 'Café été €'],
  [Buffer.concat([Buffer.from(String.raw`{\rtf1\ansi\ansicpg1252 Caf`), Buffer.from([0xe9]), Buffer.from(String.raw` {\pict\bin3 {\}}fin}`)]), 'Café fin'],
])('accepte le BOM UTF-8 devant un RTF sans décaler ses octets', async (content, expected) => {
  const result = await read('rtf', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), content]));
  expect(result.success).toBe(true);
  expect(result.data?.text).toBe(expected);
});

it.each(['\n', '\r\n', '\r'])('keeps CSV logical rows with %j line endings', async newline => {
  const result = await read('csv', `nom,texte${newline}Zoé,"avant${newline}après ""oui"""${newline},${newline}`);
  expect(result.success).toBe(true);
  expect(result.data?.sheets).toMatchObject([{
    data: [['nom', 'texte'], ['Zoé', `avant${newline}après "oui"`], ['', '']],
    rowCount: 3,
  }]);
});

it.each([
  [Buffer.from(String.raw`{\rtf1\ansi Café été €}`), 'Café été €'],
  [Buffer.from(String.raw`{\rtf1\ansi Caf\'e9 été}`), 'Café été'],
  [Buffer.concat([Buffer.from(String.raw`{\rtf1\ansi Caf`), Buffer.from([0xe9]), Buffer.from('}')]), 'Café'],
  [Buffer.concat([Buffer.from(String.raw`{\rtf1\ansi\ansicpg1252 Caf`), Buffer.from([0xc3, 0xa9]), Buffer.from('}')]), 'CafÃ©'],
])('lit les octets bruts UTF-8 d’un RTF sans page de codes déclarée, comme le code antérieur', async (content, expected) => {
  const result = await read('rtf', content);
  expect(result.success, result.error).toBe(true);
  expect(result.data?.text).toBe(expected);
});

it('decodes Windows punctuation in raw and escaped RTF with a Latin-1 runtime fallback', async () => {
  const NativeDecoder = globalThis.TextDecoder;
  class LegacyDecoder extends NativeDecoder {
    override decode(input?: AllowSharedBufferSource, options?: TextDecodeOptions) {
      if (this.encoding === 'windows-1252' && input instanceof Uint8Array) {
        return Buffer.from(input).toString('latin1');
      }
      return super.decode(input, options);
    }
  }
  try {
    globalThis.TextDecoder = LegacyDecoder;
    const bytes = Buffer.from(String.raw`{\rtf1\ansi\ansicpg1252 \'93` + '\x80' + String.raw`\'94}`, 'latin1');
    expect((await read('rtf', bytes)).data?.text).toBe('“€”');
  } finally {
    globalThis.TextDecoder = NativeDecoder;
  }
});
