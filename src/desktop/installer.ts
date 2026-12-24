import { checkAutomaticNetwork } from '../providers/model-egress.js';
/**
 * GUI Installer
 *
 * Installs Electron and rebuilds native modules for the desktop GUI.
 * Used by the `buddy install-gui` CLI command.
 *
 * @module desktop/installer
 */

import { execFileSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, statSync } from 'fs';
import { electronExecutablePath, hasElectronBinary } from './electron-paths.js';
import { resolveNpmLaunch } from '../tools/local-binary-launch.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COWORK_BUILD_FILES = ['dist-electron/main/index.js', 'dist-electron/preload/index.js', 'dist/index.html'];

/** A step that prevents a usable GUI. `buddy install-gui` exits non-zero with its message. */
export class GuiInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuiInstallError';
  }
}

export interface GuiInstallDeps {
  projectRoot: string;
  platform: NodeJS.Platform;
  exists: (pathValue: string) => boolean;
  isFile: (pathValue: string) => boolean;
  /** Runs a command with inherited stdio; throws when it fails. */
  run: (command: string, args: string[], cwd: string) => void;
  /** Path of the downloaded Electron executable, or null. */
  electronExecutable: (baseDir: string) => string | null;
  log: (message: string) => void;
}

export const GUI_SOURCES_ONLY_MESSAGE = [
  'The desktop GUI (Cowork) is not part of the npm package: cowork/ is missing from this installation.',
  'Install it from a source checkout of Code Buddy (npm install, then buddy install-gui or npm run build:gui),',
  'or use a Cowork AppImage built from those sources. See docs/getting-started.md.',
].join('\n  ');

function failure(step: string, error: unknown): GuiInstallError {
  const detail = error instanceof Error ? error.message : String(error);
  return new GuiInstallError(`${step} failed: ${detail}`);
}

/**
 * Install the Cowork desktop GUI. Every step is required: a missing `cowork/`,
 * a failed dependency install, electron-rebuild or build, or a missing Electron
 * executable throws `GuiInstallError` and nothing reports success.
 */
export function runGuiInstall(deps: GuiInstallDeps): void {
  try {
    checkAutomaticNetwork('GUI installation');
  } catch (error) {
    throw new GuiInstallError(error instanceof Error ? error.message : String(error));
  }
  const coworkDir = resolve(deps.projectRoot, 'cowork');
  const runNpm = (args: string[]): void => {
    const launch = resolveNpmLaunch(args, deps.platform);
    if (launch.windowsVerbatimArguments) {
      throw new Error('Cannot find npm-cli.js. Install Node.js with npm, or run buddy from an npm script.');
    }
    deps.run(launch.file, launch.args, coworkDir);
  };

  // Refuse before downloading anything: the published package carries no cowork/.
  if (!deps.exists(resolve(coworkDir, 'package.json'))) {
    throw new GuiInstallError(GUI_SOURCES_ONLY_MESSAGE);
  }

  deps.log('\n  Installing Code Buddy Desktop GUI...\n');

  deps.log('  [1/4] Installing Cowork dependencies (Electron included)...');
  try {
    if (!deps.exists(resolve(coworkDir, 'node_modules'))) {
      runNpm(['install']);
    }
    const installScript = resolve(coworkDir, 'node_modules', 'electron', 'install.js');
    if (!deps.electronExecutable(coworkDir) && deps.exists(installScript)) {
      deps.run(process.execPath, [installScript], coworkDir);
    }
  } catch (error) {
    throw failure('Installing Cowork dependencies', error);
  }

  deps.log('\n  [2/4] Checking the Electron executable...');
  const executable = deps.electronExecutable(coworkDir);
  if (!executable) {
    throw new GuiInstallError(
      'The Electron executable is missing from cowork/node_modules/electron/dist (download failed or blocked).\n'
      + '  Retry with network access, or set ELECTRON_MIRROR, then run buddy install-gui again.',
    );
  }
  deps.log(`  Electron: ${executable}`);

  deps.log('\n  [3/4] Rebuilding native modules for Electron...');
  try {
    runNpm(['run', 'rebuild']);
  } catch (error) {
    throw failure('electron-rebuild', error);
  }

  deps.log('\n  [4/4] Checking Cowork build...');
  const missingBuildFiles = () => COWORK_BUILD_FILES.filter(file => !deps.isFile(resolve(coworkDir, file)));
  if (missingBuildFiles().length > 0) {
    // `build:vite` produces what `buddy gui` launches; the full `build` also runs
    // electron-builder and downloads runtimes (installer packaging, not needed here).
    deps.log('  Building Cowork desktop app (npm run build:vite)...');
    try {
      runNpm(['run', 'build:vite']);
    } catch (error) {
      throw failure('Building Cowork', error);
    }
    const missing = missingBuildFiles();
    if (missing.length > 0) {
      throw new GuiInstallError(`Building Cowork produced no file for: ${missing.join(', ')}.`);
    }
  } else {
    deps.log('  Cowork already built.');
  }

  deps.log('\n  Desktop GUI installed successfully!');
  deps.log('  Run: buddy gui\n');
}

/**
 * `buddy install-gui`: install Electron, rebuild native modules and build Cowork.
 * Exits with code 1 and the reason when the GUI is not usable.
 */
export async function installGUI(): Promise<void> {
  try {
    runGuiInstall({
      projectRoot: resolve(__dirname, '..', '..'),
      platform: process.platform,
      exists: existsSync,
      isFile: (file) => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false,
      run: (command, args, cwd) => {
        checkAutomaticNetwork('GUI installation');
        execFileSync(command, args, { cwd, stdio: 'inherit' });
      },
      electronExecutable: (baseDir) => electronExecutablePath(baseDir),
      log: (message) => console.log(message),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n  Desktop GUI not installed.\n  ${message}\n`);
    process.exit(1);
  }
}

/**
 * Check if the GUI is installed and ready to use.
 */
export function isGUIInstalled(): boolean {
  try {
    const projectRoot = resolve(__dirname, '..', '..');
    return [resolve(projectRoot, 'cowork'), projectRoot].some(hasElectronBinary);
  } catch {
    return false;
  }
}
