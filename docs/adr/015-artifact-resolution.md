# ADR 015: artifact resolution

Status: accepted (issue #5)

## Context

A search returns releases, and a client later wants the artifact behind one of them. In between the server
may have been restarted, or the provider replaced. The provider's reference is private to it and may be
sensitive. What the provider then returns is untrusted, and a wrong artifact is worse than none.

## Decision

One service, [`ArtifactResolutionService`](../../apps/server/src/application/resolution/resolution-service.ts),
turns the public ID of a release into a checked artifact. How to use it is in
[Resolving releases](../resolution.md).

### Public IDs

The `id` of a release is a sealed token: AES-256-GCM, the same construction as a search cursor (ADR 005), with
**keys of its own**. It holds the purpose, a format number, the expiry, the provider's ID and version, the
provider's reference, the category and the info hash the source declared.

- **Nothing in it can be read or changed** from outside. A cursor cannot be decrypted with these keys, and the
  purpose inside would give it away as well.
- **The server keeps no list of IDs,** so they survive a restart. They end after 24 hours, configurable up to
  seven days, and at once when the API key is rotated, because the keys are derived from it. An ID sealed with
  another key is `INVALID_REFERENCE`: nobody can tell it from a forged one.
- **It leads to one provider and one version.** If that is removed, replaced, disabled or stopped, the result is
  a typed error. No other provider is asked, and an update of a plugin ends the IDs of the former version.
- **It differs in every response,** because encryption needs a fresh nonce. It must not be compared.

### The call

A resolution is one `resolve` through `ProviderCalls` (ADR 013). It takes the slots, queue, deadline and
limit on unreturned calls that searches and probes take too, and adds none.

- **Equal requests share one call,** through the same single-flight as searches (ADR 004), here without a store.
  The key is provider, version and reference, because the IDs differ. A caller who gives up leaves, and the call
  is cancelled when nobody is left.
- **No late answer.** Once a caller has aborted or run out of time, it gets `CANCELLED` or `TIMEOUT`, whatever
  has arrived since, and nothing is recorded for it.
- **No retry and no fallback.** Both would hide which source an artifact is from.

### Magnet links

- `xt` must name exactly one torrent: at most one version 1 hash (`urn:btih:`, 40 hexadecimal or 32 Base32
  characters) and one version 2 hash (`urn:btmh:1220` and 64 hexadecimal characters). Repeating the same hash is
  fine. Two different ones of a kind, a malformed one or none at all is `INVALID_ARTIFACT`.
- At most 8,192 characters and 200 parameters.
- **The link is written anew** from what was understood: `xt`, `dn`, `xl`, `so`, `tr`, `ws` and `x.pe`. A client
  can therefore not find another meaning in it. `xs`, `as` and `kt`, topics of other networks and unknown
  parameters are left out, and so are trackers and web seeds that are not plausible URLs.
- URLs in a link are data. Nothing here opens one.

### Torrent metadata

- **Canonical bencode only:** at most 5 MiB (SDK), 64 levels and 250,000 values. Leading zeros, unsorted or
  repeated keys and trailing bytes are refused, because two programs could read them differently.
- **Info hashes are computed from the original bytes of `info`,** never from a new encoding.
- **Structure:** name, piece length, number of pieces against total size, safe and unique paths. Payload is never
  read, and no file is written.

| Kind                                                | Supported                                               |
| --------------------------------------------------- | ------------------------------------------------------- |
| Version 1 (BEP 3), one or many files, padding files | Yes, SHA-1                                              |
| Version 2 (BEP 52)                                  | Yes, SHA-256; `piece layers` are not checked            |
| Hybrid of both                                      | Yes, if both versions describe the same files           |
| Any other `meta version`                            | `UNSUPPORTED_ARTIFACT`                                  |
| Bencode that is not canonical                       | `INVALID_ARTIFACT`, although some clients would open it |
| Version 2 hashes cut to 20 bytes, as trackers use   | Never as an identity; in a magnet link they are just v1 |

### Identity

- **`verified` means computed.** Only an info hash computed from torrent metadata is recorded in the
  `IdentityLedger` of ADR 004.
- **A magnet link is `declared`,** however well-formed. It names a torrent, but nothing shows that this is the
  release the provider was asked for, or that it exists. Search therefore never merges on it.
- **Contradictions are refused.** If the release, or the provider with its artifact, declared a hash that the
  artifact does not have, the result is `IDENTITY_MISMATCH`.
- **What was verified ends** when the reference is gone, its artifact fails a check, or it leads to a magnet link
  with another hash. Failures that say nothing about the artifact, such as a timeout, change nothing.
- Only the resolved reference is recorded. Other releases with the same declared hash stay as they are.

### Metadata

The artifact carries what the provider returned with it, completed with what the search had said about the
same reference:

- A value that only one side has is kept, with its provenance. Unknown attributes are kept too.
- If both have one, `source` beats `inferred`, and between equals the resolution wins as the more recent. The
  other value is listed in `conflicts`, with its provenance.
- If both sets of attributes together exceed the limits of the SDK, those of the search are left out and named
  in `omitted`. Dropping only some could mislead.

### What is stored

| Data                                        | Kept                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| Artifacts, magnet links, torrent metadata   | Never                                                                              |
| Results and failures                        | Never. A second request asks the source again                                      |
| The provider's reference                    | Only inside the ID, encrypted, with the client. In memory it is a keyed digest     |
| Metadata of releases that a search returned | In memory, one sixteenth of `cache.maxBytes`, as long as their IDs. Never in Redis |
| The same, if it seems to hold a credential  | Never                                                                              |
| Verified identities                         | In memory, for a day (ADR 004)                                                     |

Stored metadata only completes a fresh answer. After `ACCESS_DENIED` or `CHALLENGE_REQUIRED`, whatever the
provider had said before is no longer used, so a refusal cannot be undone from memory.

Logs name the provider, the code and the rule that was broken. Counters use fixed words only.

## Alternatives

- **An ID that is a digest,** as before, is shorter and stable, but needs a table, and a restart would end all IDs.
- **Signing instead of encrypting** would show the provider's reference to every client.
- **Caching resolved artifacts** saves a request, but artifacts carry passkeys and signed URLs of the source, and
  nothing reliably tells which do.
- **Passing magnet links on unchanged** keeps unusual parameters, but also whatever a client may trip over.
- **Accepting loose bencode** opens a few more old torrents. Its hash would then depend on who reads it.
- **Trusting magnet links that agree** would let two sources with the same wrong page confirm each other.
- **Parsing in a worker** would keep the event loop free, at the cost of copies and a second lifecycle. The limits
  bound the time instead: about 0.1 seconds for the largest number of files, measured on 4 virtual CPUs with Node.js 22.
  #9 decides about low-power hardware.
- **Libraries** for bencode and magnet links are small as well, but either lenient or without access to the
  original bytes of `info`.

## Consequences

- An ID is up to 4,096 characters long, so #7 should accept it in a body or allow for it in a path.
- **Clients that need a stable identifier,** such as the GUID of Torznab, must not use `id` (#7).
- After a restart a resolution still works, but no longer knows what the search had said.
- Torrents with more than 250,000 values are refused. That is roughly 50,000 files.
