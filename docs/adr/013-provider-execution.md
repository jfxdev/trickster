# ADR 013: provider execution and trust boundary

Status: accepted (issue #16), revised after review: shared admission and encapsulated providers

## Context

Search (#4), resolution (#5), diagnostics (#17) and shutdown all need to run provider code. If each
did so itself, each would need its own deadlines, output checks and error handling, and a provider
could later not be moved to another process without changing all of them.

## Decision

The application owns one port, `ProviderExecutor`
([`provider-executor.ts`](../../apps/server/src/application/execution/provider-executor.ts)). Nothing
else calls `search`, `resolve` or `health` on a provider.

### Who owns what

| Concern                                                                   | Owner                                |
| ------------------------------------------------------------------------- | ------------------------------------ |
| Verifying, importing and registering plugins, provider configuration      | Loader and registry (ADR 010)        |
| Running one call: admission, deadline, cancellation, output check, errors | Executor                             |
| Lifecycle of a provider: ready, draining, stopped, disabled               | Executor                             |
| How provider code is reached: a function call today                       | The `ProviderInvoker` of an executor |
| Rate limits, network queue, retries, circuit breaker, cooldown            | Network governor (ADR 003)           |
| Provider concurrency, queue, turns, limit on calls that never returned    | `ProviderCalls`                      |
| Fan-out, priority, pagination, cache, deduplication                       | Search orchestration (#4)            |
| Public release IDs, magnet and torrent validation                         | Resolution (ADR 015)                 |

### Contract

- **Outcomes, not exceptions.** A call resolves to `{ ok, provider, value }` or
  `{ ok, provider, error }` and never rejects. One failing provider cannot fail a fan-out by accident,
  and an outcome is plain data that can cross a process boundary.
- **Identity.** A caller names a provider by ID **and version**, and every outcome repeats both. A
  reference or cache entry of another version yields `VERSION_MISMATCH` instead of reaching code
  that did not issue it.
- **SDK types only.** Queries, pages, artifacts and health results are those of the SDK, which does not
  change. The executor's error codes are the SDK's plus five of the application's own.
- **Output is untrusted.** It is validated and copied. A page must also match the query's category and
  page size, and may only continue if the manifest declares pagination. Violations are
  `INVALID_OUTPUT`, as opposed to `PARSE_FAILED`, with which a provider reports that its source changed.
- **Errors are untrusted.** Only a well-formed `ProviderError` keeps its code and retry hint. Anything
  else is `INTERNAL`, and so is a `CANCELLED` that nobody asked for. Messages in an outcome are the
  application's own. The provider's text goes to its scoped log, which removes URL credentials, query
  strings and magnet links.

### Admission

[`ProviderCalls`](../../apps/server/src/application/provider-calls.ts) is the only holder of the
executor and the only way for application services to run provider code. There is one per application,
and **all operations share it**: search, resolution, health probes and later diagnostics (#17) use the
same slots, the same bounded queue and the same turns between providers. Limits of their own would add
up, so a busy search and a busy resolution together would exceed what either may do.

- `concurrency` limits all calls, `providerConcurrency` those of one provider, `queueSize` those that
  wait. A full queue yields `UNAVAILABLE`. Providers take turns, so the backlog of one does not hold up
  another.
- The time for a call includes its wait for a slot. A caller that aborts leaves the queue at once.
- At most four calls of one provider may be **unreturned**: awaited, or given up while the provider's
  code still runs. The budget is checked before queueing and again once a slot is free. The executor
  counts a call before it yields, so concurrent admissions cannot exceed the budget together. Beyond it the
  provider gets `UNAVAILABLE` until one of its calls returns. A provider that never returns costs at most
  four calls until restart.
- A provider that is disabled, draining or stopped is refused at once, without a place in the queue. A call that
  waits when its provider is drained is refused when its turn comes.
- It counts the refusals of each source, `ACCESS_DENIED` and `CHALLENGE_REQUIRED`, for all operations together. The
  caches depend on that count, and on whether the provider is ready (`era`, ADR 004).
- It uses the scheduler of the network layer, but an instance of its own, because a call holds its slot
  while it waits for the network. How often a source is asked, retries and circuit breakers remain with
  the network governor (ADR 003).

### Encapsulation

`registerProviders` returns two things. The **registry** describes providers: manifest, whether enabled,
configuration. It is plain data without functions. The **executables** hold the provider objects and go to
the in-process executor only. The application exposes neither the executables nor the executor, and no way
to build a context.

A lint rule ([`eslint-boundaries.js`](../../tools/eslint-boundaries.js)) names the files that may import
executables, contexts, loaders, the executor and the SDK's `Provider` type. Everything else fails the
build. This prevents mistakes in our code. It is not a defense against a plugin, see below.

### Lifecycle

```text
created ──> ready ──drain or close──> draining ──no active calls──> stopped
disabled (by configuration)
```

- **Initialization** happens before an executor exists: the registry verifies and imports plugins, and
  a failure stops startup. The SDK has no initialization hook, so there is no `starting` state.
- **Draining** refuses new calls at once and lets running ones finish within the grace period. Then
  their signal is aborted and they end with `PROVIDER_STOPPED`. The plugin manager drains a single provider when it is
  disabled or removed, through a port that nobody else gets (`PluginRuntime`, [ADR 022](022-plugin-lifecycle.md)).
- **Stopped** and **disabled** are final until restart. Code is not unloaded.
- **Shutdown** closes admission, so that new and waiting calls end with `UNAVAILABLE`, and then drains the executor before the network, so that running calls can still use it. Both
  share one grace period.

These states are separate from the health of a source (`Application.sources()`), from a provider's
own probe (`health`) and from the liveness and readiness of the service.

### Cancellation

A call ends when it settles, when its caller aborts (`CANCELLED`), when its time is up (`TIMEOUT`) or
when its provider is stopped (`PROVIDER_STOPPED`). The last three are **logical**: the caller gets its
answer at once, the provider's signal is aborted and network requests are torn down, but JavaScript
that ignores the signal keeps running. Its late result or error is ignored, and it is counted as
`abandoned` until it returns.

A result that arrives after the deadline is a `TIMEOUT` even if no timer had a chance to fire, which
is the case after a long synchronous computation.

The provider's signal is aborted when a call ends for any reason, success included. Requests it left
behind are torn down instead of holding up the source's next call.

## Trust boundary

**The in-process executor is not a sandbox.** It keeps the mistakes of honest providers from spreading.
It cannot contain:

- **Synchronous code.** An in-process executor cannot interrupt a loop that does not yield. It blocks the
  whole process, including every deadline, limit, health check and shutdown timer. Only ending the
  process stops it.
- **Ignored cancellation.** An abandoned call keeps its memory and timers.
- **Detached work.** A promise the provider neither awaits nor handles ends the process if it rejects.
  Only requests made through the context are protected from this.
- **Node built-ins and native code.** A plugin can import both, open sockets, read files, start processes
  or crash this one. It then bypasses the scraper, its network policy and its limits.
- **Hostile code.** A plugin shares memory with the server and can read `TRICKSTARR_PASSWORD` and
  `TRICKSTARR_API_KEY`, alter globals and prototypes, or tamper with the checks described here.

Install only plugins you trust ([ADR 010](010-plugin-format.md)).

## Alternatives

- **Reject with an error class.** Familiar, but `Promise.all` would lose partial results, and a class
  does not survive a process boundary.
- **Map the application's failures to SDK codes.** Needs no new codes, but a broken plugin would look
  like changed markup, and a disabled one like an unreachable source.
- **Identify a provider by ID alone.** Shorter, but every caller would have to remember to compare
  versions.
- **A `start()` method.** Every caller would have to handle an executor that is not ready. An executor
  that needs preparation can do it in an asynchronous factory.
- **Limits per operation.** Easier to tune, but they add up, and a provider that is stuck in one operation
  would get a fresh budget in the next.
- **Admission inside the executor.** One object less, but the queue would have to be rebuilt in every
  executor, and tests of a single call would have to deal with it.
- **Workers, processes or containers.** The only real containment; deferred beyond the MVP.

## Consequences

- Another executor has to supply only a `ProviderInvoker`. Admission, deadlines, lifecycle, validation
  and errors are shared, as the fake executor for tests shows.
- A long resolution takes a slot from searches, and the other way round. The limits are settings.
- A new operation needs a method of `ProviderExecutor` and one of `ProviderCalls`, and is then limited like
  the others.
