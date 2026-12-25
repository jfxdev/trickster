/** BitTorrent info hashes as lower-case hexadecimal. At least one is set, and a hybrid has both. */
export type InfoHashes =
  /** `v1` is SHA-1, 40 characters. `v2` is SHA-256, 64 characters. */
  { readonly v1: string; readonly v2: string | null } | { readonly v1: null; readonly v2: string };

/** `undefined` if there is none. */
export function infoHashesOf(v1: string | null, v2: string | null): InfoHashes | undefined {
  if (v1 !== null) return Object.freeze({ v1, v2 });
  return v2 === null ? undefined : Object.freeze({ v1, v2 });
}

export function includesHash({ v1, v2 }: InfoHashes, infoHash: string): boolean {
  return infoHash === v1 || infoHash === v2;
}

/** Whether every hash that `some` names is one of `all`. */
export function areIncluded(some: InfoHashes, all: InfoHashes): boolean {
  return (some.v1 === null || some.v1 === all.v1) && (some.v2 === null || some.v2 === all.v2);
}

/** The one to use where there is room for one only. */
export function mainHash(hashes: InfoHashes): string {
  return hashes.v1 === null ? hashes.v2 : hashes.v1;
}
