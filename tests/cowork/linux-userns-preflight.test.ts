/**
 * B4 — Cowork sous Ubuntu 24.04. Avec kernel.apparmor_restrict_unprivileged_userns=1,
 * Chromium refuse de créer son bac à sable si aucun profil AppArmor n'accorde userns au
 * binaire et si chrome-sandbox n'est pas setuid root. Le lanceur de développement
 * contournait avec --no-sandbox. Sous CODEBUDDY_COWORK_SANDBOX=true, il garde le bac à
 * sable et s'arrête (code 3) en expliquant quoi faire ; sans la variable, rien ne change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnBashScript } from '../setup/platform-fixtures.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const preflight = path.join(repoRoot, 'cowork', 'scripts', 'linux-userns-preflight.sh');
const launcher = path.join(repoRoot, 'cowork', 'launch-cowork.sh');

function rootSetuidBinary(): string | undefined {
  for (const candidate of ['/usr/bin/sudo', '/usr/bin/passwd', '/usr/bin/su', '/bin/su']) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.uid === 0 && (stat.mode & 0o4000) !== 0) return candidate;
    } catch { /* absent */ }
  }
  return undefined;
}

// AppArmor, ce sysctl et `stat -c` (GNU) n'existent que sous Linux.
describe.skipIf(process.platform !== 'linux')('préflight du bac à sable Chromium (B4)', () => {
  let dir: string | undefined;
  afterEach(() => { removeTestDir(dir); dir = undefined; });

  function fixture(restrict: string | null) {
    dir = fs.realpathSync(makeTmpDir('cowork-userns-'));
    const electron = path.join(dir, 'electron', 'dist', 'electron');
    fs.mkdirSync(path.dirname(electron), { recursive: true });
    fs.writeFileSync(electron, '#!/bin/sh\n', { mode: 0o755 });
    const sandbox = path.join(path.dirname(electron), 'chrome-sandbox');
    fs.writeFileSync(sandbox, '', { mode: 0o755 });
    fs.chmodSync(sandbox, 0o4755); // setuid, mais propriétaire non root
    const sysctl = path.join(dir, 'restrict');
    if (restrict !== null) fs.writeFileSync(sysctl, `${restrict}\n`);
    const apparmor = path.join(dir, 'apparmor.d');
    fs.mkdirSync(apparmor);
    const run = (...extra: string[]) => spawnBashScript(preflight, [electron, '--sysctl', sysctl, '--apparmor-dir', apparmor, ...extra], { encoding: 'utf8' });
    return { electron, sandbox, apparmor, run };
  }

  it('laisse passer sans la restriction (sysctl à 0 ou absent)', () => {
    expect(fixture('0').run().status).toBe(0);
    removeTestDir(dir);
    expect(fixture(null).run().status).toBe(0);
  });

  it('bloque et explique, sans jamais proposer --no-sandbox, quand rien ne permet userns', () => {
    const { sandbox, run } = fixture('1');
    const result = run();
    expect(result.status).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('kernel.apparmor_restrict_unprivileged_userns vaut 1');
    expect(result.stderr).toContain('sudo apt install "./release/Code Buddy Cowork-<version>-linux-amd64.deb"');
    expect(result.stderr).toContain('/etc/apparmor.d/code-buddy-cowork');
    expect(result.stderr).toContain(`sudo chown root:root "${sandbox}" && sudo chmod 4755 "${sandbox}"`);
    const commands = result.stderr.split('\n').filter(line => line.startsWith('       '));
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.join('\n')).not.toContain('--no-sandbox');
  });

  it('signale un chrome-sandbox absent', () => {
    const { sandbox, run } = fixture('1');
    fs.unlinkSync(sandbox);
    const result = run();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(`${sandbox} est absent`);
    expect(result.stderr).toContain('npm ci');
  });

  it('accepte un profil AppArmor qui nomme ce binaire et accorde userns, pas un autre', () => {
    const { electron, apparmor, run } = fixture('1');
    const profile = path.join(apparmor, 'code-buddy-cowork');
    fs.writeFileSync(profile, `abi <abi/4.0>,\nprofile cowork "${electron}" flags=(unconfined) {\n  userns,\n}\n`);
    expect(run().status).toBe(0);
    fs.writeFileSync(profile, `profile cowork "${electron}" flags=(unconfined) {\n}\n`);
    expect(run().status).toBe(3);
    fs.writeFileSync(profile, `profile autre "/opt/autre/electron" flags=(unconfined) {\n  userns,\n}\n`);
    expect(run().status).toBe(3);
  });

  it('reconnaît aussi un chemin de profil sans guillemets, mais pas un préfixe ni un commentaire', () => {
    const { electron, apparmor, run } = fixture('1');
    const profile = path.join(apparmor, 'code-buddy-cowork');
    fs.writeFileSync(profile, `abi <abi/4.0>,\nprofile cowork ${electron} flags=(unconfined) {\n  userns,\n}\n`);
    expect(run().status).toBe(0);
    fs.writeFileSync(profile, `${electron} {\n  userns,\n}\n`);
    expect(run().status).toBe(0);
    fs.writeFileSync(profile, `  ${electron}{\n  userns,\n}\n`);
    expect(run().status).toBe(0);
    fs.writeFileSync(profile, `profile autre ${electron}-autre flags=(unconfined) {\n  userns,\n}\n`);
    expect(run().status).toBe(3);
    fs.writeFileSync(profile, `# profile cowork ${electron} {\nprofile autre /opt/autre/electron {\n  userns,\n}\n`);
    expect(run().status).toBe(3);
  });

  it.skipIf(!rootSetuidBinary())('accepte un assistant setuid root', () => {
    const { run } = fixture('1');
    expect(run('--sandbox', rootSetuidBinary()!).status).toBe(0);
  });
});

describe.skipIf(process.platform !== 'linux')('lanceur Cowork et CODEBUDDY_COWORK_SANDBOX (B4)', () => {
  let dir: string | undefined;
  afterEach(() => { removeTestDir(dir); dir = undefined; });

  function fakeCowork(preflightExit: number) {
    dir = fs.realpathSync(makeTmpDir('cowork-launcher-'));
    fs.copyFileSync(launcher, path.join(dir, 'launch-cowork.sh'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    const marker = path.join(dir, 'preflight-called');
    fs.writeFileSync(path.join(dir, 'scripts', 'linux-userns-preflight.sh'), `printf '%s' "$1" > "${marker}"\necho "explication" >&2\nexit ${preflightExit}\n`);
    const electron = path.join(dir, 'node_modules', 'electron', 'dist', 'electron');
    fs.mkdirSync(path.dirname(electron), { recursive: true });
    fs.writeFileSync(electron, '#!/bin/sh\n', { mode: 0o755 });
    fs.mkdirSync(path.join(dir, 'dist-electron', 'main'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist-electron', 'main', 'index.js'), '');
    const run = (sandbox: string | undefined) => {
      const env: NodeJS.ProcessEnv = { ...process.env, CODEBUDDY_TTS_VOICE: '/x.onnx', CODEBUDDY_CHROMIUM_PATH: '/x/chrome' };
      if (sandbox === undefined) delete env.CODEBUDDY_COWORK_SANDBOX; else env.CODEBUDDY_COWORK_SANDBOX = sandbox;
      return spawnBashScript(path.join(dir!, 'launch-cowork.sh'), ['--dry-run', '--display', ':99'], { encoding: 'utf8', env });
    };
    return { electron, marker, run };
  }

  it('sans la variable (ou autre que true) : --no-sandbox inchangé, préflight non appelé', () => {
    const { electron, marker, run } = fakeCowork(3);
    for (const value of [undefined, 'false', '1', 'TRUE']) {
      const result = run(value);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`${electron} --no-sandbox --disable-gpu`);
      expect(result.stdout).not.toContain('bac à sable Chromium actif');
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  it('avec true et un préflight bloquant : code 3, explication, aucun lancement', () => {
    const { electron, marker, run } = fakeCowork(3);
    const result = run('true');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('explication');
    expect(result.stdout).not.toContain('[dry-run]');
    expect(fs.readFileSync(marker, 'utf8')).toBe(electron);
  });

  it('avec true et un préflight favorable : lancement sans --no-sandbox', () => {
    const { electron, run } = fakeCowork(0);
    const result = run('true');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('bac à sable Chromium actif (CODEBUDDY_COWORK_SANDBOX=true)');
    expect(result.stdout).toContain(`${electron} --disable-gpu`);
    expect(result.stdout).not.toContain('--no-sandbox');
  });
});
