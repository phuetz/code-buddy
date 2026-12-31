import { trustProjectFixtures } from '../helpers/project-trust.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { UnifiedVfsRouter } from '../../src/services/vfs/unified-vfs-router.js';

let roots: string[] = [];
let observed: Array<{ own: boolean; relative: boolean; sibling: boolean; secret: boolean }> = [];

class FakeAgent {
  constructor(
    _key: string, _url?: string, _model?: string, _rounds?: number,
    _rag?: boolean, _promptId?: string, private cwd = '',
  ) {}
  private runId?: string;
  setRunId(id?: string) { this.runId = id; }
  setWorkingDirectory(cwd: string) { this.cwd = cwd; }
  setSystemPromptAppend() {}
  addToHistory() {}
  dispose() {}
  async *processUserMessageStream() {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (this.runId) {
      const { RunStore } = await import('../../src/observability/run-store.js');
      RunStore.getInstance().emit(this.runId, { type: 'tool_result', data: { toolName: 'search', success: false } });
    }
    const vfs = UnifiedVfsRouter.Instance;
    const own = vfs.resolvePath(path.join(this.cwd, 'proof.txt'), this.cwd, 'write');
    const relative = vfs.resolvePath('proof.txt', this.cwd, 'write');
    const sibling = vfs.resolvePath(path.join(roots.find((root) => root !== this.cwd)!, 'proof.txt'), this.cwd, 'write');
    const secret = vfs.resolvePath(path.join(this.cwd, '.env'), this.cwd, 'read');
    observed.push({ own: own.valid, relative: relative.valid && relative.resolved === own.resolved, sibling: sibling.valid, secret: secret.valid });
    if (own.valid) {
      await vfs.writeFile(own.resolved, path.basename(this.cwd));
      yield { type: 'content', content: await vfs.readFile(own.resolved) };
    }
    yield { type: 'done' };
  }
}
vi.mock('../../src/agent/codebuddy-agent.js', function () {
  return { CodeBuddyAgent: FakeAgent };
});
vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { CodeBuddyEngineAdapter } from '../../src/desktop/codebuddy-engine-adapter.js';

describe('embedded session workspace isolation', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cowork-workspace-'));
    roots = [path.join(directory, 'thread-a'), path.join(directory, 'thread-b')];
    await Promise.all([...roots, path.join(directory, 'electron-launch')].map((root) => mkdir(root)));
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ enabled: true, strictMode: true, workspaceRoot: path.join(directory, 'electron-launch') });
    observed = [];
  });
  afterEach(async () => {
    resetWorkspaceIsolation();
    await rm(directory, { recursive: true, force: true });
  });

  it('uses each session directory for real VFS writes without retaining access to another session', async () => {
    const adapter = new CodeBuddyEngineAdapter({ apiKey: 'test', baseURL: 'http://127.0.0.1:1/v1', model: 'test-model' });
    const errors: string[] = [];
    try {
      const results = [];
      for (const [index, root] of roots.entries()) {
        results.push(await adapter.runSession(
          `thread-${index}`, [{ role: 'user', content: 'Write and read proof.txt.' }], (event) => {
            if (event.type === 'error') errors.push(String(event.error));
          },
          { workingDirectory: root },
        ));
      }
      expect(errors).toEqual([]);
      expect(observed).toEqual([
        { own: true, relative: true, sibling: false, secret: false },
        { own: true, relative: true, sibling: false, secret: false },
      ]);
      expect(results.map((result) => result.content)).toEqual(['thread-a', 'thread-b']);
      expect(await Promise.all(roots.map((root) => readFile(path.join(root, 'proof.txt'), 'utf8')))).toEqual(['thread-a', 'thread-b']);
      expect(getWorkspaceIsolation().validatePath(path.join(roots[0]!, 'proof.txt'), 'after-turn', 'write').valid).toBe(false);
    } finally {
      adapter.dispose();
    }
  });

  describe('opt-in run journal', () => {
    trustProjectFixtures();
    it('finishes in the session project before returning to Cowork', async () => {
      vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', 'true');
      vi.stubEnv('CODEBUDDY_LEARNING_AGENT', 'true');
      const adapter = new CodeBuddyEngineAdapter({});
      try {
        await adapter.runSession('fixture', [{ role: 'user', content: 'check' }], () => {}, { workingDirectory: roots[0] });
        const library = path.join(roots[0]!, '.codebuddy/learning/pattern-library.json');
        expect(JSON.parse(await readFile(library, 'utf8')).patterns).toEqual([]);
      } finally {
        adapter.dispose();
        vi.unstubAllEnvs();
      }
    });
  });
});
