/**
 * Défaut 9 — l'essai d'un hook commande ne reçoit pas tout process.env.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HooksBridge } from '../src/main/hooks/hooks-bridge';
import { trustProjectFixtures } from '../../tests/helpers/project-trust.js';

trustProjectFixtures();

const MARKER = 'fixture-hook-secret-marker';
const ENV_NAME = 'FIXTURE_HOOK_SECRET';
const dirs: string[] = [];

afterEach(() => {
  delete process.env[ENV_NAME];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('hook command dry-run environment', () => {
  it('transmet le drapeau d essai et pas les clés du processus', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'cowork-hook-env-'));
    dirs.push(workspace);
    process.env[ENV_NAME] = MARKER;
    writeFileSync(
      join(workspace, 'probe.js'),
      "process.stdout.write((process.env.CODEBUDDY_HOOK_DRY_RUN||'')+'|'+(process.env.FIXTURE_HOOK_SECRET||''));\n",
    );
    const command = 'node probe.js';

    const bridge = new HooksBridge();
    bridge.setWorkspace(workspace);
    const result = await bridge.test({ type: 'command', command, timeout: 8000 });

    expect({
      success: result.success,
      stdout: result.stdout,
      stderr: result.stderr,
      error: result.error ?? '',
    }).toEqual({ success: true, stdout: '1|', stderr: '', error: '' });
  });
});
