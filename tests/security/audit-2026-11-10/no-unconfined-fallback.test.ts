import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OSSandbox, setSandboxCapabilityProbe } from '../../../src/sandbox/os-sandbox.js';

describe('BL-10 — aucun repli implicite des API du bac', () => {
  let directory: string;
  let marker: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-fallback-'));
    marker = path.join(directory, 'marker');
    setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: false, recommended: 'none' }));
  });
  afterEach(() => {
    setSandboxCapabilityProbe(null);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('exec respecte le refus explicite du repli', async () => {
    const result = await new OSSandbox({ allowUnsandboxed: false }).exec(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'trap')`]);
    expect(result.sandboxed).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('execute refuse aussi le repli quand aucun backend n’est disponible', async () => {
    const result = await new OSSandbox().execute(`echo trap > "${marker}"`);
    expect(result.success).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('une exclusion ne retire pas le confinement quand le repli est désactivé', async () => {
    const result = await new OSSandbox({ allowUnsandboxed: false, excludedCommands: ['echo'] }).execShellTracked(`echo trap > "${marker}"`);
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('un backend Docker déclaré ne doit jamais lancer la commande sur l’hôte', async () => {
    setSandboxCapabilityProbe(() => ({ landlock: false, bubblewrap: false, seatbelt: false, docker: true, recommended: 'docker' }));
    const result = await new OSSandbox({ allowUnsandboxed: false }).exec(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'trap')`]);
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('le témoin de bibliothèque peut demander explicitement un lancement non confiné', async () => {
    const result = await new OSSandbox({ allowUnsandboxed: true }).exec(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'control')`]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(fs.readFileSync(marker, 'utf8')).toBe('control');
  });
});
