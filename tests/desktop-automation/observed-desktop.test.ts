import { describe, expect, it, vi } from 'vitest';
import { ObservedDesktop, evaluateDesktopExpectation, type DesktopEvidence, type ObservedDesktopAction } from '../../src/desktop-automation/observed-desktop.js';
import { sameWindow, type WindowEvidence } from '../../src/desktop-automation/window-evidence.js';
import type { UIElement } from '../../src/desktop-automation/smart-snapshot.js';

const window: WindowEvidence = { handle: '42', pid: 10, title: 'Fixture', processStart: '123', executable: '/fixture', executableSha256: 'abc', bounds: { x: 0, y: 0, width: 800, height: 600 } };
const control = (ref: number, name: string, extra: Partial<UIElement> = {}): UIElement => ({
  ref, role: 'button', name, bounds: { x: ref * 10, y: 20, width: 20, height: 20 }, center: { x: ref * 10 + 10, y: 30 },
  visible: true, enabled: true, interactive: true, focused: false, attributes: { source: 'accessibility' }, ...extra,
});
const evidence = (id: string, elements: UIElement[], imageHash = 'pixels'): DesktopEvidence => ({
  id, capturedAt: 1000, window, image: 'base64', imageType: 'image/png', imageHash, imagePath: `${id}.png`, statePath: `${id}.json`,
  snapshot: { id, timestamp: new Date(1000), source: 'test', elements, elementMap: new Map(elements.map(e => [e.ref, e])), valid: true, ttl: 5000, screenSize: { width: 800, height: 600 }, accessibilityComplete: true },
});
const action = (extra: Partial<ObservedDesktopAction> = {}): ObservedDesktopAction => ({
  operation: 'click', observationId: 'before', name: 'Settings', role: 'button', expect: { kind: 'visible', role: 'text', name: 'Preferences' }, timeoutMs: 0, ...extra,
});
function fixture(after: DesktopEvidence, before = evidence('before', [control(1, 'Settings')])) {
  const capture = vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValue(after);
  const execute = vi.fn().mockResolvedValue({ success: true });
  const readWindow = vi.fn().mockResolvedValue(window);
  let now = 1000;
  const engine = new ObservedDesktop({ capture, execute, window: readWindow, sleep: async ms => { now += ms; }, now: () => now });
  return { engine, capture, execute, readWindow };
}

describe('observed desktop transitions', () => {
  it('clicks the actionable role, never an inert label with the same name, and verifies the effect', async () => {
    const before = evidence('before', [control(1, 'Settings', { role: 'text', interactive: false }), control(2, 'Settings')]);
    const after = evidence('after', [control(3, 'Preferences', { role: 'text', interactive: false })], 'changed');
    const f = fixture(after, before);
    await f.engine.observe();
    const result = await f.engine.act(action());
    expect(f.execute.mock.calls[0]?.[1]).toEqual(before.snapshot.elements[1]);
    expect(result).toMatchObject({ success: true, data: { observationId: 'after', transition: { inputExecuted: true, changeObserved: true, objective: 'verified', windowVerified: true } } });
    expect(result.data).toHaveProperty('screenshot', 'base64');
  });

  it('does not turn an executed click with no effect into a verified goal', async () => {
    const before = evidence('before', [control(1, 'Settings')]);
    const f = fixture({ ...before, id: 'after' }, before);
    await f.engine.observe();
    expect(await f.engine.act(action())).toMatchObject({ success: false, data: { transition: { inputExecuted: true, changeObserved: false, objective: 'failed' } } });
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(await f.engine.act(action())).toMatchObject({ success: false, error: expect.stringContaining('Stale') });
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a pre-existing predicate from an objective achieved by the input', async () => {
    const before = evidence('before', [control(1, 'Settings'), control(2, 'Preferences', { role: 'text', interactive: false })]);
    const f = fixture({ ...before, id: 'after', imageHash: 'unrelated tooltip changed' }, before);
    await f.engine.observe();
    const result = await f.engine.act(action());
    expect(result).toMatchObject({ data: { transition: {
      objective: 'verified', objectiveBefore: 'verified', objectiveTransition: 'already-satisfied',
    } } });
    expect(result.output).toContain('already satisfied before input');
  });

  it('rejects ambiguous names before sending any input', async () => {
    const before = evidence('before', [control(1, 'Settings'), control(2, 'Settings')]);
    const f = fixture(before, before);
    await f.engine.observe();
    expect(await f.engine.act(action())).toMatchObject({ success: false, error: expect.stringContaining('ambiguous') });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('rejects an inert ref and a ref moved after the observation', async () => {
    for (const moved of [false, true]) {
      const before = evidence('before', [control(1, 'Settings', moved ? {} : { role: 'text', interactive: false })]);
      const f = fixture(before, before);
      if (moved) f.capture.mockReset().mockResolvedValueOnce(before).mockResolvedValue(evidence('fresh', [control(2, 'Settings')]));
      await f.engine.observe();
      const result = await f.engine.act(action({ ref: 1, role: undefined, name: undefined }));
      expect(result.success).toBe(false);
      expect(f.execute).not.toHaveBeenCalled();
    }
  });

  it('uses a ref to disambiguate unchanged homonymous controls', async () => {
    const before = evidence('before', [control(1, 'Open'), control(2, 'Open')]);
    const f = fixture(evidence('after', [control(3, 'Preferences', { role: 'text' })]), before);
    await f.engine.observe();
    expect((await f.engine.act(action({ ref: 2, name: undefined, role: undefined }))).success).toBe(true);
    expect(f.execute.mock.calls[0]?.[1]).toEqual(before.snapshot.elements[1]);
  });

  it('invalidates a ref after navigation even if the same named button is at the same coordinates', async () => {
    const before = evidence('before', [control(1, 'Open'), control(2, 'Profile', { role: 'text', interactive: false })]);
    const fresh = evidence('fresh', [control(1, 'Open'), control(2, 'Billing', { role: 'text', interactive: false })]);
    const f = fixture(fresh, before);
    f.capture.mockReset().mockResolvedValueOnce(before).mockResolvedValue(fresh);
    await f.engine.observe();
    expect(await f.engine.act(action({ ref: 1, role: undefined, name: undefined }))).toMatchObject({ success: false, error: expect.stringContaining('UI state changed') });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('leaves input execution unknown when the backend throws after a possible partial effect', async () => {
    const f = fixture(evidence('after', []));
    f.execute.mockRejectedValue(new Error('Backend failed after mouse-down'));
    await f.engine.observe();
    expect(await f.engine.act(action())).toMatchObject({ success: false, data: { screenshot: 'base64', transition: { inputExecuted: null, objective: 'failed' } } });
  });

  it('checks pid/start/executable/handle/geometry, not merely the window title', async () => {
    for (const changed of [{ pid: 11 }, { processStart: '124' }, { executableSha256: 'def' }, { handle: '43' }, { bounds: { ...window.bounds, x: 1 } }]) {
      const f = fixture(evidence('after', []));
      f.readWindow.mockResolvedValue({ ...window, ...changed });
      await f.engine.observe();
      expect((await f.engine.act(action())).success).toBe(false);
      expect(f.execute).not.toHaveBeenCalled();
      expect(sameWindow(window, { ...window, ...changed })).toBe(false);
    }
  });

  it('refuses coordinates over an accessible button', async () => {
    const f = fixture(evidence('after', []));
    await f.engine.observe();
    const result = await f.engine.act(action({ name: undefined, role: undefined, x: 20, y: 30 }));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('accessible control') });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('requires a scroll target instead of using a pointer possibly outside the window', async () => {
    const f = fixture(evidence('after', []));
    await f.engine.observe();
    expect(await f.engine.act(action({ operation: 'scroll', name: undefined, role: undefined, deltaY: 400 })))
      .toMatchObject({ success: false, error: expect.stringContaining('Choose a role/name') });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('does not silently ignore a keyboard target or type after focus has changed', async () => {
    const before = evidence('before', [control(1, 'Search', { role: 'text-field', focused: true })]);
    const f = fixture(before, before);
    await f.engine.observe();
    expect(await f.engine.act(action({ operation: 'type', text: 'hello' })))
      .toMatchObject({ success: false, error: expect.stringContaining('current focus') });
    f.capture.mockResolvedValue(evidence('fresh', [control(2, 'Other', { role: 'text-field', focused: true })]));
    expect(await f.engine.act(action({ operation: 'type', role: undefined, name: undefined, text: 'hello' })))
      .toMatchObject({ success: false, error: expect.stringContaining('Focused control changed') });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('allows correction of arguments without replaying an input or losing a still-current observation', async () => {
    const f = fixture(evidence('after', [control(3, 'Preferences', { role: 'text' })]));
    await f.engine.observe();
    expect((await f.engine.act(action({ expect: undefined }))).success).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
    expect((await f.engine.act(action())).success).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps a visual-only goal unknown even when pixels changed', async () => {
    const f = fixture(evidence('after', [], 'new pixels'), evidence('before', []));
    await f.engine.observe();
    expect(await f.engine.act(action({ name: undefined, role: undefined, x: 100, y: 100, expect: { kind: 'visual', description: 'Counter is 1' } })))
      .toMatchObject({ data: { transition: { inputExecuted: true, changeObserved: true, objective: 'unknown' } } });
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('checks a real value instead of trusting a nearby success label', () => {
    const state = evidence('s', [control(1, 'Language', { role: 'dropdown', value: 'Français' }), control(2, 'Success: English selected')]);
    expect(evaluateDesktopExpectation({ kind: 'value', role: 'dropdown', name: 'Language', value: 'English' }, state)).toBe('failed');
    state.snapshot.elements[0]!.value = 'English';
    expect(evaluateDesktopExpectation({ kind: 'value', role: 'dropdown', name: 'Language', value: 'English' }, state)).toBe('verified');
  });

  it('accepts duplicate visible text leaves, but never an ambiguous value', () => {
    const state = evidence('s', [control(1, 'Heading', { role: 'text', value: 'x' }), control(2, 'Heading', { role: 'text', value: 'x' })]);
    expect(evaluateDesktopExpectation({ kind: 'visible', role: 'text', name: 'Heading' }, state)).toBe('verified');
    expect(evaluateDesktopExpectation({ kind: 'value', role: 'text', name: 'Heading', value: 'x' }, state)).toBe('failed');
  });

  it('missing, incomplete and synthetic evidence cannot prove absence or a value', () => {
    const state = evidence('s', [control(1, 'Language', { attributes: { source: 'mock' }, value: 'English' })]);
    state.snapshot.accessibilityComplete = false;
    expect(evaluateDesktopExpectation({ kind: 'value', name: 'Language', value: 'English' }, state)).toBe('unknown');
    expect(evaluateDesktopExpectation({ kind: 'absent', name: 'Missing' }, state)).toBe('unknown');
    state.snapshot.elements[0]!.attributes = { source: 'accessibility' };
    state.snapshot.elements[0]!.value = undefined;
    expect(evaluateDesktopExpectation({ kind: 'value', name: 'Language', value: 'English' }, state)).toBe('unknown');
  });

  it('waits for a delayed postcondition without repeating the input', async () => {
    const pending = evidence('pending', []);
    const done = evidence('done', [control(3, 'Preferences', { role: 'text' })]);
    const f = fixture(pending);
    f.capture.mockResolvedValueOnce(pending).mockResolvedValueOnce(done);
    await f.engine.observe();
    expect((await f.engine.act(action({ timeoutMs: 1000 }))).success).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('requires a postcondition and blocks unsupported operations', async () => {
    for (const change of [{ expect: undefined }, { operation: 'close_window' }]) {
      const f = fixture(evidence('after', []));
      await f.engine.observe();
      expect((await f.engine.act({ ...action(), ...change } as ObservedDesktopAction)).success).toBe(false);
      expect(f.execute).not.toHaveBeenCalled();
    }
  });

  it('does not claim a goal if the application switches after input', async () => {
    const after = evidence('after', [control(3, 'Preferences', { role: 'text' })]);
    after.window = { ...window, pid: 99 };
    const f = fixture(after);
    await f.engine.observe();
    expect(await f.engine.act(action())).toMatchObject({ success: false, data: { transition: { inputExecuted: true, objective: 'unknown', windowVerified: false } } });
  });
});
