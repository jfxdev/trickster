import type { UnderlyingSource } from 'node:stream/web';

// The typings of Vitest refer to those of happy-dom, which use a name that @types/node 22 lacks. Older
// versions of happy-dom do not, but have known vulnerabilities.
declare module 'node:stream/web' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Only the name is missing.
  interface UnderlyingDefaultSource<R> extends UnderlyingSource<R> {}
}
