import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditLogger } from '../../src/security/audit-logger.js';
import { readApprovalHistory } from '../../src/security/approval-history.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { removeTestDir } from '../helpers/tmp.js';

type Resettable = { instance: ConfirmationService | undefined };

describe('approval history reads what the confirmation gates really write', () => {
  const originalIsTTY = process.stdin.isTTY;
  let dir: string;
  let service: ConfirmationService;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-history-'));
    auditLogger.init({ logDir: dir, sessionId: 'session-test' });
    (ConfirmationService as unknown as Resettable).instance = undefined;
    service = ConfirmationService.getInstance();
  });

  afterEach(() => {
    service.dispose();
    (ConfirmationService as unknown as Resettable).instance = undefined;
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    removeTestDir(dir);
  });

  it('round-trips a granted and a denied decision through the real audit file', async () => {
    const granted = await service.requestConfirmation({ operation: 'write_file', filename: 'notes.txt', riskLevel: 'low' }, 'file');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const denied = await service.requestConfirmation({ operation: 'Run command outside the workspace sandbox', filename: 'npm publish', riskLevel: 'high' }, 'bash');
    expect(granted.confirmed).toBe(true);
    expect(denied.confirmed).toBe(false);

    const history = readApprovalHistory({ directory: dir });

    expect(history.files).toHaveLength(1);
    expect(history.entries).toHaveLength(2);
    expect(history.entries[0]).toMatchObject({
      decision: 'denied',
      gate: 'no-interactive-terminal',
      target: 'npm publish',
      operation: 'Run command outside the workspace sandbox',
      deterministic: true,
      sessionId: 'session-test',
    });
    expect(history.entries[1]).toMatchObject({ decision: 'granted', gate: 'policy-engine', target: 'notes.txt' });
    expect(readApprovalHistory({ directory: dir, decision: 'granted' }).entries).toHaveLength(1);
  });
});
