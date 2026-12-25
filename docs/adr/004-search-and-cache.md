# ADR 004: search orchestration and caching

Status: accepted (issue #4)

## Context

A search asks several sources of different speed and reliability and must return something useful when
some of them fail. Asking a source again for what it has just answered costs it traffic and the user
time. Providers are third-party code and what they return is untrusted.

## Decision

The application owns one search service. It decides who is asked, what is merged and what is
remembered. It calls providers only through `ProviderExecutor` (ADR 013), and adds no retry, rate limit
or circuit breaker: those belong to the network governor (ADR 003).

### Fan-out

- **Selection.** Every ready provider that supports the category takes part. A request can name providers,
  or require that they search by certain fields themselves. A provider that is asked for by name but
  cannot answer is reported as failed; leaving it out would look as if it had found nothing.
- **Adapted queries.** A provider receives only the search fields it declares and a page size it allows.
  The application applies the other fields afterwards and drops a release only if it is _known_ not to
  match (ADR 002).
- **Bounds.** Provider calls take slots, globally and per provider, from the same fair scheduler the
  network uses. The wait is bounded, and so are the number of searches, the time for a call and the time
  for a search. A provider with four calls that ignored their cancellation gets no more until
  one of them ends.
- **Partial results.** Each provider has a report: `ok`, `stale` or `failed` with a typed error. No failure
  of a provider fails the search.

### Merging

- **Order.** The next release comes from the provider that has given least so far. Ties go to the higher
  `priority`, then to the lower ID. So every provider's best release comes before anyone's second, and a
  priority cannot starve another source. Speed plays no part. #15 may rank what is returned.
- **Identity.** Two releases are the same only if both sources state the same info hash, with provenance
  `source`. An inferred hash, a name or a size never merges anything.
- **No mixing.** The first description stays as it is, and the others become its `alternatives`. Every value
  keeps its source, version and reference.
- **IDs.** The public `id` of a release is a keyed digest of its provider, version and reference. Resolving
  it is up to #5.

### Memory

A page is measured while it is copied, and refused as `INVALID_OUTPUT` above 2 MiB. One search asks for no
more pages once it holds 32 MiB; those already on their way may exceed that. A response ends early, with a
cursor, at 4 MiB.

### Cache

| Aspect          | Decision                                                                                                          |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| What            | Normalized pages of one provider, and health results. Never a merged response                                     |
| Key             | Provider ID and version, and a keyed digest of configuration, query, locale and cursor                            |
| Lifetime        | Searches 5 min, empty pages 30 s, health 30 s, up to 10% less at random. A provider may ask for less, not more    |
| Stampedes       | Identical requests share one call. It is cancelled only when nobody waits for it any more                         |
| Stale-if-error  | For 10 min after expiry, if the source is `RATE_LIMITED`, `UNAVAILABLE` or timed out. Labelled `stale`            |
| Never stale     | After `ACCESS_DENIED` or `CHALLENGE_REQUIRED` the source has withdrawn its answer; a broken provider must be seen |
| Never stored    | Errors, and pages that seem to contain a credential or a signed URL                                               |
| Local store     | LRU, at most 128 MiB (estimated) and 10,000 entries                                                               |
| `context.cache` | One eighth of that budget, separate for each provider and version, never in Valkey                                |
| Invalidation    | A new provider version or configuration changes the key. Old entries expire                                       |

The key is hashed because keys show up in the tools of a shared store. The detection of credentials is a
heuristic: a mistake in one direction costs a request, but a secret in an unusual form is not recognized.

### Optional Valkey

Valkey is a second level behind the local cache, used only if `TRICKSTER_VALKEY_URL` is set. It keeps pages over
a restart. Each value is validated again when it is read. A command may take 250 ms. During an
outage commands are skipped at once, the local cache goes on, one line is logged, and the connection is
retried in the background.

**Valkey does not make several replicas safe.** Rate limits, cooldowns, single-flight and concurrency
remain local to a process. Run one replica.

## Alternatives

- **Merging fields of equal releases** gives fuller records, but a reader could no longer tell who said what.
- **Provider by provider, in order of priority,** is simpler, but starves whoever comes last.
- **Streaming releases as they arrive** is faster to the first one, but the order would depend on timing, and
  cursors could not be stable. Deferred.
- **Caching merged responses** saves little and would keep one provider's failure for all.
- **Valkey alone** would make it mandatory. **Copying its hits into the local cache** would need their remaining
  lifetime for little gain.
- **Redis,** which the original plan named, was replaced by Valkey, its open source fork under the BSD
  license, before any release. Only `valkey://` and `valkeys://` URLs are accepted.
- **`@valkey/valkey-glide`,** the Valkey project's main client, brings a native binary of about 17 MB for each
  platform. `iovalkey`, from the same project, is plain JavaScript and enough for `GET` and `SET`.
  Only one file depends on it.

## Consequences

- A search is as slow as the slowest provider it waits for, up to the deadline.
- Whoever can write to Valkey can change what a search finds. Give it a password and a private network.
- `iovalkey` prints its commands, credentials included, if the `DEBUG` variable selects `ioredis:*` or `*`.
  Leave `DEBUG` unset in production.

`pnpm bench:search` measures the fan-out with synthetic providers that answer after 20 ms with 100
releases each. Medians of 15 runs on 4 virtual CPUs with Node.js 22, with 8 calls at once:

| Providers | Least possible | First search | From the cache | 8 identical at once |
| --------: | -------------: | -----------: | -------------: | ------------------: |
|         1 |          20 ms |        25 ms |           2 ms |               26 ms |
|         8 |          20 ms |        39 ms |           7 ms |               45 ms |
|        32 |          80 ms |       119 ms |          37 ms |              129 ms |
|        64 |         160 ms |       223 ms |          77 ms |              230 ms |

The defaults have not been tuned on low-power hardware (#9).
