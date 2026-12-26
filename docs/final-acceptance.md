# Final acceptance of the MVP (#9)

**Recommendation: go for the MVP on `linux/amd64`, once this change is merged. No-go for the first public release** until the
[blockers](#what-blocks-a-public-release) are settled.

- Every criterion below that can be tested here passes on [one image](#the-release-candidate). `main` before this change does
  **not** pass: there, pages that need Chromium [failed under load](#defects-found).
- Not tested, because the hardware was not there: an Intel N5105, and Safari on an iPhone or iPad.
  [Procedures](#what-needs-hardware) are below.
- Issue #9 stays open until somebody has accepted these gaps or closed them.

[Acceptance per issue](acceptance.md) has the evidence of the single issues. This page is about the whole product.

## Run it

```sh
pnpm install --frozen-lockfile && pnpm build
scripts/container-build.sh image.tar
skopeo copy oci-archive:image.tar docker-daemon:trickstarr:local
pnpm container:accept trickstarr:local evidence.json        # all groups, about 7 minutes
pnpm container:accept trickstarr:local plugins ui-webkit    # or some
```

[`scripts/acceptance.mjs`](../scripts/acceptance.mjs) runs the image from the real `docker/compose.yaml`, unchanged, with an
empty volume, in networks without a way out. Next to it are a synthetic source with its own DNS, a canary at
a private address, and a reverse proxy with the very configuration from [Behind a reverse proxy](reverse-proxy.md). Providers are
built outside the workspace against the packed SDK and testing toolkit, and pass its conformance checks first. The only thing
the image is told for the test is one more certificate authority.

CI does this in the job _Acceptance_ of `container.yml`, with the archive that a release would publish.

## The release candidate

| What                                    | Value                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------- |
| Commit                                  | `3fa74e0e50955eb5355bbe6b2c5b4919893cfa42`                                 |
| Image digest, `linux/amd64`             | `sha256:4b80a4e902f047dba01c7bba1d7409ea3e9c42e1c79b19218a98fda50cd77999`  |
| `trickstarr-sdk-0.2.0.tgz`              | SHA-256 `e8940def826b00d8e2463c37d334700e098145ce885d1f7edf162f6b3df37f35` |
| `trickstarr-provider-testing-0.2.0.tgz` | SHA-256 `b6a4d5de7ace77052897106313d5a9ce6cfefba3004edfee4bc4c18787e6d924` |

This is a development build, with Debian's Chromium 156. Built twice from fresh clones without a cache, with the same digest. CI gets the same digest as a build elsewhere, too: for the merge commit
`ccbdbc6` of the pull request both had `sha256:6ee88a13c0c4993492ea8ba5d1c56b57bf094b53e2f64086b09af6606540b98f`. **It takes a fresh clone and no cache:**
files and layers that are older than the commit keep their time, and the digest is another one although the content is the same.

Nothing was published. Later commits on the branch change documentation and checks only.

**This image itself will not be released.** Commit and version are part of an image, so each release has another digest. That is why _Acceptance_ is a
job of `container.yml`: it runs for every candidate on main, and again for the image with its version before that is published
([Release](supply-chain.md#release)). The container workflow shows the digest of each build as a notice.

| Check on 2026-12-26                                       | Result                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Acceptance of the image, 12 groups                        | 143 of 143 checks ([evidence](evidence/acceptance.json))                                     |
| Container smoke test                                      | Passed                                                                                       |
| Prowlarr, Sonarr and Radarr (`pnpm test:interop`)         | 50 of 50 ([evidence](evidence/interop.json)), with the same source of the server             |
| Unit, contract, integration, on Node.js 22, 24 and 26     | 2,827 passed; on 22 and 24 in CI. Three need a Redis: passed separately                      |
| Coverage: statements, branches, functions, lines          | 98 / 96 / 98 / 99 % in total; the lowest of a package is 95 %, and of the release tools 89 % |
| Format, lint, types, dependencies, licenses, packages     | Passed                                                                                       |
| Size of the web UI: JavaScript, CSS                       | 94.4 of 95.0 kB; 4.9 of 6.0 kB, budgets unchanged                                            |
| `pnpm test:pack`                                          | Passed                                                                                       |
| `pnpm audit`, Trivy (HIGH and CRITICAL, fixable; secrets) | Nothing found                                                                                |

On Docker 29.10.2, Ubuntu 24.04, kernel 6.18, 4 virtual CPUs. The WebKit scenario of the unit suite runs in CI only; the acceptance
of the image has a longer one.

## Matrix

**Pass** means: shown on the image, by the group of checks that is named, in
[`tests/acceptance/groups`](../tests/acceptance/groups). **Pass (tests)** means that only automated tests of the source show it, and why
is said. A unit test or a closed issue alone never counted as more than that.

### Deployment and operation

| #   | Criterion                                                            | Implementation                             | Evidence                                                               | Status |
| --- | -------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------- | ------ |
| D1  | Runs alone: no Redis, no internet, no other service                  | `docker/compose.yaml`                      | `deployment`                                                           | Pass   |
| D2  | Optional Redis; searches go on when it fails, hangs or refuses       | `infrastructure/cache` (ADR 004)           | `redis`                                                                | Pass   |
| D3  | Secrets in files, and their rotation by a restart                    | `docker/compose.secrets.yaml` (ADR 007)    | `access`: "Docker secrets: …"                                          | Pass   |
| D4  | TLS behind nginx and Caddy, also below a path                        | [Behind a reverse proxy](reverse-proxy.md) | `access`, with the documented examples; `apps`, `ui-*`                 | Pass   |
| D5  | Embedded web UI, Swagger UI and OpenAPI, nothing from elsewhere      | `api/ui`, `api/docs` (ADR 018, 020)        | `access`; `ui-*`: "… none asked for anything but the UI"; smoke test   | Pass   |
| D6  | Configuration: defaults < file < environment; invalid is refused     | `infrastructure/settings` (ADR 007)        | `deployment`; `settings.test.ts`                                       | Pass   |
| D7  | Stops with open connections, and finishes what it can                | `run.ts`                                   | `deployment`, `exhaustion`                                             | Pass   |
| D8  | Restart and crash: IDs, cursors and GUIDs stay good                  | ADR 015, 017                               | `deployment`: "after a restart, …", "starts again after it was killed" | Pass   |
| D9  | Liveness and readiness do not depend on sources                      | ADR 028                                    | `deployment`, `load`                                                   | Pass   |
| D10 | Non-root, read-only, no privileges, limits on CPU, memory, processes | `Dockerfile`, `compose.yaml` (ADR 012)     | `network`: "the container has no privileges"; `exhaustion`             | Pass   |
| D11 | Survives exhausted memory, processes and `/tmp`                      | ADR 003                                    | `exhaustion`                                                           | Pass   |

### Plugins

| #   | Criterion                                                                | Implementation              | Evidence                                                                                                                                              | Status       |
| --- | ------------------------------------------------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| P1  | External package, built against the public SDK and toolkit only          | ADR 002, 010                | Every group; `pnpm test:pack`                                                                                                                         | Pass         |
| P2  | Manual mode: read-only mount, allowlist with digests                     | Loader (ADR 010)            | `deployment`, `load`, `network`; `ui-*`                                                                                                               | Pass         |
| P3  | Managed mode: preview, approval, install, enable, disable, remove        | Plugin store (ADR 016, 023) | `plugins`, `ui-*`                                                                                                                                     | Pass         |
| P4  | Update and rollback, active after a restart                              | ADR 022                     | `plugins`, `ui-*`                                                                                                                                     | Pass         |
| P5  | Declarative mode: reconciles, refuses changes, keeps the last good state | ADR 024                     | `declarative`, `ui-*`                                                                                                                                 | Pass         |
| P6  | Starts offline with verified artifacts                                   | ADR 024                     | `declarative`: "starts and rolls back offline, without the archives"                                                                                  | Pass         |
| P7  | Digests are checked before code runs, also after a change on the disk    | ADR 010, 016                | `plugins`: "a changed file in the store is found at the start, and none of its code runs"                                                             | Pass         |
| P8  | Archives: traversal, links, bombs, too many files                        | `plugin-store` (ADR 019)    | `plugins`: "refuses archives …"; `declarative`: links                                                                                                 | Pass         |
| P9  | A reinstalled or rolled back version is told from another with its name  | ADR 017                     | `plugins`: "the same version with other content, …", "a rollback …"                                                                                   | Pass         |
| P10 | Safe mode runs no external code, and gets out of a plugin that fails     | ADR 026                     | `plugins`: the marker that every plugin prints on import is counted                                                                                   | Pass         |
| P11 | Backup, restore into an empty volume, migration of the lockfile          | ADR 026                     | `plugins`, `ui-*`                                                                                                                                     | Pass         |
| P12 | Install from npm and GitHub                                              | ADR 019                     | `plugin-sources` tests against local servers, since the image must not reach the internet here                                                        | Pass (tests) |
| P13 | Deprecated providers are announced, incompatible ones refused            | ADR 008                     | `registry.test.ts`; `test:pack`: "a plugin for another SDK is refused before it runs"                                                                 | Pass (tests) |
| P14 | A kill at any step of an installation; a lockfile of a later version     | ADR 016, 026                | `plugins`: killed when staged and promoted, the old state is there; killed after the commit, the new one. A later lockfile is refused and not changed | Pass         |

### Search, resolution and applications

| #   | Criterion                                                           | Implementation        | Evidence                                                                                    | Status       |
| --- | ------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------- | ------------ |
| S1  | HTTP and Chromium searches, cursors to the end, no duplicates       | ADR 003, 005          | `deployment`                                                                                | Pass         |
| S2  | Torrent metadata and magnet links; verified or declared info hash   | ADR 015               | `deployment`                                                                                | Pass         |
| S3  | Partial results and typed errors                                    | ADR 004, 013          | `deployment`, `load`                                                                        | Pass         |
| S4  | Ranking, merging of verified duplicates, metadata contract          | ADR 009, 014          | `test:pack`; ranking and SDK tests. Deterministic, so the image adds nothing                | Pass (tests) |
| S5  | A changed source is told from one that fails                        | `PARSE_FAILED`        | `network`: "a changed source is told from one that cannot be reached"                       | Pass         |
| S6  | Prowlarr, Sonarr and Radarr register through TLS; a wrong key fails | ADR 018               | `apps`                                                                                      | Pass         |
| S7  | Search, pages, categories, stable GUIDs, feeds, downloads, limits   | [Torznab](torznab.md) | `pnpm test:interop`, server without a container; `apps` repeats search and download with it | Pass         |

### Security

| #   | Criterion                                                             | Implementation        | Evidence                                                                                        | Status       |
| --- | --------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------- | ------------ |
| X1  | No way to private, link-local and metadata addresses; DNS rebinding   | ADR 006               | `network`. The canary shows first that it would notice a connection, then gets none             | Pass         |
| X2  | Redirects, subresources, frames, sockets and writes of pages          | ADR 006               | `network`; `network/browser.test.ts` for WebRTC, workers and datagrams                          | Pass         |
| X3  | Chromium's sandbox is on, or there is no browser                      | `docker/seccomp.json` | `network`: namespaces and filters of a renderer; without the profile there is an error          | Pass         |
| X4  | Pace, 429, challenge, cooldown, breaker, queues, a budget for retries | ADR 003, 004          | `load`                                                                                          | Pass         |
| X5  | Cancellation, deadlines, four abandoned calls per provider at most    | ADR 013               | `load`; `execution` tests: search, resolution, health and diagnostics share the limit           | Pass         |
| X6  | Limits on responses, decompression, pages, JSON and torrent metadata  | ADR 009, 011, 015     | `network`; `packages/sdk/src/json.ts` stops reading at its limits, with tests                   | Pass         |
| X7  | Stale references and cursors; old cache content after a new version   | ADR 004, 017          | `plugins`, `redis`; `cache/consistency.test.ts` for every order of outage, eviction and restart | Pass         |
| X8  | API key and password open different doors                             | ADR 021, 023          | `access`                                                                                        | Pass         |
| X9  | CSRF, CSP, cookie flags, sign-out                                     | ADR 020, 021          | `access`, `ui-*`                                                                                | Pass         |
| X10 | A session ends after two hours without use, and after twelve          | `api/ui/sessions.ts`  | `ui/access.test.ts`, `ui/sessions.test.ts` with a false clock. Nobody waited for it             | Pass (tests) |
| X11 | Only the named proxy can say who the client is and that there is TLS  | ADR 023               | `access`                                                                                        | Pass         |
| X12 | No credential, signed link, passkey, ID or query in logs and metrics  | ADR 028               | `access`, `monitoring`, `plugins`, `redis`, `apps`                                              | Pass         |
| X13 | Nothing that looks like a credential in Redis                         | ADR 004               | `search/shareable.test.ts`. By pattern and field name, so not complete: see below               | Pass (tests) |
| X14 | No real source in repository or image                                 | AGENTS.md             | Smoke test; `check:licenses`; review of this change                                             | Pass         |

### Web UI and observability

| #   | Criterion                                                         | Implementation                         | Evidence                                                                                                             | Status         |
| --- | ----------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------- |
| U1  | Sign-in, search, pages, artifacts, plugins, diagnostics, recovery | ADR 020                                | `ui-chromium` and `ui-webkit`                                                                                        | Pass           |
| U2  | Light, dark, system; keyboard; phone; reduced motion; axe-core    | ADR 020                                | The same. axe-core finds only part of what can be wrong                                                              | Pass           |
| U3  | Safari on iOS                                                     |                                        | WebKit 27.2 on Linux with the size and touch of a phone is not that                                                  | **Not tested** |
| M1  | A real Prometheus reads the metrics; an alert fires               | [Example](observability.md#prometheus) | `monitoring`, with Prometheus 3.17.0                                                                                 | Pass           |
| M2  | Names and types as documented; labels do not grow with searches   | ADR 028                                | `monitoring`: 36 metrics. 60 searches, and paths and keys that do not exist, added 30 series and none of their texts | Pass           |
| M3  | Queues, cache and health; one ID from an error to its log lines   | ADR 028                                | `monitoring`                                                                                                         | Pass           |

### Performance and release

| #   | Criterion                                                            | Evidence                                                                | Status         |
| --- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------- |
| R1  | Fits into 2 CPUs, 2 GiB and 512 processes, also under sustained load | [Benchmarks](benchmarks.md)                                             | Pass           |
| R2  | The same on an Intel N5105                                           | [Procedure](benchmarks.md#on-other-hardware)                            | **Not tested** |
| R3  | Coverage of 80 % in total and per package, on three versions of Node | Table above                                                             | Pass           |
| R4  | A candidate can be checked without being published                   | Above. The gate needs #9 closed, and #9 needs nothing that is published | Pass           |
| R5  | Image and packages are published                                     | #8                                                                      | **Blocked**    |
| R6  | Runbook and release checklist                                        | [Runbook](runbook.md), [below](#release-checklist)                      | Pass           |

## Defects found

**Pages failed whose source answers quickly while the server is busy.** Node.js 26.15.1, which is in the image, gives up a request
with "socket hang up" if something can already be read when the request gets its connection. Versions 22.24 and 24.24 do not. Trickstarr spoke TLS on its own
connection first and handed it over afterwards, so a delay of a millisecond was enough. In the production image, 12 of 14 first
searches with Chromium failed under load, or ran into the deadline. Afterwards, none of 14. Requests over HTTP hid
it by trying again. Fixed in `infrastructure/scraper/exchange.ts`, with tests that fail without it.

**A copy of the lockfile that led to damaged files.** When declarative mode had replaced damaged files, the copy under
`plugins/recovery` still pointed to the damaged ones, and they stayed on the disk. An operator who used the copy later could not start
offline. Fixed in `infrastructure/plugin-store`, with a test. The independent review of `main` found it.

## What the MVP is not

Replaced by later decisions, and not judged: a real reference provider and providers in the image (ADR 010), "no UI" and "no
administrative changes" (ADR 020, 023), the user names `trickster` and `trickstarr` for the documentation (it is `admin`), the schema at
`/docs/openapi.json` (it is `/openapi.json`), private packages, and everything called Trickster (ADR 029).

After the MVP: both command lines (#18), `linux/arm64` (#38), new releases and searches by external IDs (#43), more than
one replica, isolation of plugins, external metadata, and a marketplace.

## Known limitations

- **Plugins are trusted code in the server process.** They can read its secrets, block it, and go around every limit on this
  page. Digests show that a plugin is the one you approved, not that it is harmless.
- **Whether something is a credential is decided by names and patterns,** in logs as well as in Redis. A plugin that
  writes a secret without saying so is not noticed.
- A hostile page can use up to the memory of the container before it is ended. In the test the server survived. Which
  process the kernel ends is its own choice, so a restart is possible. Compose then starts the server again.
- While Redis hangs without closing its connection, each search takes half a second longer.
- Feeds contain only the titles you configured, and external IDs do not find anything ([Torznab](torznab.md)).
- One replica. Known metadata and verifications are lost with a restart.
- Everything was measured against synthetic sources on the same machine.

## What needs hardware

**Intel N5105.** Follow [On other hardware](benchmarks.md#on-other-hardware), and add the result to that page.

**iPhone or iPad.** With Safari and an instance behind TLS whose certificate the device trusts:

1. Sign in, with the password manager as well. Reload, lock the device for a minute, and go on.
2. Search, turn pages, open a release, copy a magnet link, save a `.torrent` file and find it in Files.
3. In managed mode, install a plugin from Files, approve and enable it, restart, and run a test search.
4. In safe mode, download a backup and restore it.
5. Rotate the device, change between light and dark, enlarge the text to 200 %, and repeat step 2 with VoiceOver.
6. Record device, version of iOS, commit, and everything that was cut off, covered by the keyboard or out of reach.

## What blocks a public release

| Blocker                                                                                                                                      | Who can settle it |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| The source code of the copyleft packages in the image is not offered next to it ([what is needed](licensing.md#source-code-not-offered-yet)) | #8                |
| The [settings](supply-chain.md#set-up-once) of the repository and of npm                                                                     | The maintainer    |
| #9 is open: this change must be merged with green CI, and the two items that were not tested must be accepted or tested                      | The maintainer    |

`pnpm check:release` lists what a program can find out. #9 needs nothing that is published, so neither has to wait for the other in a circle.
**Releases are automatic.** When #9 is closed and the other blockers are gone, the next run of _Release_ publishes without asking anybody.

## Release checklist

Nobody approves a release, so this is for the pull request before it reaches main:

1. CI is green, with _Acceptance_ and, if the server or the SDK changed, _Torznab applications_.
2. Coverage and size budgets are unchanged, or the change has a reason in the pull request.
3. ADRs, the [compatibility matrix](adr/008-compatibility.md#compatibility-matrix) and known limitations are up to date.
4. If the web UI changed: steps 1 to 5 above on a real device.
5. After the first release: `pnpm check:release` shows nothing for the target, and the [release can be verified](supply-chain.md#verify-a-release).
