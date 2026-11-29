/**
 * Plugin isolé : un arrêt demandé par le gestionnaire (désactivation,
 * `/plugins reload`) n'est pas un plantage. Node rend le code 1 pour
 * `worker.terminate()` ; seul un worker mort de lui-même doit avertir,
 * passer en erreur et perdre ses hooks.
 */
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginManager } from '../../src/plugins/plugin-manager.js';
import { getToolHooksManager, resetToolHooksManager } from '../../src/tools/hooks/tool-hooks.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { trustProject, revokeProjectTrust } from '../../src/security/project-trust.js';

class FakeRunner extends EventEmitter {
  start = vi.fn(async () => undefined);
  activate = vi.fn(async () => undefined);
  deactivate = vi.fn(async () => undefined);
  terminate = vi.fn(async () => {
    // Comme worker.terminate() : l'événement exit (code 1) part avant la résolution.
    this.emit('exit', 1);
  });
}

const runners = vi.hoisted(() => [] as unknown[]);

vi.mock('../../src/plugins/isolated-plugin-runner.js', () => ({
  createIsolatedPluginRunner: () => {
    const runner = new FakeRunner();
    runners.push(runner);
    return runner;
  },
}));

const PLUGIN_ID = 'isolated-exit';

describe('PluginManager — sortie du worker isolé', () => {
  let root: string;
  let pluginPath: string;
  let manager: PluginManager;
  let warn: ReturnType<typeof vi.spyOn>;

  const lastRunner = (): FakeRunner => runners[runners.length - 1] as FakeRunner;
  const exitWarnings = (): unknown[][] =>
    warn.mock.calls.filter((call) => String(call[0]).includes('worker exited with code'));

  beforeEach(async () => {
    resetToolHooksManager();
    runners.length = 0;
    root = makeTmpDir('cb-plugin-exit-');
    expect(trustProject(root).ok).toBe(true);
    pluginPath = path.join(root, 'plugins', PLUGIN_ID);
    fs.mkdirSync(pluginPath, { recursive: true });
    fs.writeFileSync(
      path.join(pluginPath, 'manifest.json'),
      JSON.stringify({ id: PLUGIN_ID, name: 'Isolated exit', version: '1.0.0', description: 'test', isolated: true }),
    );
    fs.writeFileSync(path.join(pluginPath, 'index.js'), 'export default class P { async activate() {} }\n');
    manager = new PluginManager({ pluginDir: path.join(root, 'plugins'), trustedPlugins: [PLUGIN_ID] });
    warn = vi.spyOn((manager as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn');
    expect(await manager.loadPlugin(pluginPath)).toBe(true);
    expect(manager.getPlugin(PLUGIN_ID)?.status).toBe('active');
  });

  afterEach(() => {
    revokeProjectTrust(root);
    resetToolHooksManager();
    removeTestDir(root);
  });

  it("une désactivation n'est pas signalée comme un plantage", async () => {
    expect(await manager.deactivatePlugin(PLUGIN_ID)).toBe(true);

    expect(lastRunner().terminate).toHaveBeenCalledTimes(1);
    expect(exitWarnings()).toEqual([]);
    expect(manager.getPlugin(PLUGIN_ID)?.status).toBe('disabled');
  });

  it("/plugins reload n'affiche pas d'avertissement de sortie", async () => {
    expect(await manager.reloadPlugin(PLUGIN_ID)).toEqual({
      success: true,
      message: `Reloaded ${PLUGIN_ID} 1.0.0 (active).`,
    });

    expect(runners).toHaveLength(2);
    expect(exitWarnings()).toEqual([]);
  });

  it('un worker mort de lui-même avertit, passe en erreur et perd ses hooks', async () => {
    lastRunner().emit('register-hook', { event: 'before_tool_call', name: 'seen', invoke: async () => undefined });
    const pluginHooks = () => getToolHooksManager().getRegisteredHooks().filter((h) => h.id.includes(PLUGIN_ID));
    expect(pluginHooks()).toHaveLength(1);

    lastRunner().emit('exit', 1);

    expect(exitWarnings()).toEqual([[`Isolated plugin ${PLUGIN_ID} worker exited with code 1`]]);
    expect(manager.getPlugin(PLUGIN_ID)?.status).toBe('error');
    expect(pluginHooks()).toEqual([]);
  });
});
