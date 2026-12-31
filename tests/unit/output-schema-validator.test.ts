import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateOutputSchema, validateOutputText } from '../../src/utils/output-schema-validator.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let tempDir: string;

beforeEach(() => {
  tempDir = makeTmpDir('codebuddy-output-schema-');
});

afterEach(() => {
  removeTestDir(tempDir);
});

function schemaForProperty(name: string, schema: Record<string, unknown>): string {
  const file = join(tempDir, 'schema.json');
  writeFileSync(file, JSON.stringify({ type: 'object', properties: { [name]: schema } }));
  return file;
}

describe('numeric schema types', () => {
  it('accepts integer values for integer properties', () => {
    const schema = schemaForProperty('n', { type: 'integer' });
    expect(validateOutputSchema({ n: 3 }, schema)).toEqual({ valid: true, errors: [] });
  });

  it('accepts an integer written with a zero fractional part in JSON output', () => {
    const schema = schemaForProperty('n', { type: 'integer' });
    expect(validateOutputText('{"n":3.0}', schema)).toEqual({ valid: true, errors: [] });
  });

  it('rejects fractional values for integer properties', () => {
    const schema = schemaForProperty('n', { type: 'integer' });
    expect(validateOutputSchema({ n: 3.5 }, schema)).toEqual({
      valid: false,
      errors: ['$.n: expected type integer, got number'],
    });
  });

  it('continues to accept both integers and fractions for number properties', () => {
    const schema = schemaForProperty('n', { type: 'number' });
    expect(validateOutputSchema({ n: 3 }, schema).valid).toBe(true);
    expect(validateOutputSchema({ n: 3.5 }, schema).valid).toBe(true);
  });

  it.each([[-3, true], [null, true], [3.5, false], ['3', false]])(
    'validates %j against an integer or null union (%s)', (value, valid) => {
      const schema = schemaForProperty('n', { type: ['integer', 'null'] });
      expect(validateOutputSchema({ n: value }, schema).valid).toBe(valid);
    },
  );
});

describe('output schema constraints', () => {
  it.each([
    ['minItems', { minItems: 2 }, [1], [1, 2], '$.a: array length 1 is less than minItems 2'],
    ['maxItems', { maxItems: 2 }, [1, 2, 3], [1, 2], '$.a: array length 3 exceeds maxItems 2'],
    ['uniqueItems', { uniqueItems: true }, [1, 1], [1, '1'], '$.a: array items must be unique'],
    ['exclusiveMinimum', { exclusiveMinimum: 0 }, 0, 0.1, '$.a: value 0 must be greater than exclusiveMinimum 0'],
    ['exclusiveMaximum', { exclusiveMaximum: 10 }, 10, 9.9, '$.a: value 10 must be less than exclusiveMaximum 10'],
    ['minProperties', { minProperties: 2 }, { x: 1 }, { x: 1, y: 2 }, '$.a: object has 1 properties, fewer than minProperties 2'],
    ['multipleOf', { multipleOf: 2 }, 7.5, -6, '$.a: value 7.5 is not a multiple of 2'],
  ])('reports %s violations at the property path', (_keyword, propertySchema, invalid, valid, error) => {
    const schema = schemaForProperty('a', propertySchema);
    expect(validateOutputSchema({ a: invalid }, schema)).toEqual({ valid: false, errors: [error] });
    expect(validateOutputSchema({ a: valid }, schema)).toEqual({ valid: true, errors: [] });
  });

  it('detects duplicates with reordered nested keys and preserves array order', () => {
    const schema = schemaForProperty('a', { type: 'array', uniqueItems: true });
    const items = [{ nested: { x: 1, y: 2 }, z: 3 }, { z: 3, nested: { y: 2, x: 1 } }];
    expect(validateOutputSchema({ a: items }, schema)).toEqual({
      valid: false,
      errors: ['$.a: array items must be unique'],
    });
    expect(validateOutputSchema({ a: [[1, 2], [2, 1]] }, schema).valid).toBe(true);
  });

  it('allows duplicates when uniqueItems is false', () => {
    const schema = schemaForProperty('a', { type: 'array', uniqueItems: false });
    expect(validateOutputSchema({ a: [1, 1] }, schema).valid).toBe(true);
  });

  it.each([
    [0.3, 0.1, true],
    [0.31, 0.1, false],
    [0.30000000000000004, 0.1, false],
    [0, 0.1, true],
    [1e-8, 5e-9, true],
    [Number.MIN_VALUE, 0.1, false],
    [1e308, 0.01, true],
  ])('checks whether %d is a decimal multiple of %d (%s)', (value, divisor, valid) => {
    const schema = schemaForProperty('x', { type: 'number', multipleOf: divisor });
    expect(validateOutputSchema({ x: value }, schema).valid).toBe(valid);
  });
});

describe('output schema enum', () => {
  it('accepts an enum object with reordered keys', () => {
    const schema = schemaForProperty('a', { enum: [{ a: 1, b: 2 }] });
    expect(validateOutputText('{"a":{"b":2,"a":1}}', schema)).toEqual({ valid: true, errors: [] });
  });

  it('compares objects recursively while retaining array order', () => {
    const schema = schemaForProperty('a', { enum: [{ entries: [{ x: 1, y: 2 }, 3] }] });
    expect(validateOutputSchema({ a: { entries: [{ y: 2, x: 1 }, 3] } }, schema).valid).toBe(true);
    expect(validateOutputSchema({ a: { entries: [3, { x: 1, y: 2 }] } }, schema).valid).toBe(false);
    expect(validateOutputSchema({ a: { entries: [{ x: 1, y: 0 }, 3] } }, schema).valid).toBe(false);
  });

  it('compares enumerated arrays in order', () => {
    const schema = schemaForProperty('a', { enum: [[1, 2]] });
    expect(validateOutputSchema({ a: [1, 2] }, schema).valid).toBe(true);
    expect(validateOutputSchema({ a: [2, 1] }, schema).valid).toBe(false);
  });

  it('keeps strict equality for enumerated strings and numbers', () => {
    const schema = schemaForProperty('a', { enum: ['open', 3] });
    expect(validateOutputSchema({ a: 'open' }, schema).valid).toBe(true);
    expect(validateOutputSchema({ a: 3 }, schema).valid).toBe(true);
    expect(validateOutputSchema({ a: '3' }, schema).valid).toBe(false);
    expect(validateOutputSchema({ a: 4 }, schema).valid).toBe(false);
  });
});
