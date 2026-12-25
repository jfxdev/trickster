# Resolving releases

How server code turns a release into a magnet link or torrent metadata. The reasons are in
[ADR 015](adr/015-artifact-resolution.md). Clients use the
[REST API](api.md) or [Torznab](torznab.md).

```ts
const { items } = await application.search.search({ query }, { signal });
const outcome = await application.resolution.resolve(items[0].id, { signal });
if (outcome.ok) {
  outcome.value.artifact; // { type: 'magnet', uri, ... } or { type: 'torrent', bytes, ... }
  outcome.value.identity; // `verified` for torrent metadata, `declared` for a magnet link
  outcome.value.infoHashes; // { v1, v2 }, one of which may be null
  outcome.value.conflicts; // where search and resolution disagree
} else {
  outcome.error; // { code, message, retry? }
}
```

- `resolve` never rejects. It accepts the `id` of a release or of an alternative, and nothing else.
- Abort `signal` to give up. A call takes at most `search.providerTimeoutMs`, waiting included.
- `error.message` is safe to show.
- **Do not log or store an artifact.** Its trackers may carry the credentials of a user of the source.
- **Trackers, web seeds and peers in an artifact are untrusted.** Do not open them.

## Errors

| Code                                    | Meaning                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| `INVALID_REFERENCE`                     | Not an ID of this server, sealed with an earlier API key, or refused by the provider |
| `EXPIRED_REFERENCE`                     | Search again                                                                         |
| `UNKNOWN_PROVIDER`, `VERSION_MISMATCH`  | The plugin was removed or replaced. Search again                                     |
| `PROVIDER_DISABLED`, `PROVIDER_STOPPED` | The provider cannot be called now                                                    |
| `NOT_FOUND`                             | The source no longer has it                                                          |
| `INVALID_ARTIFACT`                      | Malformed, ambiguous, beyond a limit, or of another category                         |
| `UNSUPPORTED_ARTIFACT`                  | Torrent metadata of an unknown version                                               |
| `IDENTITY_MISMATCH`                     | The artifact does not have the info hash that was declared                           |
| `EXPIRED_ARTIFACT`                      | The provider returned an artifact whose time was over                                |
| `CANCELLED`, `TIMEOUT`                  | `signal` was aborted, or the time ran out                                            |
| Others                                  | As for any [provider call](provider-execution.md)                                    |

The server log names the rule behind an `INVALID_ARTIFACT`, never the value.

## Settings

```yaml
resolution:
  referenceTtlSeconds: 86400 # 604800, how long the ID of a release can be resolved
```

IDs survive a restart. Rotating `TRICKSTER_API_KEY` ends all of them, and so does updating a plugin for its own.

`application.counters.snapshot()` counts resolutions by result (`resolution/verified`,
`resolution/IDENTITY_MISMATCH`), those that shared a call (`resolution-coalesced`) and their time.

## Limitations

- A magnet link is checked for its form only. Whether it leads to the release is unknown.
- `piece layers` of version 2 torrents are not checked against their roots.
- Torrent metadata is returned byte for byte, with the trackers and web seeds it contains.
- Some old torrents with unsorted keys are refused.
- What a search knew about a release is lost with a restart, or earlier if memory is short. The artifact then
  has only the metadata that the provider returns with it.
- A hybrid torrent is recorded under one of its two hashes. It is not merged with a release known by the other.
