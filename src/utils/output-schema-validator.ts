/**
 * Output Schema Validator
 *
 * Validates headless mode JSON output against a JSON Schema file (draft-07 subset).
 * Supports: type, properties, required, enum, pattern, minLength, maxLength,
 * minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf, items,
 * minItems, maxItems, uniqueItems, minProperties, additionalProperties.
 *
 * No external dependencies - uses basic manual JSON Schema validation.
 */

import fs from 'fs';
import path from 'path';
import { stableStringify } from './stable-json.js';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

interface JSONSchema {
  type?: string | string[];
  properties?: Record<string, JSONSchema>;
  required?: string[];
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  items?: JSONSchema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  additionalProperties?: boolean;
  description?: string;
}

/**
 * Load and parse a JSON Schema file from disk.
 */
export function loadSchema(schemaPath: string): JSONSchema {
  const resolved = path.resolve(schemaPath);
  const content = fs.readFileSync(resolved, 'utf-8');
  const schema: unknown = JSON.parse(content);
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new Error('JSON Schema root must be an object');
  }
  return schema as JSONSchema;
}

/**
 * Validate a value against a JSON Schema (draft-07 subset).
 */
function validateValue(value: unknown, schema: JSONSchema, path: string): string[] {
  const errors: string[] = [];

  // Type check
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actualType = getJSONType(value);
    const matchesInteger = types.includes('integer') && Number.isInteger(value);
    if (!types.includes(actualType) && !matchesInteger) {
      errors.push(`${path}: expected type ${types.join(' | ')}, got ${actualType}`);
      return errors; // No point checking further if type is wrong
    }
  }

  // Enum check
  if (schema.enum !== undefined) {
    const serialized = stableStringify(value);
    if (!schema.enum.some(entry => stableStringify(entry) === serialized)) {
      errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.map(e => JSON.stringify(e)).join(', ')}]`);
    }
  }

  // String-specific checks
  if (typeof value === 'string') {
    if (schema.pattern !== undefined) {
      const regex = new RegExp(schema.pattern);
      if (!regex.test(value)) {
        errors.push(`${path}: string "${value}" does not match pattern "${schema.pattern}"`);
      }
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} is less than minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}`);
    }
  }

  // Number-specific checks
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: value ${value} is less than minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: value ${value} exceeds maximum ${schema.maximum}`);
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: value ${value} must be greater than exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: value ${value} must be less than exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
    if (schema.multipleOf !== undefined && !isMultipleOf(value, schema.multipleOf)) {
      errors.push(`${path}: value ${value} is not a multiple of ${schema.multipleOf}`);
    }
  }

  // Object-specific checks
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;

    if (schema.minProperties !== undefined) {
      const count = Object.keys(obj).length;
      if (count < schema.minProperties) {
        errors.push(`${path}: object has ${count} properties, fewer than minProperties ${schema.minProperties}`);
      }
    }

    // Required properties
    if (schema.required) {
      for (const req of schema.required) {
        if (!(req in obj)) {
          errors.push(`${path}: missing required property "${req}"`);
        }
      }
    }

    // Validate properties
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in obj) {
          errors.push(...validateValue(obj[key], propSchema, `${path}.${key}`));
        }
      }
    }

    // Additional properties check
    if (schema.additionalProperties === false && schema.properties) {
      const allowed = new Set(Object.keys(schema.properties));
      for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) {
          errors.push(`${path}: unexpected additional property "${key}"`);
        }
      }
    }
  }

  // Array-specific checks
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} is less than minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (schema.uniqueItems === true && new Set(value.map(item => stableStringify(item))).size !== value.length) {
      errors.push(`${path}: array items must be unique`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateValue(value[i], schema.items, `${path}[${i}]`));
      }
    }
  }

  return errors;
}

function isMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;

  // Use the JSON decimal representation to avoid binary rounding in the remainder.
  const [dividend, dividendExponent] = getDecimalParts(value);
  const [unit, unitExponent] = getDecimalParts(divisor);
  const exponent = dividendExponent - unitExponent;
  if (exponent >= 0) {
    return (dividend * 10n ** BigInt(exponent)) % unit === 0n;
  }
  return dividend % (unit * 10n ** BigInt(-exponent)) === 0n;
}

function getDecimalParts(value: number): [coefficient: bigint, exponent: number] {
  const [mantissa = '0', exponent = '0'] = value.toString().split('e');
  const [integer = '0', fraction = ''] = mantissa.split('.');
  return [BigInt(integer + fraction), Number(exponent) - fraction.length];
}

/**
 * Get the JSON Schema type string for a value.
 */
function getJSONType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value; // 'string' | 'number' | 'boolean' | 'object' | 'undefined'
}

/**
 * Validate output against a JSON Schema file.
 *
 * @param output - The parsed output value to validate
 * @param schemaPath - Path to the JSON Schema file
 * @returns Validation result with errors array
 */
export function validateOutputSchema(output: unknown, schemaPath: string): ValidationResult {
  try {
    const schema = loadSchema(schemaPath);
    const errors = validateValue(output, schema, '$');
    return {
      valid: errors.length === 0,
      errors,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      errors: [`Failed to load or parse schema: ${message}`],
    };
  }
}

/**
 * Parse the final assistant text and validate the resulting JSON value.
 * Parsing is deliberately separate from schema loading so a non-JSON answer
 * is reported as an output error rather than being written or emitted as a
 * successful headless result.
 */
export function validateOutputText(outputText: string, schemaPath: string): ValidationResult {
  let output: unknown;
  try {
    output = JSON.parse(outputText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      errors: [`Final assistant response is not valid JSON: ${message}`],
    };
  }

  return validateOutputSchema(output, schemaPath);
}
