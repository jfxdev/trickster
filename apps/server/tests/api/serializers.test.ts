import { createRequire } from 'node:module';
import { SerializerSelector } from '@fastify/fast-json-stringify-compiler';
import { describe, expect, it, vi } from 'vitest';
import { createSerializerFactory } from '../../src/api/serializers.js';

const text = { type: 'object', properties: { value: { type: 'string' } } };
const number = { type: 'object', properties: { value: { type: 'integer' } } };
const route = (schema: unknown, url = '/one', httpStatus = '200') => ({
  method: 'GET',
  url,
  httpStatus,
  schema,
});

function setup() {
  const build = SerializerSelector();
  const compiled = vi.fn();
  const factory = createSerializerFactory((schemas, options) => {
    const compile = build(schemas, options);
    return (definition) => {
      compiled(definition.schema);
      return compile(definition);
    };
  });
  return { factory, compiled };
}

describe('serializers', () => {
  it('are compiled once for equal schemas, whatever the route and the status', () => {
    const { factory, compiled } = setup();
    const compile = factory({}, {});
    const first = compile(route(text));
    expect(compile(route(structuredClone(text), '/two', '404'))).toBe(first);
    expect(compiled).toHaveBeenCalledTimes(1);
  });

  it('are kept apart for different schemas, and leave out what a schema does not have', () => {
    const { factory, compiled } = setup();
    const compile = factory({}, {});
    const value = { value: '7', secret: 'x' };
    expect(compile(route(text))(value)).toBe('{"value":"7"}');
    expect(compile(route(number))(value)).toBe('{"value":7}');
    expect(compiled).toHaveBeenCalledTimes(2);
  });

  it('are not shared between sets of named schemas', () => {
    const { factory } = setup();
    const shared = route({ $ref: 'Item#' });
    const named = (schema: object) => ({ Item: { $id: 'Item', ...schema } });
    const value = { value: '7' };
    expect(factory(named(text), {})(shared)(value)).toBe('{"value":"7"}');
    expect(factory(named(number), {})(shared)(value)).toBe('{"value":7}');
  });
});

describe('the compiler', () => {
  it('is the one that Fastify brings', () => {
    const own = createRequire(import.meta.url);
    const ofFastify = createRequire(own.resolve('fastify'));
    const name = '@fastify/fast-json-stringify-compiler';
    expect(own.resolve(name)).toBe(ofFastify.resolve(name));
  });
});
