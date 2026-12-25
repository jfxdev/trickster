# Acceptance of #4, #5, #6 and #16

What these issues ask for, where it is, and which test shows it. `server/` stands for `apps/server/src`, and
test names without a directory are in `apps/server/tests`. "Superseded" means that a later decision in the same
issue replaces the requirement.

| Issue                              | Recommendation | Condition                                   |
| ---------------------------------- | -------------- | ------------------------------------------- |
| #4 Search orchestration            | Close          | CI passes                                   |
| #5 Artifact resolution             | Close          | CI passes                                   |
| #6 Reference provider and guide    | Close          | CI passes                                   |
| #16 Execution and trust boundaries | Close          | CI passes and #5 is merged, as #16 requires |

The bodies of the issues repeat plans for the whole product. What belongs to another issue is listed
[at the end](#left-to-other-issues) and is not counted here.

## #4 Search orchestration and normalized release model

| Criterion                                                                                                       | Implementation                                                 | Evidence                                                                                                     |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Validated queries and provider selection                                                                        | `server/application/search/search-service.ts`                  | `search/search.test.ts`: selecting providers                                                                 |
| Bounded fan-out, limits per provider, deadlines, cancellation                                                   | `server/application/provider-calls.ts` (ADR 013)               | `search/search.test.ts`: cancellation and admission; `execution/provider-calls.test.ts`                      |
| Partial results and typed errors of providers                                                                   | `server/application/search/collector.ts`, `result.ts`          | `search/search.test.ts`: failures                                                                            |
| Normalized categories, languages and quality; unknown stays unknown                                             | `server/application/search/normalize.ts` (ADR 009)             | `search/units.test.ts`: normalization                                                                        |
| Provenance and alternatives are kept                                                                            | `server/application/search/result.ts`                          | `search/search.test.ts`: identity; external acceptance                                                       |
| Merging only on verified identity, in a stable order                                                            | `server/application/identity/verified-identities.ts` (ADR 017) | `search/search.test.ts`: identity; `search/identities.test.ts`                                               |
| Fair priorities that starve nobody; providers can be disabled                                                   | Merge order in ADR 004                                         | `search/search.test.ts`: merging, "lets every provider have its turn"; `tests/integration/add-provider`      |
| Bounded memory cache, 128 MiB and 10,000 entries, TTL with jitter                                               | `server/application/cache`, `server/infrastructure/cache`      | `cache/stores.test.ts`, `cache/response-cache.test.ts`                                                       |
| Keys by provider, version, query, locale, configuration, cursor                                                 | `server/application/search/pages.ts`                           | `search/caching.test.ts`: "separates providers, versions, …"                                                 |
| Single-flight, bounded and labelled stale-if-error                                                              | `server/application/cache/response-cache.ts`                   | `search/caching.test.ts`; `search/search.test.ts`: "shares one request …"                                    |
| No credentials, signed URLs or errors in a cache                                                                | `server/application/cache/sensitive.ts`, `shareable.ts`        | `search/shareable.test.ts`, `search/caching.test.ts`                                                         |
| Optional Redis that degrades to the local cache                                                                 | `server/infrastructure/cache/redis-store.ts`                   | `cache/stores.test.ts`: redis store; `cache/real-redis.test.ts` with a real server                           |
| **After PR #31:** a withdrawn answer never reappears after an outage, reconnection, eviction, restart or expiry | Namespaces, and the count of refusals in every key (ADR 004)   | `cache/consistency.test.ts`; `cache/refusal-races.test.ts` (40 random schedules); `cache/real-redis.test.ts` |
| **After PR #31:** declared hashes are not verified ones                                                         | ADR 004, ADR 017                                               | `search/search.test.ts`: identity                                                                            |
| Opaque, sealed, expiring cursors, bound to query and providers; budgets                                         | `server/application/search/cursor.ts` (ADR 005)                | `search/pagination.test.ts`                                                                                  |
| Metadata contract: required keys, generic attributes, limits                                                    | `packages/sdk/src/metadata.ts` (ADR 009)                       | SDK tests; external acceptance: "ranks canonical releases of both"                                           |
| Deterministic fixtures with several providers; measured fan-out                                                 | `apps/server/tests/support`, `pnpm bench:search`               | [Measurements](#measurements)                                                                                |

## #5 Source-bound artifact resolution

| Criterion                                                         | Implementation                                                  | Evidence                                                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Opaque, expiring references, bound to provider and version        | `server/application/resolution/reference.ts` (ADR 015)          | `resolution/reference.test.ts`; `resolution/service.test.ts`: references                                  |
| No URLs, foreign, altered or cross-provider references            | Same                                                            | Same; `tests/integration/resolution`: "are neither cursors nor …"                                         |
| Validated magnet links and bounded torrent metadata; no payload   | `server/application/artifacts`                                  | `artifacts/*.test.ts`                                                                                     |
| Mismatches with the declared hash are refused                     | `server/application/resolution/resolution-service.ts`           | `resolution/service.test.ts`: "refuses an artifact that contradicts …"                                    |
| Verified identity with both hashes; hybrids                       | `artifacts/info-hashes.ts`, `identity/verified-identities.ts`   | `artifacts/torrent.test.ts`: "a hybrid that another program has written"                                  |
| Piece layers lead to the declared roots                           | `artifacts/piece-layers.ts`                                     | `artifacts/torrent.test.ts`: piece layers                                                                 |
| Only the scoped scraper; redirects and denied destinations        | `server/infrastructure/scraper` (ADR 006)                       | `tests/integration/resolution`: "follows no redirect …"; `network/http.test.ts`                           |
| Typed errors; safe logs                                           | `resolution-service.ts`                                         | `resolution/service.test.ts`; external acceptance: "nothing private was logged"                           |
| Same throttling, cooldown and slots as searches, late results     | `provider-calls.ts`                                             | `resolution/service.test.ts`: sharing, cancellation and limits; `tests/integration/resolution`: challenge |
| Equal requests share a call, and no result is stored              | `resolution-service.ts`                                         | "never its result"; `tests/integration/search`: "never sees an artifact …"                                |
| References survive a restart, not another key, version or removal | ADR 015, ADR 017                                                | `tests/integration/resolution`: "survive a restart, …"; external acceptance                               |
| Known metadata and provenance are kept, or their loss is stated   | `resolution/known-releases.ts`, `metadata.ts`, `searchMetadata` | `resolution/metadata.test.ts`; `resolution/service.test.ts`: metadata                                     |
| Stable identity for clients                                       | `identity/release-guid.ts` (ADR 017)                            | `search/release-guid.test.ts`; external acceptance: restart and update                                    |

"Authorization scope" has one value, since the service has one user.

## #6 Reference provider and authoring guide

| Criterion                                                             | Implementation                                                                                       | Evidence                                                             |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A provider for a real public source, with an opt-in live test         | Superseded: a synthetic mock, and no real source here                                                | `providers/mock`. The guide asks authors to keep live tests optional |
| Manifest, parsing, fixtures, tests and README together                | [`providers/mock`](../providers/mock)                                                                | `providers/mock/tests`, its own coverage gate                        |
| Template and step-by-step guide with compatibility and domain policy  | [External providers](external-providers.md), [`tests/external-consumer`](../tests/external-consumer) | `pnpm test:pack`                                                     |
| Conformance suite for normal, empty, changed and malformed responses  | [`packages/provider-testing`](../packages/provider-testing)                                          | `packages/provider-testing/tests/conformance.test.ts`                |
| A second provider without changes to the core                         | Registration only                                                                                    | `tests/integration/add-provider`                                     |
| Forbidden imports are refused                                         | `tools/eslint-boundaries.js`                                                                         | `tests/boundaries`                                                   |
| Allowlist, digests, confined paths, no links, checks before import    | `server/infrastructure/plugins` (ADR 010)                                                            | `plugins/loader.test.ts`, `plugins/race.test.ts`                     |
| Tampered, disabled and incompatible plugins                           | Same                                                                                                 | External acceptance, last four steps                                 |
| Built outside the workspace against the packed SDK                    | `scripts/pack-smoke.mjs`                                                                             | `pnpm test:pack`                                                     |
| Maintainers, fixture origin, parser drift, disable, deprecate, remove | `maintainers` and `deprecation` in the manifest; `PARSE_FAILED`; the guide                           | "distinguishes changed markup from an empty result"                  |

**External acceptance** is [`external-acceptance.mjs`](../tests/support/external-acceptance.mjs): eleven steps from
two pinned files through search, ranking, pagination, resolution, verification and merging to a restart, a
disabled plugin, an update, an incompatible SDK and a changed file. Vitest runs it against the sources, and
`pnpm test:pack` against a plugin built elsewhere with the packed packages.

## #16 Provider execution and trust boundaries

| Criterion                                                            | Implementation                                                | Evidence                                                                      |
| -------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `ProviderExecutor` for lifecycle, search, resolve, health, deadlines | `server/application/execution/provider-executor.ts` (ADR 013) | `execution/contract.test.ts`, against the real and a fake executor            |
| In-process only, no claim of a sandbox                               | `server/infrastructure/execution/in-process-executor.ts`      | [External providers](external-providers.md), ADR 013                          |
| Nothing else can call a provider; the registry exposes none          | `executable-providers.ts`, `tools/eslint-boundaries.js`       | `tests/integration/encapsulation`, `tests/boundaries`                         |
| One admission policy and one budget of calls that never return       | `server/application/provider-calls.ts`                        | `execution/provider-calls.test.ts`: "share one budget between the operations" |
| Asynchronous providers that do not cooperate                         | Same                                                          | `execution/contract.test.ts`: cancellation and deadlines                      |
| Limits of synchronous loops                                          | ADR 013: they block the process, and only a restart ends them | "providers that block the process"                                            |
| Draining and stopping                                                | `create-executor.ts`                                          | `execution/contract.test.ts`: lifecycle                                       |
| Integration of #5                                                    | Resolution runs through `ProviderCalls`                       | `resolution/service.test.ts`: "shares slots and the budget …"                 |

Diagnostics do not exist yet. #17 has to run them through `ProviderCalls`, which the import rules enforce.

## #39 Web UI, first phase

| Criterion                                                        | Implementation                                           | Evidence                                                                      |
| ---------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Vue, Vite, PrimeVue unstyled, no other kit and no second runtime | `apps/web` (ADR 020)                                     | `check:deps`; container smoke test: only static files in the image            |
| Password sessions without the API key in the browser             | `server/api/ui` (ADR 021)                                | `ui/access.test.ts`; `browser/ui.test.ts`: the session in a browser           |
| CSRF                                                             | `session-access.ts`: token, `Sec-Fetch-Site`, `SameSite` | "requires the CSRF token for everything but reads", "refuses requests from …" |
| The fallback cannot answer for other interfaces                  | It exists only inside `/ui`                              | `ui/pages.test.ts`: other interfaces                                          |
| Search, filters, ranking, pages, partial and empty results       | `discovery`, `DiscoverView.vue`                          | `components/discover.test.ts`; `browser/ui.test.ts`: the whole way            |
| Metadata, provenance, resolution                                 | `ReleaseDetails.vue`, `ResolutionResult.vue`             | `components/details.test.ts`                                                  |
| Metadata is text, artwork is not loaded, strict policy           | Lint, `api/ui/pages.ts`                                  | `tests/boundaries`; browser tests fail on any foreign request or violation    |
| Providers and plugins, read-only                                 | `ProvidersView.vue`, `PluginsView.vue`                   | `components/operations.test.ts`: "promises no operation …"                    |
| Themes, phones, keyboard, accessibility                          | `styles/tokens.css`, `AppShell.vue`                      | `browser/accessibility.test.ts`: axe-core on every page; `browser/ui.test.ts` |
| Size of the bundle                                               | `scripts/check-bundle.mjs`                               | `pnpm check:bundle` in CI                                                     |

Managing plugins waits for #12, and diagnostics for #17.

## Measurements

On 4 virtual CPUs with Node.js 22, all synthetic: [searches](adr/004-search-and-cache.md),
[ranking](adr/014-ranking.md) and [artifacts](adr/015-artifact-resolution.md#measurements). Searches were compared
with the code before these changes in three alternating runs. The difference is within the noise: 64 providers took
203 to 210 ms after, and 202 to 219 ms before.

## Resources and sensitive data

This is a review of the parts named here, not an exhaustive security audit.

| What                        | Bound                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| One provider page           | 2 MiB; 32 MiB for all pages of one search; 4 MiB for a response                                         |
| Tokens                      | IDs 4,096 characters; cursors 1 MiB                                                                     |
| Artifacts                   | 5 MiB, 250,000 values and depth 64 for a torrent; 8,192 characters and 200 parameters for a magnet link |
| Verified identities         | 10,000 for 24 hours                                                                                     |
| Releases kept for resolving | One sixteenth of the cache budget                                                                       |
| Waiting calls               | `search.queueSize`; a provider with four calls that never returned gets no more                         |
| Calls in flight             | One entry for each call that somebody waits for                                                         |

- **Trackers and web seeds** may carry a passkey, and are returned unchanged because the artifact does not work
  without them. They are never contacted, cached, written to Redis or logged. When an artifact is refused, the log
  has a fixed reason and never what was read.
- **Release references, GUIDs and cursors** are not logged by search or resolution.
- **The API** has duties of its own: [For the API](resolution.md#for-the-api-7).

## Known limitations

- Whether payload matches its metadata is unknown, also whether both versions of a hybrid mean the same files.
- Verifications and what a search knew are lost with a restart. Results say so.
- Rotating the API key makes every release look new to clients.
- A provider in a synchronous loop blocks the server. Plugins are trusted code and not isolated.
- What a provider puts into `context.cache` is not withdrawn after a refusal.
- One replica only.

## Left to other issues

| What                                                                 | Issue      |
| -------------------------------------------------------------------- | ---------- |
| REST, Torznab and OpenAPI, including the open attributes map         | #7         |
| Publishing the packages and the image                                | #8         |
| Metrics endpoint, benchmarks on low-power hardware, final acceptance | #9         |
| Plugin store, sources, administration, reconciliation, upgrades      | #10 to #14 |
| Diagnostics                                                          | #17        |
| Developer CLI and a generated template                               | #18        |
| Safe mode                                                            | #19        |
