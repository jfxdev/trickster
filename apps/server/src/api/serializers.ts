import {
  SerializerSelector,
  type RouteDefinition,
  type Serializer,
  type SerializerFactory,
} from '@fastify/fast-json-stringify-compiler';

/**
 * The compiler Fastify uses anyway, but each distinct schema is compiled only once. Nearly every
 * route repeats the schemas of the errors, and the administrative routes are mounted twice. Left
 * alone, that is most of the time the service takes to start.
 */
export function createSerializerFactory(
  build: SerializerFactory = SerializerSelector(),
): SerializerFactory {
  return (externalSchemas, options) => {
    // A serializer depends on nothing but its schema and these two, so not on the route.
    const compile = build(externalSchemas, options);
    const compiled = new Map<string, Serializer>();
    return (route: RouteDefinition) => {
      const key = JSON.stringify(route.schema);
      const serializer = compiled.get(key) ?? compile(route);
      compiled.set(key, serializer);
      return serializer;
    };
  };
}
