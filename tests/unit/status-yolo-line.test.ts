import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * `/status` must report YOLO mode the way the agent actually arms it:
 * `AutonomyManager.isYOLOEnabled()` (level `yolo` AND `yolo.enabled` in
 * config). `YOLO_MODE=true` alone is ignored by `CodeBuddyAgent`
 * (`src/agent/codebuddy-agent.ts:218-222`), so the dashboard must not
 * claim "YOLO Mode: ON" from the env var or from the bare level.
 */

const autonomy = vi.hoisted(() => ({
  level: 'confirm',
  isYolo: false,
}));

vi.mock('../../src/memory/persistent-memory.js', () => ({
  getMemoryManager: () => ({
    getStats: () => ({ project: 0, user: 0, total: 0 }),
    getRecentMemories: () => [],
  }),
}));
vi.mock('../../src/agent/operating-modes.js', () => ({
  getOperatingModeManager: () => ({ formatModeStatus: () => 'code' }),
}));
vi.mock('../../src/utils/cost-tracker.js', () => ({
  getCostTracker: () => ({ getReport: () => ({ sessionCost: 0 }) }),
}));
vi.mock('../../src/config/model-tools.js', () => ({
  getModelToolConfig: () => ({ contextWindow: 131072 }),
}));
vi.mock('../../src/personas/persona-manager.js', () => ({
  getPersonaManager: () => ({ getActivePersona: () => null }),
}));
vi.mock('../../src/security/security-modes.js', () => ({
  getSecurityModeManager: () => ({ getMode: () => 'suggest' }),
}));
vi.mock('../../src/utils/autonomy-manager.js', () => ({
  getAutonomyManager: () => ({
    getLevel: () => autonomy.level,
    isYOLOEnabled: () => autonomy.isYolo,
  }),
}));
vi.mock('../../src/themes/theme-manager.js', () => ({
  getThemeManager: () => ({ getCurrentTheme: () => ({ id: 'neon', name: 'Neon' }) }),
}));

import { handleStatus } from '../../src/commands/handlers/missing-handlers.js';

function yoloLine(content: string): string {
  return content.split('\n').find((line) => line.includes('YOLO Mode:')) ?? '';
}

describe('handleStatus — YOLO Mode line', () => {
  let envBackup: NodeJS.ProcessEnv;

  beforeEach(() => {
    envBackup = { ...process.env };
    delete process.env.YOLO_MODE;
    autonomy.level = 'confirm';
    autonomy.isYolo = false;
  });

  afterEach(() => {
    process.env = envBackup;
  });

  it('stays OFF when YOLO_MODE=true but the agent has not armed YOLO', async () => {
    process.env.YOLO_MODE = 'true';

    const c = (await handleStatus('gpt-5.5')).entry?.content as string;

    expect(yoloLine(c)).toContain('OFF');
    expect(yoloLine(c)).not.toContain('ON');
  });

  it('stays OFF when the level is yolo but config yolo.enabled is false', async () => {
    autonomy.level = 'yolo';
    autonomy.isYolo = false;

    const c = (await handleStatus('gpt-5.5')).entry?.content as string;

    expect(yoloLine(c)).toContain('OFF');
  });

  it('reports ON only when isYOLOEnabled() is true', async () => {
    autonomy.level = 'yolo';
    autonomy.isYolo = true;

    const c = (await handleStatus('gpt-5.5')).entry?.content as string;

    expect(yoloLine(c)).toContain('ON');
  });
});
