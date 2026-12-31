/**
 * No-effect game input detector for interactive browser and engine playtests.
 *
 * Clean, independent implementation that fingerprints game state excluding
 * volatile timing/telemetry fields (clock, FPS, frame counters, input echoes)
 * and alerts the caller after `consecutiveThreshold` (validated JSON default: 3)
 * consecutive actions without state change:
 * - `unchanged`: state fingerprint did not change while the game clock moved
 *   (or no clock is exposed) — e.g. modal menu, dialog, cutscene, or lost focus.
 * - `frozen`: state fingerprint did not change AND the game clock stalled —
 *   e.g. game loop paused, crashed, or never started.
 *
 * Handles edge cases safely without throwing: circular object graphs, `BigInt`,
 * `Map`/`Set`/typed arrays, arbitrary key ordering, nested volatile fields,
 * and unserializable values (functions, symbols, throwing getters).
 */
import {
  resolveInputEffectConfig,
  type InputEffectConfig,
} from '../config/input-effect-config.js';

export type InputStepOutcome =
  | 'changed'
  | 'unchanged'
  | 'frozen'
  | 'unobserved'
  | 'unserializable';

export type InputAlertStatus = 'ok' | 'unchanged' | 'frozen';

export type StateFingerprintResult =
  | {
      ok: true;
      fingerprint: string;
      clock: number | null;
      warnings: string[];
    }
  | {
      ok: false;
      error: string;
      clock: number | null;
    };

export interface InputEffectAssessment {
  /** Alert status: `ok` until `consecutiveNoEffect >= threshold`, then `unchanged` or `frozen`. */
  status: InputAlertStatus;
  /** Outcome of the single action just evaluated. */
  stepOutcome: InputStepOutcome;
  /** Consecutive evaluated actions whose non-volatile fingerprint did not change. */
  consecutiveNoEffect: number;
  /** Consecutive evaluated actions where both fingerprint and clock stood still. */
  consecutiveFrozen: number;
  /** Total no-effect actions observed across the detector's lifetime (since last reset). */
  totalNoEffect: number;
  /** Configured consecutive threshold from validated JSON/overrides. */
  threshold: number;
  /** Game clock value read before the action, if present. */
  beforeClock: number | null;
  /** Game clock value read after the action, if present. */
  afterClock: number | null;
  /** Non-fatal serialization notes (e.g. `circular_reference`, `max_depth_reached`). */
  warnings: string[];
  /** Clear diagnostic message suitable for agent feedback or logs. */
  message: string;
}

export interface InputEffectDetector {
  /** Record a baseline state outside an evaluated input (initial load, wait, pure camera look). */
  observe(state: unknown): StateFingerprintResult;
  /** Evaluate a state captured after an input action against the last observed state. */
  recordAction(afterState: unknown): InputEffectAssessment;
  /** Evaluate an explicit `(beforeState, afterState)` pair for a single input action. */
  recordTransition(beforeState: unknown, afterState: unknown): InputEffectAssessment;
  /** Clear accumulated state and counters. */
  reset(): void;
  /** Validated configuration active on this detector instance. */
  readonly config: InputEffectConfig;
  /** Snapshot of current counters. */
  readonly stats: () => {
    consecutiveNoEffect: number;
    consecutiveFrozen: number;
    totalNoEffect: number;
  };
}

const NESTED_CLOCK_SUBKEYS = ['gameSeconds', 'elapsed', 'seconds', 'now', 'value'] as const;

function normalizeKeyName(key: string): string {
  return key.replace(/_/g, '').toLowerCase();
}

function buildVolatileSet(keys: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const key of keys) {
    set.add(key);
    set.add(normalizeKeyName(key));
  }
  return set;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readClockWithConfig(state: unknown, config: InputEffectConfig): number | null {
  if (!isPlainRecord(state)) {
    return null;
  }
  try {
    for (const clockKey of config.clockKeys) {
      if (!(clockKey in state)) continue;
      const candidate = state[clockKey];
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        return candidate;
      }
      if (isPlainRecord(candidate)) {
        for (const subKey of NESTED_CLOCK_SUBKEYS) {
          const nested = candidate[subKey];
          if (typeof nested === 'number' && Number.isFinite(nested)) {
            return nested;
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function extractGameClock(
  state: unknown,
  overrides?: Partial<InputEffectConfig>,
  env?: NodeJS.ProcessEnv,
): number | null {
  const config = resolveInputEffectConfig(overrides, env);
  return readClockWithConfig(state, config);
}

function pushUnique(list: string[], item: string): void {
  if (!list.includes(item)) {
    list.push(item);
  }
}

function canonicalizeStateValue(
  value: unknown,
  depth: number,
  config: InputEffectConfig,
  volatileSet: ReadonlySet<string>,
  ancestors: WeakSet<object>,
  warnings: string[],
): unknown {
  if (value === null) return null;

  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (Number.isNaN(value)) return { $num: 'NaN' };
      if (!Number.isFinite(value)) return { $num: value > 0 ? 'Infinity' : '-Infinity' };
      return Object.is(value, -0) ? 0 : value;
    case 'bigint':
      return { $bigint: value.toString() };
    case 'undefined':
      throw new Error('Cannot fingerprint undefined game state');
    case 'function':
      throw new Error('Cannot fingerprint unserializable function value in game state');
    case 'symbol':
      throw new Error('Cannot fingerprint unserializable symbol value in game state');
    case 'object':
      break;
  }

  const obj = value as object;
  if (ancestors.has(obj)) {
    pushUnique(warnings, 'circular_reference');
    return '[Circular]';
  }
  if (depth > config.maxDepth) {
    pushUnique(warnings, 'max_depth_reached');
    return '[MaxDepth]';
  }

  if (obj instanceof Date) {
    return { $date: Number.isFinite(obj.getTime()) ? obj.toISOString() : 'InvalidDate' };
  }
  if (ArrayBuffer.isView(obj) && !(obj instanceof DataView)) {
    const typed = obj as unknown as ArrayLike<number | bigint>;
    const items: unknown[] = [];
    for (let i = 0; i < typed.length; i++) {
      const elem = typed[i];
      items.push(typeof elem === 'bigint' ? elem.toString() : elem);
    }
    return { $typedArray: obj.constructor.name, values: items };
  }

  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) =>
        item === undefined
          ? null
          : canonicalizeStateValue(item, depth + 1, config, volatileSet, ancestors, warnings),
      );
    }

    if (obj instanceof Map) {
      const entries = [...obj.entries()]
        .map(([k, v]) => [
          String(k),
          v === undefined
            ? null
            : canonicalizeStateValue(v, depth + 1, config, volatileSet, ancestors, warnings),
        ] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return { $map: entries };
    }

    if (obj instanceof Set) {
      const items = [...obj.values()].map((item) =>
        canonicalizeStateValue(item, depth + 1, config, volatileSet, ancestors, warnings),
      );
      return { $set: items };
    }

    const record = obj as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};

    for (const key of sortedKeys) {
      if (volatileSet.has(key) || volatileSet.has(normalizeKeyName(key))) {
        continue;
      }
      const propVal = record[key];
      if (propVal === undefined) {
        continue;
      }
      out[key] = canonicalizeStateValue(
        propVal,
        depth + 1,
        config,
        volatileSet,
        ancestors,
        warnings,
      );
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

function fingerprintWithResolvedConfig(
  state: unknown,
  config: InputEffectConfig,
  volatileSet: ReadonlySet<string>,
): StateFingerprintResult {
  const clock = readClockWithConfig(state, config);
  if (state === null) {
    return { ok: true, fingerprint: 'null', clock: null, warnings: [] };
  }

  if (isPlainRecord(state)) {
    try {
      const explicitChecksum = state[config.checksumKey];
      if (typeof explicitChecksum === 'string' && explicitChecksum.trim().length > 0) {
        return {
          ok: true,
          fingerprint: `checksum:${explicitChecksum.trim()}`,
          clock,
          warnings: [],
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: `Failed to read state checksum: ${err instanceof Error ? err.message : String(err)}`,
        clock,
      };
    }
  }

  const warnings: string[] = [];
  try {
    const canonical = canonicalizeStateValue(
      state,
      0,
      config,
      volatileSet,
      new WeakSet<object>(),
      warnings,
    );
    return {
      ok: true,
      fingerprint: JSON.stringify(canonical),
      clock,
      warnings,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to serialize game state: ${err instanceof Error ? err.message : String(err)}`,
      clock,
    };
  }
}

export function computeGameStateFingerprint(
  state: unknown,
  overrides?: Partial<InputEffectConfig>,
  env?: NodeJS.ProcessEnv,
): StateFingerprintResult {
  const config = resolveInputEffectConfig(overrides, env);
  const volatileSet = buildVolatileSet(config.volatileKeys);
  return fingerprintWithResolvedConfig(state, config, volatileSet);
}

export function createInputEffectDetector(
  overrides?: Partial<InputEffectConfig>,
  env?: NodeJS.ProcessEnv,
): InputEffectDetector {
  const config = resolveInputEffectConfig(overrides, env);
  const volatileSet = buildVolatileSet(config.volatileKeys);

  let lastSample: { fingerprint: string; clock: number | null } | null = null;
  let consecutiveNoEffect = 0;
  let consecutiveFrozen = 0;
  let totalNoEffect = 0;

  const evaluateAfter = (
    after: StateFingerprintResult,
    extraWarnings: readonly string[] = [],
  ): InputEffectAssessment => {
    const mergedWarnings = [...extraWarnings];
    if (after.ok) {
      for (const w of after.warnings) pushUnique(mergedWarnings, w);
    }

    if (!after.ok) {
      return {
        status: 'ok',
        stepOutcome: 'unserializable',
        consecutiveNoEffect,
        consecutiveFrozen,
        totalNoEffect,
        threshold: config.consecutiveThreshold,
        beforeClock: lastSample?.clock ?? null,
        afterClock: after.clock,
        warnings: mergedWarnings,
        message: after.error,
      };
    }

    if (lastSample === null) {
      lastSample = { fingerprint: after.fingerprint, clock: after.clock };
      return {
        status: 'ok',
        stepOutcome: 'unobserved',
        consecutiveNoEffect,
        consecutiveFrozen,
        totalNoEffect,
        threshold: config.consecutiveThreshold,
        beforeClock: null,
        afterClock: after.clock,
        warnings: mergedWarnings,
        message:
          'Recorded initial game state; call observe() before the first action or use recordTransition(before, after).',
      };
    }

    const beforeClock = lastSample.clock;
    const afterClock = after.clock;
    const sameFingerprint = lastSample.fingerprint === after.fingerprint;
    lastSample = { fingerprint: after.fingerprint, clock: afterClock };

    if (!sameFingerprint) {
      consecutiveNoEffect = 0;
      consecutiveFrozen = 0;
      return {
        status: 'ok',
        stepOutcome: 'changed',
        consecutiveNoEffect: 0,
        consecutiveFrozen: 0,
        totalNoEffect,
        threshold: config.consecutiveThreshold,
        beforeClock,
        afterClock,
        warnings: mergedWarnings,
        message: 'Game state changed after action.',
      };
    }

    const clockStalled = beforeClock !== null && afterClock !== null && afterClock <= beforeClock;
    consecutiveNoEffect += 1;
    totalNoEffect += 1;
    consecutiveFrozen = clockStalled ? consecutiveFrozen + 1 : 0;

    const stepOutcome: InputStepOutcome = clockStalled ? 'frozen' : 'unchanged';
    if (consecutiveNoEffect < config.consecutiveThreshold) {
      return {
        status: 'ok',
        stepOutcome,
        consecutiveNoEffect,
        consecutiveFrozen,
        totalNoEffect,
        threshold: config.consecutiveThreshold,
        beforeClock,
        afterClock,
        warnings: mergedWarnings,
        message: `No non-volatile game state change after ${consecutiveNoEffect}/${config.consecutiveThreshold} consecutive action(s).`,
      };
    }

    if (clockStalled) {
      return {
        status: 'frozen',
        stepOutcome: 'frozen',
        consecutiveNoEffect,
        consecutiveFrozen,
        totalNoEffect,
        threshold: config.consecutiveThreshold,
        beforeClock,
        afterClock,
        warnings: mergedWarnings,
        message: `Game state is frozen after ${consecutiveNoEffect} consecutive actions: non-volatile state did not change and game clock stalled at ${afterClock} (loop may be paused, stopped, or crashed).`,
      };
    }

    return {
      status: 'unchanged',
      stepOutcome: 'unchanged',
      consecutiveNoEffect,
      consecutiveFrozen,
      totalNoEffect,
      threshold: config.consecutiveThreshold,
      beforeClock,
      afterClock,
      warnings: mergedWarnings,
      message: `Game state is unchanged after ${consecutiveNoEffect} consecutive actions (excluding clock/FPS): inputs had no effect (a menu, dialog, cutscene, or unfocused canvas may be holding controls).`,
    };
  };

  return {
    config,
    observe(state: unknown): StateFingerprintResult {
      const res = fingerprintWithResolvedConfig(state, config, volatileSet);
      if (res.ok) {
        lastSample = { fingerprint: res.fingerprint, clock: res.clock };
      }
      return res;
    },
    recordAction(afterState: unknown): InputEffectAssessment {
      const after = fingerprintWithResolvedConfig(afterState, config, volatileSet);
      return evaluateAfter(after);
    },
    recordTransition(beforeState: unknown, afterState: unknown): InputEffectAssessment {
      const before = fingerprintWithResolvedConfig(beforeState, config, volatileSet);
      if (!before.ok) {
        return {
          status: 'ok',
          stepOutcome: 'unserializable',
          consecutiveNoEffect,
          consecutiveFrozen,
          totalNoEffect,
          threshold: config.consecutiveThreshold,
          beforeClock: null,
          afterClock: readClockWithConfig(afterState, config),
          warnings: [],
          message: before.error,
        };
      }
      lastSample = { fingerprint: before.fingerprint, clock: before.clock };
      const after = fingerprintWithResolvedConfig(afterState, config, volatileSet);
      return evaluateAfter(after, before.warnings);
    },
    reset(): void {
      lastSample = null;
      consecutiveNoEffect = 0;
      consecutiveFrozen = 0;
      totalNoEffect = 0;
    },
    stats: () => ({
      consecutiveNoEffect,
      consecutiveFrozen,
      totalNoEffect,
    }),
  };
}
