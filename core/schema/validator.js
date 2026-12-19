import { ViceKitError, ERROR_CODES } from '../errors.js';

/**
 * Small dependency-free JSON Schema (draft 2020-12 subset) validator.
 * Supports the keywords used by ViceKit schemas: type, enum, const, required,
 * properties, additionalProperties, patternProperties, items, minItems,
 * maxItems, uniqueItems, minLength, maxLength, pattern, format, minimum,
 * maximum, exclusiveMinimum, exclusiveMaximum, oneOf, anyOf, allOf, $ref and
 * local $defs.
 */

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value, type) {
  if (Array.isArray(type)) return type.some((t) => matchesType(value, t));
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeOf(value) === type;
}

function resolveRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) throw new Error(`unsupported $ref: ${ref}`);
  const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !(part in cur)) throw new Error(`unresolvable $ref: ${ref}`);
    cur = cur[part];
  }
  return cur;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function validateNode(value, schema, root, path, errors) {
  if (schema === true || schema === null || schema === undefined) return;
  if (schema === false) {
    errors.push({ path, message: 'value is not allowed' });
    return;
  }
  if (schema.$ref) {
    let target;
    try {
      target = resolveRef(root, schema.$ref);
    } catch (err) {
      errors.push({ path, message: err.message });
      return;
    }
    validateNode(value, target, root, path, errors);
    // sibling keywords still apply in 2020-12
  }
  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    errors.push({ path, message: `expected type ${Array.isArray(schema.type) ? schema.type.join('|') : schema.type}, got ${typeOf(value)}` });
    return;
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) errors.push({ path, message: `must equal ${JSON.stringify(schema.const)}` });
  if (schema.enum !== undefined && !schema.enum.some((e) => deepEqual(value, e))) {
    errors.push({ path, message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push({ path, message: `length ${value.length} < minLength ${schema.minLength}` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push({ path, message: `length ${value.length} > maxLength ${schema.maxLength}` });
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push({ path, message: `does not match pattern ${schema.pattern}` });
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push({ path, message: 'invalid date-time' });
    if (schema.format === 'uri' && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) errors.push({ path, message: 'invalid uri' });
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `value ${value} < minimum ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `value ${value} > maximum ${schema.maximum}` });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push({ path, message: `value ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}` });
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push({ path, message: `value ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `array length ${value.length} < minItems ${schema.minItems}` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `array length ${value.length} > maxItems ${schema.maxItems}` });
    if (schema.uniqueItems) {
      const seen = new Set(value.map((v) => JSON.stringify(v)));
      if (seen.size !== value.length) errors.push({ path, message: 'array items must be unique' });
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => validateNode(item, schema.items, root, `${path}[${i}]`, errors));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) errors.push({ path: `${path}.${key}`, message: 'is required' });
      }
    }
    const props = schema.properties ?? {};
    const matched = new Set();
    for (const [key, val] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        matched.add(key);
        validateNode(val, props[key], root, `${path}.${key}`, errors);
      } else {
        let matchedPattern = false;
        for (const [pattern, sub] of Object.entries(schema.patternProperties ?? {})) {
          if (new RegExp(pattern).test(key)) {
            matchedPattern = true;
            matched.add(key);
            validateNode(val, sub, root, `${path}.${key}`, errors);
          }
        }
        if (!matchedPattern) {
          if (schema.additionalProperties === false) {
            errors.push({ path: `${path}.${key}`, message: `additional property '${key}' is not allowed` });
          } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
            validateNode(val, schema.additionalProperties, root, `${path}.${key}`, errors);
          }
        }
      }
    }
  }
  if (schema.allOf) for (const sub of schema.allOf) validateNode(value, sub, root, path, errors);
  if (schema.anyOf) {
    const ok = schema.anyOf.some((sub) => {
      const e = [];
      validateNode(value, sub, root, path, e);
      return e.length === 0;
    });
    if (!ok) errors.push({ path, message: 'does not match anyOf schemas' });
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((sub) => {
      const e = [];
      validateNode(value, sub, root, path, e);
      return e.length === 0;
    }).length;
    if (matches !== 1) errors.push({ path, message: `must match exactly one oneOf schema (matched ${matches})` });
  }
  if (schema.if) {
    const condErrors = [];
    validateNode(value, schema.if, root, path, condErrors);
    if (condErrors.length === 0 && schema.then) validateNode(value, schema.then, root, path, errors);
    if (condErrors.length > 0 && schema.else) validateNode(value, schema.else, root, path, errors);
  }
}

export function validateSchema(schema, value, { root = schema } = {}) {
  const errors = [];
  validateNode(value, schema, root, '$', errors);
  return { valid: errors.length === 0, errors };
}

export function assertSchema(schema, value, label = 'value') {
  const res = validateSchema(schema, value);
  if (!res.valid) {
    throw new ViceKitError(ERROR_CODES.ARG, `${label} failed schema validation: ${res.errors[0].path} ${res.errors[0].message}`, { errors: res.errors });
  }
  return true;
}

export function formatErrors(errors) {
  return errors.map((e) => `${e.path}: ${e.message}`).join('; ');
}
