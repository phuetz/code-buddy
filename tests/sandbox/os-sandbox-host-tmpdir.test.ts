/**
 * A host TMPDIR must not make temporary files impossible inside bwrap.
 *
 * The bash tool forwards the user's environment, TMPDIR included. bubblewrap
 * only mounts the workspace and a private `/tmp`, so a TMPDIR outside the
 * workspace named a path that did not exist in the sandbox: `mktemp` and
 * `mkdtemp(os.tmpdir())` failed with ENOENT. Seen live on 17/10/2026 in the
 * first code task of a new user (`mkdtemp '…/ptmp/liste-test-XXXXXX'`), and
 * earlier in an independent review (« dossier temporaire inexistant »).
 * Both bubblewrap and landlock+seccomp build that environment.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OSSandbox, type SandboxBackend } from '../../src/sandbox/os-sandbox.js';
import { probeNativeSandbox } from './native-sandbox-ready.js';

const nativeSandbox = await probeNativeSandbox();
const bwrapReady = nativeSandbox.bubblewrap.ok;
const landlockReady = nativeSandbox.landlock.ok;
const disposables: string[] = [];

async function tempFileInside(backend: Extract<SandboxBackend, 'bubblewrap' | 'landlock'>): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `host-tmpdir-work-${backend}-`));
  // An existing host directory, outside the workspace: never mounted in the sandbox.
  const hostTmp = fs.mkdtempSync(path.join(os.tmpdir(), `host-tmpdir-env-${backend}-`));
  disposables.push(workDir, hostTmp);
  const sandbox = new OSSandbox({
    backend,
    workDir,
    readOnlyPaths: ['/usr', '/lib', '/lib64', '/bin', '/sbin'],
    readWritePaths: [],
    allowNetwork: false,
    timeout: 20000,
    env: { TMPDIR: hostTmp, TMP: hostTmp, TEMP: hostTmp },
  });
  const result = await sandbox.exec('/bin/sh', [
    '-c',
    'd=$(mktemp -d) && printf ok > "$d/f" && cat "$d/f" && printf " %s %s %s" "$TMPDIR" "$TMP" "$TEMP"',
  ]);
  expect(result.exitCode, `${backend}: ${result.stderr}`).toBe(0);
  expect(result.stdout).toBe('ok /tmp /tmp /tmp');
  // Nothing written to the host directory the variable used to name.
  expect(fs.readdirSync(hostTmp)).toEqual([]);
}

describe.sequential('bwrap : un TMPDIR hote reste utilisable pour les fichiers temporaires', () => {
  afterEach(() => {
    for (const dir of disposables.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!bwrapReady)(
    `bubblewrap cree un fichier temporaire malgre un TMPDIR hote${bwrapReady ? '' : ` — ignore : ${nativeSandbox.bubblewrap.reason}`}`,
    async () => {
      await tempFileInside('bubblewrap');
    },
    30_000,
  );

  it.skipIf(!landlockReady)(
    `landlock et seccomp creent un fichier temporaire malgre un TMPDIR hote${landlockReady ? '' : ` — ignore : ${nativeSandbox.landlock.reason}`}`,
    async () => {
      await tempFileInside('landlock');
    },
    30_000,
  );
});
