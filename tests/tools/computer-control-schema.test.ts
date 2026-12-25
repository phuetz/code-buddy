import { describe, expect, it } from 'vitest';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { COMPUTER_CONTROL_TOOL, observedComputerControlDefinition } from '../../src/codebuddy/tool-definitions/computer-control-tools.js';

const validator = new AjvJsonSchemaValidator().getValidator(
  observedComputerControlDefinition().function.parameters,
);
const action = { action: 'act', operation: 'click', observationId: 'observation-test', ref: 71 };

describe('observed desktop provider schema', () => {
  // These incomplete calls reached execution during the MiniCPM B1 replay.
  // Validate meaning with the SDK's JSON Schema engine, not schema shape.
  it.each([
    ['missing observationId', { action: 'act', operation: 'click', ref: 71, expect: { kind: 'visual', description: 'Open App Studio' } }],
    ['missing operation', { action: 'act', observationId: 'observation-test', ref: 107, expect: { kind: 'visible', name: 'Advanced' } }],
    ['missing expect', action],
    ['value without a target', { ...action, expect: { kind: 'value', value: 'bonjour' } }],
    ['focus without a target', { ...action, expect: { kind: 'focused' } }],
    ['visible with a visual description only', { ...action, expect: { kind: 'visible', description: 'Theme menu opens' } }],
    ['value without a value', { ...action, expect: { kind: 'value', name: 'Message' } }],
    ['checked without a boolean', { ...action, expect: { kind: 'checked', name: 'Done' } }],
    ['visual without a description', { ...action, expect: { kind: 'visual' } }],
    ['empty observationId', { ...action, observationId: '', expect: { kind: 'visible', name: 'Advanced' } }],
    ['empty visual description', { ...action, expect: { kind: 'visual', description: '' } }],
    ['empty target', { ...action, expect: { kind: 'visible', name: '' } }],
  ])('rejects %s during schema validation', (_name, input) => {
    expect(validator(input).valid).toBe(false);
  });

  it.each([
    { action: 'observe' },
    { ...action, expect: { kind: 'visual', description: 'App Studio opens' } },
    { ...action, expect: { kind: 'visible', name: 'Preferences' } },
    { ...action, expect: { kind: 'absent', name: 'Dialog' } },
    { ...action, expect: { kind: 'focused', role: 'text-field' } },
    { ...action, operation: 'fill_text_field', text: '', expect: { kind: 'value', role: 'text-field', value: '' } },
    { ...action, expect: { kind: 'checked', name: 'Done', checked: false } },
  ])('accepts a complete supported call: %j', input => {
    expect(validator(input).valid).toBe(true);
  });

  it('does not mutate the separately exported default tool definition', () => {
    const before = JSON.stringify(COMPUTER_CONTROL_TOOL);
    observedComputerControlDefinition();
    expect(JSON.stringify(COMPUTER_CONTROL_TOOL)).toBe(before);
  });
});
