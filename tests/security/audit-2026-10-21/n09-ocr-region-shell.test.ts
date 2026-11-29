/**
 * Audit de sécurité du 21/10/2026, constat n° 9 (medium).
 *
 * `ocr` `extract_region` interpolait les coordonnées de la région, non typées
 * à l'exécution, dans une chaîne shell `convert … -crop WxH+X+Y …`. Une
 * largeur `1$(touch marker)` exécutait `touch`. Variante corrigée en même
 * temps : l'OCR natif Windows interpolait le chemin de l'image dans une
 * commande PowerShell.
 *
 * Banc : l'outil `ocr` réel du registre, le vrai shell, un témoin jetable.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OCRTool } from '../../../src/tools/ocr-tool.js';
import { OCRExecuteTool } from '../../../src/tools/registry/multimodal-tools.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// PNG 1×1 valide.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('audit n° 9 — ocr extract_region sans shell', () => {
  let workspace: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    workspace = makeTmpDir('cb-audit-n09-', repoScratchRoot(REPO_ROOT));
    process.chdir(workspace);
    fs.writeFileSync(path.join(workspace, 'image.png'), PNG_1X1);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    removeTestDir(workspace);
  });

  it.skipIf(process.platform === 'win32')(
    "n'évalue pas une substitution de commande placée dans la région",
    async () => {
      const marker = path.join(workspace, 'n09-marker');
      const result = await new OCRExecuteTool().execute({
        operation: 'extract_region',
        path: 'image.png',
        region: { x: 0, y: 0, width: '1$(touch n09-marker)', height: 1 },
      });

      expect(fs.existsSync(marker)).toBe(false);
      expect(result.success).toBe(false);
    },
  );

  it('passe une région numérique à convert en arguments, sans shell', async () => {
    const shellCommands: string[] = [];
    const fileCalls: Array<{ file: string; args: readonly string[] }> = [];
    const tool = new OCRTool({
      platform: 'linux',
      execSync: ((cmd: string) => {
        shellCommands.push(cmd);
        return Buffer.from('');
      }) as never,
      execFileSync: ((file: string, args: readonly string[]) => {
        fileCalls.push({ file, args });
        return Buffer.from('');
      }) as never,
    });

    await tool.extractRegion('image.png', { x: 2, y: 3, width: 10, height: 20 });

    expect(shellCommands.filter((c) => c.startsWith('convert'))).toEqual([]);
    expect(fileCalls[0]?.file).toBe('convert');
    expect(fileCalls[0]?.args).toContain('10x20+2+3');
  });

  it('refuse des coordonnées non entières ou négatives', async () => {
    const tool = new OCRTool({
      platform: 'linux',
      execSync: (() => Buffer.from('')) as never,
      execFileSync: (() => {
        throw new Error('convert ne doit pas être appelé');
      }) as never,
    });
    for (const region of [
      { x: -1, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 0, height: 1 },
      { x: 0.5, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: Number.NaN, height: 1 },
    ]) {
      const result = await tool.extractRegion('image.png', region);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Invalid OCR region/);
    }
  });

  it("OCR natif Windows : le chemin de l'image n'est pas interpolé dans PowerShell", async () => {
    const shellCommands: string[] = [];
    const fileCalls: Array<{ file: string; args: readonly string[] }> = [];
    const tool = new OCRTool({
      platform: 'win32',
      execSync: ((cmd: string) => {
        shellCommands.push(cmd);
        throw new Error('pas de tesseract');
      }) as never,
      execFile: ((file: string, args: readonly string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
        fileCalls.push({ file, args });
        cb(null, JSON.stringify({ success: true, text: 'ok', blocks: [] }));
      }) as never,
      loadTesseractJs: async () => {
        throw new Error('pas de tesseract.js');
      },
    });
    const result = await tool.extractText('image.png');

    expect(result.success).toBe(true);
    expect(fileCalls[0]?.file).toBe('powershell');
    expect(fileCalls[0]?.args).toContain('-ImagePath');
    expect(shellCommands.some((c) => c.startsWith('powershell'))).toBe(false);
  });
});
