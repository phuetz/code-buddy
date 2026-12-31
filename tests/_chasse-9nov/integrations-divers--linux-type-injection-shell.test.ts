/**
 * Chasse aux bogues du 2026-11-09 — zone integrations-divers.
 *
 * Défaut affirmé : pour un texte ASCII, `LinuxNativeProvider.type()` construit
 * une ligne `xdotool type --delay N "<texte>"` et la passe à `execSync`, donc à
 * /bin/sh. Seuls `\` et `"` sont échappés : `$(…)`, les backticks et `$VAR`
 * restent interprétés.
 *
 * Ce test affirme le comportement CORRECT : le texte arrive à xdotool tel quel
 * et aucune commande n'est lancée. Il observe ce que xdotool recevrait, quel
 * que soit le chemin pris par le code :
 *  - appel argv (`execFileSync('xdotool', [...])`) : dernier argument, ou
 *    `input` si `--file -` ;
 *  - ligne shell (`execSync(cmd)`) : la ligne est rejouée par un vrai `sh -c`,
 *    où `xdotool` est remplacé par une fonction shell qui note son dernier
 *    argument. Rien d'autre que la ligne produite par le code n'est exécuté.
 * La charge `$(touch …)` vise un fichier d'un dossier jetable : sa présence
 * prouve l'exécution d'une commande.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { LinuxNativeProvider } from '../../src/desktop-automation/linux-native-provider.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, execSync: vi.fn(), execFileSync: vi.fn(), exec: vi.fn() };
});

type RealChildProcess = typeof import('child_process');

describe.skipIf(process.platform === 'win32')('LinuxNativeProvider.type() tape le texte tel quel', () => {
  let dir: string;
  let real: RealChildProcess;

  beforeEach(async () => {
    real = await vi.importActual<RealChildProcess>('child_process');
    dir = makeTmpDir('chasse-linux-type-');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.mocked(execSync).mockReset().mockImplementation(((cmd: string) =>
      String(cmd).startsWith('which ') ? '/usr/bin/xdotool' : '') as unknown as typeof execSync);
    vi.mocked(execFileSync).mockReset().mockImplementation((() => '') as unknown as typeof execFileSync);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTestDir(dir);
  });

  /** Ce que xdotool aurait reçu comme texte à taper, pour chaque appel `xdotool type`. */
  function textsReceivedByXdotool(): string[] {
    const received: string[] = [];
    for (const call of vi.mocked(execFileSync).mock.calls) {
      const [file, args, options] = call as unknown as [string, string[] | undefined, { input?: string } | undefined];
      if (file !== 'xdotool' || !args || args[0] !== 'type') continue;
      received.push(args.includes('--file') ? String(options?.input ?? '') : String(args[args.length - 1]));
    }
    for (const call of vi.mocked(execSync).mock.calls) {
      const cmd = String(call[0]);
      if (!cmd.startsWith('xdotool type')) continue;
      const out = path.join(dir, `recu-${received.length}.txt`);
      const fakeXdotool = 'xdotool() { for a; do last=$a; done; printf "%s" "$last" > "$OUT"; }; ';
      real.execFileSync('sh', ['-c', fakeXdotool + cmd], {
        env: { ...process.env, OUT: out },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
      received.push(fs.readFileSync(out, 'utf8'));
    }
    return received;
  }

  it('ne laisse pas le shell exécuter $(…) ni effacer $5 (texte ASCII, sans libnut)', async () => {
    const marker = path.join(dir, 'INJECTED');
    const text = `Prix : $5 puis $(touch '${marker}') et \`echo TICK\``;

    const provider = new LinuxNativeProvider();
    await provider.initialize();
    await provider.type(text, { delay: 30 });

    const received = textsReceivedByXdotool();
    expect.soft(fs.existsSync(marker), 'la substitution de commande a été exécutée par le shell').toBe(false);
    expect(received).toEqual([text]);
  });

  it('témoin : l’observateur accepte une implémentation en argv (le banc n’est pas truqué)', async () => {
    class ArgvProvider extends LinuxNativeProvider {
      override async type(text: string, options?: { delay?: number }): Promise<void> {
        this.ensureInitialized();
        execFileSync('xdotool', ['type', '--clearmodifiers', '--delay', String(options?.delay ?? 30), '--', text]);
      }
    }
    const marker = path.join(dir, 'INJECTED');
    const text = `Prix : $5 puis $(touch '${marker}') et \`echo TICK\``;

    const provider = new ArgvProvider();
    await provider.initialize();
    await provider.type(text, { delay: 30 });

    expect(textsReceivedByXdotool()).toEqual([text]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
