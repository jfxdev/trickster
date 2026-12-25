# Searching

How server code searches, and what an operator can tune. The reasons are in
[ADR 004](adr/004-search-and-cache.md) and [ADR 005](adr/005-pagination.md). There is no HTTP endpoint for it
yet (#7).

```ts
const response = await application.search.search(
  { query: { category: 'movie', title: 'Example', pageSize: 25 } },
  { signal },
);
response.items; // releases, each with its `identity` and its `alternatives`
response.nextCursor; // absent at the end
response.providers; // one report per provider: ok, stale or failed
response.partial; // some provider failed, was stale or was cut short
```

For the next page, send the same request with `cursor: response.nextCursor`. A page may be empty and still have
a next one.

Optional fields of a request: `providers` (only these IDs) and `requires` (only providers that search by these
fields themselves).

`search` rejects only with an `AppError`:

| Code                                                  | Meaning                                                         |
| ----------------------------------------------------- | --------------------------------------------------------------- |
| `INVALID_QUERY`, `UNKNOWN_PROVIDER`                   | The request is wrong. `issues` names fields, never their values |
| `INVALID_CURSOR`, `EXPIRED_CURSOR`, `CURSOR_MISMATCH` | Start again from the first page                                 |
| `OVERLOADED`                                          | Too many searches are running                                   |
| `UNAVAILABLE`                                         | The service is stopping                                         |
| `CANCELLED`                                           | `signal` was aborted                                            |

`application.health.check(id, signal)` probes a provider. A successful probe is cached for up to
`healthTtlSeconds`, or less if the provider asks for less; a failed one, or one whose message
seems to contain a credential, is not cached.
`application.counters.snapshot()` returns totals since startup for searches, provider calls, the cache and
truncated pagination.

## For the issues that build on this

- **#5:** see [below](#for-resolution-5).
- **#7:** do not send `ref` to clients. A cursor can take tens of kilobytes, so accept it in a body. The
  time limit of a search is `search.deadlineMs`; abort `signal` when the client disconnects.
- **#9:** publish the counters. Their names contain provider IDs and fixed words only.
- **#15:** see [below](#for-ranking-15).

### For resolution (#5)

- `item.provider` and `item.ref`, and those of every alternative, identify a release for
  [`calls.resolve`](provider-execution.md#for-resolution-5). `release.id` is stable for a provider version and API
  key, but nothing maps it back yet.
- The composition root has the ledger of verified identities as `searching.identities`. Pass it to the
  resolution service:

```ts
// The application has computed the hash itself, and it does not contradict `release.infoHash`.
identities.record({ id, version }, ref, { infoHash, basis: 'torrent' });
// NOT_FOUND, a mismatch, or an artifact that did not pass validation.
identities.forget({ id, version }, ref);
```

- `infoHash` must be computed by the application from the original bytes of the `info` dictionary. **Never pass on
  `artifact.infoHash`, `release.infoHash` or the hash in a magnet link,** which are declarations. A release that
  resolves to a magnet link stays `declared`.
- Do not record a late result, one of a cancelled call, or one whose hash differs from a declared one.
- Later searches then merge equal releases by themselves. Search needs no change.

### For ranking (#15)

- The order is a fair merge, not a ranking. Rank the `items` of one response: that leaves cursors valid,
  because what has been returned does not depend on the order. Do not reorder inside `Collector` or `Source`.
- `identity.status` tells verified from declared. Do not treat equal declared hashes as the same release, and do
  not add up their seeders.
- Every alternative has its own `release`, `ref` and `identity`. Choosing another one to show first is fine if
  the whole `SourceRelease` moves and the former one becomes an alternative. Do not mix fields.

## Settings

All optional. These are the defaults, with the highest accepted value:

```yaml
search:
  deadlineMs: 30000 # 60000, for a whole search
  providerTimeoutMs: 25000 # 60000, for one call of a provider in any operation
  concurrency: 8 # 32 provider calls at once, searches, resolutions and probes together
  providerConcurrency: 2 # 4 for one provider
  queueSize: 100 # 1000 calls waiting
  maxSearches: 8 # 64 at once; more are refused
  maxPagesPerSearch: 3 # 10 pages of one provider for one request
  maxDepth: 20 # 100 pages of one provider by following cursors
  maxResults: 500 # 2000 releases by following cursors
  cursorTtlSeconds: 900 # 86400
cache: # a lifetime of 0 turns it off
  searchTtlSeconds: 300 # 86400
  emptyTtlSeconds: 30 # 3600
  healthTtlSeconds: 30 # 3600
  staleIfErrorSeconds: 600 # 3600
  maxBytes: 134217728 # 1073741824, everything cached in memory
  maxEntries: 10000 # 100000
providers:
  example-id: { enabled: true, priority: 10 } # -100 to 100, default 0; breaks ties only
```

`TRICKSTER_REDIS_URL` (`redis://` or `rediss://`, with user and password if needed) adds a Redis server as a second
cache level for what does not fit into `cache.maxBytes`. If it fails, the local cache goes on. Use a private network
and set `maxmemory` with an eviction policy such as `allkeys-lru`. **It does not allow more than one replica.**

**Redis does not keep pages over a restart.** After a restart, a reconnection or a failed deletion nothing stored
before is used, because a source may have withdrawn it meanwhile. Only pages of known, harmless fields are stored
there, encrypted with a key that exists only in the running process. See
[what may leave the process](adr/004-search-and-cache.md#what-may-leave-the-process).

After `ACCESS_DENIED` or `CHALLENGE_REQUIRED` the page in question is deleted, and no older page of that provider
stands in for a failure any more.

A test against a real Redis is skipped unless `TRICKSTER_TEST_REDIS_URL` names a server it may use. It cuts all
connections to it.
