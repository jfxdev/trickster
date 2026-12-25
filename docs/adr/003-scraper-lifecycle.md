# ADR 003: scraper lifecycle and network scheduling

Status: accepted (issue #3)

## Context

Every provider reaches its source through one shared scraper. It must bound what a provider can
cost, keep a failing or refusing source from being hammered, and shut down cleanly.

## Decision

The policy lives in `application/network` and does no I/O. The transports live in
`infrastructure/scraper`, the only code that may import Playwright or the ad blocker.

**One governor.** Every `fetch` and `render` passes through it, in this order: fail if the source is
suspended, wait for a slot, run, account for the outcome. The call's deadline is the caller's or
30 s, whichever is sooner, and covers queueing and rate waits.

**Concurrency.** Separate slots for HTTP requests and browser contexts, one active operation per
source by default, and one bounded queue. Sources take turns, so a backlog of one cannot starve
another.

**Rate.** Token buckets per source, per host and global. A source's own rate applies when it is
stricter than the server's. Every HTTP request takes a token, redirects and retries included. A
render takes one for its navigation; its subresources are bounded by per-page caps instead. The same
limits are checked again as each request leaves, so a wait on the global bucket cannot bring two
requests of a source closer together.

**Retries.** Only idempotent requests (`GET` and renders), only for transport failures and
`502`, `503` and `504`: at most two, with capped exponential backoff, jitter and `Retry-After`, from
a budget of ten per source per minute. `POST`, refusals and challenges are never retried. Nothing
more is sent, neither retry nor redirect, once another call has had the source suspended.

**Circuit breaker and cooldown.** Each source is closed, open or half-open. Recovery is a single
probe.

| Outcome                                                          | Provider sees        | Source health  | Cooldown                |
| ---------------------------------------------------------------- | -------------------- | -------------- | ----------------------- |
| Five consecutive failures                                        | `UNAVAILABLE`        | `unavailable`  | 30 s, doubling, 10 min  |
| `429`                                                            | `RATE_LIMITED`       | `rate-limited` | `Retry-After`, or 1 min |
| Challenge                                                        | `CHALLENGE_REQUIRED` | `blocked`      | 15 min, doubling, 24 h  |
| `401`, `403`, `451`                                              | `ACCESS_DENIED`      | `blocked`      | 5 min, doubling, 24 h   |
| Refusal by our policy, cancellation, queue full, browser failure | as raised            | unchanged      | none                    |

Challenges are detected from headers and page markers and reported. Nothing solves or evades them.

**Browser.** One Chromium, started on first use and replaced if it dies. Each render gets a new
context, so no cookie or storage survives it, and the context is closed on every path.

**Shutdown.** New and queued calls are refused, running ones get five seconds, then they are aborted
and the browser is closed.

**Health.** `Application.sources()` reports each source's state for operators (served by #7). It
never affects `/healthz` or `/readyz`: a refusing source is not a reason to restart the service.

## Configuration

`scraper:` in the YAML file changes a default, never beyond a fixed ceiling.

| Key                       | Default | Ceiling |
| ------------------------- | ------- | ------- |
| `httpConcurrency`         | 8       | 32      |
| `browserContexts`         | 2       | 4       |
| `queueSize`               | 100     | 1000    |
| `sourceConcurrency`       | 1       | 4       |
| `requestsPerSecond`       | 1       | 10      |
| `burst`                   | 2       | 20      |
| `globalRequestsPerSecond` | 8       | 50      |
| `globalBurst`             | 16      | 100     |
| `deadlineMs`              | 30000   | 60000   |
| `maxResponseBytes`        | 5 MiB   | 5 MiB   |
| `maxRedirects`            | 5       | 10      |
| `maxRetries`              | 2       | 3       |
| `renderMaxRequests`       | 100     | 500     |
| `renderMaxBytes`          | 20 MiB  | 50 MiB  |

The defaults are hypotheses to be benchmarked (#9), not guarantees.

## Alternatives

- **A rate limit library.** Would not express "several buckets at once, in order, or not at all"
  together with per-source turns, and the logic is small.
- **A browser per provider.** Stronger isolation at a memory cost the target hardware cannot pay.

## Consequences

All state is in memory: it is correct for one replica and forgotten on restart. A provider that
makes several requests in one call pays the rate limit within its deadline.
