# Searching

How server code searches, and what an operator can tune. The reasons are in
[ADR 004](adr/004-search-and-cache.md), [ADR 005](adr/005-pagination.md) and [ADR 014](adr/014-ranking.md). There is no HTTP endpoint for it
yet (#7).

```ts
const response = await application.search.search(
  { query: { category: 'movie', title: 'Example', pageSize: 25 } },
  { signal },
);
response.items; // releases by relevance, each with its `id`, `identity` and `alternatives`
response.nextCursor; // absent at the end
response.providers; // one report per provider: ok, stale or failed
response.partial; // some provider failed, was stale or was cut short
```

To get the magnet link or torrent metadata of a release, [resolve](resolution.md) its `id`. Releases are merged
only once both have been resolved to torrent metadata with the same info hash.

For the next page, send the same request with `cursor: response.nextCursor`. A page may be empty and still have
a next one.

Optional fields of a request: `providers` (only these IDs), `requires` (only providers that search by these
fields themselves) and `preferences` (labels that move matching releases up without leaving others out):
`platform` for games, `edition` for movies and games, `quality` for movies and series.

## Ranking

Each page is ordered by relevance. `item.relevance` explains the place of a release:

```ts
item.relevance.score; // 0 to 1000, comparable within one search only
item.relevance.signals; // such as { title: 1, year: null, availability: 0.7, ... }; null is "does not say"
```

**Ranking is local to the page.** What is on a page is decided by the fair merge, so a later page can have a
better match. Ask for a larger `pageSize`, up to 100, to rank more releases together.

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
`application.counters.snapshot()` returns totals since startup for searches, ranking, provider calls, the cache
and truncated pagination.

## For the issues that build on this

- **#7:** do not send `ref` to clients. `guid` is what they recognize a release by, and [`id`](resolution.md) what
  they resolve; it differs in every response ([ADR 017](adr/017-release-identity.md)). Publish both for each
  alternative too. A cursor can take tens of kilobytes, so accept it in a body. The
  time limit of a search is `search.deadlineMs`; abort `signal` when the client disconnects.
- **#9:** publish the counters. Their names contain provider IDs and fixed words only.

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
ranking:
  weights: # whole numbers; 0 turns a signal off
    title: 100 # 50 to 100
    year: 25 # 50
    language: 25 # 50
    episode: 40 # 50, season and episode together
    platform: 25 # 50
    edition: 10 # 50
    quality: 10 # 50
    availability: 4 # 15
    priority: 3 # 15
    completeness: 2 # 15
cache: # a lifetime of 0 turns it off
  searchTtlSeconds: 300 # 86400
  emptyTtlSeconds: 30 # 3600
  healthTtlSeconds: 30 # 3600
  staleIfErrorSeconds: 600 # 3600
  maxBytes: 134217728 # 1073741824, everything cached in memory; 1/16 is for resolution
  maxEntries: 10000 # 100000
providers:
  example-id: { enabled: true, priority: 10 } # -100 to 100, default 0
```

### Tuning the ranking

Change one weight at a time and look at `relevance.signals` of the results that are in the wrong place.

- Only the ratio of the weights matters. Doubling all of them changes nothing.
- Similar titles have at most 0.8, an alias 0.95. While `availability`, `priority` and `completeness` add up to less
  than 0.15 × `title`, they cannot lift a similar title above the title or an alias itself, if both releases do
  equally well by what was requested. The defaults keep to that.
- Raise `availability` if dead releases come first too often. The numbers are what sources claim.
- Set `priority` to 0 if provider priorities should affect the merge only.
- If matches with little metadata end up too low, lower the weight of what they lack. Unknown counts as one half.
- Changing a weight or a provider's priority ends all cursors with `CURSOR_MISMATCH`.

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
