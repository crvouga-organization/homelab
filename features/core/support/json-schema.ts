/** A JSON Schema (draft 2020-12) checker for the keywords
 * schema/fleet.schema.json uses, so the schema an editor checks fleet.json
 * with can be compared with the parser. A keyword it does not know fails
 * loudly instead of being ignored.
 */
type Schema = Record<string, unknown>;

const KNOWN = new Set([
  'default',
  '$schema',
  'title',
  'description',
  'type',
  'const',
  'enum',
  'pattern',
  'minLength',
  'maxLength',
  'propertyNames',
  'format',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minItems',
  'minProperties',
  'maxItems',
  'uniqueItems',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'oneOf',
  'anyOf',
]);

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

function conformsString(schema: Schema, value: string): boolean {
  if (
    typeof schema['pattern'] === 'string' &&
    !new RegExp(schema['pattern'], 'u').test(value)
  )
    return false;
  if (
    typeof schema['minLength'] === 'number' &&
    value.length < schema['minLength']
  )
    return false;
  if (
    typeof schema['maxLength'] === 'number' &&
    value.length > schema['maxLength']
  )
    return false;
  if (schema['format'] === 'email' && !EMAIL.test(value)) return false;
  return true;
}

function conformsNumber(schema: Schema, value: number): boolean {
  if (typeof schema['minimum'] === 'number' && value < schema['minimum'])
    return false;
  if (
    typeof schema['exclusiveMinimum'] === 'number' &&
    value <= schema['exclusiveMinimum']
  )
    return false;
  if (typeof schema['maximum'] === 'number' && value > schema['maximum'])
    return false;
  return true;
}

function conformsArray(schema: Schema, value: unknown[]): boolean {
  if (
    typeof schema['minItems'] === 'number' &&
    value.length < schema['minItems']
  )
    return false;
  if (
    typeof schema['maxItems'] === 'number' &&
    value.length > schema['maxItems']
  )
    return false;
  if (
    schema['uniqueItems'] === true &&
    new Set(value.map((item) => JSON.stringify(item))).size !== value.length
  )
    return false;
  if (
    schema['items'] &&
    !value.every((item) => conforms(schema['items'] as Schema, item))
  )
    return false;
  return true;
}

function conformsObject(
  schema: Schema,
  fields: Record<string, unknown>
): boolean {
  if (
    typeof schema['minProperties'] === 'number' &&
    Object.keys(fields).length < schema['minProperties']
  )
    return false;
  const properties = (schema['properties'] ?? {}) as Record<string, Schema>;
  const required = (schema['required'] ?? []) as string[];
  if (required.some((key) => !(key in fields))) return false;
  for (const [key, item] of Object.entries(fields)) {
    if (
      schema['propertyNames'] &&
      !conforms(schema['propertyNames'] as Schema, key)
    )
      return false;
    if (Object.hasOwn(properties, key)) {
      if (!conforms(properties[key]!, item)) return false;
    } else if (schema['additionalProperties'] === false) return false;
    else if (
      typeof schema['additionalProperties'] === 'object' &&
      !conforms(schema['additionalProperties'] as Schema, item)
    )
      return false;
  }
  return true;
}

function conformsCombinators(schema: Schema, value: unknown): boolean {
  if (Array.isArray(schema['oneOf'])) {
    const matching = (schema['oneOf'] as Schema[]).filter((option) =>
      conforms(option, value)
    );
    if (matching.length !== 1) return false;
  }
  if (Array.isArray(schema['anyOf'])) {
    if (
      !(schema['anyOf'] as Schema[]).some((option) => conforms(option, value))
    )
      return false;
  }
  return true;
}

/** Resolve local JSON pointers in the fleet schema before descending. */
function expandPointers(root: Schema, item: unknown): unknown {
  if (Array.isArray(item))
    return item.map((child) => expandPointers(root, child));
  if (item === null || typeof item !== 'object') return item;
  const value = item as Schema;
  const pointer = value['$ref'];
  if (typeof pointer === 'string') {
    if (!pointer.startsWith('#/$defs/'))
      throw new Error('Only local definitions are supported');
    const target = pointer
      .slice(2)
      .split('/')
      .reduce<Schema>((at, key) => at[key] as Schema, root);
    if (!target) throw new Error('Unknown schema reference ' + pointer);
    return expandPointers(root, target);
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k !== '$defs')
      .map(([k, v]) => [k, expandPointers(root, v)])
  );
}

export function conforms(schema: Schema, value: unknown): boolean {
  if (schema['$defs']) schema = expandPointers(schema, schema) as Schema;
  for (const key of Object.keys(schema))
    if (!KNOWN.has(key)) throw new Error(`Unsupported schema keyword ${key}.`);
  if (schema['type'] !== undefined) {
    const actual = typeOf(value);
    const wanted = schema['type'];
    const matches =
      actual === wanted || (wanted === 'number' && actual === 'integer');
    if (!matches) return false;
  }
  if (
    'const' in schema &&
    JSON.stringify(schema['const']) !== JSON.stringify(value)
  )
    return false;
  if (
    Array.isArray(schema['enum']) &&
    !schema['enum'].some(
      (option) => JSON.stringify(option) === JSON.stringify(value)
    )
  )
    return false;
  if (typeof value === 'string' && !conformsString(schema, value)) return false;
  if (typeof value === 'number' && !conformsNumber(schema, value)) return false;
  if (Array.isArray(value) && !conformsArray(schema, value)) return false;
  if (
    typeOf(value) === 'object' &&
    !conformsObject(schema, value as Record<string, unknown>)
  )
    return false;
  return conformsCombinators(schema, value);
}
