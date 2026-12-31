import { createHash, randomUUID } from 'node:crypto';
import type { UIElement, Snapshot } from './smart-snapshot.js';
import { sameWindow, type WindowEvidence } from './window-evidence.js';
import type { ToolResult } from '../types/index.js';

export interface DesktopExpectation {
  kind: 'visible' | 'absent' | 'value' | 'checked' | 'focused' | 'visual';
  role?: string;
  name?: string;
  value?: string;
  checked?: boolean;
  /** Visual expectations are descriptions for the model, never machine proofs. */
  description?: string;
}

export interface ObservedDesktopAction {
  operation: 'click' | 'double_click' | 'right_click' | 'fill_text_field' | 'type' | 'key' | 'hotkey' | 'scroll';
  observationId: string;
  ref?: number;
  role?: string;
  name?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  modifiers?: string[];
  deltaX?: number;
  deltaY?: number;
  expect: DesktopExpectation;
  timeoutMs?: number;
}

export interface DesktopEvidence {
  id: string;
  capturedAt: number;
  window: WindowEvidence;
  snapshot: Snapshot;
  image?: string;
  imageType?: string;
  imagePath?: string;
  imageHash?: string;
  statePath?: string;
}

export interface ObservationDependencies {
  capture(): Promise<DesktopEvidence>;
  window(): Promise<WindowEvidence>;
  execute(action: ObservedDesktopAction, target?: UIElement): Promise<ToolResult>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const OPERATIONS = new Set(['click', 'double_click', 'right_click', 'fill_text_field', 'type', 'key', 'hotkey', 'scroll']);
export function isObservedDesktopOperation(value: unknown): value is ObservedDesktopAction['operation'] {
  return typeof value === 'string' && OPERATIONS.has(value);
}
const KINDS = new Set(['visible', 'absent', 'value', 'checked', 'focused', 'visual']);
const ACTION_FIELDS = new Set([
  'action', 'operation', 'observationId', 'expect', 'ref', 'role', 'name', 'x', 'y', 'text',
  'key', 'modifiers', 'deltaX', 'deltaY', 'timeoutMs', 'simulateOnly', 'confirmDangerous',
  // Policy/default fields supplied by ComputerControlTool, not target aliases.
  'pilotMode', 'safetyProfile', 'policyOverrides', 'windowMatchStrategy', 'requireUniqueWindowMatch',
]);
const isStructured = (e: UIElement) => e.attributes?.source === 'accessibility';
const visible = (e: UIElement) => e.visible && e.bounds.width > 0 && e.bounds.height > 0;
const matches = (e: UIElement, target: { role?: string; name?: string }) =>
  (!target.role || e.role === target.role) && (target.name === undefined || e.name === target.name);

function fingerprint(elements: UIElement[]): string {
  // Refs and timestamps change on every capture; they are not UI changes.
  return createHash('sha256').update(JSON.stringify(elements.map(e => ({
    role: e.role, name: e.name, value: e.value, bounds: e.bounds, visible: e.visible,
    enabled: e.enabled, focused: e.focused, checked: e.attributes?.checked,
  })))).digest('hex');
}

export function evaluateDesktopExpectation(expectation: DesktopExpectation, evidence: DesktopEvidence): 'verified' | 'failed' | 'unknown' {
  if (expectation.kind === 'visual') return 'unknown';
  const elements = evidence.snapshot.elements.filter(e => isStructured(e) && visible(e) && matches(e, expectation));
  if (expectation.kind === 'absent') {
    if (elements.length) return 'failed';
    return evidence.snapshot.accessibilityComplete === true ? 'verified' : 'unknown';
  }
  // Presence is existential. Chromium can expose both a heading and its text
  // leaf with the same name; this must not make visible text falsely absent.
  if (expectation.kind === 'visible') return elements.length ? 'verified' : evidence.snapshot.accessibilityComplete ? 'failed' : 'unknown';
  if (elements.length !== 1) return elements.length > 1 || evidence.snapshot.accessibilityComplete ? 'failed' : 'unknown';
  const element = elements[0]!;
  if (expectation.kind === 'focused') return element.attributes?.stateKnown === false ? 'unknown' : element.focused ? 'verified' : 'failed';
  if (expectation.kind === 'value') return element.value === undefined ? 'unknown' : element.value === expectation.value ? 'verified' : 'failed';
  if (expectation.kind === 'checked') return typeof element.attributes?.checked !== 'boolean' ? 'unknown' : element.attributes.checked === expectation.checked ? 'verified' : 'failed';
  return 'unknown';
}

export function desktopObservationResult(evidence: DesktopEvidence): ToolResult {
  const elements = evidence.snapshot.elements.filter(e => visible(e) && (e.interactive || (e.name && e.name !== 'Unknown' && e.role !== 'image' && e.role !== 'container')));
  return {
    success: true,
    output: `Observation ${evidence.id}\nWindow: ${evidence.window.title} (pid ${evidence.window.pid}, handle ${evidence.window.handle})\n` +
      elements.map(e => `[${e.ref}] ${e.role} ${JSON.stringify(e.name)}${e.interactive ? '' : ' [inert]'}${e.enabled ? '' : ' [disabled]'}${e.value === undefined ? '' : ` value=${JSON.stringify(e.value)}`}${['checkbox', 'radio'].includes(e.role) && typeof e.attributes?.checked === 'boolean' ? ` checked=${e.attributes.checked}` : ''}${e.focused ? ' [focused]' : ''}`).join('\n') +
      `\nFor act, copy observationId exactly: ${JSON.stringify(evidence.id)}. Include operation, a unique role/name or ref, AND expect (e.g. {"kind":"visible","name":"expected visible text"}, or {"kind":"visual","description":"expected image change"}). Coordinates are only for targets with no accessible control.`,
    data: {
      observationId: evidence.id, window: evidence.window,
      accessibilityComplete: evidence.snapshot.accessibilityComplete ?? false,
      screenshot: evidence.image, screenshotContentType: evidence.imageType,
      screenshotPath: evidence.imagePath, statePath: evidence.statePath,
    },
  };
}

/** One input, one subsequent observation. No action retries or implicit success. */
export class ObservedDesktop {
  private current?: DesktopEvidence;
  private busy = false;
  constructor(private readonly deps: ObservationDependencies) {}

  async observe(): Promise<ToolResult> {
    if (this.busy) return { success: false, error: 'A desktop transition is already in progress.' };
    this.busy = true;
    try {
      this.current = await this.deps.capture();
      return desktopObservationResult(this.current);
    } finally { this.busy = false; }
  }

  async act(input: ObservedDesktopAction): Promise<ToolResult> {
    if (this.busy) return { success: false, error: 'A desktop transition is already in progress.' };
    this.busy = true;
    const actionId = randomUUID();
    let executed: boolean | null = false;
    let before = this.current;
    try {
      if (!isObservedDesktopOperation(input.operation)) throw new Error('Unsupported observed operation.');
      const unsupported = Object.keys(input).filter(key => !ACTION_FIELDS.has(key));
      if (unsupported.length) throw new Error(`Unsupported observed fields: ${unsupported.join(', ')}. Use top-level role/name or ref for the target; put the postcondition in expect.`);
      if (!input.expect || !KINDS.has(input.expect.kind)) throw new Error('An explicit expect postcondition is required.');
      if (input.expect.kind !== 'visual' && !input.expect.name && !input.expect.role) throw new Error('Postcondition requires a role or exact name.');
      if (input.expect.kind === 'value' && typeof input.expect.value !== 'string') throw new Error('Value postcondition requires a string value.');
      if (input.expect.kind === 'checked' && typeof input.expect.checked !== 'boolean') throw new Error('Checked postcondition requires a boolean.');
      if (input.expect.kind === 'visual' && !input.expect.description?.trim()) throw new Error('Describe the expected visual effect.');
      if (!before || before.id !== input.observationId || this.deps.now() - before.capturedAt > 120_000) {
        throw new Error('Stale or missing observationId. Call observe again.');
      }
      if (!sameWindow(before.window, await this.deps.window())) throw new Error('Window or process changed. Call observe again.');

      const fresh = await this.deps.capture();
      if (!sameWindow(before.window, fresh.window)) throw new Error('Window changed while observing.');
      if (input.ref !== undefined && fingerprint(before.snapshot.elements) !== fingerprint(fresh.snapshot.elements)) {
        throw new Error('UI state changed since this reference was observed. Call observe again.');
      }
      let target: UIElement | undefined;
      const needsTarget = ['click', 'double_click', 'right_click', 'fill_text_field', 'scroll'].includes(input.operation);
      const hasTarget = input.ref !== undefined || input.name !== undefined || input.role !== undefined;
      const keyboard = ['type', 'key', 'hotkey'].includes(input.operation);
      if (keyboard && (hasTarget || input.x !== undefined || input.y !== undefined)) {
        throw new Error('Keyboard operations use current focus. Click the control first, or use fill_text_field; do not supply an ignored target.');
      }
      if (keyboard && fingerprint(before.snapshot.elements.filter(e => e.focused)) !== fingerprint(fresh.snapshot.elements.filter(e => e.focused))) {
        throw new Error('Focused control changed since observation. Call observe again.');
      }
      if (hasTarget) {
        const old = input.ref === undefined ? undefined : before.snapshot.elements.find(e => e.ref === input.ref);
        if (input.ref !== undefined && !old) throw new Error('Reference does not belong to this observation.');
        const query = old ? { role: old.role, name: old.name } : input;
        const candidates = fresh.snapshot.elements.filter(e => visible(e) && e.enabled &&
          (input.operation === 'scroll' || e.interactive) && matches(e, query) &&
          (!old || JSON.stringify(old.bounds) === JSON.stringify(e.bounds)));
        const accessible = candidates.filter(isStructured);
        const chosen = accessible.length ? accessible : candidates;
        if (chosen.length !== 1) throw new Error(`Target is ${chosen.length ? 'ambiguous' : 'missing or inert'}; observe and choose a unique control.`);
        target = chosen[0]!;
        if (!isStructured(target) && (!before.imageHash || before.imageHash !== fresh.imageHash)) {
          throw new Error('Visual target changed since observation. Call observe again.');
        }
        if (old && (!matches(target, input) || JSON.stringify(old.bounds) !== JSON.stringify(target.bounds))) {
          throw new Error('Reference moved or changed. Call observe again.');
        }
        if (input.operation === 'fill_text_field' && target.role !== 'text-field') throw new Error('Fill requires a text field.');
      } else if (input.x !== undefined || input.y !== undefined) {
        const { x, y } = input;
        const b = fresh.window.bounds;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x! < b.x || y! < b.y || x! >= b.x + b.width || y! >= b.y + b.height) throw new Error('Coordinates are outside the observed window.');
        const under = fresh.snapshot.elements.filter(e => isStructured(e) && visible(e) && e.enabled && e.interactive &&
          x! >= e.bounds.x && y! >= e.bounds.y && x! < e.bounds.x + e.bounds.width && y! < e.bounds.y + e.bounds.height);
        if (under.length) throw new Error(`Use the accessible control instead of coordinates: ${under.map(e => `[${e.ref}] ${e.role} ${JSON.stringify(e.name)}`).join(', ')}`);
        if (!before.imageHash || before.imageHash !== fresh.imageHash) throw new Error('Visual target changed since observation. Call observe again.');
      } else if (needsTarget) throw new Error('Choose a role/name, reference, or visual coordinates.');

      // A consumed observation cannot be replayed, even when verification fails.
      this.current = undefined;
      before = fresh;
      if (!sameWindow(before.window, await this.deps.window())) throw new Error('Window changed before input.');
      const objectiveBefore = evaluateDesktopExpectation(input.expect, before);
      executed = null; // A throwing backend may already have sent part of the input.
      let result: ToolResult;
      try { result = await this.deps.execute(input, target); }
      catch (error) { result = { success: false, error: error instanceof Error ? error.message : String(error) }; }
      executed = result.success ? true : null;
      // Input errors can still have partial effects; always observe afterward.
      await this.deps.sleep(150);
      let after = await this.deps.capture();
      let objective = sameWindow(before.window, after.window) ? evaluateDesktopExpectation(input.expect, after) : 'unknown';
      const limit = this.deps.now() + Math.min(3000, Math.max(0, Number.isFinite(input.timeoutMs) ? input.timeoutMs! : 1000));
      while (executed && objective === 'failed' && this.deps.now() < limit) {
        await this.deps.sleep(150);
        after = await this.deps.capture();
        objective = sameWindow(before.window, after.window) ? evaluateDesktopExpectation(input.expect, after) : 'unknown';
      }
      this.current = after;
      const windowVerified = sameWindow(before.window, after.window);
      const objectiveTransition = objective === 'verified'
        ? objectiveBefore === 'verified' ? 'already-satisfied' : objectiveBefore === 'failed' ? 'became-satisfied' : 'unknown'
        : objective === 'failed' ? 'unsatisfied' : 'unknown';
      const changed = windowVerified && before.imageHash && after.imageHash
        ? before.imageHash !== after.imageHash || fingerprint(before.snapshot.elements) !== fingerprint(after.snapshot.elements)
        : null;
      const observation = desktopObservationResult(after);
      return {
        ...observation,
        success: executed === true && objective !== 'failed' && windowVerified,
        error: !executed ? result.error : !windowVerified ? 'Window changed after input; objective unverified.' : objective === 'failed' ? 'Postcondition not met. Input was executed; do not repeat blindly.' : undefined,
        output: `Input executed: ${executed}. Change observed: ${changed ?? 'unknown'}. Objective: ${objective}.\n` +
          (objectiveTransition === 'already-satisfied' ? 'The supplied predicate was already satisfied before input; this does not prove the requested task was performed.\n' : '') +
          (input.expect.kind === 'visual' ? `Inspect the returned image for: ${input.expect.description}. A changed image is not proof of this objective.\n` : '') + observation.output,
        data: { ...(observation.data as object), transition: {
          actionId, inputExecuted: executed, changeObserved: changed, objective, objectiveBefore, objectiveTransition, windowVerified,
          expectation: input.expect, target: target ? { role: target.role, name: target.name, ref: target.ref, source: target.attributes?.source } : { source: 'visual-or-focus' },
          before: { id: before.id, imagePath: before.imagePath, statePath: before.statePath },
          after: { id: after.id, imagePath: after.imagePath, statePath: after.statePath },
        } },
      };
    } catch (error) {
      // Invalid arguments before an input do not consume the observation. It
      // will still be checked for age, window and current state on the retry.
      if (executed !== false) this.current = undefined;
      return { success: false, error: error instanceof Error ? error.message : String(error), data: {
        transition: { actionId, inputExecuted: executed, changeObserved: null, objective: 'unknown', beforeId: before?.id },
      } };
    } finally { this.busy = false; }
  }
}
