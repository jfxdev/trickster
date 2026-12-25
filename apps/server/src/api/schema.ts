import { z } from 'zod';

export type JsonSchema = Readonly<Record<string, unknown>>;

// One definition for the TypeScript type, for validation and serialization by Fastify, and for OpenAPI.
const registry = z.registry<{ readonly id: string }>();

/** Names a schema, so that routes and other schemas can refer to it. */
export function named<T extends z.ZodType>(
  id: string,
  schema: T,
  meta: { readonly description?: string; readonly examples?: readonly unknown[] } = {},
): T {
  registry.add(schema, { id });
  // Descriptions are read from here, as those of `describe` are.
  z.globalRegistry.add(schema, { ...meta });
  return schema;
}

/** A reference to a named schema, for the schema of a route. */
export const ref = (id: string): { readonly $ref: string } => ({ $ref: `${id}#` });

const isObject = (value: unknown): value is JsonSchema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `string or null` as one type instead of two alternatives, which is easier to read and to serialize. */
function simplify(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(simplify);
  if (!isObject(value)) return value;
  const entries = Object.entries(value).flatMap(([key, item]) => {
    // Zod states the greatest safe integer. It limits nothing here, and tools take it for an example.
    if (key === '$schema' || (key === 'maximum' && item === Number.MAX_SAFE_INTEGER)) return [];
    return [[key, key === '$ref' ? `${String(item)}#` : simplify(item)] as const];
  });
  const schema = Object.fromEntries(entries) as JsonSchema;
  const { anyOf, ...rest } = schema;
  if (!Array.isArray(anyOf) || anyOf.length !== 2) return schema;
  const [first, second] = anyOf as unknown[];
  if (!isObject(first) || !isObject(second) || second['type'] !== 'null') return schema;
  const { type } = first;
  if (typeof type !== 'string' || type === 'object' || type === 'array' || 'enum' in first) {
    return schema;
  }
  return { ...first, ...rest, type: [type, 'null'] };
}

/** One schema on its own, for a route that is not part of the public document. */
export const jsonSchemaOf = (schema: z.ZodType): JsonSchema =>
  simplify(z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })) as JsonSchema;

/** Every named schema, with `$id`. */
export function namedSchemas(): readonly JsonSchema[] {
  const { schemas } = z.toJSONSchema(registry as never, {
    target: 'draft-7',
    io: 'input',
    uri: (id: string) => id,
  }) as unknown as { schemas: Readonly<Record<string, unknown>> };
  return Object.values(schemas).map((schema) => simplify(schema) as JsonSchema);
}
