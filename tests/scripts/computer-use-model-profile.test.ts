import { expect, it } from 'vitest';
import { applyDesktopQaProfile } from '../../scripts/qa/computer-use-model-profile.mjs';

it('keeps other capability exclusions while exposing the selected desktop tool in QA', () => {
  const config = { supportsVision: true, supportsToolCalls: true, disabledTools: ['apply_patch', 'computer_control', 'browser'] };
  expect(applyDesktopQaProfile(config)).toMatchObject({
    beforeDisabledTools: ['apply_patch', 'computer_control', 'browser'], afterDisabledTools: ['apply_patch', 'browser'],
  });
  expect(config.disabledTools).toEqual(['apply_patch', 'browser']);
});

it('refuses a model without declared vision or tool support', () => {
  for (const [supportsVision, supportsToolCalls] of [[false, true], [true, false]]) {
    expect(() => applyDesktopQaProfile({ supportsVision, supportsToolCalls })).toThrow('requires declared');
  }
});

it('does not override an explicit model allowlist', () => {
  expect(() => applyDesktopQaProfile({ supportsVision: true, supportsToolCalls: true, enabledTools: ['view_file'] })).toThrow('allowlist');
});
