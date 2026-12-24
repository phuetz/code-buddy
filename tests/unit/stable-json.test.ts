import { describe, expect, it } from 'vitest';
import { normalizeJson, stableStringify } from '../../src/utils/stable-json.js';

describe('stableStringify', () => {
  it('uses the JSON representation of dates', () => {
    expect(stableStringify({ d: new Date(0) })).toBe('{"d":"1970-01-01T00:00:00.000Z"}');
  });

  it('uses the JSON representation of URLs', () => {
    expect(stableStringify({ u: new URL('http://x.y/') })).toBe('{"u":"http://x.y/"}');
  });

  it('calls toJSON with its original receiver and property key before sorting', () => {
    const serializable = {
      count: 2,
      toJSON(key: string) {
        return { z: this === serializable ? this.count : -1, a: key };
      },
    };
    expect(stableStringify({ result: serializable })).toBe('{"result":{"a":"result","z":2}}');
  });

  it('sorts a toJSON result within an array without reordering elements', () => {
    const values = [
      { toJSON: (key: string) => ({ z: new Date(0), a: key }) },
      { z: 2, a: 1 },
    ];
    expect(stableStringify(values)).toBe('[{"a":"0","z":"1970-01-01T00:00:00.000Z"},{"a":1,"z":2}]');
  });

  it('keeps stable ordering for ordinary objects and honors indentation', () => {
    expect(stableStringify({ b: 2, a: { x: 1 } }, 2)).toBe(
      '{\n  "a": {\n    "x": 1\n  },\n  "b": 2\n}',
    );
  });
});

describe('normalizeJson', () => {
  it('preserves an own __proto__ key when sorting JSON keys', () => {
    expect(normalizeJson('{"a":2,"__proto__":1}')).toBe('{"__proto__":1,"a":2}');
  });

  it('preserves an object stored under __proto__ within a nested object', () => {
    expect(normalizeJson('{"z":0,"nested":{"a":1,"__proto__":{"b":2}}}')).toBe(
      '{"nested":{"__proto__":{"b":2},"a":1},"z":0}',
    );
  });

  it('preserves constructor and toString as ordinary JSON keys', () => {
    expect(normalizeJson('{"z":3,"toString":"label","constructor":false,"a":1}')).toBe(
      '{"a":1,"constructor":false,"toString":"label","z":3}',
    );
  });
});
