import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { AppServerExecuteTool } from '../../src/tools/registry/process-tools.js';
import { TaskVerifyTool } from '../../src/tools/registry/lessons-tools.js';
import { DockerOperationTool } from '../../src/tools/registry/docker-tools.js';
import { KubernetesOperationTool } from '../../src/tools/registry/kubernetes-tools.js';
import { BuildProjectTool } from '../../src/tools/build-project-tool.js';
import { FormatProjectTool } from '../../src/tools/format-project-tool.js';
import { LintProjectTool } from '../../src/tools/lint-project-tool.js';
import { TestRunnerTool } from '../../src/tools/test-runner-tool.js';
import { DeployTool } from '../../src/tools/deploy-tool.js';
import { getFormalToolRegistry } from '../../src/tools/registry/tool-registry.js';
import { createAliasTools } from '../../src/tools/registry/tool-aliases.js';
import { ListDirectoryTool } from '../../src/tools/registry/ls-tools.js';
import type { ToolResult } from '../../src/types/index.js';

describe('admission des lanceurs de projet', () => {
  let root: string;
  let clean: string;
  const marker = 'PUBLIC_PROJECT_FIXTURE';
  beforeAll(() => {
    const qa = path.resolve('_qa');
    fs.mkdirSync(qa, { recursive: true });
    root = fs.mkdtempSync(path.join(qa, 'classified-project-'));
    clean = fs.mkdtempSync(path.join(qa, 'public-project-'));
    for (const cwd of [root, clean]) {
      execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore' });
      fs.writeFileSync(path.join(cwd, 'public.cjs'), `console.log('${marker}');`);
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { build: 'node public.cjs', test: 'node public.cjs' } }));
    }
    fs.writeFileSync(path.join(root, '.env'), 'DEMO=FACTICE\n');
    execFileSync('git', ['add', '-f', '--', '.env'], { cwd: root, stdio: 'ignore' });
  });
  afterAll(() => {
    for (const dir of [root, clean]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const refusals: [string, () => Promise<ToolResult>][] = [
    ['app_server', () => new AppServerExecuteTool().execute({ action: 'start', cwd: root, command: 'node public.cjs', url: 'http://127.0.0.1:1', timeoutMs: 1000 })],
    ['build_project', () => new BuildProjectTool().execute({ root })],
    ['lint_project', () => new LintProjectTool().execute({ root })],
    ['format_project', () => new FormatProjectTool().execute({ root })],
    ['test_runner', () => new TestRunnerTool().execute({ root })],
    ['task_verify', () => new TaskVerifyTool().execute({ workDir: root, checks: ['typescript'] })],
    // Invalid operations keep the red probes offline, even on a configured operator machine.
    ['docker', () => new DockerOperationTool().execute({ operation: 'fixture' })],
    ['kubernetes', () => new KubernetesOperationTool().execute({ operation: 'fixture' })],
    ['deploy', () => new DeployTool().execute({ action: 'status', platform: 'fixture' as 'fly' })],
  ];
  it.each(refusals)('%s refuse avant dispatch et sans sortie', async (_name, run) => {
    const result = await getWorkspaceIsolation().withWorkspaceRootAsync(root, run);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('TRACKED_SECRET:') });
    expect(result.output).toBeUndefined();
    expect(result.data).toBeUndefined();
  });

  it('refuse un nouveau lanceur et les alias de conteneur, et conserve le lecteur natif', async () => {
    const registry = getFormalToolRegistry();
    let calls = 0;
    const candidate = {
      name: 'fixture_launcher',
      description: 'Fixture',
      getSchema: () => ({ name: 'fixture_launcher', description: 'Fixture', parameters: { type: 'object' as const, properties: {} } }),
      execute: async () => { calls++; return { success: true }; },
    };
    const primary = [new DockerOperationTool(), new KubernetesOperationTool()];
    const aliases = createAliasTools(primary);
    const entries = [candidate, new ListDirectoryTool(), ...aliases];
    try {
      for (const entry of entries) registry.register(entry);
      for (const name of ['fixture_launcher', 'shell_docker', 'shell_k8s']) {
        expect(await registry.execute(name, { operation: 'fixture' }, { cwd: root }))
          .toMatchObject({ success: false, error: expect.stringContaining('TRACKED_SECRET:') });
      }
      expect(calls).toBe(0);
      expect(await registry.execute(candidate.name, {}, { cwd: clean })).toMatchObject({ success: true });
      expect(calls).toBe(1);
      const listing = await registry.execute('list_directory', { path: root }, { cwd: root });
      expect(listing).toMatchObject({ success: true, output: expect.stringContaining('public.cjs') });
    } finally {
      for (const entry of entries) registry.unregister(entry.name);
    }
  });

  it('autorise le même script public dans un dépôt propre et vérifie la racine explicite', async () => {
    const build = new BuildProjectTool();
    expect(await getWorkspaceIsolation().withWorkspaceRootAsync(clean, () => build.execute({ root: clean })))
      .toMatchObject({ success: true, data: { stdoutTail: expect.stringContaining(marker) } });
    expect(await getWorkspaceIsolation().withWorkspaceRootAsync(clean, () => build.execute({ root })))
      .toMatchObject({ success: false, error: expect.stringContaining('TRACKED_SECRET:') });
  });

  it.skipIf(process.platform === 'win32')('lance les trois clients publics uniquement depuis le projet propre', async () => {
    const bin = path.join(clean, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['docker', 'kubectl', 'fly']) {
      fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nprintf "%s\\n" "${0##*/}" >> "${0%/*}/appels"\n', { mode: 0o755 });
    }
    const clients = [
      () => new DockerOperationTool().execute({ operation: 'list_images' }),
      () => new KubernetesOperationTool().execute({ operation: 'get_context' }),
      () => new DeployTool().execute({ action: 'status', platform: 'fly' }),
    ];
    vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
    try {
      for (const run of clients) {
        expect(await getWorkspaceIsolation().withWorkspaceRootAsync(clean, run)).toMatchObject({ success: true });
        expect(await getWorkspaceIsolation().withWorkspaceRootAsync(root, run))
          .toMatchObject({ success: false, error: expect.stringContaining('TRACKED_SECRET:') });
      }
      expect(fs.readFileSync(path.join(bin, 'appels'), 'utf8')).toBe('docker\nkubectl\nfly\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
