# Acceptance of #4, #5, #6, #7, #8, #10, #14 and #16

What these issues ask for, where it is, and which test shows it. `server/` stands for `apps/server/src`, and
test names without a directory are in `apps/server/tests`. "Superseded" means that a later decision in the same
issue replaces the requirement.

| Issue                              | Recommendation | Condition                                       |
| ---------------------------------- | -------------- | ----------------------------------------------- |
| #4 Search orchestration            | Close          | CI passes                                       |
| #5 Artifact resolution             | Close          | CI passes                                       |
| #6 Reference provider and guide    | Close          | CI passes                                       |
| #7 REST, Torznab and OpenAPI       | Close          | CI passes, with the job _Interoperability_      |
| #8 Image, CI and releases          | **Keep open**  | See [what is missing](#8-image-ci-and-releases) |
| #10 Plugin store                   | Close          | CI passes, with the container smoke test        |
| #14 Plugin lifecycle               | Close          | CI passes                                       |
| #16 Execution and trust boundaries | Close          | CI passes and #5 is merged, as #16 requires     |

**The state of the whole product is in [Final acceptance](final-acceptance.md).** This page keeps the evidence of the single issues.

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

## #7 REST API, Torznab and OpenAPI

"Interop" is [`scripts/interop.mjs`](../scripts/interop.mjs): the real Prowlarr, Sonarr and Radarr in pinned versions
against two synthetic providers ([versions and results](torznab.md#tested-applications)).

| Criterion                                                                                  | Implementation                                                                | Evidence                                                                                                         |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Search, resolve, provider list and state, health and readiness; DTOs apart from the domain | `server/api/v1`, `server/api/app.ts` (ADR 018)                                | `api/rest.test.ts`: "publishes exactly the documented fields", "lists capabilities and state, but no internals"  |
| Typed errors, partial results, cursors bound to the query, limits and cancellation         | `server/api/errors.ts`, `server/application/admission`                        | `api/rest.test.ts`; `api/access.test.ts`: admission                                                              |
| API key and operator password are separate, with bounded attempts                          | `server/api/access.ts`                                                        | `api/access.test.ts`: two credentials, throttling; interop: the password as API key                              |
| OpenAPI and Swagger UI from local files, for the operator only                             | `server/api/docs.ts`                                                          | `api/docs.test.ts`; container smoke test: documentation                                                          |
| Registration and capabilities in real applications                                         | `server/api/torznab`                                                          | Interop: registration; `api/torznab.test.ts`: capabilities                                                       |
| Generic, movie and television searches, categories, `offset` and `limit`, attributes       | `torznab/request.ts`, `window.ts`, `documents.ts`                             | Interop: searches, 130 releases in two pages; `api/torznab.test.ts`: requests of common clients                  |
| Only supported capabilities are advertised                                                 | `torznab/documents.ts`                                                        | Interop: "reads no search by identifiers"; `api/torznab.test.ts`: "name only what an enabled provider can do"    |
| Stable GUIDs across searches, restarts and provider versions                               | `identity/release-guid.ts` (ADR 017)                                          | Interop: restart; `api/torznab.test.ts`: GUIDs; `api/identity.test.ts`                                           |
| Signed links to torrent metadata and magnet links                                          | `torznab/routes.ts`                                                           | Interop: downloads, directly and through Prowlarr; `api/torznab.test.ts`: links                                  |
| Public URL, trusted proxies, `Host` header                                                 | `server/infrastructure/config.ts`, [Behind a reverse proxy](reverse-proxy.md) | Interop runs behind a proxy, below a path and with a forged `Host`; `api/access.test.ts`: addresses in responses |
| No credentials, references, passkeys or signed links in logs and XML                       | ADR 018                                                                       | Interop: leaks; `api/torznab.test.ts`; `tests/integration/api`: "has left nothing private in the log"            |
| RSS                                                                                        | `torznab.feed` (ADR 018)                                                      | Interop: RSS sync. **A substitute with limits:** [New releases](torznab.md#new-releases)                         |
| IMDb, TMDB and TVDB                                                                        | Not supported and not advertised; numbers in results only                     | [Limits](torznab.md#limits); interop: capabilities                                                               |

Torrent files and magnet links carry the trackers of their source, and so a passkey if there is one, because they do not
work without them. They go only to whoever has the API key or a signed link.

## #8 Image, CI and releases

`release/` stands for `tests/release`, and "smoke" for the container smoke test (`scripts/container-smoke.mjs`).

| Criterion                                                                        | Implementation                                  | Evidence                                                                                                 |
| -------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| One image with UI and Swagger; non-root sandbox; limits; secrets; `/data`; Redis | `Dockerfile`, `docker/` (ADR 012, ADR 007)      | Smoke                                                                                                    |
| Pinned actions, least privilege                                                  | `.github/workflows`                             | `tests/integration/distribution`: workflows                                                              |
| Every commit on main is checked, whatever comes after it                         | `candidate.yml`                                 | `tests/integration/distribution`: "every gate runs for a candidate …"                                    |
| UTC days, several releases in one day                                            | `scripts/release/calver.ts`                     | `release/calver.test.ts`; `release/release.test.ts`: "happens once for each push …"                      |
| Replaced, cancelled and missing runs, runs that end in another order             | `scripts/release/plan.ts`                       | `release/release.test.ts`: no commit is lost                                                             |
| Two releases at the same time                                                    | `scripts/release/ledger.ts`                     | `release/ledger.test.ts`: two writers; `release/release.test.ts`: "when two runs release …"              |
| The same commit twice; existing tags; versions never change                      | `ledger.ts`, `publish.ts`                       | `release/release.test.ts`: "is not repeated …", versions cannot change                                   |
| Interrupted at every step, finished without building again                       | `publish.ts`                                    | `release/release.test.ts`: an interrupted release                                                        |
| `latest` belongs to the newest commit                                            | `newestRelease`                                 | `release/release.test.ts`: "when the checks of an older commit end last", "… without moving latest back" |
| Failed gates publish nothing and hold up nobody                                  | `validation.ts`, `plan.ts`                      | `release/release.test.ts`: failed checks                                                                 |
| What was tested is what is published                                             | Archive and tarballs of the same run            | `tests/integration/distribution`: "never builds where it publishes"; `release/packages.test.ts`          |
| A browser that may be passed on, and works with the scraper                      | `Dockerfile` (ADR 012, licensing)               | `scripts/container-browser-tests.sh`; `tests/integration/distribution`; `check:browser`                  |
| The exact source code of all packages, next to the image and before it           | `debian.ts`, `sources.ts`, `image.ts` (ADR 031) | `release/sources.test.ts`; `release/release.test.ts`: the source code; `scripts/source-rehearsal.sh`     |
| One version in labels, server, metrics and web UI                                | `build.json` (ADR 030)                          | Smoke: image metadata, web UI                                                                            |
| Packages: only new versions, partial publication, `latest`, integrity            | `scripts/release/packages.ts`                   | `release/packages.test.ts`                                                                               |
| A provider built with the packages from a registry                               | `pnpm test:pack npm`                            | Job _Use the packages from npm_, after publishing                                                        |
| Protected main, tags and environment instead of an approval                      | `scripts/release/gate.ts`                       | `release/gate.test.ts`                                                                                   |

**Missing before #8 can be closed:** the [open questions](licensing.md#what-is-not-settled) about offering the source
code, the [settings](supply-chain.md#set-up-once) that only the maintainer can make, #9, and after that a first release of the
image and of both packages that shows that the pipeline works on GitHub and npm. No test here can show that.

## #10 Plugin store

| Criterion                                                         | Implementation                              | Evidence                                                                                                                     |
| ----------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Manager owned by the application; desired and active state apart  | `server/application/plugins` (ADR 016)      | `plugin-store/manager.test.ts`: desired and active state                                                                     |
| Immutable versioned artifacts, staging, digests read back         | `server/infrastructure/plugin-store`        | `plugin-store/manager.test.ts`, `plugin-store/store.test.ts`                                                                 |
| Atomic lockfile, unusable ones are left alone                     | `lockfile.ts`, `files.ts`                   | `plugin-store/lockfile.test.ts`; `plugin-store/store.test.ts`: an unusable lockfile                                          |
| Recovery after a crash or disk error at any write, old state kept | `filesystem-plugin-store.ts`                | `plugin-store/interruption.test.ts` stops it before every single write                                                       |
| Quotas, links and paths, incompatible manifests                   | Same, `state.ts`, `inspect-package.ts`      | `plugin-store/store.test.ts`: links; `plugin-store/manager.test.ts`                                                          |
| Manual mode unchanged                                             | `server/plugin-composition.ts`              | `tests/integration/plugin-store`: manual plugins                                                                             |
| **Follow-up:** one writer, by a lock of the kernel                | `ownership.ts`                              | `plugin-store/ownership.test.ts`; container smoke test: "one server owns the plugin store"                                   |
| **Follow-up:** suspended writers                                  | Nobody can take over                        | `plugin-store/interruption.test.ts`: suspended at every step; `tests/integration/plugin-store`: a real process and `SIGSTOP` |
| **Follow-up:** concurrent startup                                 | The lock is taken before anything is read   | `tests/integration/plugin-store`: "start at once: one of them wins", "belong to one server"                                  |
| **Follow-up:** killed processes and stale ownership               | The kernel frees the lock                   | `tests/integration/plugin-store`: "recover from one that was killed", also with a child that lives on                        |
| **Follow-up:** unsupported file systems are refused               | List of types and a second attempt          | `plugin-store/ownership.test.ts`: ownership is refused                                                                       |
| **Follow-up:** files of running plugins stay                      | `activate`                                  | `plugin-store/store.test.ts`: the files of running plugins; `tests/integration/plugin-store`: "keep what runs"               |
| **Follow-up:** clients use the server's API                       | The store cannot be opened next to a server | ADR 016, contract for #12                                                                                                    |

Not shown by a test: power failures, and the supported file systems other than ext4.

## #14 Plugin lifecycle, updates and rollback

`lifecycle` stands for `plugin-store/lifecycle.test.ts`, and "external" for `tests/integration/plugin-lifecycle.test.ts`,
which builds synthetic plugins, installs them as uploaded archives and restarts the whole application.

| Criterion                                                                | Implementation                                      | Evidence                                                                                                       |
| ------------------------------------------------------------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Explicit states and transitions, desired and active apart                | `create-plugin-manager.ts` (ADR 022)                | `lifecycle`: states                                                                                            |
| Installing while running, without activation                             | `PluginManager.install`                             | `plugin-store/manager.test.ts`; external                                                                       |
| Activation at a restart, `restartRequired`                               | Derived from both states                            | `lifecycle`: states; external                                                                                  |
| Update to a verified version, bound to the approved content              | `selectVersion`                                     | `lifecycle`: updating; external: "is updated and rolled back …"                                                |
| Rollback on request, the previous version is kept                        | `rollback`, `state.ts`                              | `lifecycle`: rolling back; external                                                                            |
| No new calls for a disabled or removed plugin, existing ones are drained | `PluginRuntime`, `provider-executor.ts`             | `lifecycle`: leaving service; external: "leaves service at once …"                                             |
| Nobody else can drain a provider                                         | Wired in the composition root                       | `tests/integration/encapsulation`                                                                              |
| Caches and shared calls do not answer in its place                       | `ProviderCalls.era`                                 | `search/caching.test.ts`: "does not answer for a provider that has left service"; `resolution/service.test.ts` |
| Removal keeps the files of what runs                                     | ADR 016                                             | `plugin-store/store.test.ts`: the files of running plugins                                                     |
| Integrity and SDK range before a change and before activation            | `selectVersion`, `rollback`, `enable`; the loader   | `lifecycle`: "changes nothing if that version is damaged …"; `plugin-store/manager.test.ts`                    |
| References, cursors and pages of another version                         | ADR 022, table                                      | External: "each version only sees what it has issued"; `search/caching.test.ts`                                |
| Atomic, one after the other, repeatable                                  | `PluginStore.update`                                | `plugin-store/interruption.test.ts`: a rollback; `lifecycle`: concurrent commands, a change that fails         |
| A failed activation changes nothing, and there is a way back             | Loader; [Safe mode](plugin-management.md#safe-mode) | External: "stops the start, and is rolled back …"                                                              |
| Order of shutdown                                                        | `composition-root.ts`                               | External: "keeps the store to its server until the last call has ended"                                        |
| No hot loading, no restart by itself, no sandbox                         | ADR 022, ADR 013                                    | Documented                                                                                                     |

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

## #17 Provider diagnostics

| Criterion                                                                   | Implementation                                               | Evidence                                                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Password-only Swagger and embedded UI, CSRF and no credential crossover     | `api/diagnostics/routes.ts`, mounted in both operator scopes | `api/diagnostics.test.ts`, `api/docs.test.ts`, Chromium and WebKit diagnostics journeys |
| Manifest validation, bounded test search and fresh health                   | `application/provider-diagnostics.ts`, `DiagnosticsView.vue` | `execution/diagnostics.test.ts`, `components/operations.test.ts`                        |
| Shared execution, saturation, cancellation, disabled and draining states    | `ProviderCalls` and `ProviderExecutor`                       | `execution/diagnostics.test.ts`                                                         |
| Redacted history, counters and circuit reset with cooldown and restrictions | `provider-diagnostics.ts`, network governor and source state | `api/diagnostics.test.ts`, `network/policy.test.ts`                                     |

## #39 Web UI

| Criterion                                                        | Implementation                                           | Evidence                                                                      |
| ---------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Vue, Vite, PrimeVue unstyled, no other kit and no second runtime | `apps/web` (ADR 020)                                     | `check:deps`; container smoke test: only static files in the image            |
| Password sessions without the API key in the browser             | `server/api/ui` (ADR 021)                                | `ui/access.test.ts`; `browser/ui.test.ts`: the session in a browser           |
| CSRF                                                             | `session-access.ts`: token, `Sec-Fetch-Site`, `SameSite` | "requires the CSRF token for everything but reads", "refuses requests from …" |
| The fallback cannot answer for other interfaces                  | It exists only inside `/ui`                              | `ui/pages.test.ts`: other interfaces                                          |
| Search, filters, ranking, pages, partial and empty results       | `discovery`, `DiscoverView.vue`                          | `components/discover.test.ts`; `browser/ui.test.ts`: the whole way            |
| Metadata, provenance, resolution                                 | `ReleaseDetails.vue`, `ResolutionResult.vue`             | `components/details.test.ts`                                                  |
| Metadata is text, artwork is not loaded, strict policy           | Lint, `api/ui/pages.ts`                                  | `tests/boundaries`; browser tests fail on any foreign request or violation    |
| Providers                                                        | `ProvidersView.vue`                                      | `components/operations.test.ts`                                               |
| Installing from npm, GitHub and a file, with bound approval      | `PluginInstall.vue`, `PluginTrust.vue`                   | `components/plugins.test.ts`: installing; `browser/plugins.test.ts`           |
| Enabling, disabling, updating, rolling back and removing         | `PluginDetails.vue`, `plugins/operations.ts`             | Same; the browser test restarts the real server in between                    |
| States as the server reports them, restart required              | `plugins/lifecycle.ts`                                   | `components/plugins.test.ts`                                                  |
| Themes, phones, keyboard, accessibility                          | `styles/tokens.css`, `AppShell.vue`                      | `browser/accessibility.test.ts`: axe-core on every page; `browser/ui.test.ts` |
| Size of the bundle                                               | `scripts/check-bundle.mjs`                               | `pnpm check:bundle` in CI                                                     |

Real devices with iOS have not been tried.

## #12 Administrative API

| Criterion                                             | Implementation                                        | Evidence                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Every operation, for scripts and for the web UI       | `server/api/admin/routes.ts`, mounted twice (ADR 023) | `admin/plugins.test.ts`: the whole life of a plugin, with the password and with a session |
| Only the password or a session, never the API key     | Scopes in `server/api/app.ts`                         | `admin/access.test.ts`: every operation, at both places                                   |
| CSRF                                                  | `requireCsrfHeader`, `session-access.ts`              | `admin/access.test.ts`: changes that another site could cause                             |
| TLS by default, trusted proxies, explicit opt-in      | `requireTls` in `server/api/access.ts`                | `admin/access.test.ts`: operator access without TLS; container smoke test                 |
| Integrity, publisher and approval are kept apart      | `server/api/admin/dto.ts`, `mapping.ts`               | `admin/mapping.test.ts`: what leaves the server                                           |
| Approval bound to digests, checked again              | `archiveDigest`; `selectVersion` with an approval     | `admin/plugins.test.ts`: another archive, other files                                     |
| Uploads are streams with limits, and can be cancelled | `archiveOf` in `routes.ts`                            | `admin/uploads.test.ts`, over real connections                                            |
| Stable codes with a status for every reason           | `server/api/admin/errors.ts`                          | `admin/mapping.test.ts`: the answer to a refusal                                          |
| Concurrent changes, impossible transitions            | The store makes one change at a time (ADR 016)        | `admin/plugins.test.ts`: "that arrive at once …", "that contradict each other …"          |
| In the OpenAPI document, without secrets of the UI    | `server/api/docs.ts`                                  | `api/docs.test.ts`                                                                        |
| In the image                                          | `tests/container/admin-probe.mjs`                     | Container smoke test: install, restart, run, disable, remove                              |

The command line of the original issue is postponed until after the MVP.

## #9 Metrics and logs

Only this part of #9. [Final acceptance](final-acceptance.md) has the rest.

| Criterion                                              | Implementation                               | Evidence                                                                   |
| ------------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------- |
| Provider latency and errors, pools, cache, resolutions | `application/metrics` (ADR 028)              | `api/metrics.test.ts`: "counts searches, calls, the cache and resolutions" |
| Queues, waits, 429, challenges, breaker, refusals      | `governor.ts`, `scheduler.ts`                | "shows a source that refuses"; `policy.test.ts`: "reports its load"        |
| Bounded labels, no queries or secrets                  | Fixed sets, route patterns                   | "gives every series once"; the first test above looks for what was asked   |
| Protected, and available under overload                | `metrics/routes.ts`                          | "takes the API key", "answers when the limits of the API are reached"      |
| Correlation IDs                                        | `infrastructure/correlation.ts`              | "names the request in everything that is logged because of it"             |
| Redacted logs, also of libraries, errors and crashes   | `infrastructure/logger.ts`, `run.ts`         | `logger.test.ts`, `run.test.ts`                                            |
| Health of sources apart from liveness and readiness    | [Metrics, logs and health](observability.md) | "shows a source that refuses": still ready                                 |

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

| What                                                                              | Issue                         |
| --------------------------------------------------------------------------------- | ----------------------------- |
| Benchmarks on low-power hardware, end-to-end tests of the image, final acceptance | #9                            |
| Reconciliation                                                                    | #13                           |
| Asking providers for new releases, and by identifiers                             | No issue yet; changes the SDK |
| Developer CLI and a generated template                                            | #18                           |
| Safe mode, which replaces editing the lockfile by hand                            | #19                           |
