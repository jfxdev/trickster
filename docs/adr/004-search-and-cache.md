# ADR 004: search orchestration and caching

Status: accepted (issue #4), revised after review: verified identity, cache consistency, shared entries

## Context

A search asks several sources of different speed and reliability and must return something useful when
some of them fail. Asking a source again for what it has just answered costs it traffic and the user
time. Providers are third-party code and what they return is untrusted.

## Decision

The application owns one search service. It decides who is asked, what is merged and what is
remembered. It calls providers only through `ProviderCalls` (ADR 013), and adds no retry, rate limit
or circuit breaker: those belong to the network governor (ADR 003).

### Fan-out

- **Selection.** Every ready provider that supports the category takes part. A request can name providers,
  or require that they search by certain fields themselves. A provider that is asked for by name but
  cannot answer is reported as failed; leaving it out would look as if it had found nothing.
- **Adapted queries.** A provider receives only the search fields it declares and a page size it allows.
  The application applies the other fields afterwards and drops a release only if it is _known_ not to
  match (ADR 002).
- **Bounds.** Provider calls take slots that resolution and health probes share (ADR 013). The number of
  searches and the time for a search are bounded as well.
- **Partial results.** Each provider has a report: `ok`, `stale` or `failed` with a typed error. No failure
  of a provider fails the search.

### Merging

- **Order.** The next release comes from the provider that has given least so far. Ties go to the higher
  `priority`, then to the lower ID. So every provider's best release comes before anyone's second, and a
  priority cannot starve another source. Speed plays no part. #15 may rank what is returned.
- **Identity.** Two releases are the same only if the application has verified both, see below. What sources
  say about them, an info hash included, never merges anything.
- **No mixing.** The first description stays as it is, and the others become its `alternatives`. Every value
  keeps its source, version and reference, and conflicting values stay side by side.
- **IDs.** The public `id` of a release is a sealed reference that can be resolved (ADR 014).

### Identity of a release

A provider can copy an info hash from a page that is wrong or that lies. Merging on it would hide one release
behind another, so an assertion of a provider is never enough, whatever its provenance and however many
providers agree. `identity` of a release tells what is known:

| `status`   | Meaning                                                                 | Merges                   |
| ---------- | ----------------------------------------------------------------------- | ------------------------ |
| `verified` | The application has parsed the artifact that this reference resolves to | With an equal `verified` |
| `declared` | The source states an info hash. Nobody has checked it                   | Never                    |
| `unknown`  | There is no info hash                                                   | Never                    |

- **Otherwise a release is its provider, version and reference.** That is what keeps it from being returned
  twice.
- **Resolution (#5) establishes identities** through
  [`IdentityLedger`](../../apps/server/src/application/identity/verified-identities.ts), and search only
  reads them. An info hash computed from torrent metadata counts, and so does one read from a resolved
  magnet link: the link _is_ the artifact, so two references that lead to the same hash lead to the same
  content, whatever is said about them.
- **Resolution records only computed hashes.** A magnet link stays `declared`, see
  [ADR 014](014-artifact-resolution.md#identity).
- **It is bound** to provider, version and reference, holds for a day, and does not apply if the source by now
  declares another hash.
- **It is kept in memory,** for at most 10,000 releases. After a restart, releases stay apart until they are
  resolved again. Nothing is resolved just to merge, which would cost sources a request for each result.

So most results of a first search are not merged.

### Memory

A page is measured while it is copied, and refused as `INVALID_OUTPUT` above 2 MiB. One search asks for no
more pages once it holds 32 MiB; those already on their way may exceed that. A response ends early, with a
cursor, before its items would take more than 4 MiB as JSON.

### Cache

| Aspect          | Decision                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| What            | Normalized pages of one provider, and health results. Never a merged response                                   |
| Key             | Provider ID and version, and a keyed digest of configuration, query, locale and cursor                          |
| Lifetime        | Searches 5 min, empty pages 30 s, health 30 s, up to 10% less at random. A provider may ask for less, not more  |
| Stampedes       | Identical requests share one call. It is cancelled only when nobody waits for it any more                       |
| Stale-if-error  | For 10 min after expiry, if the source is `RATE_LIMITED`, `UNAVAILABLE` or timed out. Labelled `stale`          |
| Withdrawn       | `ACCESS_DENIED` and `CHALLENGE_REQUIRED` delete the older answer, see below. A broken provider only hides it    |
| Never stored    | Errors, and pages or health messages that seem to contain a credential or a signed URL                          |
| Local store     | LRU, at most 128 MiB (estimated) and 10,000 entries                                                             |
| `context.cache` | One eighth of that budget, separate for each provider and version, never in Redis                               |
| Invalidation    | A new provider version or configuration changes the key. Shorter lifetimes also apply to what is already stored |

The key is hashed because keys show up in the tools of a shared store.

### Withdrawn answers

With `ACCESS_DENIED` or `CHALLENGE_REQUIRED` a source refuses its content. From then on:

- The answer stored for the same request is deleted, in memory and in Redis, and cannot come back.
- Answers of that provider version from before the refusal no longer stand in for a failure, whichever
  request or operation was refused. A source in cooldown may report `RATE_LIMITED` instead, which would
  otherwise bring them out.
- Answers to _other_ requests that are still current are used until they expire, 5 minutes by default. The
  refusal says nothing about them.

### Optional Redis

Redis is a second level behind the local cache, used only if `TRICKSTER_REDIS_URL` is set. It holds what no
longer fits into memory. A command may take 250 ms. During an outage commands are skipped at once, the local
cache goes on, one line is logged, and the connection is retried in the background.

#### Consistency: a value is trusted only while its deletion would be certain

Redis may be out of reach when an answer is withdrawn, or restart from an older snapshot, and so return what
was deleted. Every shared key therefore starts with a **namespace**, and a value is found only under the
current one:

| Part of the namespace           | Changes                                 | Because                                                                                        |
| ------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Random ID of the run            | With every start of the process         | An earlier run may have been refused while Redis was out of reach, and nothing here records it |
| Number of the connection        | With every connection                   | The server may have lost deletions it had confirmed                                            |
| Number of unconfirmed deletions | When a deletion fails or takes too long | Nobody knows whether the value is still there                                                  |

A value is also dropped if anything was deleted while Redis was answering.

- **It fails closed.** In doubt all shared entries are given up, never just the one in question.
- **It takes no space.** The metadata is two counters and an ID in memory. There is no list of deleted keys
  that could grow, be evicted or expire too early.
- **What is left behind** can no longer be found. It expires with its own TTL, 15 minutes at most by default
  and 25 hours at the highest settings, or earlier with an eviction policy.
- **The price: Redis no longer keeps pages over a restart.** That would take a record of refusals that survives
  together with the process, and that is written before the process can stop. A later decision could use the
  `/data` directory of the plugin manager (#10).

This holds for one Redis server that the process talks to directly. Behind a proxy that hides a failover to a
replica, a confirmed deletion could be undone without a new connection.

#### What may leave the process

| Stored                                                                                       | In memory | In Redis  |
| -------------------------------------------------------------------------------------------- | --------- | --------- |
| Pages with only canonical fields and recommended attributes, and ordinary values             | Yes       | Encrypted |
| Pages with attributes that the SDK does not define, or with another type than it defines     | Yes       | No        |
| Pages whose texts contain a link or 48 and more characters that look like an identifier      | Yes       | No        |
| Pages whose `artworkUrl` has a query, fragment, escape or a path segment above 40 characters | Yes       | No        |
| Health results, and what providers put into `context.cache`                                  | Yes       | No        |
| Anything that seems to contain a credential or a signed URL                                  | No        | No        |
| Errors                                                                                       | No        | No        |

- **An allowlist decides what is shared,** so an unknown field stays here even if it looks harmless.
- **A page is shared whole or not at all.** Leaving out fields would make an answer depend on where it was
  cached. Responses always contain the complete metadata; what cannot be cached costs a request.
- **`ref` and the provider's cursor could be anything** and cannot be left out. Shared entries are encrypted and
  authenticated with a random key that never leaves the process and is bound to their name. Whoever reads Redis
  or its backups sees provider IDs, versions and sizes. Whoever writes to it can remove entries, but not
  change or exchange them.
- **The detection of credentials is a heuristic** and only the second line of defense. It covers names of
  parameters, headers and keys, user information in URLs, escaped and nested URLs, tokens with a known form
  and tracker addresses. It prefers mistakes that cost a request. A secret in an unusual form, such as one
  inside Base64, can remain in memory for the lifetime of a page.

**Redis does not make several replicas safe.** Rate limits, cooldowns, single-flight and concurrency
remain local to a process. Run one replica.

## Alternatives

- **Merging fields of equal releases** gives fuller records, but a reader could no longer tell who said what.
- **Merging on a hash that two sources declare** finds more duplicates, but they may share the same wrong page.
- **Marking equal declared hashes as likely duplicates** is left to clients and to ranking (#15), which see
  both `identity` values.
- **Provider by provider, in order of priority,** is simpler, but starves whoever comes last.
- **Streaming releases as they arrive** is faster to the first one, but the order would depend on timing, and
  cursors could not be stable. Deferred.
- **Caching merged responses** saves little and would keep one provider's failure for all.
- **A mark for every withdrawn answer,** in memory or in Redis, was the first design. In memory it is lost with a
  restart or an eviction, and Redis is out of reach exactly when the mark matters.
- **A generation kept in Redis** has the same problem: it returns together with the old snapshot.
- **Deleting everything in Redis at startup** needs Redis to be reachable then, and rights to scan or flush it.
- **Sharing pages without their unknown fields** would return different answers for the same search.
- **Redis alone** would make it mandatory. **Copying its hits into the local cache** would need their remaining
  lifetime for little gain.
- **`ioredis`** brings more dependencies. `@redis/client` has none.

## Consequences

- A search is as slow as the slowest provider it waits for, up to the deadline.
- Redis pays off only if the results of one run do not fit into its memory. Few installations need it.
- Give Redis a password and a private network all the same.
- The option that ends a Redis command whose answer is late is marked experimental in `@redis/client` 6. A
  test covers it.

`pnpm bench:search` measures the fan-out with synthetic providers that answer after 20 ms with 100
releases each. Medians of 15 runs on 4 virtual CPUs with Node.js 22, with 8 calls at once:

| Providers | Least possible | First search | From the cache | 8 identical at once |
| --------: | -------------: | -----------: | -------------: | ------------------: |
|         1 |          20 ms |        25 ms |           2 ms |               26 ms |
|         8 |          20 ms |        39 ms |           7 ms |               45 ms |
|        32 |          80 ms |       119 ms |          37 ms |              129 ms |
|        64 |         160 ms |       223 ms |          77 ms |              230 ms |

The defaults have not been tuned on low-power hardware (#9).
