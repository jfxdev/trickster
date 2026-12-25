# ADR 017: release identity

Status: accepted (issues #4 and #5). The API (#7) publishes what this decides.

## Context

Clients need to recognize a release that they have seen before. RSS readers and Torznab clients do so by a
GUID. Until now a release had only an ID that differs in every response on purpose, so a client would have
taken every release for a new one with every search. Its other identities do not fit either: the provider's
reference is private, and most releases have no info hash that anybody has checked.

## Decision

A release has four identities, and none stands in for another.

|                      | Field                    | Names                                    | Same for how long                 | Who may see it          |
| -------------------- | ------------------------ | ---------------------------------------- | --------------------------------- | ----------------------- |
| **GUID**             | `guid`                   | a release as one source lists it         | until the API key is rotated      | clients                 |
| Resolution reference | `release.id`             | one permission to resolve it             | one response, 24 hours by default | clients                 |
| Provider reference   | `ref`                    | the release, in the provider's own terms | up to the provider                | nobody outside          |
| Content identity     | `identity`, `infoHashes` | the bytes of the `info` dictionary       | forever, if it is `verified`      | clients, with its basis |

### The GUID

It is HMAC-SHA-256 over the JSON array `["release-guid", 1, <provider ID>, <provider reference>]`, written as 43
characters of Base64url. The key is derived from the API key for this purpose only.
[`release-guid.ts`](../../apps/server/src/application/identity/release-guid.ts) computes it, and nothing else may.

- **Every listed release has its own:** the items of a search and each of their `alternatives`. The result of a
  resolution has the same one as the release it came from.
- **It says nothing about content.** Two sources that offer the same torrent have two GUIDs, whatever is declared
  or verified. Equal releases are found through `alternatives`, and there only by verified content (ADR 009).
- **It cannot be resolved,** and is no secret either. Only `release.id` leads to an artifact.
- **It does not reveal the reference.** Without the key nobody can confirm a guess, which a plain hash of a short
  or predictable reference would allow.

| Change                                          | GUID    | Resolution reference         | Verified identity   |
| ----------------------------------------------- | ------- | ---------------------------- | ------------------- |
| Another response, page or expired reference     | same    | new                          | kept                |
| Restart of the server                           | same    | still valid                  | forgotten           |
| New version of the provider, same reference     | same    | ends with `VERSION_MISMATCH` | verified anew       |
| New version of the provider, other references   | **new** | ends with `VERSION_MISMATCH` | verified anew       |
| The provider is registered under another ID     | **new** | ends with `UNKNOWN_PROVIDER` | verified anew       |
| Metadata, declared hash or verification changes | same    | new                          | as resolution finds |
| The API key is rotated                          | **new** | ends, `INVALID_REFERENCE`    | forgotten (restart) |

So a provider should use one reference for one release, in every version. The authoring guide says so.

### Merged items

If verified content merges releases, the one that the merge reaches first is the item, and the others are its
alternatives. Relevance has no part in that: it is the place in the list of its source, then the priority of the
source, then its ID (ADR 004). So the item changes when a source lists its releases in another order, fails, or is
switched off. **The GUID of an item is stable for the release it shows, not for the group.** A client that must
not take another leading source for something new also compares the GUIDs of the alternatives.

### Content identity

- `declared`: the source, or a magnet link, names a hash. Never a reason to merge.
- `verified`: this application computed the hashes from the original `info` dictionary. It holds both, version 1
  and version 2 (BEP 3 and BEP 52), as far as the torrent has them, with `basis: 'torrent'` and the time.
- **Two verified releases are equal only if both hashes are.** The two come from the same bytes, so for the same
  torrent they always agree, and a hybrid is recognized whichever hash its sources go by. If only one of the two
  agrees, the torrents are different ones, and one was made to collide. A version 1 torrent and a hybrid of the
  same files are different torrents, too, and stay apart.
- A source that declares either hash of a verified torrent does not contradict it. One that declares another hash
  does, and its release counts as `declared` until it is resolved again.
- The hashes identify torrent metadata. **Nobody here has seen the payload.** What is and is not checked is in
  [ADR 015](015-artifact-resolution.md).

Verifications are kept in memory for 24 hours, for 10,000 releases, by provider, version and reference. They end
earlier if the reference turns out to be gone, the artifact fails validation, or it leads to other content. A
refusal of the source does not end them: they are a finding of this application about content, not something the
source said. Whoever lost one gets two items in place of one, never a wrong merge.

## Compatibility

`guid` is an additional field next to `release`, whose schema in the SDK is unchanged. Changing how it is computed
is a breaking change for every client even though no type changes, so a test pins the value. The number in the
array is there for the day it has to happen.

## Alternatives

- **A plain hash.** Needs no key and survives a rotation, but a reference can be guessed from it.
- **A secret of its own, or a random one kept on disk.** Survives a rotation. It would be the only thing a
  stateless installation has to keep, and one more secret to configure. Rotation is rare, and the cost is that
  releases look new once.
- **The info hash if known.** Changes once a hash becomes known, and lets a source take over the GUID of another.
- **The provider's version in the hash.** Every update of a plugin would make everything look new.
- **A deterministic resolution reference.** Needs encryption that hides less, and couples how long a release can
  be recognized to how long it can be resolved.

## Consequences

- Torznab can use `guid` with `isPermaLink="false"`, and the REST API can publish it as it is.
- Rotating the API key makes every release look new to clients. The operating instructions of #7 and #8 say so.
