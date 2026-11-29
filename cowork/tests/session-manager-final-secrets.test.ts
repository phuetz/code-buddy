import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseInstance } from '../src/main/db/database';
import type { Message, Session } from '../src/renderer/types';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => process.env.HOME, getVersion: () => 'test' } }));
vi.mock('electron-store', () => ({ default: class { get() { return undefined; } set() {} } }));
vi.mock('../src/main/config/config-store', () => ({ configStore: { get: () => undefined, getAll: () => ({ model: 'test' }) } }));
vi.mock('../src/main/mcp/mcp-config-store', () => ({ mcpConfigStore: { getEnabledServers: () => [] } }));
vi.mock('../src/main/claude/agent-runner', () => ({ ClaudeAgentRunner: class { run = vi.fn(); cancel = vi.fn(); } }));
vi.mock('../src/main/utils/core-loader', () => ({
  loadCoreModule: async (name: string) => name === 'input/context-mentions.js'
    ? import('../../src/input/context-mentions.js')
    : name === 'context/file-mentions.js' ? import('../../src/context/file-mentions.js') : null,
}));

import { MentionProcessor } from '../src/main/input/mention-processor';
import { ProjectSecretsService, REDACTED } from '../src/main/studio/project-secrets-service';
import { SessionManager } from '../src/main/session/session-manager';
import { resolveFileMentions } from '../../src/context/file-mentions.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(root: string, secrets: Pick<ProjectSecretsService, 'redact'>) {
  const db = {
    sessions: { create: vi.fn(), get: vi.fn(), getAll: () => [], update: vi.fn() },
    messages: { create: vi.fn(), getBySessionId: () => [] },
    traceSteps: { create: vi.fn(), update: vi.fn(), getBySessionId: () => [] },
  } as unknown as DatabaseInstance;
  const send = vi.fn();
  const manager = new SessionManager(db, send, undefined, undefined, undefined, undefined, secrets);
  const session: Session = {
    id: 'final-secrets', title: 'Confidentialité', cwd: root, status: 'idle',
    createdAt: 0, updatedAt: 0, mountedPaths: [], allowedTools: [], memoryEnabled: false,
  };
  const run = vi.fn(async (_session: Session, _prompt: string, _messages: Message[]) => undefined);
  const internals = manager as unknown as {
    agentRunner: { run: typeof run; cancel: () => void };
    ensureSandboxInitialized: () => Promise<void>;
    loadSession: () => Session;
    runSessionTitleGeneration: () => Promise<void>;
    turnJournal: { append: ReturnType<typeof vi.fn> };
    activeSessions: Map<string, unknown>;
  };
  // Keep the real queue, processPrompt, attachment handling and mention enrichment.
  // Only external effects (model, sandbox, persistence and title generation) are intercepted.
  internals.agentRunner = { run, cancel: () => undefined };
  internals.ensureSandboxInitialized = async () => undefined;
  internals.loadSession = () => session;
  internals.runSessionTitleGeneration = async () => undefined;
  internals.turnJournal = { append: vi.fn() };
  manager.setMentionProcessor(new MentionProcessor());
  return { manager, session, run, send, internals };
}

describe('secrets au dernier appel du runner, après enrichissement', () => {
  it.each([
    ['fichier régulier', '@.env.local'], ['lien vers un fichier', '@.env.local'],
    ['fichier régulier', '@file:.env.local'], ['lien vers un fichier', '@file:.env.local'],
  ])("masque %s mentionné par %s sans remplacer processPrompt", async (kind, input) => {
    const root = mkdtempSync(join(tmpdir(), 'final-secret-')); roots.push(root);
    const secret = 'QA_secret_value_not_a_real_credential';
    const target = kind === 'fichier régulier' ? '.env.local' : 'credentials.txt';
    writeFileSync(join(root, target), `API_TOKEN=${secret}\n`);
    if (target !== '.env.local') symlinkSync(target, join(root, '.env.local'));
    const secrets = new ProjectSecretsService({ storeDir: join(root, 'vault'), trustedRoots: () => [root] });
    const { manager, run, internals } = setup(root, secrets);
    const mention = await new MentionProcessor().process(input, root);
    expect(JSON.stringify(mention.contextBlocks)).toContain(secret); // Prove the real resolver reads the fixture.
    await manager.continueSession('final-secrets', input);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(internals.activeSessions.size).toBe(0));
    const delivered = run.mock.calls[0]?.[1] ?? '';
    expect(delivered).toContain('<context_mentions>');
    expect(delivered).toContain(`API_TOKEN=${REDACTED}`);
    expect(delivered).not.toContain(input); // The engine must not reopen the original file mention.
    expect((await resolveFileMentions(delivered, { projectRoot: root })).files).toEqual([]);
    expect(JSON.stringify(run.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(internals.turnJournal.append.mock.calls)).not.toContain(secret);
  });

  it('refuse le runner si le masque final échoue, même après un masque initial réussi', async () => {
    const root = mkdtempSync(join(tmpdir(), 'final-refused-')); roots.push(root);
    let calls = 0;
    const { manager, run, send, internals } = setup(root, {
      redact: async (_root, text) => ++calls === 1
        ? { ok: true, data: String(text) } : { ok: false, error: 'indisponible' },
    });
    await manager.continueSession('final-secrets', 'Question');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await vi.waitFor(() => expect(internals.activeSessions.size).toBe(0));
    expect(run).not.toHaveBeenCalled();
    expect(calls).toBe(2);
  });

  it('masque aussi le contexte projet ajouté après les mentions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'final-context-')); roots.push(root);
    const secret = 'QA_context_secret_not_a_real_credential';
    writeFileSync(join(root, '.env'), `API_TOKEN=${secret}\n`);
    const secrets = new ProjectSecretsService({ storeDir: join(root, 'vault'), trustedRoots: () => [root] });
    const { manager, session, run, internals } = setup(root, secrets);
    session.projectId = 'project';
    manager.setProjectServices({ getActiveId: () => 'project', get: () => null }, {
      loadProjectContext: async () => `Instructions ${secret}`,
      consolidateSessionMemory: async () => ({ added: 0, duplicatesSkipped: 0, memoryDir: root }),
    });
    await manager.continueSession('final-secrets', 'Question sans secret');
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(internals.activeSessions.size).toBe(0));
    expect(run.mock.calls[0]?.[1]).toContain(`Instructions ${REDACTED}`);
    expect(JSON.stringify(run.mock.calls)).not.toContain(secret);
  });

  it('un échec de résolution de mention ne transmet pas la référence brute au moteur', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mention-refused-')); roots.push(root);
    const { manager, run, send, internals } = setup(root, {
      redact: async (_root, text) => ({ ok: true, data: String(text) }),
    });
    manager.setMentionProcessor({
      process: async () => { throw new Error('résolveur indisponible'); },
      buildEnhancedPrompt: () => '',
    });
    await manager.continueSession('final-secrets', '@.env.local');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await vi.waitFor(() => expect(internals.activeSessions.size).toBe(0));
    expect(run).not.toHaveBeenCalled();
  });
});
