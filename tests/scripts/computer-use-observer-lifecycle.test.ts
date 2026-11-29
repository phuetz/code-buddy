import { describe, expect, it, vi } from 'vitest';
import { captureDesktopEvidence, recoverDesktopApplication } from '../../scripts/qa/computer-use-observer-lifecycle.mjs';

describe('computer use observer lifecycle', () => {
  it('preserves a real screen and records an unavailable state without inventing a successful capture', async () => {
    const screen = vi.fn(), save = vi.fn();
    const result = await captureDesktopEvidence({ screen, save, state: vi.fn().mockRejectedValue(new Error('closed')) });
    expect(screen).toHaveBeenCalledOnce();
    expect(result).toEqual({ windowAvailable: false, observationError: 'Error: closed' });
    expect(save).toHaveBeenCalledWith(result);
  });
  it('does not swallow a failed screenshot', async () => {
    await expect(captureDesktopEvidence({ screen: vi.fn().mockRejectedValue(new Error('X11 lost')), save: vi.fn(), state: vi.fn() })).rejects.toThrow('X11 lost');
  });
  it('does not restart a working application', async () => {
    const start = vi.fn();
    expect(await recoverDesktopApplication({ running: () => true, probe: vi.fn(), start }, '09')).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });
  it('restores a closed application between cases, recording the recovery rather than a model success', async () => {
    const order: string[] = [], records: unknown[] = [];
    const deps = Object.fromEntries(['stop', 'start', 'attach', 'observe'].map(key => [key, async () => { order.push(key); }]));
    expect(await recoverDesktopApplication({ ...deps, running: () => false, record: (r: unknown) => records.push(structuredClone(r)) }, '09')).toBe(true);
    expect(order).toEqual(['stop', 'start', 'attach', 'observe']);
    expect(records).toMatchObject([{ beforeCase: '09', status: 'started' }, { beforeCase: '09', status: 'restored' }]);
  });
  it('records a recovery failure and refuses to continue without a verified observer', async () => {
    const record = vi.fn();
    await expect(recoverDesktopApplication({ running: () => true, probe: vi.fn().mockRejectedValue(new Error('closed socket')), stop: vi.fn(), start: vi.fn(), attach: vi.fn().mockRejectedValue(new Error('no page')), record }, '04')).rejects.toThrow('no page');
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ beforeCase: '04', status: 'failed', error: 'Error: no page' }));
  });
});
