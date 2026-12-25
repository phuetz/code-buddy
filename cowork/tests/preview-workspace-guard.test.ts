/**
 * Défaut 7 — preview.get ne lit ni un chemin hors workspace, ni un secret.
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreviewService } from '../src/main/preview/preview-service';

vi.mock('../src/main/utils/core-loader', () => ({
  loadCoreModule: vi.fn(),
}));

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('PreviewService workspace guard', () => {
  it('refuse un fichier hors du workspace ouvert', async () => {
    const workspace = tempDir('cowork-preview-ws-');
    const outside = tempDir('cowork-preview-out-');
    const marker = 'OUTSIDE_PREVIEW_MARKER';
    const file = join(outside, 'note.txt');
    writeFileSync(file, marker);

    const result = await new PreviewService().getPreview(file, workspace);

    expect(result.kind).toBe('error');
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it('refuse un .env du workspace sans en renvoyer le texte', async () => {
    const workspace = tempDir('cowork-preview-secret-');
    const marker = 'FIXTURE_PREVIEW_SECRET=not-a-real-secret';
    writeFileSync(join(workspace, '.env'), marker);

    const result = await new PreviewService().getPreview(join(workspace, '.env'), workspace);

    expect(result.kind).toBe('error');
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it('refuse un lien du workspace qui sort du workspace', async () => {
    const workspace = tempDir('cowork-preview-link-');
    const outside = tempDir('cowork-preview-link-out-');
    const marker = 'LINKED_OUTSIDE_MARKER';
    const target = join(outside, 'secret-note.txt');
    writeFileSync(target, marker);
    const link = join(workspace, 'note.txt');
    symlinkSync(target, link);

    const result = await new PreviewService().getPreview(link, workspace);

    expect(result.kind).toBe('error');
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it('lit un modèle .env.example du workspace', async () => {
    const workspace = tempDir('cowork-preview-example-');
    const file = join(workspace, '.env.example');
    writeFileSync(file, 'EXAMPLE_ONLY=1');

    const result = await new PreviewService().getPreview(file, workspace);

    expect(result.kind).toBe('text');
    expect(result.text).toContain('EXAMPLE_ONLY=1');
  });

  it('lit encore un texte ordinaire situé dans le workspace', async () => {
    const workspace = tempDir('cowork-preview-ok-');
    mkdirSync(workspace, { recursive: true });
    const file = join(workspace, 'readme.txt');
    writeFileSync(file, 'INSIDE_OK');

    const result = await new PreviewService().getPreview(file, workspace);

    expect(result.kind).toBe('text');
    expect(result.text).toContain('INSIDE_OK');
  });
});
