/**
 * Tests for Enterprise-grade CLI Commands
 *
 * Tests covering all 5 command groups:
 * - registerHeartbeatCommands (start, stop, status, tick)
 * - registerHubCommands (search, install, uninstall, update, list, info, publish, sync)
 * - registerIdentityCommands (show, get, set, prompt)
 * - registerGroupCommands (status, list, block, unblock)
 * - registerAuthProfileCommands (list, add, remove, reset)
 */

import { Command } from 'commander';
import {
  registerHeartbeatCommands,
  registerHubCommands,
  registerIdentityCommands,
  registerCompanionCommands,
  registerGroupCommands,
  registerAuthProfileCommands,
  registerGatewayPairingCommands,
  registerFleetAutonomyCommands,
} from '../../src/commands/cli/native-engine-commands';

// ============================================================================
// Mocks for dynamic imports
// ============================================================================

const mockEngine = {
  start: jest.fn(),
  stop: jest.fn(),
  getStatus: jest.fn(),
  getConfig: jest.fn(),
  tick: jest.fn(),
};

jest.mock('../../src/daemon/heartbeat.js', () => ({
  getHeartbeatEngine: jest.fn((_opts?: unknown) => mockEngine),
}));

const mockHeartbeatRequest = jest.fn();
const mockHeartbeatControl = jest.fn();
jest.mock('../../src/daemon/heartbeat-control.js', () => ({
  requestHeartbeat: mockHeartbeatRequest,
  startHeartbeatControl: mockHeartbeatControl,
  validHeartbeatInterval: (interval: number) => interval > 0 && interval <= 2_147_483_647,
}));

const mockSkillsHub = {
  search: jest.fn(),
  install: jest.fn(),
  uninstall: jest.fn(),
  update: jest.fn(),
  list: jest.fn(),
  usageSummary: jest.fn(),
  info: jest.fn(),
  publish: jest.fn(),
  sync: jest.fn(),
  listTaps: jest.fn(),
  getConfig: jest.fn(),
  addTap: jest.fn(),
  removeTap: jest.fn(),
  refreshTapIndex: jest.fn(),
  discoverWellKnownSkills: jest.fn(),
  verifySkillContentSignature: jest.fn(),
  listTrustedKeys: jest.fn(),
  getTrustedKey: jest.fn(),
  addTrustedKey: jest.fn(),
  removeTrustedKey: jest.fn(),
  setKeyTrust: jest.fn(),
  generateSigningKeyPair: jest.fn(),
};

jest.mock('../../src/skills/hub.js', () => ({
  getSkillsHub: jest.fn(function() { return mockSkillsHub; }),
}));

const mockPairingStore = {
  listPending: jest.fn(),
  listPaired: jest.fn(),
  approve: jest.fn(),
  reject: jest.fn(),
  revoke: jest.fn(),
  getDir: jest.fn(() => '/tmp/devices'),
};

jest.mock('../../src/gateway/device-pairing.js', () => ({
  getGatewayPairingStore: jest.fn(function() { return mockPairingStore; }),
  isDeviceRole: jest.fn((v: string) => ['operator', 'node', 'control', 'webchat'].includes(v)),
}));

const mockColabStore = {
  addTask: jest.fn(() => ({ id: 'task-1', priority: 'medium', dependsOn: undefined })),
  link: jest.fn(() => ({ dependsOn: ['p'] })),
  unlink: jest.fn(() => true),
};

jest.mock('../../src/fleet/colab-store.js', () => ({
  FleetColabStore: jest.fn(function() { return mockColabStore; }),
}));

const mockCreateSwarm = jest.fn(() => ({ goal: 'g', workerIds: ['w-1', 'w-2'], verifierId: 'v-1', synthesizerId: 's-1' }));
jest.mock('../../src/fleet/colab-swarm.js', () => ({
  createSwarm: jest.fn((...args: unknown[]) => mockCreateSwarm(...args)),
}));

let capturedServiceConfig: Record<string, unknown> | undefined;
const mockServiceInstall = jest.fn(async () => ({ success: true, servicePath: '/x.service', platform: 'linux' }));
const mockServiceUninstall = jest.fn(async () => ({ success: true, servicePath: '/x.service', platform: 'linux' }));
const mockServiceControl = jest.fn(async () => ({ success: true, platform: 'linux' }));
const mockServiceStatus = jest.fn(async () => ({ installed: true, running: true, platform: 'linux' }));
jest.mock('../../src/daemon/service-installer.js', () => ({
  ServiceInstaller: jest.fn(function(config: Record<string, unknown>) {
    capturedServiceConfig = config;
    return {
      install: mockServiceInstall,
      uninstall: mockServiceUninstall,
      control: mockServiceControl,
      status: mockServiceStatus,
    };
  }),
}));

const mockIdentityManager = {
  load: jest.fn(),
  getAll: jest.fn(),
  get: jest.fn(),
  set: jest.fn(),
  getPromptInjection: jest.fn(),
};

jest.mock('../../src/identity/identity-manager.js', () => ({
  getIdentityManager: jest.fn(function() { return mockIdentityManager; }),
}));

const mockSetupCompanionMode = jest.fn();
const mockGetCompanionStatus = jest.fn();
const mockFormatCompanionStatus = jest.fn((status: unknown) => `formatted:${JSON.stringify(status)}`);
const mockBuildCompanionLiveBrief = jest.fn();
const mockFormatCompanionLiveBrief = jest.fn((brief: unknown) => `live:${JSON.stringify(brief)}`);
const mockBuildCompanionListenCheck = jest.fn();
const mockFormatCompanionListenCheck = jest.fn((check: unknown) => `listen:${JSON.stringify(check)}`);
const mockRecordCompanionSelfState = jest.fn();
const mockCheckCameraAvailability = jest.fn();
const mockFormatCameraStatus = jest.fn((status: unknown) => `camera:${JSON.stringify(status)}`);
const mockCaptureCameraSnapshot = jest.fn();
const mockReadRecentCompanionPercepts = jest.fn();
const mockFormatCompanionPercepts = jest.fn((percepts: unknown) => `percepts:${JSON.stringify(percepts)}`);
const mockGetCompanionPerceptStats = jest.fn();
const mockFormatCompanionPerceptStats = jest.fn((stats: unknown) => `percept-stats:${JSON.stringify(stats)}`);
const mockEvaluateCompanionSelf = jest.fn();
const mockFormatCompanionSelfEvaluation = jest.fn((evaluation: unknown) => `evaluation:${JSON.stringify(evaluation)}`);
const mockBuildCompanionCompetitiveRadar = jest.fn();
const mockFormatCompanionCompetitiveRadar = jest.fn((radar: unknown) => `radar:${JSON.stringify(radar)}`);
const mockBuildCompanionImpulseBrief = jest.fn();
const mockFormatCompanionImpulseBrief = jest.fn((brief: unknown) => `impulses:${JSON.stringify(brief)}`);
const mockSyncCompanionMissionBoard = jest.fn();
const mockReadCompanionMissionBoard = jest.fn();
const mockUpdateCompanionMissionStatus = jest.fn();
const mockFormatCompanionMissionBoard = jest.fn((board: unknown) => `missions:${JSON.stringify(board)}`);
const mockRunNextCompanionMission = jest.fn();
const mockFormatCompanionMissionRun = jest.fn((result: unknown) => `mission-run:${JSON.stringify(result)}`);
const mockReadRecentCompanionSafetyEvents = jest.fn();
const mockFormatCompanionSafetyEvents = jest.fn((events: unknown) => `safety:${JSON.stringify(events)}`);
const mockGetCompanionSafetyLedgerStats = jest.fn();
const mockFormatCompanionSafetyLedgerStats = jest.fn((stats: unknown) => `safety-stats:${JSON.stringify(stats)}`);

jest.mock('../../src/companion/companion-mode.js', () => ({
  setupCompanionMode: mockSetupCompanionMode,
  getCompanionStatus: mockGetCompanionStatus,
  formatCompanionStatus: mockFormatCompanionStatus,
  buildCompanionLiveBrief: mockBuildCompanionLiveBrief,
  formatCompanionLiveBrief: mockFormatCompanionLiveBrief,
  buildCompanionListenCheck: mockBuildCompanionListenCheck,
  formatCompanionListenCheck: mockFormatCompanionListenCheck,
  recordCompanionSelfState: mockRecordCompanionSelfState,
}));

jest.mock('../../src/companion/camera.js', () => ({
  checkCameraAvailability: mockCheckCameraAvailability,
  formatCameraStatus: mockFormatCameraStatus,
  captureCameraSnapshot: mockCaptureCameraSnapshot,
}));

jest.mock('../../src/companion/percepts.js', () => ({
  readRecentCompanionPercepts: mockReadRecentCompanionPercepts,
  formatCompanionPercepts: mockFormatCompanionPercepts,
  getCompanionPerceptStats: mockGetCompanionPerceptStats,
  formatCompanionPerceptStats: mockFormatCompanionPerceptStats,
}));

jest.mock('../../src/companion/self-evaluation.js', () => ({
  evaluateCompanionSelf: mockEvaluateCompanionSelf,
  formatCompanionSelfEvaluation: mockFormatCompanionSelfEvaluation,
}));

jest.mock('../../src/companion/competitive-radar.js', () => ({
  buildCompanionCompetitiveRadar: mockBuildCompanionCompetitiveRadar,
  formatCompanionCompetitiveRadar: mockFormatCompanionCompetitiveRadar,
}));

jest.mock('../../src/companion/impulses.js', () => ({
  buildCompanionImpulseBrief: mockBuildCompanionImpulseBrief,
  formatCompanionImpulseBrief: mockFormatCompanionImpulseBrief,
}));

jest.mock('../../src/companion/mission-board.js', () => ({
  syncCompanionMissionBoard: mockSyncCompanionMissionBoard,
  readCompanionMissionBoard: mockReadCompanionMissionBoard,
  updateCompanionMissionStatus: mockUpdateCompanionMissionStatus,
  formatCompanionMissionBoard: mockFormatCompanionMissionBoard,
}));

jest.mock('../../src/companion/mission-runner.js', () => ({
  runNextCompanionMission: mockRunNextCompanionMission,
  formatCompanionMissionRun: mockFormatCompanionMissionRun,
}));

jest.mock('../../src/companion/safety-ledger.js', () => ({
  readRecentCompanionSafetyEvents: mockReadRecentCompanionSafetyEvents,
  formatCompanionSafetyEvents: mockFormatCompanionSafetyEvents,
  getCompanionSafetyLedgerStats: mockGetCompanionSafetyLedgerStats,
  formatCompanionSafetyLedgerStats: mockFormatCompanionSafetyLedgerStats,
}));

const mockGroupSecurity = {
  getStats: jest.fn(),
  listGroups: jest.fn(),
  addToBlocklist: jest.fn(),
  removeFromBlocklist: jest.fn(),
};

jest.mock('../../src/channels/group-security.js', () => ({
  getGroupSecurity: jest.fn(function() { return mockGroupSecurity; }),
}));

const mockAuthProfileManager = {
  getStatus: jest.fn(),
  addProfile: jest.fn(),
  removeProfile: jest.fn(),
  clearCooldowns: jest.fn(),
};

jest.mock('../../src/auth/profile-manager.js', () => ({
  getAuthProfileManager: jest.fn(function() { return mockAuthProfileManager; }),
}));


// ============================================================================
// Test helpers
// ============================================================================

let consoleLogSpy: jest.SpyInstance;
let consoleErrorSpy: jest.SpyInstance;
let processExitSpy: jest.SpyInstance;

function createProgram(): Command {
  const program = new Command();
  program.exitOverride(); // Prevent Commander from calling process.exit
  program.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  return program;
}

function getLogOutput(): string {
  return consoleLogSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
}

function getErrorOutput(): string {
  return consoleErrorSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
}

// ============================================================================
// Tests
// ============================================================================

describe('Native Engine CLI Commands', () => {
  let previousExitCode: typeof process.exitCode;
  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    jest.clearAllMocks();
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(function() {});
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(function() {});
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      // Do not actually exit
    }) as unknown as (code?: string | number | null | undefined) => never);
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  // ==========================================================================
  // Heartbeat Commands
  // ==========================================================================

  describe('registerHeartbeatCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerHeartbeatCommands(program);
      mockHeartbeatRequest.mockResolvedValue(null);
      mockHeartbeatControl.mockImplementation(async (_role: string, interval = 1800000) => ({
        close: async () => {},
        report: { config: { intervalMs: interval } },
      }));
      mockEngine.getConfig.mockReturnValue({ intervalMs: 1800000 });
    });

    describe('heartbeat start', () => {
      it('should start engine with default interval', async () => {
        await program.parseAsync(['node', 'test', 'heartbeat', 'start']);

        expect(mockHeartbeatRequest).toHaveBeenCalledWith('start', undefined);
        expect(mockHeartbeatControl).toHaveBeenCalledWith('standalone', undefined);
        expect(getLogOutput()).toContain('interval: 1800s');
      });

      it('should start engine with custom interval', async () => {
        await program.parseAsync(['node', 'test', 'heartbeat', 'start', '--interval', '60000']);

        expect(mockHeartbeatControl).toHaveBeenCalledWith('standalone', 60000);
        expect(getLogOutput()).toContain('interval: 60s');
      });

      it('uses the existing daemon without opening another controller', async () => {
        mockHeartbeatRequest.mockResolvedValue({ daemon: { pid: 4321 }, report: { config: { intervalMs: 2000 } } });

        await program.parseAsync(['node', 'test', 'heartbeat', 'start', '--interval', '2000']);

        expect(mockHeartbeatRequest).toHaveBeenCalledWith('start', 2000);
        expect(mockHeartbeatControl).not.toHaveBeenCalled();
        expect(getLogOutput()).toContain('PID: 4321, interval: 2s');
      });
    });

    describe('heartbeat stop', () => {
      it('should stop the engine', async () => {
        mockHeartbeatRequest.mockResolvedValue({ daemon: { pid: 4321 } });
        await program.parseAsync(['node', 'test', 'heartbeat', 'stop']);

        expect(mockHeartbeatRequest).toHaveBeenCalledWith('stop');
        expect(mockEngine.stop).not.toHaveBeenCalled();
        expect(getLogOutput()).toContain('Heartbeat stopped');
      });
    });

    describe('heartbeat status', () => {
      it('should display full status with all fields', async () => {
        const lastRun = new Date('2025-01-15T10:00:00Z');
        const nextRun = new Date('2025-01-15T10:30:00Z');
        mockEngine.getStatus.mockReturnValue({
          running: true,
          enabled: true,
          totalTicks: 42,
          totalSuppressions: 3,
          consecutiveSuppressions: 1,
          lastRunTime: lastRun,
          nextRunTime: nextRun,
          lastResult: 'All tasks completed successfully',
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'status']);

        const output = getLogOutput();
        expect(output).toContain('Heartbeat Engine');
        expect(output).toContain('Running: YES');
        expect(output).toContain('Enabled: YES');
        expect(output).toContain('Total ticks: 42');
        expect(output).toContain('Suppressions: 3 (consecutive: 1)');
        expect(output).toContain('Last run: 2025-01-15T10:00:00.000Z');
        expect(output).toContain('Next run: 2025-01-15T10:30:00.000Z');
        expect(output).toContain('Last result: All tasks completed successfully');
      });

      it('should display minimal status when not running', async () => {
        mockEngine.getStatus.mockReturnValue({
          running: false,
          enabled: false,
          totalTicks: 0,
          totalSuppressions: 0,
          consecutiveSuppressions: 0,
          lastRunTime: null,
          nextRunTime: null,
          lastResult: null,
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'status']);

        const output = getLogOutput();
        expect(output).toContain('Running: NO');
        expect(output).toContain('Enabled: NO');
        expect(output).toContain('Total ticks: 0');
        expect(output).not.toContain('Last run:');
        expect(output).not.toContain('Next run:');
        expect(output).not.toContain('Last result:');
      });

      it('should truncate lastResult to 200 chars', async () => {
        const longResult = 'A'.repeat(300);
        mockEngine.getStatus.mockReturnValue({
          running: true,
          enabled: true,
          totalTicks: 1,
          totalSuppressions: 0,
          consecutiveSuppressions: 0,
          lastRunTime: null,
          nextRunTime: null,
          lastResult: longResult,
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'status']);

        const output = getLogOutput();
        // The code does status.lastResult.slice(0, 200)
        expect(output).toContain('Last result: ' + 'A'.repeat(200));
        expect(output).not.toContain('A'.repeat(201));
      });

      it('should emit machine-readable JSON status', async () => {
        const lastRun = new Date('2025-01-15T10:00:00Z');
        const nextRun = new Date('2025-01-15T10:30:00Z');
        mockEngine.getStatus.mockReturnValue({
          running: true,
          enabled: true,
          totalTicks: 42,
          totalSuppressions: 3,
          consecutiveSuppressions: 4,
          lastRunTime: lastRun,
          nextRunTime: nextRun,
          lastResult: 'A'.repeat(250),
        });
        mockEngine.getConfig.mockReturnValue({
          intervalMs: 1800000,
          activeHoursStart: 8,
          activeHoursEnd: 22,
          timezone: 'Europe/Paris',
          heartbeatFilePath: '.codebuddy/HEARTBEAT.md',
          suppressionKeyword: 'HEARTBEAT_OK',
          maxConsecutiveSuppressions: 5,
          enabled: true,
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'status', '--json']);

        const output = JSON.parse(getLogOutput()) as {
          kind: string;
          schemaVersion: number;
          status: {
            running: boolean;
            lastRunTime: string;
            nextRunTime: string;
            lastResultPreview: string;
            lastResultBytes: number;
          };
          config: {
            intervalMs: number;
            timezone: string;
            heartbeatFilePath: string;
          };
          recommendations: string[];
        };
        expect(output.kind).toBe('codebuddy_heartbeat_status');
        expect(output.schemaVersion).toBe(1);
        expect(output.status.running).toBe(true);
        expect(output.status.lastRunTime).toBe('2025-01-15T10:00:00.000Z');
        expect(output.status.nextRunTime).toBe('2025-01-15T10:30:00.000Z');
        expect(output.status.lastResultPreview).toHaveLength(200);
        expect(output.status.lastResultBytes).toBe(250);
        expect(output.config.intervalMs).toBe(1800000);
        expect(output.config.timezone).toBe('Europe/Paris');
        expect(output.config.heartbeatFilePath).toBe('.codebuddy/HEARTBEAT.md');
        expect(output.recommendations).toContain('Consecutive suppressions are near the configured limit.');
      });
    });

    describe('heartbeat tick', () => {
      it('should display result when tick completes normally', async () => {
        mockEngine.tick.mockResolvedValue({
          skipped: false,
          suppressed: false,
          agentResponse: 'Processed 5 pending items',
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'tick']);

        const output = getLogOutput();
        expect(output).toContain('Running heartbeat tick...');
        expect(output).toContain('Result:\nProcessed 5 pending items');
      });

      it('should display skip reason when tick is skipped', async () => {
        mockEngine.tick.mockResolvedValue({
          skipped: true,
          skipReason: 'Agent is busy',
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'tick']);

        const output = getLogOutput();
        expect(output).toContain('Running heartbeat tick...');
        expect(output).toContain('Skipped: Agent is busy');
      });

      it('should display suppression message when suppressed', async () => {
        mockEngine.tick.mockResolvedValue({
          skipped: false,
          suppressed: true,
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'tick']);

        const output = getLogOutput();
        expect(output).toContain('Running heartbeat tick...');
        expect(output).toContain('Suppressed (HEARTBEAT_OK)');
      });

      it('should display "No response" when agentResponse is null', async () => {
        mockEngine.tick.mockResolvedValue({
          skipped: false,
          suppressed: false,
          agentResponse: null,
        });

        await program.parseAsync(['node', 'test', 'heartbeat', 'tick']);

        const output = getLogOutput();
        expect(output).toContain('Result:\nNo response');
      });

      it('reports a failed tick as a command failure', async () => {
        mockEngine.tick.mockResolvedValue({ skipped: false, suppressed: false, error: 'Fixture transport failed' });

        await program.parseAsync(['node', 'test', 'heartbeat', 'tick']);

        expect(process.exitCode).toBe(1);
        expect(getErrorOutput()).toContain('Heartbeat tick failed: Fixture transport failed');
      });
    });
  });

  // ==========================================================================
  // Hub Commands
  // ==========================================================================

  describe('registerHubCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerHubCommands(program);
    });

    describe('hub search', () => {
      it('should search with query and display results', async () => {
        mockSkillsHub.search.mockResolvedValue({
          total: 2,
          skills: [
            { name: 'git-helper', version: '1.0.0', description: 'Git automation', tags: ['git', 'devops'] },
            { name: 'docker-deploy', version: '2.1.0', description: 'Docker deployment', tags: [] },
          ],
        });

        await program.parseAsync(['node', 'test', 'hub', 'search', 'git']);

        expect(mockSkillsHub.search).toHaveBeenCalledWith('git', {
          tags: undefined,
          limit: 20,
        });
        const output = getLogOutput();
        expect(output).toContain('Found 2 skill(s):');
        expect(output).toContain('git-helper v1.0.0');
        expect(output).toContain('Git automation');
        expect(output).toContain('Tags: git, devops');
        expect(output).toContain('docker-deploy v2.1.0');
        expect(output).toContain('Docker deployment');
      });

      it('should search with tags and limit options', async () => {
        mockSkillsHub.search.mockResolvedValue({
          total: 1,
          skills: [
            { name: 'k8s-tool', version: '0.5.0', description: 'K8s management', tags: ['k8s'] },
          ],
        });

        await program.parseAsync(['node', 'test', 'hub', 'search', 'kubernetes', '-t', 'devops,k8s', '-l', '5']);

        expect(mockSkillsHub.search).toHaveBeenCalledWith('kubernetes', {
          tags: ['devops', 'k8s'],
          limit: 5,
        });
      });

      it('should display message when no skills found', async () => {
        mockSkillsHub.search.mockResolvedValue({ total: 0, skills: [] });

        await program.parseAsync(['node', 'test', 'hub', 'search', 'nonexistent']);

        expect(getLogOutput()).toContain('No skills found.');
      });

      it('should output hub search JSON for machine-readable marketplace use', async () => {
        mockSkillsHub.search.mockResolvedValue({
          total: 1,
          page: 1,
          pageSize: 20,
          skills: [
            { name: 'docs-helper', version: '1.0.0', description: 'Docs', tags: ['docs'] },
          ],
        });

        await program.parseAsync(['node', 'test', 'hub', 'search', 'docs', '--json']);

        const output = JSON.parse(getLogOutput()) as { total: number; skills: Array<{ name: string }> };
        expect(output.total).toBe(1);
        expect(output.skills[0]?.name).toBe('docs-helper');
      });
    });

    describe('hub install', () => {
      it('should install a skill by name', async () => {
        mockSkillsHub.install.mockResolvedValue({ name: 'my-skill', version: '1.2.0' });

        await program.parseAsync(['node', 'test', 'hub', 'install', 'my-skill']);

        expect(mockSkillsHub.install).toHaveBeenCalledWith('my-skill', undefined);
        expect(getLogOutput()).toContain('Installed my-skill v1.2.0');
      });

      it('should install a skill with specific version', async () => {
        mockSkillsHub.install.mockResolvedValue({ name: 'my-skill', version: '0.9.0' });

        await program.parseAsync(['node', 'test', 'hub', 'install', 'my-skill', '-v', '0.9.0']);

        expect(mockSkillsHub.install).toHaveBeenCalledWith('my-skill', '0.9.0');
        expect(getLogOutput()).toContain('Installed my-skill v0.9.0');
      });

      it('should handle install failure', async () => {
        mockSkillsHub.install.mockRejectedValue(new Error('Network timeout'));

        await program.parseAsync(['node', 'test', 'hub', 'install', 'bad-skill']);

        expect(getErrorOutput()).toContain('Failed to install: Network timeout');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });

      it('should handle non-Error install failure', async () => {
        mockSkillsHub.install.mockRejectedValue('string error');

        await program.parseAsync(['node', 'test', 'hub', 'install', 'bad-skill']);

        expect(getErrorOutput()).toContain('Failed to install: string error');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });
    });

    describe('hub uninstall', () => {
      it('should uninstall an existing skill', async () => {
        mockSkillsHub.uninstall.mockResolvedValue(true);

        await program.parseAsync(['node', 'test', 'hub', 'uninstall', 'old-skill']);

        expect(mockSkillsHub.uninstall).toHaveBeenCalledWith('old-skill');
        expect(getLogOutput()).toContain('Uninstalled old-skill');
      });

      it('should handle uninstalling a non-existent skill', async () => {
        mockSkillsHub.uninstall.mockResolvedValue(false);

        await program.parseAsync(['node', 'test', 'hub', 'uninstall', 'missing-skill']);

        expect(getLogOutput()).toContain('Skill not found: missing-skill');
      });
    });

    describe('hub update', () => {
      it('should update all skills', async () => {
        mockSkillsHub.update.mockResolvedValue([
          { name: 'skill-a', version: '2.0.0' },
          { name: 'skill-b', version: '1.1.0' },
        ]);

        await program.parseAsync(['node', 'test', 'hub', 'update']);

        expect(mockSkillsHub.update).toHaveBeenCalledWith(undefined);
        const output = getLogOutput();
        expect(output).toContain('Updated 2 skill(s):');
        expect(output).toContain('skill-a -> v2.0.0');
        expect(output).toContain('skill-b -> v1.1.0');
      });

      it('should update a specific skill by name', async () => {
        mockSkillsHub.update.mockResolvedValue([
          { name: 'target-skill', version: '3.0.0' },
        ]);

        await program.parseAsync(['node', 'test', 'hub', 'update', 'target-skill']);

        expect(mockSkillsHub.update).toHaveBeenCalledWith('target-skill');
        expect(getLogOutput()).toContain('Updated 1 skill(s):');
      });

      it('should report when all skills are up to date', async () => {
        mockSkillsHub.update.mockResolvedValue([]);

        await program.parseAsync(['node', 'test', 'hub', 'update']);

        expect(getLogOutput()).toContain('All skills are up to date.');
      });
    });

    describe('hub list', () => {
      it('should list installed skills', async () => {
        mockSkillsHub.list.mockReturnValue([
          { name: 'skill-x', version: '1.0.0', installedAt: '2025-03-15T12:00:00Z' },
          { name: 'skill-y', version: '2.5.0', installedAt: '2025-04-01T08:30:00Z' },
        ]);

        await program.parseAsync(['node', 'test', 'hub', 'list']);

        const output = getLogOutput();
        expect(output).toContain('Installed skills (2):');
        expect(output).toContain('skill-x v1.0.0');
        expect(output).toContain('skill-y v2.5.0');
      });

      it('should display message when no skills installed', async () => {
        mockSkillsHub.list.mockReturnValue([]);

        await program.parseAsync(['node', 'test', 'hub', 'list']);

        const output = getLogOutput();
        expect(output).toMatch(/No hub-installed skills|No skills installed from the hub/);
      });

      it('should output installed skills JSON', async () => {
        mockSkillsHub.list.mockReturnValue([
          { name: 'skill-x', version: '1.0.0', installedAt: Date.parse('2026-06-07T00:00:00Z') },
        ]);

        await program.parseAsync(['node', 'test', 'hub', 'list', '--json']);

        const output = JSON.parse(getLogOutput()) as { count: number; skills: Array<{ name: string }> };
        expect(output.count).toBe(1);
        expect(output.skills[0]?.name).toBe('skill-x');
      });
    });

    describe('hub tap and well-known discovery', () => {
      it('should add repository-backed taps through the primary hub command', async () => {
        mockSkillsHub.addTap.mockReturnValue({
          repo: 'my-org/platform-skills',
          path: 'internal/skills/',
          trust: 'trusted',
          addedAt: 1,
          updatedAt: 1,
          addedBy: 'Patrice',
        });

        await program.parseAsync([
          'node',
          'test',
          'hub',
          'tap',
          'add',
          'my-org/platform-skills',
          '--path',
          'internal/skills',
          '--trust',
          'trusted',
          '--approved-by',
          'Patrice',
          '--json',
        ]);

        expect(mockSkillsHub.addTap).toHaveBeenCalledWith('my-org/platform-skills', {
          actor: 'Patrice',
          path: 'internal/skills',
          trust: 'trusted',
        });
        const output = JSON.parse(getLogOutput()) as { tap: { repo: string; trust: string } };
        expect(output.tap.repo).toBe('my-org/platform-skills');
        expect(output.tap.trust).toBe('trusted');
      });

      it('should refresh tap discovery through the primary hub command', async () => {
        mockSkillsHub.refreshTapIndex.mockResolvedValue({
          errors: [],
          refreshedAt: '2026-06-07T00:00:00.000Z',
          skillCount: 1,
          skills: [{ identifier: 'my-org/platform-skills/deploy-runbook', name: 'deploy-runbook' }],
          taps: [{ repo: 'my-org/platform-skills', path: 'skills/', trust: 'community' }],
        });

        await program.parseAsync([
          'node',
          'test',
          'hub',
          'tap',
          'refresh',
          'my-org/platform-skills',
          '--json',
        ]);

        expect(mockSkillsHub.refreshTapIndex).toHaveBeenCalledWith('my-org/platform-skills');
        const output = JSON.parse(getLogOutput()) as { skillCount: number; skills: Array<{ name: string }> };
        expect(output.skillCount).toBe(1);
        expect(output.skills[0]?.name).toBe('deploy-runbook');
      });

      it('should discover well-known skills through the primary hub command', async () => {
        mockSkillsHub.discoverWellKnownSkills.mockResolvedValue({
          errors: [],
          indexUrl: 'https://example.com/.well-known/skills/index.json',
          refreshedAt: '2026-06-07T00:00:00.000Z',
          skillCount: 1,
          skills: [{ identifier: 'well-known:https://example.com/skills/docs-helper', name: 'docs-helper' }],
        });

        await program.parseAsync([
          'node',
          'test',
          'hub',
          'well-known',
          'https://example.com',
          '--json',
        ]);

        expect(mockSkillsHub.discoverWellKnownSkills).toHaveBeenCalledWith('https://example.com');
        const output = JSON.parse(getLogOutput()) as { skillCount: number; indexUrl: string };
        expect(output.skillCount).toBe(1);
        expect(output.indexUrl).toBe('https://example.com/.well-known/skills/index.json');
      });
    });

    describe('hub usage', () => {
      it('should display skill usage telemetry', async () => {
        mockSkillsHub.usageSummary.mockReturnValue([
          {
            name: 'review-skill',
            version: '1.0.0',
            usage: {
              invocationCount: 3,
              successCount: 2,
              failureCount: 1,
              lastUsedAt: Date.parse('2026-05-16T10:00:00Z'),
              averageDurationMs: 123.4,
              lastError: 'missing tool',
            },
          },
        ]);

        await program.parseAsync(['node', 'test', 'hub', 'usage']);

        const output = getLogOutput();
        expect(output).toContain('Skill usage (1):');
        expect(output).toContain('review-skill v1.0.0');
        expect(output).toContain('3 run(s), 2 ok, 1 failed');
        expect(output).toContain('Last used: 2026-05-16T10:00:00.000Z');
        expect(output).toContain('Avg duration: 123ms');
        expect(output).toContain('Last error: missing tool');
      });

      it('should display message when no usage exists', async () => {
        mockSkillsHub.usageSummary.mockReturnValue([]);

        await program.parseAsync(['node', 'test', 'hub', 'usage']);

        expect(getLogOutput()).toContain('No skill usage recorded yet.');
      });
    });

    describe('hub info', () => {
      it('should display skill info when found', async () => {
        const installedAt = '2025-06-01T09:00:00Z';
        mockSkillsHub.info.mockReturnValue({
          installed: {
            name: 'cool-skill',
            version: '3.2.1',
            installedAt,
            path: '/home/user/.codebuddy/skills/cool-skill',
          },
          integrityOk: true,
        });

        await program.parseAsync(['node', 'test', 'hub', 'info', 'cool-skill']);

        expect(mockSkillsHub.info).toHaveBeenCalledWith('cool-skill');
        const output = getLogOutput();
        expect(output).toContain('cool-skill v3.2.1');
        expect(output).toContain('Integrity: OK');
        expect(output).toContain('Installed: 2025-06-01T09:00:00.000Z');
        expect(output).toContain('Path: /home/user/.codebuddy/skills/cool-skill');
      });

      it('should display integrity mismatch', async () => {
        mockSkillsHub.info.mockReturnValue({
          installed: {
            name: 'tampered-skill',
            version: '1.0.0',
            installedAt: '2025-01-01T00:00:00Z',
            path: '/path/to/skill',
          },
          integrityOk: false,
        });

        await program.parseAsync(['node', 'test', 'hub', 'info', 'tampered-skill']);

        expect(getLogOutput()).toContain('Integrity: MISMATCH');
      });

      it('should display not found message for unknown skill', async () => {
        mockSkillsHub.info.mockReturnValue(null);

        await program.parseAsync(['node', 'test', 'hub', 'info', 'unknown-skill']);

        expect(getLogOutput()).toContain('Skill not found: unknown-skill');
      });
    });

    describe('hub publish', () => {
      it('should publish a skill from a path', async () => {
        mockSkillsHub.publish.mockResolvedValue({ name: 'new-skill', version: '1.0.0' });

        await program.parseAsync(['node', 'test', 'hub', 'publish', './skills/new-skill']);

        expect(mockSkillsHub.publish).toHaveBeenCalledWith('./skills/new-skill', {});
        expect(getLogOutput()).toContain('Prepared new-skill v1.0.0');
        expect(getLogOutput()).toContain('nothing was uploaded');
        expect(getLogOutput()).not.toContain('Published');
      });

      it('should pass the key id through when signing inline', async () => {
        mockSkillsHub.publish.mockResolvedValue({
          name: 'signed-skill',
          version: '2.0.0',
          signature: { keyId: 'acme', algorithm: 'ed25519' },
        });

        await program.parseAsync([
          'node', 'test', 'hub', 'publish', './skills/signed-skill',
          '--sign', 'BASE64PRIVATEKEY', '--key-id', 'acme',
        ]);

        expect(mockSkillsHub.publish).toHaveBeenCalledWith('./skills/signed-skill', {
          signingKey: 'BASE64PRIVATEKEY',
          keyId: 'acme',
        });
        expect(getLogOutput()).toContain('Signed by key acme');
      });

      it('should handle publish failure', async () => {
        mockSkillsHub.publish.mockRejectedValue(new Error('Authentication required'));

        await program.parseAsync(['node', 'test', 'hub', 'publish', './skills/bad-skill']);

        expect(getErrorOutput()).toContain('Failed to publish: Authentication required');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });

      it('should handle non-Error publish failure', async () => {
        mockSkillsHub.publish.mockRejectedValue(42);

        await program.parseAsync(['node', 'test', 'hub', 'publish', './skills/x']);

        expect(getErrorOutput()).toContain('Failed to publish: 42');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });
    });

    describe('hub sync', () => {
      it('should display sync results with changes', async () => {
        mockSkillsHub.sync.mockResolvedValue({
          removed: ['old-skill'],
          mismatched: ['broken-skill'],
          updated: ['stale-skill'],
        });

        await program.parseAsync(['node', 'test', 'hub', 'sync']);

        const output = getLogOutput();
        expect(output).toContain('Sync complete:');
        expect(output).toContain('Removed: old-skill');
        expect(output).toContain('Mismatched: broken-skill');
        expect(output).toContain('Updated: stale-skill');
      });

      it('should display "everything in sync" when no changes', async () => {
        mockSkillsHub.sync.mockResolvedValue({
          removed: [],
          mismatched: [],
          updated: [],
        });

        await program.parseAsync(['node', 'test', 'hub', 'sync']);

        const output = getLogOutput();
        expect(output).toContain('Sync complete:');
        expect(output).toContain('Everything in sync.');
      });

      it('should display partial sync results', async () => {
        mockSkillsHub.sync.mockResolvedValue({
          removed: [],
          mismatched: ['skill-a', 'skill-b'],
          updated: [],
        });

        await program.parseAsync(['node', 'test', 'hub', 'sync']);

        const output = getLogOutput();
        expect(output).toContain('Mismatched: skill-a, skill-b');
        expect(output).not.toContain('Removed:');
        expect(output).not.toContain('Updated:');
        expect(output).not.toContain('Everything in sync.');
      });
    });

    describe('hub verify', () => {
      it('reports a verified signature', async () => {
        mockSkillsHub.info.mockReturnValue({
          installed: { name: 'signed-skill', version: '1.0.0', signature: { keyId: 'acme' } },
          content: 'CONTENT',
          integrityOk: true,
        });
        mockSkillsHub.verifySkillContentSignature.mockReturnValue({ status: 'verified', keyId: 'acme', trust: 'official' });

        await program.parseAsync(['node', 'test', 'hub', 'verify', 'signed-skill']);

        expect(mockSkillsHub.verifySkillContentSignature).toHaveBeenCalledWith('CONTENT', { keyId: 'acme' });
        expect(getLogOutput()).toContain('signature verified');
        expect(processExitSpy).not.toHaveBeenCalledWith(1);
      });

      it('exits non-zero for an untrusted signature', async () => {
        mockSkillsHub.info.mockReturnValue({
          installed: { name: 's', version: '1.0.0', signature: { keyId: 'rogue' } },
          content: 'CONTENT',
          integrityOk: true,
        });
        mockSkillsHub.verifySkillContentSignature.mockReturnValue({ status: 'untrusted', keyId: 'rogue' });

        await program.parseAsync(['node', 'test', 'hub', 'verify', 's']);

        expect(getLogOutput()).toContain('signature untrusted');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });

      it('exits non-zero for an invalid signature reported as JSON', async () => {
        mockSkillsHub.info.mockReturnValue({
          installed: { name: 's', version: '1.0.0', signature: { keyId: 'rogue' } },
          content: 'CONTENT',
          integrityOk: false,
        });
        mockSkillsHub.verifySkillContentSignature.mockReturnValue({ status: 'invalid', keyId: 'rogue' });

        await program.parseAsync(['node', 'test', 'hub', 'verify', 's', '--json']);

        expect(JSON.parse(getLogOutput()).verification.status).toBe('invalid');
        expect(process.exitCode).toBe(1);
      });

      it('errors when the skill is missing', async () => {
        mockSkillsHub.info.mockReturnValue(null);

        await program.parseAsync(['node', 'test', 'hub', 'verify', 'ghost']);

        expect(getErrorOutput()).toContain('Skill not found or missing on disk: ghost');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });
    });

    describe('hub keys', () => {
      it('lists trusted keys', async () => {
        mockSkillsHub.listTrustedKeys.mockReturnValue([
          { keyId: 'acme', trust: 'official', label: 'ACME', algorithm: 'ed25519', publicKey: 'PUB', addedAt: 1, updatedAt: 1 },
        ]);
        mockSkillsHub.getConfig.mockReturnValue({ trustedKeysPath: '/tmp/keys.json' });

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'list']);

        const output = getLogOutput();
        expect(output).toContain('Trusted publisher keys (1)');
        expect(output).toContain('acme  trust=official');
      });

      it('reports an empty keyring', async () => {
        mockSkillsHub.listTrustedKeys.mockReturnValue([]);
        mockSkillsHub.getConfig.mockReturnValue({ trustedKeysPath: '/tmp/keys.json' });

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'list']);

        expect(getLogOutput()).toContain('No trusted keys configured');
      });

      it('generates a keypair and warns about the private key', async () => {
        mockSkillsHub.generateSigningKeyPair.mockReturnValue({
          keyId: 'fp123', publicKey: 'PUBKEY', privateKey: 'PRIVKEY',
        });

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'generate']);

        const output = getLogOutput();
        expect(output).toContain('Generated Ed25519 keypair: fp123');
        expect(output).toContain('Public key:  PUBKEY');
        expect(output).toContain('Keep the private key secret');
      });

      it('adds a trusted key with explicit metadata', async () => {
        mockSkillsHub.addTrustedKey.mockReturnValue({ keyId: 'acme', trust: 'trusted' });

        await program.parseAsync([
          'node', 'test', 'hub', 'keys', 'add', 'PUBKEYB64',
          '--key-id', 'acme', '--trust', 'trusted', '--label', 'ACME', '--approved-by', 'patrice',
        ]);

        expect(mockSkillsHub.addTrustedKey).toHaveBeenCalledWith('PUBKEYB64', {
          keyId: 'acme', trust: 'trusted', label: 'ACME', addedBy: 'patrice',
        });
        expect(getLogOutput()).toContain('Trusted publisher key: acme (trust=trusted)');
      });

      it('reports a key add failure', async () => {
        mockSkillsHub.addTrustedKey.mockImplementation(() => { throw new Error('Invalid Ed25519 public key'); });

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'add', 'garbage']);

        expect(getErrorOutput()).toContain('Failed to add key: Invalid Ed25519 public key');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });

      it('removes a trusted key', async () => {
        mockSkillsHub.removeTrustedKey.mockReturnValue(true);

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'remove', 'acme']);

        expect(mockSkillsHub.removeTrustedKey).toHaveBeenCalledWith('acme');
        expect(getLogOutput()).toContain('Trusted key removed: acme');
      });

      it('updates the trust level of a key', async () => {
        mockSkillsHub.setKeyTrust.mockReturnValue({ keyId: 'acme', trust: 'official' });

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'trust', 'acme', 'official']);

        expect(mockSkillsHub.setKeyTrust).toHaveBeenCalledWith('acme', 'official', {});
        expect(getLogOutput()).toContain('Trust updated: acme -> official');
      });

      it('exits non-zero when JSON trust output reports a missing key', async () => {
        mockSkillsHub.setKeyTrust.mockReturnValue(null);

        await program.parseAsync(['node', 'test', 'hub', 'keys', 'trust', 'missing', 'official', '--json']);

        expect(JSON.parse(getLogOutput()).key).toBeNull();
        expect(process.exitCode).toBe(1);
      });
    });
  });

  // ==========================================================================
  // Gateway Pairing Commands
  // ==========================================================================

  describe('registerFleetAutonomyCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerFleetAutonomyCommands(program);
    });

    it('accepts colab as an alias for the autonomy command tree', async () => {
      const autonomy = program.commands.find((command) => command.name() === 'autonomy');
      expect(autonomy?.aliases()).toContain('colab');

      await program.parseAsync(['node', 'test', 'colab', 'tasks', 'add', 'Alias task']);

      expect(mockColabStore.addTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Alias task',
      }));
    });

    it('adds a task with dependencies', async () => {
      await program.parseAsync(['node', 'test', 'autonomy', 'tasks', 'add', 'My task', '--priority', 'high', '--depends-on', 'a,b']);
      expect(mockColabStore.addTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'My task', priority: 'high', dependsOn: ['a', 'b'] }));
      expect(getLogOutput()).toContain('Added task task-1');
    });

    it('passes verifyCommand, filesToModify and acceptanceCriteria from the CLI', async () => {
      await program.parseAsync([
        'node', 'test', 'autonomy', 'tasks', 'add', 'Fix add',
        '--verify-command', 'node add.check.mjs',
        '--files-to-modify', 'add.mjs,README.md',
        '--acceptance-criteria', 'node add.check.mjs exits 0',
        '--acceptance-criteria', 'add(2,3)===5',
      ]);
      expect(mockColabStore.addTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Fix add',
        verifyCommand: 'node add.check.mjs',
        filesToModify: ['add.mjs', 'README.md'],
        acceptanceCriteria: ['node add.check.mjs exits 0', 'add(2,3)===5'],
      }));
    });

    it('passes goal-mode max turns as a strict positive integer', async () => {
      await program.parseAsync([
        'node', 'test', 'autonomy', 'tasks', 'add', 'Goal task',
        '--goal-mode',
        '--goal-max-turns', '7',
      ]);
      expect(mockColabStore.addTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Goal task',
        goalMode: true,
        goalMaxTurns: 7,
      }));
    });

    it('rejects invalid goal-mode max turns before addTask can truncate them', async () => {
      await program.parseAsync([
        'node', 'test', 'autonomy', 'tasks', 'add', 'Bad goal task',
        '--goal-mode',
        '--goal-max-turns', '1.5',
      ]);
      expect(getErrorOutput()).toContain('--goal-max-turns must be a positive integer');
      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(mockColabStore.addTask).not.toHaveBeenCalled();
    });

    it('rejects unsafe goal-mode max turns before addTask can round them', async () => {
      await program.parseAsync([
        'node', 'test', 'autonomy', 'tasks', 'add', 'Huge goal task',
        '--goal-mode',
        '--goal-max-turns', '9007199254740992',
      ]);
      expect(getErrorOutput()).toContain('--goal-max-turns must be a positive integer');
      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(mockColabStore.addTask).not.toHaveBeenCalled();
    });

    it('creates a swarm graph (workers → verifier → synthesizer)', async () => {
      await program.parseAsync(['node', 'test', 'autonomy', 'swarm', 'find bugs', '--worker', 'scan a', '--worker', 'scan b']);
      expect(mockCreateSwarm).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        goal: 'find bugs', workers: [{ title: 'scan a' }, { title: 'scan b' }],
      }));
      const out = getLogOutput();
      expect(out).toContain('Swarm created');
      expect(out).toContain('verifier: v-1');
    });

    it('requires at least one worker for a swarm', async () => {
      await program.parseAsync(['node', 'test', 'autonomy', 'swarm', 'goal']);
      expect(getErrorOutput()).toContain('At least one --worker is required');
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('links a dependency edge', async () => {
      await program.parseAsync(['node', 'test', 'autonomy', 'link', 'child', 'parent']);
      expect(mockColabStore.link).toHaveBeenCalledWith('child', 'parent');
      expect(getLogOutput()).toContain('Linked: child depends on');
    });

    it('refuses --executor agent without a workspace', async () => {
      await program.parseAsync(['node', 'test', 'autonomy', 'run', '--executor', 'agent']);
      expect(getErrorOutput()).toMatch(/--workspace/);
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('rejects --max-ticks without --watch instead of silently running one tick', async () => {
      await program.parseAsync([
        'node', 'test', 'autonomy', 'run', '--max-ticks', '5', '--executor', 'invalid',
      ]);
      expect(getErrorOutput()).toContain('--max-ticks requires --watch');
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('rejects a non-positive or malformed --max-ticks value', async () => {
      await program.parseAsync([
        'node', 'test', 'autonomy', 'run', '--watch', '--max-ticks', 'abc', '--executor', 'invalid',
      ]);
      expect(getErrorOutput()).toContain('--max-ticks must be a positive integer');
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('installs the autonomy systemd service with local-model env + watch args', async () => {
      const tmp = require('path').join(require('os').tmpdir(), 'cb-autonomy-svc-test');
      await program.parseAsync(['node', 'test', 'autonomy', 'install', '--dir', tmp, '--model', 'qwen2.5:7b-instruct']);
      expect(capturedServiceConfig?.serviceName).toBe('codebuddy-autonomy');
      expect(capturedServiceConfig?.args).toEqual(expect.arrayContaining(['autonomy', 'run', '--watch', '--dir', tmp]));
      expect((capturedServiceConfig?.env as Record<string, string>)?.CODEBUDDY_LOCAL_MODEL).toBe('qwen2.5:7b-instruct');
      expect(mockServiceInstall).toHaveBeenCalled();
      expect(getLogOutput()).toContain('Autonomy service installed');
    });

    it('prints the installer warnings (linger) without acting on them', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(function() {});
      mockServiceInstall.mockResolvedValueOnce({
        success: true, servicePath: '/x.service', platform: 'linux',
        warnings: ['Linger is disabled for this user. If desired, an administrator can run: loginctl enable-linger 1000'],
      } as never);
      try {
        const tmp = require('path').join(require('os').tmpdir(), 'cb-autonomy-svc-test');
        await program.parseAsync(['node', 'test', 'autonomy', 'install', '--dir', tmp]);
        expect(warn.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n')).toContain('loginctl enable-linger 1000');
        expect(getLogOutput()).toContain('Autonomy service installed');
      } finally { warn.mockRestore(); }
    });

    it('uninstalls the autonomy service', async () => {
      await program.parseAsync(['node', 'test', 'autonomy', 'uninstall']);
      expect(mockServiceUninstall).toHaveBeenCalled();
      expect(getLogOutput()).toContain('Autonomy service removed');
    });

    it.each([
      ['install', async () => {
        mockServiceInstall.mockResolvedValueOnce({ success: false, platform: 'linux', error: 'install failed' });
        const tmp = require('path').join(require('os').tmpdir(), 'cb-autonomy-svc-test');
        await program.parseAsync(['node', 'test', 'autonomy', 'install', '--dir', tmp, '--json']);
      }],
      ['service', async () => {
        mockServiceControl.mockResolvedValueOnce({ success: false, platform: 'linux', error: 'start failed' });
        await program.parseAsync(['node', 'test', 'autonomy', 'service', 'start', '--json']);
      }],
      ['uninstall', async () => {
        mockServiceUninstall.mockResolvedValueOnce({ success: false, platform: 'linux', error: 'uninstall failed' });
        await program.parseAsync(['node', 'test', 'autonomy', 'uninstall', '--json']);
      }],
    ])('exits non-zero when autonomy %s fails with JSON output', async (_command, run) => {
      await run();
      expect(process.exitCode).toBe(1);
    });
  });

  describe('registerGatewayPairingCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerGatewayPairingCommands(program);
    });

    it('lists pending devices', async () => {
      mockPairingStore.listPending.mockReturnValue([
        { deviceId: 'dev-1', role: 'control', clientId: 'cli', requestedScopes: ['chat'] },
      ]);
      await program.parseAsync(['node', 'test', 'gateway-pairing', 'pending']);
      const output = getLogOutput();
      expect(output).toContain('Pending devices (1)');
      expect(output).toContain('dev-1');
      expect(output).toContain('scopes=[chat]');
    });

    it('reports an empty pending queue', async () => {
      mockPairingStore.listPending.mockReturnValue([]);
      await program.parseAsync(['node', 'test', 'gateway-pairing', 'pending']);
      expect(getLogOutput()).toContain('No devices pending approval');
    });

    it('lists paired devices', async () => {
      mockPairingStore.listPaired.mockReturnValue([
        { deviceId: 'dev-1', role: 'operator', scopes: ['chat', 'tools'], approvedBy: 'patrice' },
      ]);
      await program.parseAsync(['node', 'test', 'gateway-pairing', 'list']);
      const output = getLogOutput();
      expect(output).toContain('Paired devices (1)');
      expect(output).toContain('dev-1');
      expect(output).toContain('by=patrice');
    });

    it('approves a device and prints the one-time token', async () => {
      mockPairingStore.approve.mockReturnValue({
        device: { deviceId: 'dev-1', role: 'control', scopes: ['chat'] },
        token: 'secret-token-xyz',
      });
      await program.parseAsync([
        'node', 'test', 'gateway-pairing', 'approve', 'dev-1',
        '--scopes', 'chat', '--role', 'control', '--approved-by', 'patrice',
      ]);
      expect(mockPairingStore.approve).toHaveBeenCalledWith('dev-1', {
        scopes: ['chat'], role: 'control', approvedBy: 'patrice',
      });
      const output = getLogOutput();
      expect(output).toContain('Approved dev-1');
      expect(output).toContain('secret-token-xyz');
    });

    it('reports an approve failure for an unknown device', async () => {
      mockPairingStore.approve.mockImplementation(() => { throw new Error('unknown device'); });
      await program.parseAsync(['node', 'test', 'gateway-pairing', 'approve', 'ghost']);
      expect(getErrorOutput()).toContain('Failed to approve: unknown device');
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it.each(['web', ''])('rejects invalid role %j without approving the device', async (role) => {
      await program.parseAsync([
        'node', 'test', 'gateway-pairing', 'approve', 'dev-1', '--role', role,
      ]);
      expect(getErrorOutput()).toContain('Invalid device role');
      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(mockPairingStore.approve).not.toHaveBeenCalled();
    });

    it('rejects a pending device', async () => {
      mockPairingStore.reject.mockReturnValue(true);
      await program.parseAsync(['node', 'test', 'gateway-pairing', 'reject', 'dev-1']);
      expect(mockPairingStore.reject).toHaveBeenCalledWith('dev-1');
      expect(getLogOutput()).toContain('Rejected pending device: dev-1');
    });

    it('revokes a paired device', async () => {
      mockPairingStore.revoke.mockReturnValue(true);
      await program.parseAsync(['node', 'test', 'gateway-pairing', 'revoke', 'dev-1']);
      expect(mockPairingStore.revoke).toHaveBeenCalledWith('dev-1');
      expect(getLogOutput()).toContain('Revoked paired device: dev-1');
    });
  });

  // ==========================================================================
  // Identity Commands
  // ==========================================================================

  describe('registerIdentityCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerIdentityCommands(program);
      mockIdentityManager.load.mockResolvedValue(undefined);
    });

    describe('identity show', () => {
      it('should display loaded identity files', async () => {
        mockIdentityManager.getAll.mockReturnValue([
          {
            name: 'SOUL.md',
            source: 'project',
            path: '/project/.codebuddy/SOUL.md',
            content: 'I am a helpful coding assistant.',
            lastModified: new Date('2025-05-10T14:30:00Z'),
          },
          {
            name: 'USER.md',
            source: 'global',
            path: '/home/user/.codebuddy/USER.md',
            content: 'Prefers concise responses.',
            lastModified: new Date('2025-04-20T08:00:00Z'),
          },
        ]);

        await program.parseAsync(['node', 'test', 'identity', 'show']);

        expect(mockIdentityManager.load).toHaveBeenCalledWith(process.cwd());
        const output = getLogOutput();
        expect(output).toContain('Identity files (2):');
        expect(output).toContain('SOUL.md (project)');
        expect(output).toContain('Path: /project/.codebuddy/SOUL.md');
        expect(output).toContain('Size: 32 chars');
        expect(output).toContain('Modified: 2025-05-10T14:30:00.000Z');
        expect(output).toContain('USER.md (global)');
      });

      it('should display message when no identity files loaded', async () => {
        mockIdentityManager.getAll.mockReturnValue([]);

        await program.parseAsync(['node', 'test', 'identity', 'show']);

        const output = getLogOutput();
        expect(output).toContain('No identity files loaded.');
        expect(output).toContain('Create .codebuddy/SOUL.md');
      });
    });

    describe('identity get', () => {
      it('should display content of a found identity file', async () => {
        mockIdentityManager.get.mockImplementation((name: string) => {
          if (name === 'SOUL.md') {
            return {
              name: 'SOUL.md',
              source: 'project',
              path: '/project/.codebuddy/SOUL.md',
              content: 'You are a helpful assistant.',
            };
          }
          return null;
        });

        await program.parseAsync(['node', 'test', 'identity', 'get', 'SOUL.md']);

        expect(mockIdentityManager.load).toHaveBeenCalledWith(process.cwd());
        const output = getLogOutput();
        expect(output).toContain('--- SOUL.md (project: /project/.codebuddy/SOUL.md) ---');
        expect(output).toContain('You are a helpful assistant.');
      });

      it('should normalize names for lookup', async () => {
        // All return null except the uppercase+.md variant
        mockIdentityManager.get.mockImplementation((name: string) => {
          if (name === 'SOUL.md') {
            return {
              name: 'SOUL.md',
              source: 'project',
              path: '/project/.codebuddy/SOUL.md',
              content: 'content here',
            };
          }
          return null;
        });

        await program.parseAsync(['node', 'test', 'identity', 'get', 'soul.MD']);

        expect(mockIdentityManager.get).toHaveBeenCalledWith('SOUL.md');
        expect(getLogOutput()).toContain('SOUL.md');
      });

      it('should display not found message for unknown identity file', async () => {
        mockIdentityManager.get.mockReturnValue(null);

        await program.parseAsync(['node', 'test', 'identity', 'get', 'MISSING']);

        expect(getErrorOutput()).toContain('Identity file not found: MISSING');
        expect(process.exitCode).toBe(1);
      });
    });

    describe('identity set', () => {
      it('should set content for an identity file', async () => {
        await program.parseAsync(['node', 'test', 'identity', 'set', 'soul', 'Be helpful and concise.']);

        expect(mockIdentityManager.load).toHaveBeenCalledWith(process.cwd());
        expect(mockIdentityManager.set).toHaveBeenCalledWith('SOUL.md', 'Be helpful and concise.');
        expect(getLogOutput()).toContain('Updated SOUL.md');
      });

      it('should keep one canonical Markdown extension', async () => {
        await program.parseAsync(['node', 'test', 'identity', 'set', 'USER.md', 'User preferences']);

        expect(mockIdentityManager.set).toHaveBeenCalledWith('USER.md', 'User preferences');
        expect(getLogOutput()).toContain('Updated USER.md');
      });

      it('should uppercase the filename', async () => {
        await program.parseAsync(['node', 'test', 'identity', 'set', 'custom', 'Custom content']);

        expect(mockIdentityManager.set).toHaveBeenCalledWith('CUSTOM.md', 'Custom content');
        expect(getLogOutput()).toContain('Updated CUSTOM.md');
      });
    });

    describe('identity awaken', () => {
      it('installs the Buddy companion SOUL.md when none exists', async () => {
        mockIdentityManager.get.mockReturnValue(null);

        await program.parseAsync(['node', 'test', 'identity', 'awaken']);

        expect(mockIdentityManager.load).toHaveBeenCalledWith(process.cwd());
        expect(mockIdentityManager.get).toHaveBeenCalledWith('SOUL.md');
        expect(mockIdentityManager.set).toHaveBeenCalledWith(
          'SOUL.md',
          expect.stringContaining('Buddy Companion'),
        );
        expect(getLogOutput()).toContain('Buddy companion identity installed');
      });

      it('does not overwrite an existing SOUL.md unless --force is passed', async () => {
        mockIdentityManager.get.mockReturnValue({
          name: 'SOUL.md',
          source: 'project',
          path: '/project/.codebuddy/SOUL.md',
          content: 'Existing identity',
        });

        await program.parseAsync(['node', 'test', 'identity', 'awaken']);

        expect(mockIdentityManager.set).not.toHaveBeenCalled();
        expect(getLogOutput()).toContain('Project SOUL.md already exists.');
      });

      it('overwrites an existing SOUL.md with --force', async () => {
        mockIdentityManager.get.mockReturnValue({
          name: 'SOUL.md',
          source: 'project',
          path: '/project/.codebuddy/SOUL.md',
          content: 'Existing identity',
        });

        await program.parseAsync(['node', 'test', 'identity', 'awaken', '--force']);

        expect(mockIdentityManager.set).toHaveBeenCalledWith(
          'SOUL.md',
          expect.stringContaining('Buddy Companion'),
        );
      });
    });

    describe('identity prompt', () => {
      it('should display the combined identity prompt', async () => {
        mockIdentityManager.getPromptInjection.mockReturnValue('You are a helpful assistant.\nUser prefers TypeScript.');

        await program.parseAsync(['node', 'test', 'identity', 'prompt']);

        expect(mockIdentityManager.load).toHaveBeenCalledWith(process.cwd());
        const output = getLogOutput();
        expect(output).toContain('--- Identity Prompt ---');
        expect(output).toContain('You are a helpful assistant.');
        expect(output).toContain('User prefers TypeScript.');
      });

      it('should display message when no identity content loaded', async () => {
        mockIdentityManager.getPromptInjection.mockReturnValue(null);

        await program.parseAsync(['node', 'test', 'identity', 'prompt']);

        expect(getLogOutput()).toContain('No identity content loaded.');
      });

      it('should handle empty string prompt injection', async () => {
        mockIdentityManager.getPromptInjection.mockReturnValue('');

        await program.parseAsync(['node', 'test', 'identity', 'prompt']);

        // Empty string is falsy, so it should show "No identity content loaded."
        expect(getLogOutput()).toContain('No identity content loaded.');
      });
    });
  });

  // ==========================================================================
  // Companion Commands
  // ==========================================================================

  describe('registerCompanionCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerCompanionCommands(program);
      mockSetupCompanionMode.mockResolvedValue({
        wroteSoul: true,
        wroteBoot: true,
        skippedSoul: false,
        skippedBoot: false,
        voiceConfigured: true,
        modelConfigured: true,
        model: 'gpt-5.5',
        status: { ok: true },
      });
      mockGetCompanionStatus.mockResolvedValue({ ok: true });
      mockBuildCompanionLiveBrief.mockResolvedValue({
        readinessScore: 83,
        requiredReady: 5,
        requiredTotal: 6,
      });
      mockRecordCompanionSelfState.mockResolvedValue({
        id: 'percept-self-1',
        summary: 'Buddy self-state recorded',
      });
      mockCheckCameraAvailability.mockResolvedValue({ available: true });
      mockCaptureCameraSnapshot.mockResolvedValue({
        success: true,
        path: '/repo/.codebuddy/camera/scene.png',
        command: 'ffmpeg ...',
        perceptId: 'percept-1',
      });
      mockReadRecentCompanionPercepts.mockResolvedValue([
        { id: 'percept-1', modality: 'vision', source: 'camera_snapshot' },
      ]);
      mockGetCompanionPerceptStats.mockResolvedValue({ total: 1 });
      mockEvaluateCompanionSelf.mockResolvedValue({
        id: 'companion-eval-1',
        score: 72,
        level: 'aware',
      });
      mockBuildCompanionCompetitiveRadar.mockResolvedValue({
        id: 'companion-radar-1',
        score: 64,
      });
      mockBuildCompanionImpulseBrief.mockResolvedValue({
        id: 'companion-impulses-1',
        summary: 'Buddy has one impulse.',
        impulses: [{ id: 'mission-1', priority: 'high' }],
      });
      mockSyncCompanionMissionBoard.mockResolvedValue({
        radarId: 'companion-radar-1',
        created: 2,
        updated: 1,
        unchanged: 0,
        board: { missions: [{ id: 'mission-1', status: 'open' }] },
      });
      mockReadCompanionMissionBoard.mockResolvedValue({
        missions: [
          { id: 'mission-1', status: 'open' },
          { id: 'mission-2', status: 'done' },
        ],
      });
      mockUpdateCompanionMissionStatus.mockResolvedValue({
        id: 'mission-1',
        status: 'done',
      });
      mockRunNextCompanionMission.mockResolvedValue({
        success: true,
        dryRun: false,
        message: 'Prepared companion mission mission-1.',
        mission: { id: 'mission-1', priority: 'P0' },
        briefPath: '/repo/.codebuddy/companion/mission-runs/mission-1.md',
      });
      mockReadRecentCompanionSafetyEvents.mockResolvedValue([
        { id: 'safety-1', kind: 'mission', action: 'mission_status_update' },
      ]);
      mockGetCompanionSafetyLedgerStats.mockResolvedValue({ total: 1 });
    });

    describe('companion setup', () => {
      it('configures the companion mode with defaults', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'setup']);

        expect(mockSetupCompanionMode).toHaveBeenCalledWith({
          forceIdentity: undefined,
          configureVoice: true,
          configureModel: true,
          language: 'fr',
          sttProvider: undefined,
          ttsProvider: undefined,
          ttsVoice: undefined,
          model: undefined,
        });
        const output = getLogOutput();
        expect(output).toContain('Buddy companion setup complete.');
        expect(output).toContain('Project model set to gpt-5.5.');
        expect(output).toContain('formatted:{"ok":true}');
      });

      it('passes force, voice, provider, and model options', async () => {
        await program.parseAsync([
          'node', 'test', 'companion', 'setup',
          '--force',
          '--no-voice',
          '--no-set-model',
          '--language', 'en',
          '--stt-provider', 'whisper-api',
          '--tts-provider', 'audioreader',
          '--tts-voice', 'ff_siwis',
          '--model', 'gpt-5.2',
        ]);

        expect(mockSetupCompanionMode).toHaveBeenCalledWith({
          forceIdentity: true,
          configureVoice: false,
          configureModel: false,
          language: 'en',
          sttProvider: 'whisper-api',
          ttsProvider: 'audioreader',
          ttsVoice: 'ff_siwis',
          model: 'gpt-5.2',
        });
      });
    });

    describe('companion status', () => {
      it('prints the formatted companion status', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'status']);

        expect(mockGetCompanionStatus).toHaveBeenCalled();
        expect(mockFormatCompanionStatus).toHaveBeenCalledWith({ ok: true });
        expect(getLogOutput()).toContain('formatted:{"ok":true}');
      });
    });

    describe('companion live', () => {
      it('prints a live-session preflight brief and can skip recording', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'live', '--no-record']);

        expect(mockBuildCompanionLiveBrief).toHaveBeenCalledWith({ record: false });
        expect(mockFormatCompanionLiveBrief).toHaveBeenCalledWith({
          readinessScore: 83,
          requiredReady: 5,
          requiredTotal: 6,
        });
        expect(getLogOutput()).toContain('live:');
      });
    });

    describe('companion listen-check', () => {
      it('prints a real-audio listening diagnostic for a selected WAV', async () => {
        mockBuildCompanionListenCheck.mockResolvedValue({
          ok: true,
          wav: '/tmp/utt.wav',
          transcript: 'Lisa, tu m entends ?',
        });

        await program.parseAsync(['node', 'test', 'companion', 'listen-check', '--wav', '/tmp/utt.wav']);

        expect(mockBuildCompanionListenCheck).toHaveBeenCalledWith({ wav: '/tmp/utt.wav' });
        expect(mockFormatCompanionListenCheck).toHaveBeenCalledWith({
          ok: true,
          wav: '/tmp/utt.wav',
          transcript: 'Lisa, tu m entends ?',
        });
        expect(getLogOutput()).toContain('listen:');
      });
    });

    describe('companion interactions', () => {
      it('prints the built-in voice interaction catalog', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'interactions']);

        const output = getLogOutput();
        expect(output).toContain('Voice Interactions');
        expect(output).toContain('lisa-presence');
        expect(output).toContain('departure-friends');
      });

      it('can filter and print JSON', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'interactions', '--category', 'support', '--json']);

        const rows = JSON.parse(getLogOutput()) as Array<{ category: string; id: string }>;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(row => row.category === 'support')).toBe(true);
        expect(rows.map(row => row.id)).toContain('tired');
      });
    });

    describe('companion self', () => {
      it('records a self-state percept', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'self']);

        expect(mockRecordCompanionSelfState).toHaveBeenCalled();
        expect(getLogOutput()).toContain('Self-state percept recorded: percept-self-1');
      });
    });

    describe('companion evaluate', () => {
      it('prints the formatted self-evaluation and records suggestions by default', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'evaluate']);

        expect(mockEvaluateCompanionSelf).toHaveBeenCalledWith({ recordSuggestions: true });
        expect(mockFormatCompanionSelfEvaluation).toHaveBeenCalledWith({
          id: 'companion-eval-1',
          score: 72,
          level: 'aware',
        });
        expect(getLogOutput()).toContain('evaluation:');
      });

      it('can run self-evaluation without writing percepts', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'evaluate', '--no-record']);

        expect(mockEvaluateCompanionSelf).toHaveBeenCalledWith({ recordSuggestions: false });
      });
    });

    describe('companion radar', () => {
      it('prints the formatted competitive radar and records suggestions by default', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'radar']);

        expect(mockBuildCompanionCompetitiveRadar).toHaveBeenCalledWith({ recordSuggestions: true });
        expect(mockFormatCompanionCompetitiveRadar).toHaveBeenCalledWith({
          id: 'companion-radar-1',
          score: 64,
        });
        expect(getLogOutput()).toContain('radar:');
      });

      it('can run the competitive radar without writing percepts', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'radar', '--no-record']);

        expect(mockBuildCompanionCompetitiveRadar).toHaveBeenCalledWith({ recordSuggestions: false });
      });
    });

    describe('companion impulses', () => {
      it('prints the formatted companion impulse brief and records suggestions by default', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'impulses']);

        expect(mockBuildCompanionImpulseBrief).toHaveBeenCalledWith({ recordSuggestions: true });
        expect(mockFormatCompanionImpulseBrief).toHaveBeenCalledWith({
          id: 'companion-impulses-1',
          summary: 'Buddy has one impulse.',
          impulses: [{ id: 'mission-1', priority: 'high' }],
        });
        expect(getLogOutput()).toContain('impulses:');
      });

      it('can build impulses without writing percepts', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'impulses', '--no-record']);

        expect(mockBuildCompanionImpulseBrief).toHaveBeenCalledWith({ recordSuggestions: false });
      });
    });

    describe('companion missions', () => {
      it('syncs missions from the competitive radar', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'missions', 'sync']);

        expect(mockSyncCompanionMissionBoard).toHaveBeenCalledWith({ recordSuggestions: true });
        expect(mockFormatCompanionMissionBoard).toHaveBeenCalledWith({
          missions: [{ id: 'mission-1', status: 'open' }],
        });
        expect(getLogOutput()).toContain('Mission board synced from companion-radar-1.');
      });

      it('can sync missions without writing percepts', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'missions', 'sync', '--no-record']);

        expect(mockSyncCompanionMissionBoard).toHaveBeenCalledWith({ recordSuggestions: false });
      });

      it('lists missions with an optional status filter', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'missions', 'list', '--status', 'open']);

        expect(mockReadCompanionMissionBoard).toHaveBeenCalled();
        expect(mockFormatCompanionMissionBoard).toHaveBeenCalledWith({
          missions: [{ id: 'mission-1', status: 'open' }],
        });
      });

      it('prepares the next mission run', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'missions', 'run-next']);

        expect(mockRunNextCompanionMission).toHaveBeenCalledWith({ dryRun: false });
        expect(mockFormatCompanionMissionRun).toHaveBeenCalledWith({
          success: true,
          dryRun: false,
          message: 'Prepared companion mission mission-1.',
          mission: { id: 'mission-1', priority: 'P0' },
          briefPath: '/repo/.codebuddy/companion/mission-runs/mission-1.md',
        });
        expect(getLogOutput()).toContain('mission-run:');
      });

      it('dry-runs the next mission run', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'missions', 'run-next', '--dry-run']);

        expect(mockRunNextCompanionMission).toHaveBeenCalledWith({ dryRun: true });
      });

      it('updates mission state', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'missions', 'done', 'mission-1']);

        expect(mockUpdateCompanionMissionStatus).toHaveBeenCalledWith('mission-1', 'done');
        expect(getLogOutput()).toContain('Mission completed: mission-1');
      });
    });

    describe('companion safety', () => {
      it('prints recent safety events with filters', async () => {
        await program.parseAsync([
          'node', 'test', 'companion', 'safety', 'recent',
          '--limit', '5',
          '--kind', 'mission',
          '--risk', 'low',
        ]);

        expect(mockReadRecentCompanionSafetyEvents).toHaveBeenCalledWith({
          limit: 5,
          kind: 'mission',
          risk: 'low',
        });
        expect(mockFormatCompanionSafetyEvents).toHaveBeenCalledWith([
          { id: 'safety-1', kind: 'mission', action: 'mission_status_update' },
        ]);
        expect(getLogOutput()).toContain('safety:');
      });

      it('prints safety ledger stats', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'safety', 'stats']);

        expect(mockGetCompanionSafetyLedgerStats).toHaveBeenCalled();
        expect(mockFormatCompanionSafetyLedgerStats).toHaveBeenCalledWith({ total: 1 });
        expect(getLogOutput()).toContain('safety-stats:');
      });
    });

    describe('companion camera', () => {
      it('prints the camera status', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'camera', 'status']);

        expect(mockCheckCameraAvailability).toHaveBeenCalled();
        expect(mockFormatCameraStatus).toHaveBeenCalledWith({ available: true });
        expect(getLogOutput()).toContain('camera:{"available":true}');
      });

      it('captures a camera snapshot with options', async () => {
        await program.parseAsync([
          'node', 'test', 'companion', 'camera', 'snapshot',
          '--output', 'scene.png',
          '--device', 'video=USB Camera',
          '--timeout-ms', '5000',
        ]);

        expect(mockCaptureCameraSnapshot).toHaveBeenCalledWith({
          outputPath: 'scene.png',
          device: 'video=USB Camera',
          timeoutMs: 5000,
        });
        expect(getLogOutput()).toContain('Camera snapshot saved: /repo/.codebuddy/camera/scene.png');
        expect(getLogOutput()).toContain('Percept recorded: percept-1');
      });

      it('exits with an error when camera snapshot fails', async () => {
        mockCaptureCameraSnapshot.mockResolvedValue({
          success: false,
          error: 'camera permission denied',
          command: 'ffmpeg ...',
        });

        await program.parseAsync(['node', 'test', 'companion', 'camera', 'snapshot']);

        expect(getErrorOutput()).toContain('camera permission denied');
        expect(processExitSpy).toHaveBeenCalledWith(1);
      });
    });

    describe('companion percepts', () => {
      it('prints recent percepts with filters', async () => {
        await program.parseAsync([
          'node', 'test', 'companion', 'percepts', 'recent',
          '--limit', '5',
          '--modality', 'vision',
        ]);

        expect(mockReadRecentCompanionPercepts).toHaveBeenCalledWith({
          limit: 5,
          modality: 'vision',
        });
        expect(mockFormatCompanionPercepts).toHaveBeenCalledWith([
          { id: 'percept-1', modality: 'vision', source: 'camera_snapshot' },
        ]);
        expect(getLogOutput()).toContain('percepts:');
      });

      it('prints percept store stats', async () => {
        await program.parseAsync(['node', 'test', 'companion', 'percepts', 'stats']);

        expect(mockGetCompanionPerceptStats).toHaveBeenCalled();
        expect(mockFormatCompanionPerceptStats).toHaveBeenCalledWith({ total: 1 });
        expect(getLogOutput()).toContain('percept-stats:');
      });
    });
  });

  // ==========================================================================
  // Group Commands
  // ==========================================================================

  describe('registerGroupCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerGroupCommands(program);
    });

    describe('groups status', () => {
      it('should display full group security status', async () => {
        mockGroupSecurity.getStats.mockReturnValue({
          enabled: true,
          defaultMode: 'allowlist',
          totalGroups: 5,
          blocklistSize: 2,
          globalAllowlistSize: 10,
          groupsByMode: {
            allowlist: 3,
            open: 2,
          },
        });

        await program.parseAsync(['node', 'test', 'groups', 'status']);

        const output = getLogOutput();
        expect(output).toContain('Group Security');
        expect(output).toContain('Enabled: YES');
        expect(output).toContain('Default mode: allowlist');
        expect(output).toContain('Groups configured: 5');
        expect(output).toContain('Blocklist: 2 users');
        expect(output).toContain('Global allowlist: 10 users');
        expect(output).toContain('Groups by mode:');
        expect(output).toContain('allowlist: 3');
        expect(output).toContain('open: 2');
      });

      it('should handle disabled group security with no groups by mode', async () => {
        mockGroupSecurity.getStats.mockReturnValue({
          enabled: false,
          defaultMode: 'open',
          totalGroups: 0,
          blocklistSize: 0,
          globalAllowlistSize: 0,
          groupsByMode: {},
        });

        await program.parseAsync(['node', 'test', 'groups', 'status']);

        const output = getLogOutput();
        expect(output).toContain('Enabled: NO');
        expect(output).toContain('Groups configured: 0');
        expect(output).not.toContain('Groups by mode:');
      });
    });

    describe('groups list', () => {
      it('should list configured groups', async () => {
        mockGroupSecurity.listGroups.mockReturnValue([
          {
            activationMode: 'allowlist',
            channelType: 'telegram',
            groupId: 'tg-group-123',
            allowedUsers: ['user1', 'user2'],
          },
          {
            activationMode: 'open',
            channelType: 'discord',
            groupId: 'dc-server-456',
            allowedUsers: [],
          },
        ]);

        await program.parseAsync(['node', 'test', 'groups', 'list']);

        const output = getLogOutput();
        expect(output).toContain('Configured groups (2):');
        expect(output).toContain('[allowlist] telegram:tg-group-123');
        expect(output).toContain('Allowed: user1, user2');
        expect(output).toContain('[open] discord:dc-server-456');
      });

      it('should display message when no groups configured', async () => {
        mockGroupSecurity.listGroups.mockReturnValue([]);

        await program.parseAsync(['node', 'test', 'groups', 'list']);

        expect(getLogOutput()).toContain('No groups configured.');
      });
    });

    describe('groups block', () => {
      it('should add user to blocklist', async () => {
        await program.parseAsync(['node', 'test', 'groups', 'block', 'baduser123']);

        expect(mockGroupSecurity.addToBlocklist).toHaveBeenCalledWith('baduser123');
        expect(getLogOutput()).toContain('Blocked user: baduser123');
      });
    });

    describe('groups unblock', () => {
      it('should unblock a user that is in the blocklist', async () => {
        mockGroupSecurity.removeFromBlocklist.mockReturnValue(true);

        await program.parseAsync(['node', 'test', 'groups', 'unblock', 'user456']);

        expect(mockGroupSecurity.removeFromBlocklist).toHaveBeenCalledWith('user456');
        expect(getLogOutput()).toContain('Unblocked user: user456');
      });

      it('should display message when user not in blocklist', async () => {
        mockGroupSecurity.removeFromBlocklist.mockReturnValue(false);

        await program.parseAsync(['node', 'test', 'groups', 'unblock', 'unknownuser']);

        expect(getLogOutput()).toContain('User not in blocklist: unknownuser');
      });
    });
  });

  // ==========================================================================
  // Auth Profile Commands
  // ==========================================================================

  describe('registerAuthProfileCommands', () => {
    let program: Command;

    beforeEach(() => {
      program = createProgram();
      registerAuthProfileCommands(program);
    });

    describe('auth-profile list', () => {
      it('should list configured auth profiles', async () => {
        mockAuthProfileManager.getStatus.mockReturnValue([
          {
            profileId: 'grok-primary',
            provider: 'grok',
            healthy: true,
            failureCount: 0,
            type: 'api-key',
            priority: 10,
            inCooldown: false,
            cooldownRemainingMs: 0,
            lastError: null,
          },
          {
            profileId: 'claude-backup',
            provider: 'claude',
            healthy: false,
            failureCount: 3,
            type: 'api-key',
            priority: 5,
            inCooldown: true,
            cooldownRemainingMs: 45000,
            lastError: 'Rate limit exceeded',
          },
        ]);

        await program.parseAsync(['node', 'test', 'auth-profile', 'list']);

        const output = getLogOutput();
        expect(output).toContain('Auth profiles (2):');
        expect(output).toContain('[HEALTHY] grok-primary (grok)');
        expect(output).toContain('Type: api-key, Priority: 10');
        expect(output).toContain('[COOLDOWN (3 failures)] claude-backup (claude)');
        expect(output).toContain('Cooldown remaining: 45s');
        expect(output).toContain('Last error: Rate limit exceeded');
      });

      it('should display message when no profiles configured', async () => {
        mockAuthProfileManager.getStatus.mockReturnValue([]);

        await program.parseAsync(['node', 'test', 'auth-profile', 'list']);

        const output = getLogOutput();
        expect(output).toContain('No auth profiles configured.');
        expect(output).toContain('Use auth-profile add to register one.');
      });

      it('should not show cooldown line when healthy (cooldownRemainingMs is 0)', async () => {
        mockAuthProfileManager.getStatus.mockReturnValue([
          {
            profileId: 'healthy-profile',
            provider: 'grok',
            healthy: true,
            failureCount: 0,
            type: 'api-key',
            priority: 1,
            inCooldown: false,
            cooldownRemainingMs: 0,
            lastError: null,
          },
        ]);

        await program.parseAsync(['node', 'test', 'auth-profile', 'list']);

        const output = getLogOutput();
        expect(output).not.toContain('Cooldown remaining:');
        expect(output).not.toContain('Last error:');
      });
    });

    describe('auth-profile add', () => {
      it('should add a profile with API key option', async () => {
        await program.parseAsync([
          'node', 'test', 'auth-profile', 'add', 'my-grok', 'grok',
          '-k', 'xai-abc123',
          '-p', '10',
          '-m', 'grok-3-latest',
          '-u', 'https://api.x.ai/v1',
        ]);

        expect(mockAuthProfileManager.addProfile).toHaveBeenCalledWith({
          id: 'my-grok',
          provider: 'grok',
          type: 'api-key',
          credentials: { apiKey: 'xai-abc123' },
          priority: 10,
          metadata: {
            model: 'grok-3-latest',
            baseURL: 'https://api.x.ai/v1',
          },
        });
        expect(getLogOutput()).toContain('Added profile: my-grok (grok)');
      });

      it('should fall back to env var when no API key provided', async () => {
        const originalEnv = process.env.GROK_API_KEY;
        process.env.GROK_API_KEY = 'env-key-xyz';

        await program.parseAsync(['node', 'test', 'auth-profile', 'add', 'env-grok', 'grok']);

        expect(mockAuthProfileManager.addProfile).toHaveBeenCalledWith(
          expect.objectContaining({
            credentials: { apiKey: 'env-key-xyz' },
          }),
        );

        // Restore
        if (originalEnv !== undefined) {
          process.env.GROK_API_KEY = originalEnv;
        } else {
          delete process.env.GROK_API_KEY;
        }
      });

      it('should use default priority 0 when not specified', async () => {
        await program.parseAsync(['node', 'test', 'auth-profile', 'add', 'simple', 'openai', '-k', 'sk-123']);

        expect(mockAuthProfileManager.addProfile).toHaveBeenCalledWith(
          expect.objectContaining({
            priority: 0,
          }),
        );
      });

      it('should set metadata fields to undefined when not provided', async () => {
        await program.parseAsync(['node', 'test', 'auth-profile', 'add', 'bare', 'grok', '-k', 'key']);

        expect(mockAuthProfileManager.addProfile).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: {
              model: undefined,
              baseURL: undefined,
            },
          }),
        );
      });
    });

    describe('auth-profile remove', () => {
      it('should remove an existing profile', async () => {
        mockAuthProfileManager.removeProfile.mockReturnValue(true);

        await program.parseAsync(['node', 'test', 'auth-profile', 'remove', 'old-profile']);

        expect(mockAuthProfileManager.removeProfile).toHaveBeenCalledWith('old-profile');
        expect(getLogOutput()).toContain('Removed profile: old-profile');
      });

      it('should handle removing a non-existent profile', async () => {
        mockAuthProfileManager.removeProfile.mockReturnValue(false);

        await program.parseAsync(['node', 'test', 'auth-profile', 'remove', 'ghost-profile']);

        expect(getErrorOutput()).toContain('Profile not found: ghost-profile');
        expect(process.exitCode).toBe(1);
      });
    });

    describe('auth-profile reset', () => {
      it('should reset the auth profile manager', async () => {
        await program.parseAsync(['node', 'test', 'auth-profile', 'reset']);

        expect(mockAuthProfileManager.clearCooldowns).toHaveBeenCalled();
        expect(getLogOutput()).toContain('Auth profile manager reset. All cooldowns cleared.');
      });
    });
  });
});
