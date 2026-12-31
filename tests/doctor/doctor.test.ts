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

  describe('checkNodeVersion (>=22.23.4 minimum + the last security advisory of each series)', () => {
    it.each([
      [22, '22.24.0', '2026-12-07', 'december-2026-security-releases'],
      [24, '24.24.0', '2026-12-07', 'december-2026-security-releases'],
      [26, '26.15.1', '2026-12-17', 'december-2026-json-parse-vulnerability'],
    ] as const)('has a dated and sourced security release for Node %i: %s', (major, version, releasedAt, advisory) => {
      const series = NODE_SECURITY_RELEASE_TABLE.maintainedSeries[major];
      expect(series).toMatchObject({ major, minimumSafeVersion: version, releasedAt });
      expect(series.minimumSafeTuple.join('.')).toBe(version);
      expect(series.advisoryUrl).toBe(`https://nodejs.org/en/blog/vulnerability/${advisory}`);
      expect(NODE_SECURITY_RELEASE_TABLE.minimumSupportedVersion).toBe('22.23.4');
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
      ['v22.0.0', '22.24.0', '2026-12-07', 'december-2026-security-releases'],
      ['v22.23.3', '22.24.0', '2026-12-07', 'december-2026-security-releases'],
      ['v22.23.5', '22.24.0', '2026-12-07', 'december-2026-security-releases'],
      ['v24.0.0', '24.24.0', '2026-12-07', 'december-2026-security-releases'],
      ['v24.23.0', '24.24.0', '2026-12-07', 'december-2026-security-releases'],
      ['v26.0.0', '26.15.1', '2026-12-17', 'december-2026-json-parse-vulnerability'],
      ['v26.12.1', '26.15.1', '2026-12-17', 'december-2026-json-parse-vulnerability'],
      ['v26.15.0', '26.15.1', '2026-12-17', 'december-2026-json-parse-vulnerability'],
    ])(
      'warns (status=warn, not error) when maintained Node %s is below security patch %s',
      (version, expectedPatch, releasedAt, advisory) => {
        const result = checkNodeVersion(version);
        expect(result.status).toBe('warn');
        expect(result.message).toContain(`v${expectedPatch} `);
        expect(result.message).toContain(
          `${releasedAt}: https://nodejs.org/en/blog/vulnerability/${advisory})`
        );
      }
    );

    it.each(['v22.24.0', 'v22.24.1', 'v23.0.0', 'v24.24.0', 'v24.25.0', 'v26.15.1', 'v26.16.0'])(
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

describe('local provider diagnostics', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function readiness(id: string, models?: string[], offline = false) {
    vi.stubEnv('CODEBUDDY_PROVIDER', id);
    vi.stubEnv('OLLAMA_HOST', undefined);
    vi.stubEnv('LMSTUDIO_HOST', undefined);
    const detection = await import('../../src/wizard/environment-detection.js');
    vi.spyOn(detection, 'detectEnvironment').mockResolvedValue({
      ready: false,
      capabilities: [{
        id, kind: 'local', label: id, available: false, free: true,
        detail: models ? 'running' : 'not running', models,
      }],
    });
    const results = await runDoctorChecks(process.cwd(), { offline, noSubprocess: true });
    return results.find(check => check.name === 'AI provider ready');
  }

  it.each(['ollama', 'lmstudio'])('distinguishes configured but unreachable %s', async id => {
    const check = await readiness(id);
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain(id);
    expect(check?.message).toContain('unreachable');
    expect(check?.fix).toBeUndefined();
  });

  it('does not claim the server is unreachable when offline', async () => {
    expect((await readiness('ollama', undefined, true))?.message).toContain('not probed');
  });

  it('distinguishes an empty model list from an unavailable server', async () => {
    expect((await readiness('lmstudio', []))?.message).toContain('no model');
  });
});
