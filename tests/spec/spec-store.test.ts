/**
 * Tests for the spec pipeline store (BMAD-inspired foundation).
 *
 * Focus: the status state machine (every legal transition works, every illegal
 * one is rejected) and persistence round-trips. No LLM involved.
 */

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs-extra';
import { currentProcessStart } from '../../src/utils/file-lock.js';
import {
  SpecStore,
  getSpecStore,
  resetSpecStores,
  isLegalTransition,
  SpecTransitionError,
  SPEC_STORY_STATUSES,
} from '../../src/spec/spec-store.js';

describe('SpecStore', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spec-store-test-'));
    resetSpecStores();
  });

  afterEach(async () => {
    resetSpecStores();
    await fs.remove(tmpDir);
  });

  function newStory(store: SpecStore, projectId: string, title = 'A story') {
    return store.addStory(projectId, { title, acceptanceCriteria: ['does the thing'] });
  }

  describe('projects', () => {
    it('creates a project, persists the manifest, and sets it active', () => {
      const store = new SpecStore(tmpDir);
      const project = store.createProject('Radar map app');
      expect(project.id).toMatch(/^sp-/);
      expect(store.getActiveProjectId()).toBe(project.id);
      expect(fs.existsSync(path.join(tmpDir, '.codebuddy', 'specs', project.id, 'project.json'))).toBe(true);
    });

    it('requires a title', () => {
      expect(() => new SpecStore(tmpDir).createProject('  ')).toThrow(/title is required/i);
    });
  });

  describe('stories: creation', () => {
    it('adds a story in draft with opaque id and acceptance criteria', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const story = store.addStory(p.id, {
        title: 'Render radars on map',
        narrative: 'Use a webview React layer.',
        acceptanceCriteria: ['shows radars within 5km', 'updates on move'],
      });
      expect(story.id).toMatch(/^st-/);
      expect(story.status).toBe('draft');
      expect(story.acceptanceCriteria).toHaveLength(2);
      expect(fs.existsSync(path.join(tmpDir, '.codebuddy', 'specs', p.id, 'stories', `${story.id}.md`))).toBe(true);
    });
  });

  describe('state machine — legal transitions', () => {
    it('checks both reservation and outcome while holding the story lock', () => {
      const store = new SpecStore(tmpDir);
      const project = store.createProject('p');
      const story = newStory(store, project.id);
      const selected = store.approveStory(project.id, story.id, 'Reviewer');
      const lock = path.join(tmpDir, '.codebuddy', 'specs', project.id, 'stories', story.id + '.md.lock');
      fs.mkdirSync(lock);
      expect(() => store.reserveStoryRun(selected, 'one')).toThrow(/busy.*no other run/i);
      expect(() => store.reserveStoryRun(selected, 'one')).toThrow(lock);
      expect(() => store.finishStoryRun(project.id, story.id, 'one', undefined)).toThrow(lock);
      fs.rmdirSync(lock);
      store.reserveStoryRun(selected, 'one');
      expect(() => store.reserveStoryRun(selected, 'two')).toThrow(/changed/);
      expect(() => store.resumeStory(project.id, story.id, 'bypass')).toThrow(/already reserved/);
      const finish = (run: string) => store.finishStoryRun(project.id, story.id, run, { evidence: 'passed' },
        () => expect(fs.existsSync(lock)).toBe(true));
      expect(finish('two')).toBe(false);
      expect(finish('one')).toBe(true);
      expect(finish('one')).toBe(false);
      expect(store.getStory(project.id, story.id)).toMatchObject({ status: 'done', evidence: 'passed' });
    });

    it('distinguishes a recycled PID from another run within this process', () => {
      const store = new SpecStore(tmpDir);
      const { id } = store.createProject('p');
      const story = newStory(store, id);
      store.approveStory(id, story.id, 'Reviewer');
      const previous = store.startStory(id, story.id, {
        runId: 'old', ownerPid: process.pid, ownerStart: currentProcessStart + '1',
      });
      expect(store.finishStoryRun(id, story.id, 'old', { evidence: 'stale' })).toBe(false);
      store.reserveStoryRun(previous, 'new');
      const live = store.getStory(id, story.id)!;
      expect(live.lineage?.ownerStart).toBe(currentProcessStart);
      expect(() => store.reserveStoryRun(live, 'second')).toThrow(/already running/);
      expect(store.finishStoryRun(id, story.id, 'new', undefined)).toBe(true);
      expect(store.getStory(id, story.id)?.lineage).not.toHaveProperty('ownerStart');
    });

    it.each([undefined, 'unknown'])('keeps an unverifiable owner (%s) and explains the manual exit', ownerStart => {
      const store = new SpecStore(tmpDir);
      const { id } = store.createProject('p');
      const story = newStory(store, id);
      store.approveStory(id, story.id, 'Reviewer');
      const old = store.startStory(id, story.id, { runId: 'old', ownerPid: process.pid, ownerStart });
      const reserve = () => store.reserveStoryRun(old, 'new');
      expect(reserve).toThrow(/only if no run is active/i);
      for (const action of ['block', 'reopen', 'approve']) {
        expect(reserve).toThrow(`buddy spec story ${action} ${story.id} --project ${id}`);
      }
      expect(store.getStory(id, story.id)?.lineage?.runId).toBe('old');
      store.blockStory(id, story.id, 'interrupted run');
      store.reopenStory(id, story.id);
      store.reserveStoryRun(store.approveStory(id, story.id, 'Reviewer'), 'new');
    });

    it('in_progress stays in_progress under a new run, and nothing else can be resumed', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);
      expect(() => store.resumeStory(p.id, s.id, 'run-0')).toThrow(SpecTransitionError);
      store.approveStory(p.id, s.id, 'Auteur');
      expect(() => store.resumeStory(p.id, s.id, 'run-0')).toThrow(SpecTransitionError);
      store.startStory(p.id, s.id, { runId: 'run-1' });
      expect(store.resumeStory(p.id, s.id, 'run-2')).toMatchObject({ status: 'in_progress', lineage: { runId: 'run-2' } });
      store.completeStory(p.id, s.id, 'proof');
      expect(() => store.resumeStory(p.id, s.id, 'run-3')).toThrow(SpecTransitionError);
    });

    it('draft → approved (requires reviewer) → in_progress → done (requires evidence)', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);

      const approved = store.approveStory(p.id, s.id, 'Auteur');
      expect(approved.status).toBe('approved');
      expect(approved.reviewedBy).toBe('Auteur');

      const started = store.startStory(p.id, s.id, { runId: 'run-1' });
      expect(started.status).toBe('in_progress');
      expect(started.lineage?.runId).toBe('run-1');

      const done = store.completeStory(p.id, s.id, 'npm test green');
      expect(done.status).toBe('done');
      expect(done.evidence).toBe('npm test green');
    });

    it('draft → blocked (requires reason) → draft (reopen clears reason)', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);

      const blocked = store.blockStory(p.id, s.id, 'waiting on API key');
      expect(blocked.status).toBe('blocked');
      expect(blocked.blockedReason).toBe('waiting on API key');

      const reopened = store.reopenStory(p.id, s.id);
      expect(reopened.status).toBe('draft');
      expect(reopened.blockedReason).toBeUndefined();
    });

    it('approved → draft (revise) is allowed', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);
      store.approveStory(p.id, s.id, 'r');
      expect(store.reopenStory(p.id, s.id).status).toBe('draft');
    });
  });

  describe('state machine — illegal transitions rejected', () => {
    it('cannot start or complete a draft story', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);
      expect(() => store.startStory(p.id, s.id)).toThrow(SpecTransitionError);
      expect(() => store.completeStory(p.id, s.id, 'x')).toThrow(SpecTransitionError);
    });

    it('done is terminal', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);
      store.approveStory(p.id, s.id, 'r');
      store.startStory(p.id, s.id);
      store.completeStory(p.id, s.id, 'evidence');
      expect(() => store.blockStory(p.id, s.id, 'x')).toThrow(SpecTransitionError);
      expect(() => store.reopenStory(p.id, s.id)).toThrow(SpecTransitionError);
    });

    it('requires reviewer / evidence / reason on the gated transitions', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = newStory(store, p.id);
      expect(() => store.approveStory(p.id, s.id, '  ')).toThrow(/reviewer/i);
      store.approveStory(p.id, s.id, 'r');
      store.startStory(p.id, s.id);
      expect(() => store.completeStory(p.id, s.id, '  ')).toThrow(/evidence/i);
      expect(() => store.blockStory(p.id, s.id, '  ')).toThrow(/reason/i);
    });
  });

  describe('isLegalTransition', () => {
    it('matches the documented transition table', () => {
      expect(isLegalTransition('draft', 'approved')).toBe(true);
      expect(isLegalTransition('approved', 'in_progress')).toBe(true);
      expect(isLegalTransition('in_progress', 'done')).toBe(true);
      expect(isLegalTransition('blocked', 'draft')).toBe(true);
      // illegal
      expect(isLegalTransition('draft', 'done')).toBe(false);
      expect(isLegalTransition('done', 'draft')).toBe(false);
      expect(isLegalTransition('draft', 'in_progress')).toBe(false);
    });

    it('covers every declared status', () => {
      expect(SPEC_STORY_STATUSES).toEqual(['draft', 'approved', 'in_progress', 'done', 'blocked']);
    });
  });

  describe('persistence + derived sprint status', () => {
    it('round-trips stories across store instances and derives sprint status', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const a = newStory(store, p.id, 'one');
      store.approveStory(p.id, a.id, 'r');
      const b = newStory(store, p.id, 'two');
      store.blockStory(p.id, b.id, 'later');

      const reloaded = new SpecStore(tmpDir);
      const status = reloaded.getSprintStatus(p.id);
      expect(status.total).toBe(2);
      expect(status.byStatus.approved).toBe(1);
      expect(status.byStatus.blocked).toBe(1);
      expect(reloaded.getStory(p.id, a.id)?.reviewedBy).toBe('r');
    });
  });

  describe('epics', () => {
    it('adds and lists epics', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const e = store.addEpic(p.id, { title: 'Map layer', summary: 'render + move' });
      expect(e.id).toMatch(/^ep-/);
      expect(store.listEpics(p.id).map((x) => x.title)).toEqual(['Map layer']);
    });
  });

  describe('singleton accessor', () => {
    it('returns the same instance per workDir', () => {
      expect(getSpecStore(tmpDir)).toBe(getSpecStore(tmpDir));
    });
  });

  describe('planning artifacts (prd.md / architecture.md)', () => {
    it('writes and reads back top-level artifacts in the project dir', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p', 'prd');
      expect(store.readArtifact(p.id, 'prd')).toBeNull();

      store.writeArtifact(p.id, 'prd', '# PRD\nhello');
      store.writeArtifact(p.id, 'architecture', '# Arch\nworld');

      expect(fs.existsSync(path.join(tmpDir, '.codebuddy', 'specs', p.id, 'prd.md'))).toBe(true);
      // survives a fresh store instance (read from disk)
      const reloaded = new SpecStore(tmpDir);
      expect(reloaded.readArtifact(p.id, 'prd')).toBe('# PRD\nhello');
      expect(reloaded.readArtifact(p.id, 'architecture')).toBe('# Arch\nworld');
    });
  });

  describe('plan approvals', () => {
    it('records a per-phase reviewer and persists it on the manifest', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p', 'prd');
      store.recordPlanApproval(p.id, 'prd', 'Auteur');
      expect(() => store.recordPlanApproval(p.id, 'architecture', '  ')).toThrow(/reviewer/i);

      const reloaded = new SpecStore(tmpDir);
      expect(reloaded.getProject(p.id)?.planApprovals?.prd?.by).toBe('Auteur');
    });
  });

  describe('story contract fields (Commit 3 readiness)', () => {
    it('round-trips allowedPaths / verification / riskLevel through markdown', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = store.addStory(p.id, {
        title: 'Render radars',
        acceptanceCriteria: ['shows radars'],
        allowedPaths: ['src/radar', 'src/radar', '  '], // de-duped + blanks dropped
        verification: ['npm test'],
        riskLevel: 'medium',
      });
      expect(s.allowedPaths).toEqual(['src/radar']);
      expect(s.verification).toEqual(['npm test']);
      expect(s.riskLevel).toBe('medium');

      const reloaded = new SpecStore(tmpDir).getStory(p.id, s.id);
      expect(reloaded?.allowedPaths).toEqual(['src/radar']);
      expect(reloaded?.riskLevel).toBe('medium');
    });

    it('omits the contract fields entirely when not provided (back-compat)', () => {
      const store = new SpecStore(tmpDir);
      const p = store.createProject('p');
      const s = store.addStory(p.id, { title: 'plain', acceptanceCriteria: [] });
      expect(s.allowedPaths).toBeUndefined();
      expect(s.verification).toBeUndefined();
      expect(s.riskLevel).toBeUndefined();
    });
  });
});
