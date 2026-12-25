import { z } from 'zod';

const opaque = z
  .string()
  .max(2048)
  .regex(/^[\x21-\x7E]+$/, 'must be printable ASCII without spaces');

declare const brand: unique symbol;
type Opaque<Name extends string> = string & { readonly [brand]: Name };

/** Source-local release reference. Only the provider that issued it may interpret it. */
export type ReleaseRef = Opaque<'ReleaseRef'>;
/** Pagination continuation. Only the provider that issued it may interpret it. */
export type Cursor = Opaque<'Cursor'>;

export const releaseRefSchema = opaque.transform((value) => value as ReleaseRef);
export const cursorSchema = opaque.transform((value) => value as Cursor);

export function releaseRef(value: string): ReleaseRef {
  return releaseRefSchema.parse(value);
}

export function cursor(value: string): Cursor {
  return cursorSchema.parse(value);
}
