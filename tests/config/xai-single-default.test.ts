/**
 * The xAI startup default is one value, MODEL_DEFAULTS.xai from fallbacks.json.
 * The catalogue, getDefaultModel and a fresh settings file must not each
 * pick a different id.
 */
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODEL_DEFAULTS } from '../../src/config/model-fallbacks.js';
import { loadProviderModelData } from '../../src/config/provider-model-data.js';
import { findRuntimeProvider } from '../../src/providers/provider-catalog.js';
import { getDefaultModel } from '../../src/utils/model-utils.js';
import { SettingsManager } from '../../src/utils/settings-manager.js';

describe('single xAI default', () => {
  const expected = MODEL_DEFAULTS.xai;

  it('publishes the fallbacks JSON default from the catalogue', () => {
    expect(loadProviderModelData().grok.defaultModel).toBe(expected);
    expect(findRuntimeProvider('grok')?.defaultModel).toBe(expected);
  });

  it('returns the fallbacks JSON default from getDefaultModel', () => {
    expect(getDefaultModel('xai')).toBe(expected);
    expect(getDefaultModel('unknown')).toBe(expected);
  });

  it('uses the fallbacks JSON default for a fresh settings file', () => {
    const absent = path.join(os.tmpdir(), `cb-xai-default-${process.pid}-absent.json`);
    const manager = SettingsManager.getInstance({
      userSettingsPath: absent,
      projectSettingsPath: absent,
    });
    expect(manager.loadUserSettings().defaultModel).toBe(expected);
    expect(manager.getCurrentModel()).toBe(expected);
  });
});
