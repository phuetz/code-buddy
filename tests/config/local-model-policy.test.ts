import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadLocalModelPolicy } from '../../src/config/local-model-policy.js';

it('uses a validated user size preference and rejects inverted bounds', () => {
  const home = mkdtempSync(join(tmpdir(), 'buddy-model-policy-'));
  const directory = join(home, '.codebuddy', 'models');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'local-model-policy.json');
  try {
    const defaults = loadLocalModelPolicy({ HOME: home });
    writeFileSync(file, JSON.stringify({ recommendedMinParamsB: 20, recommendedMaxParamsB: 40 }));
    expect(loadLocalModelPolicy({ HOME: home })).toEqual({ recommendedMinParamsB: 20, recommendedMaxParamsB: 40 });
    writeFileSync(file, JSON.stringify({ recommendedMinParamsB: 40, recommendedMaxParamsB: 20 }));
    expect(loadLocalModelPolicy({ HOME: home })).toEqual(defaults);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
