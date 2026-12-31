import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandboxConfigForMode, generateSeatbeltProfile, OSSandbox } from '../../../src/sandbox/os-sandbox.js';
import { initializeGitFixture } from '../../helpers/git-fixture.js';
import { canonical } from '../../helpers/shell-path.js';

describe('BL-10 — métadonnées imbriquées', () => {
  let repo: string;
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-nested-'));
    initializeGitFixture(repo);
  });
  afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

  it('protège aussi le .codebuddy existant d’un sous-dossier', async () => {
    const nested = path.join(repo, 'packages', 'app', '.codebuddy');
    fs.mkdirSync(nested, { recursive: true });
    const config = await createSandboxConfigForMode('workspace-write', repo);
    expect(config.readOnlyPaths?.filter(candidate => fs.existsSync(candidate)).map(canonical)).toContain(canonical(nested));
    expect(config.readWritePaths?.map(canonical)).toContain(canonical(repo));
  });

  it('le profil macOS refuse les chemins .codebuddy même créés pendant la commande', async () => {
    const config = await createSandboxConfigForMode('workspace-write', repo);
    const profile = generateSeatbeltProfile(new OSSandbox(config).getConfig());
    expect(profile).toContain('(deny file-write* (regex #"(^|/)\\.codebuddy(/|$)"))');
    expect(profile.lastIndexOf('(deny file-write* (regex')).toBeGreaterThan(profile.lastIndexOf('(allow file-write*'));
  });
});
