import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runConsolidatedSecurityAudit } from '../../src/security/consolidated-audit.js';
import { matchAllDangerousPatterns } from '../../src/security/dangerous-patterns.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import { SecurityAuditor } from '../../src/security/security-audit.js';
import { scanFileForSecrets, SECRET_PATTERNS } from '../../src/security/secrets-detector.js';

// Built at run time so no token-like text is committed.
const token = `ghp_${'a1B2'.repeat(9)}`;

describe('security checks reach what they name', () => {
  let dir: string;
  beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-reach-'))); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it.each([
    'cat<.env;a.test.ts', 'secret=1;a.test.ts', 'cat .env.test.local', 'cat ~/.password;b.spec.js',
  ])('a test file name does not hide the rest of the command: %s', (command) => {
    const engine = new PolicyEngine() as unknown as { isSecretsOrDeployment(detail: object): boolean };
    expect(engine.isSecretsOrDeployment({ command })).toBe(true);
  });

  it.each(['npx vitest run "tests/token-counter.test.ts"', "npx vitest run 'src/password.spec.ts'", 'npx vitest run tests/token-counter.test.ts', 'cat a.test.ts;cat src/key-map.spec.js'])(
    'a test file name alone is not a credential: %s', (command) => {
      const engine = new PolicyEngine() as unknown as { isSecretsOrDeployment(detail: object): boolean };
      expect(engine.isSecretsOrDeployment({ command })).toBe(false);
    });

  it.each(['rm -rf / && echo ok', 'rm -rf / 2>/dev/null', 'rm -rf /*', 'rm -rf ~/*;ls', 'rm -rf $HOME tmp'])(
    'recursive delete of the root or home is critical wherever it sits: %s', (command) => {
      expect(matchAllDangerousPatterns(command, 'bash').map((p) => p.name)).toContain('rm-rf-root');
    });

  it.each(['rm -rf /tmp/x && ls', 'rm -rf ~/project/dist', 'rm -rf ./*'])('not a root delete: %s', (command) => {
    expect(matchAllDangerousPatterns(command, 'bash').map((p) => p.name)).not.toContain('rm-rf-root');
  });

  it.runIf(process.platform !== 'win32')('the audit fix closes the credentials folder', async () => {
    const credentials = path.join(dir, 'credentials');
    fs.mkdirSync(credentials);
    fs.chmodSync(credentials, 0o755);
    const auditor = new SecurityAuditor({ credentialsPath: credentials });
    await (auditor as unknown as { checkCredentials(): Promise<void> }).checkCredentials();
    const findings = (auditor as unknown as { findings: never[] }).findings;
    await auditor.fix({ findings } as never);
    expect(fs.statSync(credentials).mode & 0o777).toBe(0o700);
  });

  it.runIf(process.platform !== 'win32')('the audit fix leaves the target of a link alone', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.chmodSync(elsewhere, 0o755);
    fs.symlinkSync(elsewhere, path.join(dir, 'credentials'));
    const auditor = new SecurityAuditor({ credentialsPath: path.join(dir, 'credentials') });
    await (auditor as unknown as { checkCredentials(): Promise<void> }).checkCredentials();
    const findings = (auditor as unknown as { findings: never[] }).findings;
    const result = await auditor.fix({ findings } as never);
    expect(fs.statSync(elsewhere).mode & 0o777).toBe(0o755);
    expect(result.errors.join()).toContain('link');
  });

  it.runIf(process.platform !== 'win32')('leaves a folder below a linked parent unchanged', async () => {
    const folder = path.join(dir, 'profile', 'credentials');
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o755);
    fs.symlinkSync(path.dirname(folder), path.join(dir, 'alias'));
    const auditor = new SecurityAuditor({ credentialsPath: path.join(dir, 'alias', 'credentials') });
    await (auditor as unknown as { checkCredentials(): Promise<void> }).checkCredentials();
    const findings = (auditor as unknown as { findings: never[] }).findings;
    const result = await auditor.fix({ findings } as never);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o755);
    expect(result.fixed).toBe(0);
    expect(result.errors.join()).toContain('link');
  });

  it('the consolidated audit reads a skill file placed directly in skills/', () => {
    const skills = path.join(dir, 'profile', 'skills');
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(path.join(dir, 'project'));
    fs.writeFileSync(path.join(skills, 'SKILL.md'), '# Notes\n\nSay hello.\n');
    const report = runConsolidatedSecurityAudit({ profileDir: path.join(dir, 'profile'), projectDir: path.join(dir, 'project') });
    expect(JSON.stringify(report.findings)).not.toMatch(/was not reported as clean|could not be scanned|Skill/);
  });

  it.runIf(process.platform !== 'win32')('the consolidated audit names a special file as such', () => {
    const skills = path.join(dir, 'profile', 'skills');
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(path.join(dir, 'project'));
    execFileSync('mkfifo', [path.join(skills, 'SKILL.md')]);
    const report = runConsolidatedSecurityAudit({ profileDir: path.join(dir, 'profile'), projectDir: path.join(dir, 'project') });
    expect(JSON.stringify(report.findings)).toContain('non-regular file');
    expect(JSON.stringify(report.findings)).not.toContain('was not reported as clean');
  });

  it('checks only the captured value when the full match includes a fixture label', () => {
    const file = path.join(dir, 'labels.ts');
    fs.writeFileSync(file, 'sample: ordinary\nsample: example');
    // The built-in patterns do not currently capture a label of this kind.
    SECRET_PATTERNS.push({
      type: 'generic_secret', pattern: /sample: (\w+)/, severity: 'low',
      description: 'fixture label', suggestion: 'fixture',
    });
    try {
      expect(scanFileForSecrets(file).map((finding) => finding.line)).toEqual([1]);
    } finally {
      SECRET_PATTERNS.pop();
    }
  });

  it('filters an example on the value itself, and reads every value of a line', () => {
    const file = path.join(dir, 'aws.ts');
    const key = 'Zr8kQ2mN'.repeat(5);
    const ghp = (body: string) => `ghp_${body.repeat(36).slice(0, 36)}`;
    fs.writeFileSync(file, [
      `aws_secret_access_key = "${key}" # example`,
      `const test = ["${ghp('example')}", "${ghp('a1B2')}"];`,
    ].join('\n'));
    expect(scanFileForSecrets(file).map((f) => f.line)).toEqual([1, 2]);
  });

  it('scans commented lines and lines that mention a test', () => {
    const file = path.join(dir, 'config.ts');
    fs.writeFileSync(file, [
      `// old = "${token}"`,
      'const db = "postgres://admin:Zr8kQ2@db.test.corp/app";',
      `const t = "${token}"; // used by the test server`,
      '// password = "example-password"',
    ].join('\n'));
    expect(scanFileForSecrets(file).map((f) => f.line)).toEqual([1, 2, 3]);
  });
});
