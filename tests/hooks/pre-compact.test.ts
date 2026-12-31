import { getTrustFolderManager, resetTrustFolderManager } from '../../src/security/trust-folders.js';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { UserHooksManager } from '../../src/hooks/user-hooks.js';
import { tmpdir as osTmpdirForTests } from 'node:os';
import { realpathSync as fsRealpathForTmp } from 'node:fs';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Fixture repositories are the operator's own (audit 2026-10-21, finding 1).
trustProjectFixtures();

describe('COMPACT1 — user pre_compact hook contract', () => {
  it('uses the existing hooks.json command format and sends JSON on stdin', () => {
    const workDir = fsRealpathForTmp(fs.mkdtempSync(path.join(osTmpdirForTests(), 'compact1-test-')));
    getTrustFolderManager().trustFolder(workDir);
    try {
      const script = path.join(workDir, 'stdin-hook.cjs');
      fs.writeFileSync(script, [
        "const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));",
        "process.stdout.write(`${input.reason}:${input.tokensBefore}`);",
      ].join('\n'));
      fs.mkdirSync(path.join(workDir, '.codebuddy'), { recursive: true });
      fs.writeFileSync(path.join(workDir, '.codebuddy', 'hooks.json'), JSON.stringify({
        hooks: {
          pre_compact: [{ type: 'command', command: `node ${script}` }],
        },
      }));

      const manager = new UserHooksManager(workDir);
      const preserved = manager.runPreCompact({
        reason: 'manual',
        tokensBefore: 123,
        messagesBefore: 8,
      });

      expect(preserved).toBe('manual:123');
    } finally {
      resetTrustFolderManager();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  // A hook that does not read stdin may exit before Node has written the
  // payload: spawnSync then reports EPIPE next to status 0 and full stdout.
  // A payload larger than the pipe buffer (64 KiB on Linux) makes the race
  // deterministic. Only a clean exit may excuse EPIPE.
  describe('hooks that do not read stdin', () => {
    const largePayload = {
      reason: 'manual', tokensBefore: 1, messagesBefore: 1, padding: 'x'.repeat(1 << 20),
    } as unknown as Parameters<UserHooksManager['runPreCompact']>[0];

    function managerFor(command: string, timeout?: number): { manager: UserHooksManager; workDir: string } {
      const workDir = fsRealpathForTmp(fs.mkdtempSync(path.join(osTmpdirForTests(), 'compact1-epipe-')));
      getTrustFolderManager().trustFolder(workDir);
      fs.mkdirSync(path.join(workDir, '.codebuddy'), { recursive: true });
      fs.writeFileSync(path.join(workDir, '.codebuddy', 'hooks.json'), JSON.stringify({
        hooks: { pre_compact: [{ type: 'command', command, ...(timeout ? { timeout } : {}) }] },
      }));
      return { manager: new UserHooksManager(workDir), workDir };
    }

    function run(command: string, timeout?: number): string | undefined {
      const { manager, workDir } = managerFor(command, timeout);
      try {
        return manager.runPreCompact(largePayload);
      } finally {
        resetTrustFolderManager();
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }

    it('keeps the output of a hook that exits 0 without reading stdin', () => {
      expect(run(process.platform === 'win32' ? 'echo kept' : 'printf kept')).toBe('kept');
    });

    it('still rejects a hook that exits non-zero without reading stdin', () => {
      expect(run(process.platform === 'win32' ? 'echo partial & exit /b 1' : 'printf partial; exit 1')).toBeUndefined();
    });

    it('still rejects a hook stopped by its timeout without reading stdin', () => {
      expect(run(process.platform === 'win32'
        ? 'node -e "setTimeout(() => console.log(1), 3000)"'
        : 'exec 0<&-; sleep 5; printf late', 200)).toBeUndefined();
    });
  });
});
