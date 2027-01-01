import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { CodeBuddyEngineAdapter } from '../../src/desktop/codebuddy-engine-adapter.js';
import { getSkillRegistry, resetSkillRegistry } from '../../src/skills/registry.js';
import { exportSkill, installSkill } from '../../src/skills/skill-exchange.js';
import { importSkills } from '../../src/skills/skill-importer.js';
import { SkillDiscoveryTool } from '../../src/tools/skill-discovery-tool.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/skills/hub.js', () => ({
  getSkillsHub: () => ({
    search: async () => ({ total: 1, skills: [{ name: 'demo', version: '1.0.0', tags: [] }] }),
    install: async () => ({ name: 'demo', version: '1.0.0' }),
  }),
}));

async function refresh(caller: string, root: string): Promise<void> {
  if (caller === 'handler') return ToolHandler.prototype.refreshToolsFromSkills();
  if (caller === 'desktop') return new CodeBuddyEngineAdapter({ apiKey: '', model: 'test' }).reloadSkills();
  if (caller === 'discovery') {
    const result = await new SkillDiscoveryTool().execute({ query: 'demo', auto_install: true });
    expect(result.success).toBe(true);
    expect(result.output).toContain('Auto-installed');
    expect.soft(result.output).not.toContain('Tool registry refreshed');
    expect.soft(result.output).toContain('Tool registry was not refreshed');
    return;
  }
  const source = path.join(root, '.codebuddy', 'skills');
  const dir = path.join(source, 'authored-demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'),
    '---\nname: authored-demo\ndescription: Check a release\nversion: 1.0.0\n---\n\nRun tests.\n');
  const destRoot = path.join(root, 'installed');
  if (caller === 'import') {
    expect((await importSkills(source, { destRoot })).imported).toHaveLength(1);
  } else {
    vi.stubEnv('CODEBUDDY_SKILL_EXCHANGE', 'true');
    const output = path.join(root, 'export');
    exportSkill('authored-demo', output);
    const result = await installSkill(path.join(output, 'authored-demo'), { trust: true, destRoot });
    expect(result.name).toBe('imported-authored-demo');
  }
}

describe('skill registry reload callers', () => {
  it.each(['handler', 'desktop', 'discovery', 'import', 'exchange'])(
    '%s only warns on a real reload failure', async caller => {
      const cwd = process.cwd();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      try {
        for (const outcome of ['shutdown', 'failure', 'abort']) {
          const root = makeTmpDir('reload-caller-');
          try {
            process.chdir(root);
            vi.stubEnv('HOME', root);
            vi.stubEnv('USERPROFILE', root);
            const registry = getSkillRegistry({ workspacePath: '', managedPath: '', bundledPath: '', watchEnabled: false });
            const published = vi.fn(() => {
              if (outcome === 'shutdown') registry.shutdown();
              else if (outcome === 'abort') throw new DOMException('other', 'AbortError');
              else throw new Error('publication failed');
            });
            registry.once('registry:reloaded', published);
            warn.mockClear();
            info.mockClear();
            debug.mockClear();
            await refresh(caller, root);
            expect(published).toHaveBeenCalledOnce();
            const warnings = warn.mock.calls.filter(([message]) => /reload|refresh/i.test(String(message)));
            expect.soft(warnings).toHaveLength(outcome === 'shutdown' ? 0 : 1);
            const successes = [...info.mock.calls, ...debug.mock.calls]
              .filter(([message]) => /reloaded|refreshed/i.test(String(message)));
            expect.soft(successes).toHaveLength(0);
          } finally {
            resetSkillRegistry();
            vi.unstubAllEnvs();
            process.chdir(cwd);
            removeTestDir(root);
          }
        }
      } finally {
        debug.mockRestore();
        info.mockRestore();
        warn.mockRestore();
      }
    },
  );
});
