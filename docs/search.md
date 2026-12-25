# Searching

How server code searches, and what an operator can tune. The reasons are in
[ADR 004](adr/004-search-and-cache.md) and [ADR 005](adr/005-pagination.md). There is no HTTP endpoint for it
yet (#7).

```ts
const response = await application.search.search(
  { query: { category: 'movie', title: 'Example', pageSize: 25 } },
  { signal },
);
response.items; // releases, each with `alternatives` from other sources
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

- **#5:** `item.provider` and `item.ref` identify a release for the executor. `release.id` is stable for a
  provider version and API key, but nothing maps it back yet.
- **#7:** do not send `ref` to clients. A cursor can take tens of kilobytes, so accept it in a body. The
  time limit of a search is `search.deadlineMs`; abort `signal` when the client disconnects.
- **#9:** publish the counters. Their names contain provider IDs and fixed words only.
- **#15:** the order is a fair merge, not a ranking. Ranking one page keeps cursors valid.

## Settings

All optional. These are the defaults, with the highest accepted value:

```yaml
search:
  deadlineMs: 30000 # 60000, for a whole search
  providerTimeoutMs: 25000 # 60000, for one page of one provider
  concurrency: 8 # 32 provider calls at once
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
cache level. It keeps pages over a restart. If it fails, the local cache goes on. Use a private network and set
`maxmemory` with an eviction policy such as `allkeys-lru`. **It does not allow more than one replica.**
