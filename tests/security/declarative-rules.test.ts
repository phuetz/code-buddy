import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { analyzeShellCommand } from '../../src/security/command-analysis.js';
import {
  checkDeclarativePermission,
  clearPermissionsCache,
  explainDeclarativePermissionFromPermissions,
  type DeclarativePermissions,
} from '../../src/security/declarative-rules.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Fixture repositories are the operator's own (audit 2026-10-21, finding 1).
trustProjectFixtures();

function decide(command: string, permissions: DeclarativePermissions, shell?: 'sh' | 'cmd') {
  return explainDeclarativePermissionFromPermissions(
    'Bash',
    { command },
    permissions,
    '/workspace',
    shell ? analyzeShellCommand(command, '/workspace', shell) : undefined
  );
}

function expectAsk(command: string, permissions: DeclarativePermissions) {
  expect(decide(command, permissions).decision).toBe('ask');
  for (const shell of ['sh', 'cmd'] as const) {
    expect(decide(command, permissions, shell).decision, `${shell}: ${command}`).toBe('ask');
  }
}

describe('declarative permission rules', () => {
  afterEach(() => {
    clearPermissionsCache();
  });

  describe('compound Bash commands', () => {
    it('requires every command in a chain to be explicitly allowed', () => {
      const permissions = { allow: ['Bash(git status*)'] };

      expectAsk('git status && printf safe', permissions);
      expectAsk('git status || printf safe', permissions);
      expectAsk('git status; printf safe', permissions);
      expectAsk('git status\nprintf safe', permissions);
    });

    it('allows a chain when every command has a matching allow rule', () => {
      const permissions = {
        allow: ['Bash(git status*)', 'Bash(printf safe)'],
      };

      const command = 'git status && printf safe';
      expect(decide(command, permissions, 'sh').decision).toBe('allow');
      expect(decide(command, permissions, 'cmd').decision).toBe('ask');

      const portable = 'git status && echo safe';
      expectAsk(portable, permissions);
      const both = { allow: ['Bash(git status*)', 'Bash(echo safe)'] };
      expect(decide(portable, both)).toEqual({ decision: 'allow', matchedRule: 'Bash(git status*)' });
      expect(decide(portable, both, 'sh').decision).toBe('allow');
      expect(decide(portable, both, 'cmd').decision).toBe('allow');
    });

    it('does not let a pipe inherit the permission of its first command', () => {
      const permissions = { allow: ['Bash(git status*)'] };

      expectAsk('git status | bash', permissions);
    });

    it('does not split control-operator text inside quotes', () => {
      const permissions = { allow: ['Bash(echo *)'] };

      const command = 'echo "safe | still text && no command"';
      expect(decide(command, permissions, 'sh').decision).toBe('allow');
      expect(decide(command, permissions, 'cmd').decision).toBe('ask');
      const portable = 'echo "safe text"';
      expect(decide(portable, permissions)).toEqual({ decision: 'allow', matchedRule: 'Bash(echo *)' });
      expect(decide(portable, permissions, 'cmd').decision).toBe('allow');
    });
  });

  describe('shell substitutions', () => {
    it.each(['echo $(printf injected)', 'echo `printf injected`', 'cat <(printf injected)'])(
      'never auto-allows executable substitution: %s',
      (command) => {
        expectAsk(command, { allow: ['Bash(*)'] });
      }
    );

    it('keeps substitution-looking text literal inside single quotes', () => {
      const permissions = { allow: ['Bash(echo *)'] };
      const command = "echo '$(printf literal)'";
      expect(decide(command, permissions, 'sh').decision).toBe('allow');
      expect(decide(command, permissions, 'cmd').decision).toBe('ask');
      const portable = 'echo "literal (text)"';
      expect(decide(portable, permissions)).toEqual({ decision: 'allow', matchedRule: 'Bash(echo *)' });
      expect(decide(portable, permissions, 'cmd').decision).toBe('allow');
    });

    it('applies deny rules to commands nested in substitutions', () => {
      const result = decide('echo $(rm -rf /tmp/codebuddy-sentinel)', {
        allow: ['Bash(*)'],
        deny: ['Bash(rm *)'],
      });

      expect(result).toEqual({ decision: 'deny', matchedRule: 'Bash(rm *)' });
    });
  });

  describe('strict deny precedence', () => {
    it('denies the whole chain when any segment matches a deny rule', () => {
      const result = decide('echo safe | rm -rf /tmp/codebuddy-sentinel', {
        allow: ['Bash(*)'],
        deny: ['Bash(rm *)'],
      });

      expect(result).toEqual({ decision: 'deny', matchedRule: 'Bash(rm *)' });
    });

    it('checks deny rules against the raw command before splitting it', () => {
      const result = decide('git status && echo safe', {
        allow: ['Bash(git status)', 'Bash(echo safe)'],
        deny: ['Bash(git status && *)'],
      });

      expect(result).toEqual({ decision: 'deny', matchedRule: 'Bash(git status && *)' });
    });
  });

  it('resolves project-relative path rules against the supplied project root', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'codebuddy-declarative-rules-'));
    const settingsDir = join(projectRoot, '.codebuddy');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: ['Read(/src/**)'],
          deny: ['Read(/src/private/**)'],
        },
      })
    );

    try {
      expect(
        checkDeclarativePermission(
          'Read',
          { file_path: join(projectRoot, 'src', 'index.ts') },
          projectRoot
        )
      ).toBe('allow');
      expect(
        checkDeclarativePermission(
          'Read',
          { file_path: join(projectRoot, 'src', 'private', 'secret.ts') },
          projectRoot
        )
      ).toBe('deny');
      expect(
        checkDeclarativePermission(
          'Read',
          { file_path: join(projectRoot, 'outside.ts') },
          projectRoot
        )
      ).toBe('ask');
    } finally {
      clearPermissionsCache();
      rmSync(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
