import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PolicyEngine, SECRET_OR_DEPLOYMENT_APPROVAL_REASON, type Capability } from '../../src/security/policy-engine.js';
import { ViewFileTool } from '../../src/tools/registry/text-editor-tools.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';
import { safeGitCommand } from '../../src/utils/git-safety.js';

describe('PolicyEngine', () => {
  let policyEngine: PolicyEngine;

  beforeEach(() => {
    policyEngine = PolicyEngine.getInstance();
    policyEngine.releaseKillSwitch();
  });

  afterEach(() => {
    policyEngine.releaseKillSwitch();
  });

  it('does not mistake the macOS /private system prefix for a secret path', ({ onTestFinished }) => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    onTestFinished(() => { platform.mockRestore(); });
    // /private/var/folders/… is the realpath of $TMPDIR on macOS
    expect(
      policyEngine.evaluate({
        capability: 'shell:safe',
        risk: 'low',
        detail: { command: 'pwd', path: '/private/var/folders/df/x/T/work' },
      }).decision,
    ).toBe('allow');
    // a genuinely secret-looking path still needs approval
    expect(
      policyEngine.evaluate({
        capability: 'shell:safe',
        risk: 'low',
        detail: { command: 'pwd', path: '/home/u/private-keys' },
      }).decision,
    ).toBe('needs_approval');
  });

  it('only exempts canonical macOS temporary prefixes in paths and command arguments', () => {
    const decide = (detail: Record<string, string>) =>
      policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail }).decision;
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      for (const file of ['/private/tmp/out', '/private/var/folders/ab/cd/T/file']) {
        expect(decide({ path: file })).toBe('allow');
        expect(decide({ command: `ls ${file}`, cwd: '/Users/u/repo' })).toBe('allow');
      }
      for (const file of [
        '/private/etc/hosts', '/private/var/log/file', '/private/tmp2/file', '/private/tmp/../etc/file',
        '/home/u/private-keys', '/home/u/private/tmp/file', './private/tmp/file', '/private/tmp/private/file',
        '/private/tmp/.env', '/private/var/folders/a/token', '/Private/tmp/file',
      ]) {
        expect.soft(decide({ path: file }), file).toBe('needs_approval');
        expect.soft(decide({ command: `ls "${file}"`, cwd: '/home/u' }), file).toBe('needs_approval');
      }
      expect(decide({ command: 'ls "/home/u"/private/tmp/file' })).toBe('needs_approval');
      expect(decide({ command: 'ls /home/private/tmp/file', cwd: '/home/private' })).toBe('needs_approval');
      expect(decide({ command: 'ls /private/tmp/file && echo deploy' })).toBe('needs_approval');
      for (const os of ['linux', 'win32'] as const) {
        platform.mockReturnValue(os);
        expect(decide({ command: 'ls /private/tmp/file' })).toBe('needs_approval');
        expect(decide({ path: '/private/tmp/file' })).toBe('needs_approval');
      }
    } finally { platform.mockRestore(); }
  });

  it.each([
    "cat /private/tmp/'..'/etc/hosts", 'cat /private/tmp/".."/etc/hosts',
    'cat /private/tmp/\\../etc/hosts', "cat /private/tmp/''../etc/hosts",
    'cat "/private/tmp/".."/etc/hosts"', "ls /private/var/folders/'..'/'..'/etc",
    'ls /private/tmp/..>out.txt', 'ls /private/tmp/..>/dev/null',
    'echo $(ls /private/tmp/..)', 'cat /private/tmp/$(echo ..)/etc/hosts',
    'ls "/private/tmp/out"', "ls '/private/tmp/out'", 'ls /private/tmp/out a/./b',
    'ls /private/tmp/out ../other', 'ls /private/tmp/out 2>/dev/null',
    'ls /private/tmp/out && pwd', 'ls /private/tmp/out\n', 'ls /private/tmp/out; pwd',
    ...Array.from('"`\'\\$(){}[]<>*?~&|#=\r', ch => `ls /private/tmp/out x${ch}y`),
  ])('checks the complete unmodified Darwin command %j', command => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      expect(policyEngine.evaluate({
        capability: 'shell:safe', risk: 'low', detail: { command, cwd: '/private/tmp/work' },
      }).decision).toBe('needs_approval');
    } finally { platform.mockRestore(); }
  });

  it('keeps the warning for a symbolic link under the Darwin temporary prefix', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(file =>
      ({ isSymbolicLink: () => file === '/private/tmp/link' }) as fs.Stats);
    try {
      expect(policyEngine.evaluate({
        capability: 'shell:safe', risk: 'low', detail: { command: 'ls /private/tmp/link/child' },
      }).decision).toBe('needs_approval');
    } finally { stat.mockRestore(); platform.mockRestore(); }
  });

  it.each([
    ['cat /.env', '/.'], ['cat /etc/.env', '/etc/.'],
    ['ls /home/private-keys/file', '/home/private-keys'],
    ['ls C:\\private-keys\\file', 'C:\\private-keys'],
  ])('preserves sensitive words in %s with cwd %s', (command, cwd) => {
    expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail: { command, cwd } }).decision)
      .toBe('needs_approval');
  });

  it.each(['cat /etc/.env', 'cat /secret/a', 'ls /private/etc/hosts'])(
    'retains word separators at the filesystem root for %s', command => {
      for (const detail of [{ command, cwd: '/' }, { command, path: '/' }]) {
        expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail }).decision).toBe('needs_approval');
      }
    },
  );

  it.each(['/private/tmp/', '/tmp/'])('checks siblings under the Darwin alias %s', root => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      for (const [command, name] of [
        ['ls /private/tmp/private/file', 'priv'], ['cat /private/tmp/secret/notes.txt', 'sec'],
      ] as const) {
        expect.soft(policyEngine.evaluate({ capability: 'shell:safe', risk: 'low',
          detail: { command, cwd: root + name } }).decision).toBe('needs_approval');
      }
    } finally { platform.mockRestore(); }
  });

  it.each([
    ['node /workspace/secret.js', '/workspace/sec'], ['ls /workspace/private', '/workspace/priv'],
    ['cat /private/etc/hosts', '/p'], ['cat /etc/.env', '/etc/.e'],
    ['ls C:\\private-keys\\file', 'C:\\priv'],
    ['ls /other/tmp/token-ws/file', '/tmp/token-ws'],
    ['ls "/tmp/token-ws/file"', '/tmp/token-ws'],
    ['ls /tmp/token-ws/file && pwd', '/tmp/token-ws'],
    ['ls /tmp/token-ws/file x\\ y', '/tmp/token-ws'],
    ['ls /tmp/token-ws/../file', '/tmp/token-ws'],
    ['ls /tmp/token-ws/secret.js', '/tmp/token-ws'],
    ['ls /tmp/token-ws/--release', '/tmp/token-ws'],
  ])('checks whole path components in %s (cwd %s)', (command, cwd) => {
    for (const detail of [{ command, cwd }, { command, path: cwd }]) {
      expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail }).decision).toBe('needs_approval');
    }
  });

  it('checks every prefix of every sensitive word on POSIX and Windows', () => {
    const words = ['secret', 'credential', 'token', 'key', 'password', 'private',
      'deploy', 'publish', 'release', 'prod', 'production', 'kube', 'docker'];
    for (const word of ['.env', ...words, ...words.filter(w => w !== 'key' && w !== 'prod').map(w => w + 's')]) {
      for (const root of ['/workspace/', 'C:\\workspace\\', 'C:/workspace/']) {
        const command = 'node ' + root + word + '.js';
        for (let length = 1; length <= word.length; length++) {
          for (const end of ['', root.slice(-1)]) {
            const cwd = root + word.slice(0, length) + end;
            expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail: { command, cwd } }).decision,
              JSON.stringify({ command, cwd })).toBe('needs_approval');
          }
        }
      }
    }
  });

  it.each([
    ['cat /tmp/token-ws/README.md', '/tmp/token-ws'],
    ['ls /tmp/token-ws', '/tmp/token-ws/'],
    ['node C:/Users/u/token-ws/app.js', 'C:/Users/u/token-ws'],
    ['node C:\\Users\\u\\token-ws\\app.js', 'C:/Users/u/token-ws/'],
    ['node C:/Users/u/token-ws/app.js', 'C:\\Users\\u\\token-ws'],
  ])('recognizes a complete workspace in %s (cwd %s)', (command, cwd) => {
    expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail: { command, cwd } }).decision)
      .toBe('allow');
  });

  it.each(['src/security/secret-files.ts', 'src/daemon/private-home-bootstrap.ts', 'src/keys.ts'])(
    'allows a checked peer code path %s only after every gate', (path) => {
      const detail = { path, fleetSafe: true, readOnly: true, scopeAuthorized: true, workspaceRestricted: true, secretFileChecked: true };
      expect(policyEngine.evaluate({ capability: 'peer:invoke', risk: 'low', detail }).decision).toBe('allow');
      for (const flag of ['fleetSafe', 'readOnly', 'scopeAuthorized', 'workspaceRestricted', 'secretFileChecked']) {
        expect(policyEngine.evaluate({ capability: 'peer:invoke', risk: 'low', detail: { ...detail, [flag]: false } }).decision).toBe('needs_approval');
      }
    },
  );

  it.each(['.env', 'secrets.json', 'id_ed25519'])('does not exempt the credential %s even with peer flags', (path) => {
    expect(policyEngine.evaluate({ capability: 'peer:invoke', risk: 'low', detail: {
      path, fleetSafe: true, readOnly: true, scopeAuthorized: true, workspaceRestricted: true, secretFileChecked: true,
    } }).decision).toBe('needs_approval');
  });

  it('should default to singleton instance', () => {
    const instance1 = PolicyEngine.getInstance();
    const instance2 = PolicyEngine.getInstance();
    expect(instance1).toBe(instance2);
  });

  it('should evaluate fs:read as allow', () => {
    const result = policyEngine.evaluate({
      capability: 'fs:read',
      risk: 'low',
    });
    expect(result.decision).toBe('allow');
  });

  it('should evaluate fs:write:scoped low risk as allow', () => {
    const result = policyEngine.evaluate({
      capability: 'fs:write:scoped',
      risk: 'low',
    });
    expect(result.decision).toBe('allow');
  });

  it('should evaluate fs:write:scoped medium/high risk as needs_approval', () => {
    const resultMedium = policyEngine.evaluate({
      capability: 'fs:write:scoped',
      risk: 'medium',
    });
    expect(resultMedium.decision).toBe('needs_approval');

    const resultHigh = policyEngine.evaluate({
      capability: 'fs:write:scoped',
      risk: 'high',
    });
    expect(resultHigh.decision).toBe('needs_approval');
  });

  it('should allow only explicitly low-risk shell operations', () => {
    const result = policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
    });
    expect(result.decision).toBe('allow');
  });

  it('should require approval for medium/high-risk shell operations', () => {
    expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'medium' }).decision)
      .toBe('needs_approval');
    expect(policyEngine.evaluate({ capability: 'shell:safe', risk: 'high' }).decision)
      .toBe('needs_approval');
  });

  it('should evaluate net:listed, fleet:listen, peer:invoke as needs_approval', () => {
    expect(policyEngine.evaluate({ capability: 'net:listed', risk: 'low' }).decision).toBe('needs_approval');
    expect(policyEngine.evaluate({ capability: 'fleet:listen', risk: 'low' }).decision).toBe('needs_approval');
    expect(policyEngine.evaluate({ capability: 'peer:invoke', risk: 'low' }).decision).toBe('needs_approval');
  });

  it('allows only the pre-authorized read-only peer tool profile in headless mode', () => {
    expect(policyEngine.evaluate({
      capability: 'peer:invoke',
      risk: 'low',
      detail: {
        fleetSafe: true,
        readOnly: true,
        scopeAuthorized: true,
        workspaceRestricted: true,
      },
    }).decision).toBe('allow');
    expect(policyEngine.evaluate({
      capability: 'peer:invoke',
      risk: 'low',
      detail: {
        fleetSafe: true,
        readOnly: false,
        scopeAuthorized: true,
        workspaceRestricted: true,
      },
    }).decision).toBe('needs_approval');
  });

  it('should evaluate unknown capabilities as needs_approval', () => {
    const result = policyEngine.evaluate({
      capability: 'fs:delete-system' as Capability,
      risk: 'high',
    });
    expect(result.decision).toBe('needs_approval');
    expect(result.reason).toContain('Unknown capability');
  });

  it('should block everything with deny when kill switch is engaged', () => {
    policyEngine.engageKillSwitch('Emergency termination');
    expect(policyEngine.isKilled()).toBe(true);

    const result = policyEngine.evaluate({
      capability: 'fs:read',
      risk: 'low',
    });
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('Kill switch engaged: Emergency termination');
  });

  it('should detect secrets or deployment and override to needs_approval', () => {
    const resultEnv = policyEngine.evaluate({
      capability: 'fs:read',
      risk: 'low',
      detail: { path: '/workspace/.env' },
    });
    expect(resultEnv.decision).toBe('needs_approval');

    const resultDeploy = policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: { command: 'npm run deploy' },
    });
    expect(resultDeploy.decision).toBe('needs_approval');
  });

  it('does not mistake a workspace or worktree path containing "release" or "prod" for a deployment command', () => {
    const result = policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: {
        command: 'cat README.md',
        path: '/home/user/DEV/cb-release-audit-2026-09-06',
      },
    });
    expect(result.decision).toBe('allow');

    const resultProd = policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: {
        command: 'git status',
        path: '/workspace/prod-deploy-branch',
      },
    });
    expect(resultProd.decision).toBe('allow');
  });

  it('does not treat a workspace directory passed as cwd as a secret path', () => {
    const result = policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: { command: 'node -v', cwd: '/tmp/my-token-app' },
    });
    expect(result.decision).toBe('allow');
  });

  it('does not flag ordinary words that merely contain a secret or deploy keyword', () => {
    const commands = [
      'node -e "console.log(Object.keys({a:1}).length)"',
      'python3 -c "print(\'reproduce\')"',
      'cargo build --release',
      './node_modules/.bin/vitest run tests/security/token-counter.test.ts',
    ];
    for (const command of commands) {
      const result = policyEngine.evaluate({
        capability: 'shell:safe',
        risk: 'low',
        detail: { command, cwd: '/tmp/my-token-app' },
      });
      expect(result.decision, command).toBe('allow');
    }
  });

  it('does not mistake the guarded Git prefix (empty credential helper) for a secret access', () => {
    // safeGitCommand prefixes every internal Git call with `-c credential.helper=`.
    const guarded = safeGitCommand('git status --porcelain');
    const result = policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: { command: guarded, cwd: '/tmp/ws' },
    });
    expect(result.decision, guarded).toBe('allow');

    // A helper that is actually set, or read, still asks.
    for (const command of ['git -c credential.helper=store fetch', 'git config credential.helper']) {
      const flagged = policyEngine.evaluate({
        capability: 'shell:safe',
        risk: 'low',
        detail: { command, cwd: '/tmp/ws' },
      });
      expect(flagged.decision, command).toBe('needs_approval');
    }
  });

  it('still flags a real secret word, a credential file and a deploy command', () => {
    expect(policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: { command: 'echo secret' },
    }).reason).toBe(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    expect(policyEngine.evaluate({
      capability: 'shell:safe',
      risk: 'low',
      detail: { command: 'npm run deploy' },
    }).reason).toBe(SECRET_OR_DEPLOYMENT_APPROVAL_REASON);
    expect(policyEngine.evaluate({
      capability: 'fs:read',
      risk: 'low',
      detail: { path: '/workspace/secrets.json' },
    }).decision).toBe('needs_approval');
  });

  describe('a file that view_file would show', () => {
    let root: string;
    let outside: string;
    beforeEach(() => {
      resetWorkspaceIsolation();
      const base = fs.realpathSync(makeTmpDir('mots-', repoScratchRoot(process.cwd())));
      root = path.join(base, 'projet');
      outside = path.join(base, 'autre');
      for (const [dir, names] of [[root, ['config/production.json', 'config/developpement.json', 'docker/release.txt', 'src/token.ts',
        'package.json', '.env', 'secrets.json', 'id_rsa']], [outside, ['production.json']]] as const) {
        for (const name of names) {
          fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
          fs.writeFileSync(path.join(dir, name), 'x');
        }
      }
      fs.symlinkSync(path.join(root, '.env'), path.join(root, 'config', 'key.json'));
      getWorkspaceIsolation({ workspaceRoot: root });
    });
    afterEach(async () => { resetWorkspaceIsolation(); await removeTmpDirAsync(path.dirname(root)); });
    const decide = (command: string, cwd: string | undefined = root) =>
      policyEngine.evaluate({ capability: 'shell:safe', risk: 'low', detail: { command, ...(cwd ? { cwd } : {}) } }).decision;

    it('is read by a plain command whatever its name', () => {
      for (const command of ['cat config/production.json', 'ls -la && cat package.json config/production.json config/developpement.json',
        'cat config/developpement.json; echo ---; cat config/production.json', 'head -n 5 docker/release.txt', 'cat src/token.ts 2>&1 | wc -l',
        // Forward slashes: in a shell, a backslash is an escape and not a plain word.
        `cat ${path.join(root, 'config/production.json').replaceAll('\\', '/')}`]) {
        expect(decide(command), command).toBe('allow');
      }
    });

    it('does not open what the rule protects', async () => {
      for (const command of [
        // Credentials, by name or through a link, and files of another project.
        'cat .env', 'cat secrets.json', 'cat config/key.json', 'cat package.json .env', `cat ${path.join(outside, 'production.json')}`, 'cat ../autre/production.json',
        // The name of a file excuses nothing else in the command.
        'cat config/production.json && npm run deploy', 'cat config/production.json; echo $TOKEN', 'cat config/production.json | docker load',
        'docker compose -f config/production.json up', 'node config/production.json', 'cp config/production.json /tmp/x', 'cat config/production.json > release.txt',
        // What cannot be checked: absent, another directory, expansion, substitution.
        'cat config/token.json', 'cd config && cat production.json', 'cat config/prod*.json; cat production.json', 'cat $(echo config/production.json)',
        'bash -c "cat config/production.json"', 'npm run deploy',
        // Anything else than plain reads side by side: the words of the command count.
        'cat() { node "$1"; }; cat config/production.json', 'alias cat=node; cat config/production.json', 'alias cat=node\ncat config/production.json',
        'bash -c "; cat config/production.json;"', 'bash -c "\ncat config/production.json\n"', 'c""d config && cat production.json', 'c\\d config && cat production.json',
        'ln -sf package.json config/production.json && cat config/production.json', 'rm a; cat config/production.json', 'node a.mjs | cat config/production.json',
        'node a.mjs & cat config/production.json', 'cat config/production.json &', '(cat config/production.json)', 'FOO=1 cat config/production.json',
        '! cat config/production.json', 'cat config/production.json # suite', 'docker push x', 'echo secret',
      ]) expect(decide(command), command).toBe('needs_approval');
      expect(decide('cat config/production.json', '')).toBe('needs_approval');
      // The comparison is the rule of view_file itself.
      for (const [name, shown] of [['config/production.json', true], ['src/token.ts', true], ['.env', false], ['secrets.json', false], ['config/key.json', false]] as const) {
        expect((await new ViewFileTool().execute({ path: path.join(root, name) }, { cwd: root })).success, name).toBe(shown);
      }
    });
  });
});
