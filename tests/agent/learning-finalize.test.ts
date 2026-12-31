import { filterRunOutput } from '../../src/observability/run-redaction.js';
import { buildRunTrajectoryExport } from '../../src/observability/run-trajectory-export.js';
import fs from 'node:fs';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { RunStore, getActiveRunStore } from '../../src/observability/run-store.js';
import { buildLearningRetrospective, runLearningRetrospective, listLearningSkillUsage } from '../../src/agent/learning-agent.js';

describe('learning measurements', () => {
  let store: RunStore;
  let dir: string;
  const cwd = process.cwd();

  beforeEach(() => {
    dir = makeTmpDir('cb-run-');
    process.chdir(dir);
    store = new RunStore(path.join(dir, 'runs'));
    vi.stubEnv('CODEBUDDY_LEARNING_AGENT', 'false');
  });

  afterEach(async () => {
    store.dispose();
    await store.whenStreamsClosed();
    process.chdir(cwd);
    removeTmpDir(dir);
    vi.unstubAllEnvs();
  });

  it('does not infer search before reading from reversed calls', async () => {
    const runId = store.startRun('reverse');
    for (const toolName of ['view_file', 'search']) {
      store.emit(runId, { type: 'tool_call', data: { toolName, toolCallId: toolName, args: {} } });
    }
    store.endRun(runId, 'completed');
    await store.whenStreamsClosed();
    const result = buildLearningRetrospective(runId, { store });
    expect(result?.toolSequence).toEqual(['view_file', 'search']);
    expect(result?.effectivePatterns).not.toContainEqual(expect.objectContaining({ toolSequence: ['search', 'view_file'] }));
  });

  it('counts a recovery only on subsequent success of the same tool', async () => {
    const { recordToolMetric } = await import('../../src/agent/execution/tool-hooks.js');
    const { loadSessionMetrics } = await import('../../src/memory/session-metrics-tracker.js');
    const failures = new Set<string>();
    await recordToolMetric('search', false, 1, failures);
    await recordToolMetric('view_file', true, 1, failures);
    expect(loadSessionMetrics().errorsRecovered).toBe(0);
    await recordToolMetric('search', true, 1, failures);
    await recordToolMetric('search', true, 1, failures);
    expect(loadSessionMetrics().errorsRecovered).toBe(1);
  });

  it('uses the current session when no failure set is supplied', async () => {
    const { recordToolMetric } = await import('../../src/agent/execution/tool-hooks.js');
    const { beginSession, loadSessionMetrics } = await import('../../src/memory/session-metrics-tracker.js');
    beginSession('fixture');
    await recordToolMetric('search', false, 1);
    await recordToolMetric('search', true, 1);
    expect(loadSessionMetrics().errorsRecovered).toBe(1);
    await recordToolMetric('search', false, 1);
    beginSession('fixture-next');
    await recordToolMetric('search', true, 1);
    expect(loadSessionMetrics().errorsRecovered).toBe(0);
  });

  describe('bounded learning finalization', () => {
    trustProjectFixtures();
    beforeEach(() => {
      vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', 'true');
      vi.stubEnv('CODEBUDDY_LEARNING_AGENT', 'true');
    });

    function session(project = dir) {
      const id = store.startRun('interactive session', { channel: 'terminal', cwd: project });
      store.emit(id, { type: 'skill_selected', data: { skillName: 'fixture' } });
      for (const name of ['search', 'view_file', 'bash']) {
        const data = { toolName: name, toolCallId: name };
        store.emit(id, { type: 'tool_call', data: { ...data, args: {} } });
        store.emit(id, { type: 'tool_result', data: { ...data, success: name !== 'bash' } });
      }
      return id;
    }

    it('resumes lesson observation after the most recent run closes', async () => {
      vi.stubEnv('CODEBUDDY_LESSON_OUTCOMES', 'true');
      const first = session();
      const second = session();
      await store.finalizeRun(second, 'completed');
      expect(store.getCurrentRunId()).toBe(first);
      expect(await getActiveRunStore()?.lessonObserver(first, dir)).toBeTypeOf('function');
      await getActiveRunStore()?.finalizeRun(first, 'failed');
      expect(store.getRun(first)?.summary.status).toBe('failed');
      expect(getActiveRunStore()).toBeNull();
    });

    it.each(['end', 'finalize', 'dispose'])('restores a parent store after child %s', async mode => {
      const first = session();
      const other = new RunStore(path.join(dir, 'other'));
      try {
        const second = other.startRun('fixture');
        if (mode === 'end') other.endRun(second, 'completed');
        else if (mode === 'dispose') other.dispose();
        else await other.finalizeRun(second, 'completed');
        expect(getActiveRunStore() === store).toBe(true);
        expect(getActiveRunStore()?.getCurrentRunId()).toBe(first);
      } finally {
        other.dispose();
        await other.whenStreamsClosed();
      }
    });

    it('measures public and private run values before rendering', () => {
      vi.stubEnv('FIXTURE_PASSWORD', 'marker');
      vi.stubEnv('FIXTURE_SECRET', 'fixture-runtime-long');
      vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', undefined);
      const publicValues = [
        'Add basic error handling', 'https://registry.npmjs.org/@types/node',
        'https://unpkg.com/react@18/index.js', 'hotkey: "enter"', 'sort --key 2',
        'key: value', 'nextPageToken: ""', 'bookmarker', { key: 'theme' },
        { firstToken: 12 }, { isSecret: false }, { hotkey: 'enter' },
      ];
      const privateValues = [
        'public password=fixture-private end', 'Bearer fixture-private',
        'public ' + JSON.stringify(JSON.stringify({ password: 'fixture-private' })),
        { 'db:marker': 1 }, { 'fixture-runtime-long': 1 }, { 'api_key_fixture-private': 1 },
        ...['encryptionKey', 'masterKey', 'sessionKey', 'hmacKey', 'passphrase', 'access_token_v2']
          .map(key => ({ [key]: 'fixture-private' })),
        ...['DB_PASSWORD_PROD', 'CLIENT_SECRET_2', 'API_KEY_V2', 'passphrase']
          .map(key => key + '=fixture-private'),
        'fixture-private\n-----END ' + 'PRIVATE KEY-----\npublic',
        { msg: JSON.stringify({ nested: JSON.stringify({ password: 'fixture-private' }) }) },
        'https://user:fixture-private@example.test/public',
        Buffer.from('public password=fixture-private'), new Uint8Array(Buffer.from('passphrase=fixture-private')),
        new Error('password=fixture-private'),
      ];
      const masked = publicValues.flatMap((v, i) => JSON.stringify(filterRunOutput(v)) !== JSON.stringify(v) ? [i] : []);
      const blocked: number[] = [];
      const leaked = privateValues.flatMap((v, i) => {
        try {
          return /fixture-private|fixture-runtime-long|marker/.test(JSON.stringify(filterRunOutput(v))) ? [i] : [];
        } catch { blocked.push(i); return []; }
      });
      console.log({ public: publicValues.length, masked, private: privateValues.length, leaked, blocked });
      expect({ masked, leaked, blocked }).toEqual({ masked: [], leaked: [], blocked: [] });
    });

    it('preserves public context across event, artifact and export boundaries', async () => {
      const id = store.startRun('Add basic error handling');
      const nested = JSON.stringify(JSON.stringify({ password: 'fixture-private', ok: 'public' }));
      store.emit(id, { type: 'error', data: { error: 'public ' + nested } });
      store.emit(id, { type: 'error', data: { error: Buffer.from('buffer-public password=fixture-private end') } });
      store.saveArtifact(id, 'mixed.jsonl', [JSON.stringify({ masterKey: 'fixture-private', ok: 'public' }),
        JSON.stringify({ nested })].join('\n'));
      store.saveArtifact(id, 'mixed.log', 'public password="fixture-private space" end\nsort --key 2');
      await store.finalizeRun(id, 'failed');
      const journal = fs.readFileSync(path.join(dir, 'runs', id, 'events.jsonl'), 'utf8');
      const exported = JSON.stringify(buildRunTrajectoryExport(id, { store, includeArtifactContent: true }));
      for (const text of [journal, exported]) {
        expect.soft(text).toContain('buffer-public');
        expect.soft(text).not.toContain('fixture-private');
      }
      const lines = store.getArtifact(id, 'mixed.jsonl')!.split('\n');
      expect(lines.map(line => JSON.parse(line))).toHaveLength(2);
      expect(lines.join('')).not.toContain('fixture-private');
      expect(store.getArtifact(id, 'mixed.log')).toBe('public password="[REDACTED]" end\nsort --key 2');
      expect(exported).toContain('Add basic error handling');
    });

    it('does not clear another active store', async () => {
      const first = session();
      const other = new RunStore(path.join(dir, 'other'));
      try {
        const second = other.startRun('fixture');
        await store.finalizeRun(first, 'completed');
        expect(getActiveRunStore() === other).toBe(true);
        await other.finalizeRun(second, 'completed');
      } finally {
        other.dispose();
        await other.whenStreamsClosed();
      }
    });

    it('keeps structured public labels and masks a block split across array elements', async () => {
      vi.stubEnv('FIXTURE_SECRET', 'fixture-private');
      const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
      const end = '-----END ' + 'PRIVATE KEY-----';
      const mixed = ['public', Buffer.from(begin), 'fixture-body', new Uint8Array(Buffer.from(end)), 'after'];
      expect.soft(JSON.stringify(filterRunOutput(mixed))).not.toContain('fixture-body');
      expect.soft(filterRunOutput({ accessToken: 42, firstToken: 12 })).toEqual({ accessToken: '[REDACTED]', firstToken: 12 });
      const id = store.startRun('fixture');
      const labels = { key: 'title', firstToken: 12, isSecret: false, nextPageToken: '' };
      const parts = ['public', begin, 'fixture-body', end, 'after'];
      store.emit(id, { type: 'tool_call', data: { toolName: 'search', args: { labels, parts } } });
      await store.finalizeRun(id, 'completed');
      const exported = buildRunTrajectoryExport(id, { store });
      expect.soft(exported?.toolCalls[0]?.args).toMatchObject({ labels });
      expect.soft(JSON.stringify(exported)).not.toContain('fixture-body');
      expect.soft(JSON.stringify(store.getEvents(id))).not.toContain('fixture-body');
      expect.soft(filterRunOutput('public ' + JSON.stringify({ ok: 'public', password: 'fixture-body' })))
        .toBe('public {"ok":"public","password":"[REDACTED]"}');
      expect.soft(filterRunOutput('public --api-key fixture-body after')).toBe('public --api-key [REDACTED] after');
      expect.soft(filterRunOutput('public basic documentation after')).toBe('public basic documentation after');
      expect.soft(filterRunOutput('public ' + begin + 'fixture-body' + end + ' after'))
        .toMatch(/^public \[REDACTED.* after$/);
      expect.soft(filterRunOutput('public {\\"password\\":\\"fixture-body\\"} after')).not.toContain('fixture-body');
      expect.soft(filterRunOutput('public DB_PASSWORD_PROD=fixture-body after')).toBe('public DB_PASSWORD_PROD=[REDACTED] after');
    });

    it('filters before buffering, persistence, indexing and export', async () => {
      vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', undefined);
      vi.stubEnv('FIXTURE_SECRET', 'fixture-runtime-marker');
      const inline = 'password=fixture-inline-marker';
      const text = 'fixture-runtime-marker ' + inline;
      const id = store.startRun(text, { tags: ['Bearer fixture-tag-marker'] });
      store.emit(id, { type: 'tool_call', data: {
        toolName: 'search', args: { nested: [{ apiKey: 'fixture-field-marker' }], query: inline },
      } });
      store.emit(id, { type: 'error', data: { error: 'Authorization: Bearer fixture-error-marker' } });
      store.saveArtifact(id, 'commands.log', 'public ' + text);
      store.saveArtifact(id, 'fixture.json', JSON.stringify({ password: 'fixture-json-marker', ok: true }));
      const leak = /fixture-\w+-marker/;
      expect.soft(JSON.stringify(store.getEvents(id))).not.toMatch(leak);
      await store.finalizeRun(id, 'failed');
      for (const file of ['events.jsonl', 'summary.json', 'artifacts/commands.log', 'artifacts/fixture.json']) {
        const pathname = path.join(dir, 'runs', id, file);
        expect.soft(fs.readFileSync(pathname, 'utf8'), file).not.toMatch(leak);
        if (process.platform !== 'win32') expect(fs.statSync(pathname).mode & 0o077).toBe(0);
      }
      expect.soft(store.getArtifact(id, 'commands.log')).toMatch(/^public /);
      expect(JSON.parse(store.getArtifact(id, 'fixture.json')!)).toMatchObject({ ok: true });
      expect.soft(store.searchRuns('fixture-runtime-marker')).toHaveLength(0);
      const exported = buildRunTrajectoryExport(id, { store, includeArtifactContent: true });
      expect.soft(JSON.stringify(exported)).not.toMatch(leak);
      expect(exported?.toolCalls[0]?.toolName).toBe('search');
      expect(() => store.saveArtifact(id, 'fixture-runtime-marker', 'public')).toThrow();
    });

    it('masks short runtime values and counts filtered historical artifacts', async () => {
      vi.stubEnv('FIXTURE_PASSWORD', 'marker');
      const id = store.startRun('fixture marker');
      store.saveArtifact(id, 'short.log', 'marker');
      expect.soft(store.getRun(id)?.summary.objective).not.toContain('marker');
      expect.soft(store.getArtifact(id, 'short.log')).not.toContain('marker');
      await store.finalizeRun(id, 'completed');

      vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', undefined);
      const old = store.startRun('fixture');
      store.saveArtifact(old, 'data.json', JSON.stringify({ privateKey: 'fixture-opaque' }));
      store.saveArtifact(old, 'legacy.txt', 'password=fixture-inline');
      store.endRun(old, 'completed');
      await store.whenStreamsClosed();
      const exported = buildRunTrajectoryExport(old, { store, includeArtifactContent: true });
      expect(exported?.privacy.redactionCount).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(exported)).not.toMatch(/fixture-(opaque|inline)/);
    });

    it('filters historical export fields before clipping even without learning', async () => {
      vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', undefined);
      vi.stubEnv('FIXTURE_SECRET', 'fixture-runtime-marker');
      const id = store.startRun('password=fixture-inline-marker', { tags: ['fixture-runtime-marker'] });
      store.saveArtifact(id, 'fixture.log', 'x'.repeat(195) + 'fixture-runtime-marker' + ' ending');
      store.endRun(id, 'completed');
      await store.whenStreamsClosed();
      const exported = buildRunTrajectoryExport(id, { store, includeArtifactContent: true, maxArtifactBytes: 205 });
      expect(exported).not.toBeNull();
      expect(exported?.artifacts.find(item => item.name === 'fixture.log')?.contentPreview)
        .toMatch(/^x{195}\[REDACTED.*\[truncated\]$/);
      expect(JSON.stringify(exported)).not.toMatch(/fixture-(runtime|runt|inline)/);
    });

    it.each([256, 1100])('drains or flags %i KiB without an explicit flush', async size => {
      const id = store.startRun('fixture');
      store.emit(id, { type: 'error', data: { error: 'm'.repeat(size * 1024) } });
      expect(store.getPersistenceStatus(id)?.state).toBe(size > 1024 ? 'failed' : 'pending');
      await store.finalizeRun(id, 'failed');
      if (size > 1024) {
        expect(store.getPersistenceStatus(id)?.state).toBe('failed');
        expect(store.getArtifact(id, 'learning-retrospective.json')).toBeNull();
      } else {
        expect(store.getPersistenceStatus(id)).toMatchObject({ state: 'flushed', written: 3, received: 3 });
        expect(store.getArtifact(id, 'learning-retrospective.json')).toContain('learning_retrospective');
      }
    });

    it('awaits the journal and retrospective in the original project after an unresolved error', async () => {
      const project = path.join(dir, 'project');
      fs.mkdirSync(project);
      const id = session(project);
      await Promise.all([store.finalizeRun(id, 'closed'), store.finalizeRun(id, 'completed')]);
      expect(store.getRun(id)?.summary.status).toBe('failed');
      expect(store.getPersistenceStatus(id)?.state).toBe('flushed');
      expect(store.getArtifact(id, 'learning-retrospective.json')).toContain('"status": "failed"');
      const journal = fs.readFileSync(path.join(dir, 'runs', id, 'events.jsonl'), 'utf8');
      expect(journal.match(/"type":"run_end"/g)).toHaveLength(1);
      expect(listLearningSkillUsage(project)[0]).toMatchObject({ failureCount: 1, successCount: 0 });
      expect(listLearningSkillUsage(dir)).toEqual([]);
    });

    it('does not reinforce the same run again after an intervening run', async () => {
      const first = session();
      await store.finalizeRun(first, 'completed');
      await store.finalizeRun(session(), 'completed');
      await runLearningRetrospective(store, first, { force: true });
      const library = JSON.parse(fs.readFileSync(path.join(dir, '.codebuddy/learning/pattern-library.json'), 'utf8'));
      expect(library.patterns[0]).toMatchObject({ observationCount: 2, successCount: 2 });
      expect(listLearningSkillUsage(dir)[0]?.invocationCount).toBe(2);
    });

    it('treats a closed session as unverified, even after recovery', async () => {
      const id = session();
      store.emit(id, { type: 'tool_result', data: { toolName: 'bash', success: true } });
      await store.finalizeRun(id, 'closed');
      expect(store.getRun(id)?.summary.status).toBe('cancelled');
      expect(listLearningSkillUsage(dir)).toEqual([]);
    });

    it.each(['untrusted', 'headless', 'shared', 'ephemeral'])('does not learn in %s mode', async mode => {
      if (mode === 'headless') vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', 'true');
      if (mode === 'untrusted') vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'false');
      const { getSessionStore } = await import('../../src/persistence/session-store.js');
      getSessionStore().setEphemeral(mode === 'ephemeral');
      try {
        const id = mode === 'shared' ? store.startRun('chat', { channel: 'http', userId: 'fixture' }) : session();
        await store.finalizeRun(id, 'failed');
        expect(store.getArtifact(id, 'learning-retrospective.json')).toBeNull();
        expect(fs.existsSync(path.join(dir, '.codebuddy/learning'))).toBe(false);
      } finally {
        getSessionStore().setEphemeral(false);
      }
    });

    it('allows headless opt-in and filters tool errors before writing the journal', async () => {
      vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', 'true');
      vi.stubEnv('CODEBUDDY_HEADLESS_PROJECT_STATE', 'true');
      vi.stubEnv('FIXTURE_SECRET', 'synthetic-value-to-remove');
      const id = store.startRun('synthetic-value-to-remove');
      store.emit(id, { type: 'error', data: { error: 'synthetic-value-to-remove' } });
      await store.finalizeRun(id, 'closed');
      const journal = fs.readFileSync(path.join(dir, 'runs', id, 'events.jsonl'), 'utf8');
      expect(journal).not.toContain('synthetic-value-to-remove');
      expect(store.getRun(id)?.summary.objective).not.toContain('synthetic-value-to-remove');
      expect(store.getArtifact(id, 'learning-retrospective.json')).toContain('learning_retrospective');
    });

    it('bounds the wait for a stalled retrospective and permits draining it later', async () => {
      const learning = await import('../../src/agent/learning-agent.js');
      let release!: () => void;
      const stall = new Promise<void>(resolve => { release = resolve; });
      const original = learning.runLearningRetrospective;
      const spy = vi.spyOn(learning, 'runLearningRetrospective').mockImplementation(async (...args) => {
        await stall;
        return original(...args);
      });
      const id = session();
      try {
        await store.finalizeRun(id, 'failed', 30);
        expect(store.getArtifact(id, 'learning-retrospective.json')).toBeNull();
      } finally {
        release();
        await store.finalizeRun(id, 'failed');
        spy.mockRestore();
      }
      expect(store.getArtifact(id, 'learning-retrospective.json')).toContain('learning_retrospective');
    });

    it('preserves legacy run bytes and decisions when absent or false', async () => {
      const capture = async (value?: string) => {
        vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', value);
        vi.stubEnv('CODEBUDDY_LEARNING_AGENT', 'false');
        const id = store.startRun('plain');
        store.endRun(id, 'completed');
        await store.whenStreamsClosed();
        const root = path.join(dir, 'runs', id);
        return ['summary.json', 'events.jsonl', 'metrics.json'].map(name =>
          fs.readFileSync(path.join(root, name), 'utf8').replaceAll(id, 'ID'));
      };
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(1000));
        expect(await capture()).toEqual(await capture('false'));
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
