import {
  runDoctorChecks,
  checkNodeVersion,
  NODE_SECURITY_RELEASE_TABLE,
  DoctorCheck,
} from '../../src/doctor/index';

describe('Doctor', () => {
  let checks: DoctorCheck[];

  beforeAll(async () => {
    checks = await runDoctorChecks(process.cwd());
  });

  it('should return an array of checks', () => {
    expect(Array.isArray(checks)).toBe(true);
    expect(checks.length).toBeGreaterThan(0);
  });

  it('should have valid status values for all checks', () => {
    for (const check of checks) {
      expect(['ok', 'warn', 'error']).toContain(check.status);
      expect(check.name).toBeTruthy();
      expect(check.message).toBeTruthy();
    }
  });

  it('should pass Node.js version check', () => {
    const nodeCheck = checks.find(c => c.name === 'Node.js version');
    expect(nodeCheck).toBeDefined();
    // Both CLI and Cowork require Node.js >= 22.23.4. Maintained series (22, 24, 26)
    // below their October 2026 security patch return 'warn' (not 'error'); >= patch
    // returns 'ok'. Only unsupported series (< 22) return 'error'.
    expect(['ok', 'warn']).toContain(nodeCheck!.status);
    expect(nodeCheck!.message).not.toContain('>= 18');
    expect(nodeCheck!.message).not.toContain('>= 20');
    expect(nodeCheck!.message).toContain('>= 22.23.4');
  });

  describe('checkNodeVersion (>=22.23.4 minimum + October 2026 security advisory)', () => {
    it('exports a dated and sourced security release table without network usage', () => {
      expect(NODE_SECURITY_RELEASE_TABLE).toBeDefined();
      expect(NODE_SECURITY_RELEASE_TABLE.publishedAt).toBe('2026-10-21');
      expect(NODE_SECURITY_RELEASE_TABLE.advisoryUrl).toBe(
        'https://nodejs.org/en/blog/vulnerability/october-2026-security-releases'
      );
      expect(NODE_SECURITY_RELEASE_TABLE.minimumSupportedVersion).toBe('22.23.4');
      expect(NODE_SECURITY_RELEASE_TABLE.maintainedSeries[22].minimumSafeVersion).toBe('22.23.4');
      expect(NODE_SECURITY_RELEASE_TABLE.maintainedSeries[24].minimumSafeVersion).toBe('24.22.1');
      expect(NODE_SECURITY_RELEASE_TABLE.maintainedSeries[26].minimumSafeVersion).toBe('26.12.1');
    });

    it.each(['v18.19.1', 'v19.9.0', 'v20.0.0', 'v20.20.2', 'v21.7.3'])(
      'fails with status=error on unsupported Node %s (< 22)',
      version => {
        const result = checkNodeVersion(version);
        expect(result.status).toBe('error');
        expect(result.message).toContain('>= 22.23.4');
      }
    );

    it.each([
      ['v22.0.0', '22.23.4'],
      ['v22.12.0', '22.23.4'],
      ['v22.23.3', '22.23.4'],
      ['v24.0.0', '24.22.1'],
      ['v24.14.1', '24.22.1'],
      ['v24.22.0', '24.22.1'],
      ['v26.0.0', '26.12.1'],
      ['v26.12.0', '26.12.1'],
    ])(
      'warns (status=warn, not error) when maintained Node %s is below security patch %s',
      (version, expectedPatch) => {
        const result = checkNodeVersion(version);
        expect(result.status).toBe('warn');
        expect(result.message).toContain(expectedPatch);
        expect(result.message).toContain('2026-10-21');
        expect(result.message).toContain(
          'https://nodejs.org/en/blog/vulnerability/october-2026-security-releases'
        );
      }
    );

    it.each(['v22.23.4', 'v22.24.0', 'v23.0.0', 'v24.22.1', 'v24.23.0', 'v26.12.1', 'v26.13.0'])(
      'passes with status=ok on patched or newer Node %s',
      version => {
        const result = checkNodeVersion(version);
        expect(result.status).toBe('ok');
        expect(result.message).toContain('>= 22.23.4');
      }
    );
  });

  it('should detect git in a git repo', () => {
    const gitCheck = checks.find(c => c.name === 'Git');
    expect(gitCheck).toBeDefined();
    expect(['ok', 'warn']).toContain(gitCheck!.status);
    if (gitCheck!.status === 'ok') {
      expect(gitCheck!.message).toContain('git repo');
    } else {
      expect(gitCheck!.message).toContain('not inside a git repo');
    }
  });

  it('should check API keys', () => {
    const apiChecks = checks.filter(c => c.name.startsWith('API key:'));
    expect(apiChecks.length).toBe(4);
    expect(apiChecks.some(c => c.name.includes('GEMINI_API_KEY / GOOGLE_API_KEY'))).toBe(true);
    for (const check of apiChecks.filter(c => c.message.startsWith('not set'))) {
      expect(check.status).toBe('ok');
      expect(check.message).toContain('optional');
    }
  });

  it('does not warn when the unused legacy project config is absent', () => {
    const configCheck = checks.find(c => c.name === '.codebuddy/config.json (legacy)');
    expect(configCheck).toBeDefined();
    expect(configCheck!.status).toBe('ok');
    if (configCheck!.message.startsWith('not present')) {
      expect(configCheck!.message).toContain('optional');
      expect(configCheck!.message).toContain('settings.json');
    }
  });

  it('explains the impact of optional dependencies that are absent', () => {
    const optionalDependencies = checks.filter(c =>
      c.status === 'warn' && ['ripgrep (rg)', 'sox (voice input)', 'RTK (token compressor)', 'ICM (infinite context memory)'].includes(c.name)
    );
    for (const check of optionalDependencies) {
      expect(check.message).toContain('optional');
      expect(check.message).toContain('install');
    }
  });

  it('should check disk space', () => {
    const diskCheck = checks.find(c => c.name === 'Disk space');
    expect(diskCheck).toBeDefined();
    expect(['ok', 'warn']).toContain(diskCheck!.status);
  });
});
