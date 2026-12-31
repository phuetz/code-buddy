import { Command } from 'commander';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { registerUtilityCommands } from '../../src/commands/cli/utility-commands.js';

const doctorMocks = vi.hoisted(() => ({
  runDoctorChecks: vi.fn(async () => []),
  runFixes: vi.fn(async () => []),
}));

vi.mock('../../src/doctor/index.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/doctor/index.js')>(),
  ...doctorMocks,
}));

const ollamaMocks = vi.hoisted(() => ({
  fetchOllamaStatus: vi.fn(async () => ({
    baseUrl: 'http://127.0.0.1:11434',
    reachable: true,
    version: '0.30.0',
    models: ['phi4:latest'],
    error: null,
  })),
  buildOllamaUpdatePlan: vi.fn(() => ({
    supported: false,
    platform: 'linux',
    repoRoot: '/repo',
    scriptPath: '/repo/scripts/update-ollama-windows.ps1',
    scriptUrl: 'https://ollama.com/install.ps1',
    message: 'Windows only',
  })),
  runOllamaUpdatePlan: vi.fn(async () => {}),
}));

vi.mock('../../src/commands/ollama.js', () => ollamaMocks);

const securityAuditMocks = vi.hoisted(() => ({
  audit: vi.fn(),
  fix: vi.fn(),
  formatResult: vi.fn(() => 'formatted audit'),
}));

vi.mock('../../src/security/security-audit.js', () => ({
  SecurityAuditor: class {
    audit = securityAuditMocks.audit;
    fix = securityAuditMocks.fix;
    static formatResult = securityAuditMocks.formatResult;
  },
}));

function captureDoctorLog(callback: (...args: unknown[]) => void) {
  return vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    callback(String(chunk).replace(/\n$/, ''));
    return true;
  });
}

describe('utility CLI commands', () => {
  it('includes fix errors in security-audit JSON and exits non-zero', async () => {
    const auditResult = {
      timestamp: new Date('2026-01-01T00:00:00Z'),
      duration: 1,
      findings: [],
      summary: { critical: 0, high: 0, medium: 0, low: 0, info: 0, total: 0 },
      passed: true,
      deepScan: false,
    };
    securityAuditMocks.audit.mockResolvedValueOnce({ ...auditResult, passed: false }).mockResolvedValueOnce(auditResult);
    securityAuditMocks.fix.mockResolvedValueOnce({ fixed: 0, errors: ['permission denied'] });
    const program = new Command();
    program.exitOverride();
    registerUtilityCommands(program);
    const output: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
      output.push(String(value));
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await program.parseAsync(['node', 'test', 'security-audit', '--fix', '--json']);
      expect(JSON.parse(output.join('\n'))).toMatchObject({
        passed: true,
        fix: { fixed: 0, errors: ['permission denied'] },
      });
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      logSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('runs doctor checks against the global --directory target', async () => {
    const program = new Command();
    const cwd = process.cwd();
    const targetDir = path.join(cwd, '.tmp-doctor-target');
    const logs: unknown[][] = [];

    program.exitOverride();
    program.option('-d, --directory <dir>', 'set working directory', cwd);
    registerUtilityCommands(program);

    const logSpy = captureDoctorLog((...args: unknown[]) => {
      logs.push(args);
    });

    try {
      await program.parseAsync(['node', 'test', '--directory', targetDir, 'doctor']);
    } finally {
      logSpy.mockRestore();
    }

    expect(logs.length).toBeGreaterThan(0);
    expect(doctorMocks.runDoctorChecks).toHaveBeenCalledWith(targetDir, { offline: false });
  });

  it('reports work readiness and keeps optional checks informational', async () => {
    doctorMocks.runDoctorChecks.mockResolvedValueOnce([
      { name: 'AI provider ready', status: 'ok', message: 'ChatGPT subscription — signed in' },
      { name: 'Node.js version', status: 'ok', message: 'v24 OK' },
      { name: 'Stale lock files', status: 'warn', message: '1 stale lock', fixable: true },
      { name: 'Git', status: 'error', message: 'git not found' },
      { name: 'TTS providers', status: 'warn', message: 'none installed', optional: true },
    ]);
    const integrations = await import('../../src/doctor/integrations.js');
    const integrationSpy = vi.spyOn(integrations, 'runIntegrationChecks');
    const program = new Command();
    program.exitOverride();
    registerUtilityCommands(program);
    const lines: string[] = [];
    const logSpy = captureDoctorLog((...args: unknown[]) => { lines.push(args.join(' ')); });
    try {
      process.exitCode = 0;
      await program.parseAsync(['node', 'test', 'doctor']);
      expect(lines).toEqual([
        '\n🔍 Code Buddy Doctor\n',
        '  ✅ Ready to chat — a provider is configured (ChatGPT subscription — signed in)',
        '     Start now:  buddy         (or try the demo:  buddy try)',
        '',
        '  ⚠️ Stale lock files: 1 stale lock [fixable]',
        '  ❌ Git: git not found',
        // Banc v2 : 7 lignes ⚠️ pour « 3 warnings ». Un outil facultatif
        // absent n'est pas un avertissement : il ne porte plus son icône.
        '  ○ TTS providers: none installed',
        '\n  Summary: Not ready to work (exit 1) — 2 passed, 1 warnings, 1 errors',
        '  1 optional item(s) unavailable (not required for basic chat)',
        '  1 issue(s) can be auto-fixed with --fix',
        '',
      ]);
      expect(process.exitCode).toBe(1);
      expect(integrationSpy).not.toHaveBeenCalled();
    } finally {
      process.exitCode = 0;
      logSpy.mockRestore();
      integrationSpy.mockRestore();
    }
  });

  it('--json --offline prints a schema-valid report including integrations and passes offline', async () => {
    doctorMocks.runDoctorChecks.mockResolvedValueOnce([
      { name: 'AI provider ready', status: 'ok', message: 'ready' },
      { name: 'Git', status: 'error', message: 'git not found' },
    ]);
    const integrations = await import('../../src/doctor/integrations.js');
    const integrationSpy = vi.spyOn(integrations, 'runIntegrationChecks').mockResolvedValueOnce([
      { id: 'lm-resizer', section: 'integrations', name: 'LM Resizer', status: 'warn', message: 'lacks the tool-output protocol' },
    ]);
    const program = new Command();
    program.exitOverride();
    registerUtilityCommands(program);
    const out: string[] = [];
    const logSpy = captureDoctorLog((...args: unknown[]) => { out.push(args.join(' ')); });
    try {
      process.exitCode = 0;
      await program.parseAsync(['node', 'test', 'doctor', '--json', '--offline']);
      const report = integrations.doctorJsonReportSchema.parse(JSON.parse(out.join('\n')));
      expect(report.offline).toBe(true);
      expect(report.checks.map((c) => [c.id, c.section, c.status])).toEqual([
        ['ai-provider-ready', 'core', 'ok'],
        ['git', 'core', 'error'],
        ['lm-resizer', 'integrations', 'warn'],
      ]);
      expect(doctorMocks.runDoctorChecks).toHaveBeenLastCalledWith(expect.any(String), { offline: true });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = 0;
      logSpy.mockRestore();
      integrationSpy.mockRestore();
    }
  });

  it('returns a failing status when doctor finds no ready provider', async () => {
    doctorMocks.runDoctorChecks.mockResolvedValueOnce([
      {
        name: 'AI provider ready',
        status: 'warn',
        message: 'no provider configured — run `buddy login`',
      },
    ]);
    const program = new Command();
    program.exitOverride();
    registerUtilityCommands(program);
    const logSpy = captureDoctorLog(() => {});

    try {
      process.exitCode = 0;
      await program.parseAsync(['node', 'test', 'doctor']);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = 0;
      logSpy.mockRestore();
    }
  });

  it('registers the ollama status command', async () => {
    const program = new Command();
    const logs: unknown[][] = [];

    program.exitOverride();
    registerUtilityCommands(program);

    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });

    try {
      await program.parseAsync(['node', 'test', 'ollama', 'status']);
    } finally {
      logSpy.mockRestore();
    }

    expect(ollamaMocks.fetchOllamaStatus).toHaveBeenCalled();
    expect(logs.some((entry) => String(entry[0] ?? '').includes('Ollama status'))).toBe(true);
  });
});
