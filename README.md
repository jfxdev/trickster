<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/trickstarr-dark.svg">
    <img src="docs/assets/trickstarr-light.svg" alt="trickstarr." height="40">
  </picture>
</h1>

A standalone, API-first discovery and torrent metadata resolution service for **authorized**
distribution sources. It returns normalized release descriptions and validated artifact
references; it never transfers payloads.

> **Status:** the first version is complete. [Final acceptance](docs/final-acceptance.md) says what was checked, and what was not.
> There is no official release yet, so build the container image yourself: every push to main will become one as soon as
> [the last blockers](docs/supply-chain.md#what-has-to-be-true) are gone. See epic #1.

Trickstarr ships no real source integrations. Providers are independently maintained plugins, and
you are responsible for being authorized to use the sources they access. **Plugins run inside the
server process and are not sandboxed**: install only code you trust
([ADR 010](docs/adr/010-plugin-format.md)).

## Requirements

Node.js 26 (also tested: 22 and 24) and pnpm 10.

## Run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @trickstarr/server exec playwright-core install chromium-headless-shell
pnpm filters:fetch   # optional: full ad and tracker lists
export TRICKSTARR_PASSWORD="$(openssl rand -base64 24)"
export TRICKSTARR_API_KEY="$(openssl rand -hex 32)"
export TRICKSTARR_ALLOW_INSECURE_HTTP=true   # only while nobody but this machine connects
pnpm start
curl http://127.0.0.1:8080/healthz
```

Then open <http://127.0.0.1:8080/> for the [web UI](docs/web-ui.md), and sign in with the password.

| Endpoint                      | Access                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| `GET /healthz`, `GET /readyz` | Public                                                                             |
| `GET /metrics`                | The API key, also as a bearer token. See [Metrics and logs](docs/observability.md) |
| `/api/v1/*`                   | `X-API-Key` header. See the [REST API](docs/api.md)                                |
| `/torznab/api`                | The same key, or `apikey` in the query. See [Torznab](docs/torznab.md)             |
| `/docs`, `/openapi.json`      | HTTP Basic: `admin` and `TRICKSTARR_PASSWORD`                                      |
| `/admin/v1/*`                 | The same. See [Managing plugins](docs/plugin-management.md)                        |
| `/ui/`                        | `TRICKSTARR_PASSWORD`, for a session. See the [web UI](docs/web-ui.md)             |

Put TLS in front of the service: [Behind a reverse proxy](docs/reverse-proxy.md). Whatever takes the password refuses to
work without, unless you allow it as above. Rotate a secret by changing it and
restarting. A new API key also gives every release a new GUID.

### In a container

```sh
cp docker/env.example docker/.env   # then fill in both secrets
docker compose -f docker/compose.yaml up -d --build --wait
```

See [docs/container.md](docs/container.md) for the sandbox, volumes and resources,
[docs/supply-chain.md](docs/supply-chain.md) for releases and [docs/licensing.md](docs/licensing.md)
for third-party terms. [docs/runbook.md](docs/runbook.md) helps when something goes wrong.

## Configuration

| Variable                         | Default     | Notes                                                                                                 |
| -------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------- |
| `TRICKSTARR_PASSWORD`            | required    | At least 12 characters; for the web UI, documentation and administration                              |
| `TRICKSTARR_API_KEY`             | required    | At least 32 characters, no spaces; different from the password                                        |
| `TRICKSTARR_HOST`                | `127.0.0.1` |                                                                                                       |
| `TRICKSTARR_PORT`                | `8080`      |                                                                                                       |
| `TRICKSTARR_PUBLIC_URL`          | see notes   | Where clients reach the service. Needed for Torznab links unless `TRICKSTARR_HOST` is a fixed address |
| `TRICKSTARR_TRUSTED_PROXIES`     | none        | Reverse proxies that may state a client's address: [Behind a reverse proxy](docs/reverse-proxy.md)    |
| `TRICKSTARR_ALLOW_INSECURE_HTTP` | `false`     | `true` lets the operator in without TLS: [what that means](docs/reverse-proxy.md#operators-need-tls)  |
| `TRICKSTARR_LOG_LEVEL`           | `info`      | `fatal`, `error`, `warn`, `info`, `debug`, `silent`                                                   |
| `TRICKSTARR_CONFIG_FILE`         | none        | Optional YAML file                                                                                    |
| `TRICKSTARR_PLUGIN_DIR`          | none        | Absolute path of the plugin directory; may be read-only                                               |
| `TRICKSTARR_PLUGIN_MODE`         | `manual`    | `managed` and `declarative` use the [persistent plugin store](docs/plugin-management.md)              |
| `TRICKSTARR_DATA_DIR`            | `/data`     | Absolute path of the persistent directory, on a local disk; used in managed and declarative modes     |
| `TRICKSTARR_SAFE_MODE`           | `false`     | [Start without external plugins](docs/plugin-management.md#safe-mode)                                 |
| `TRICKSTARR_REDIS_URL`           | none        | Optional cache for what exceeds memory: [Searching](docs/search.md)                                   |

The password, the API key and the Redis URL can be read from files instead: set `TRICKSTARR_PASSWORD_FILE`,
`TRICKSTARR_API_KEY_FILE` or `TRICKSTARR_REDIS_URL_FILE` to a path, and leave the variable itself out. See
[Secrets in files](docs/container.md#secrets-in-files).

Environment variables override the file. Unknown keys are rejected. [ADR 007](docs/adr/007-configuration-and-persistence.md)
has the details, and what survives a restart.

```yaml
version: 1
server: { host: 127.0.0.1, port: 8080 }
logging: { level: info }
api: { requestsPerMinute: 300, maxConcurrentRequests: 32 }
torznab:
  feed: { movie: [Some Title], series: [Some Title] } # Prowlarr, Sonarr and Radarr need it
plugins:
  directory: /plugins # or TRICKSTARR_PLUGIN_DIR
  allow: # only plugins listed here are read
    - id: example-id
      manifestSha256: <sha256 of manifest.json>
      artifactSha256: <sha256 of plugin.mjs>
providers:
  example-id:
    enabled: true # providers are disabled unless enabled
    priority: 0 # -100 to 100, slightly favors its results
    config: {} # validated against the provider's schema
```

See [External providers](docs/external-providers.md#install-a-plugin) for installing a plugin. A persistent
[plugin store](docs/plugin-management.md), which fetches plugins from npm, GitHub or an upload, is managed with the
[administrative API](docs/plugin-management.md#the-administrative-api). The [web UI](docs/web-ui.md#plugins) does the same with fewer keystrokes.

## Search

A search asks all enabled providers for the category at once and merges what they return. A provider that
fails or is slow does not fail the search. Each page is ordered by relevance, with weights you can change.
Results are cached in memory. See [Searching](docs/search.md) for ranking, limits, cache lifetimes and Redis,
and run a single replica.

## Resolution

The ID of a release leads to a magnet link or to torrent metadata, through the provider that found it and no
other. Trickstarr checks both and never downloads content. See [Resolving releases](docs/resolution.md).

## Scraper

Providers reach their sources through one shared scraper: HTTPS only, declared public hosts only,
with rate limits, cooldowns and a sandboxed Chromium with ad blocking. A rendered page can only read,
and each of its requests is rate limited like any other, so pages with many of them are slow. See
[ADR 003](docs/adr/003-scraper-lifecycle.md) and [ADR 006](docs/adr/006-network-security.md).

- **Run as a non-root user.** Chromium does not start its sandbox as root, and the sandbox cannot be
  turned off. It also needs unprivileged user namespaces; some distributions restrict them.
- `pnpm filters:fetch` downloads pinned EasyList and EasyPrivacy, which have their own licenses.
  Without it only a short built-in list is active, and the server says so at startup.
- Limits can be changed under `scraper:`, within fixed ceilings:

```yaml
scraper: { requestsPerSecond: 0.5, browserContexts: 1 }
```

A source that rate limits, refuses or challenges is left alone for a cooldown period. That does not
affect `/healthz` or `/readyz`.

Ten wrong API keys or passwords from one address within a minute block that address for the rest of the
minute. Behind a reverse proxy all clients share one address unless you
[name the proxy](docs/reverse-proxy.md).

## Write a provider

Real providers live outside this repository. [External providers](docs/external-providers.md)
explains how to build, test and package one.

Start with the [minimal provider](docs/minimal-provider.md), a complete example with its conformance run.
Use [`providers/mock`](providers/mock) as the template, and read the
[SDK reference](packages/sdk/README.md) and [testing toolkit](packages/provider-testing/README.md).

```text
providers/<id>/
  package.json
  src/{index,manifest,provider,parser,schemas}.ts
  fixtures/
  tests/
  README.md
```

1. Confirm that you are authorized to use the source, and document its scope and limits.
2. Declare the manifest: exact hosts, categories, capabilities, rate and cache policy, and a
   configuration schema.
3. Implement `search`, `resolve` and `health`. Call `assertActive(context)` first, use only
   `context` to reach the outside world, and keep unknown values `null`.
4. Add fixtures for normal, empty, malformed and changed responses, and run the conformance checks.

The scraper is described in the [SDK reference](packages/sdk/README.md#scraper).

A provider may import only `@trickstarr/sdk`, `zod` and its own files. Lint enforces this for
providers in this repository; the conformance checks cover behavior. Neither is a sandbox.

To stop using a provider, set `enabled: false`. To deprecate one, set `deprecation` in its
manifest and publish a new version; remove it after the announced date.

## Develop

| Script                          | Purpose                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `pnpm build`                    | Compile the server, the packages and the web UI                                                |
| `pnpm typecheck`                | Type-check sources and tests                                                                   |
| `pnpm lint`                     | Lint, including import boundaries                                                              |
| `pnpm format:check`             | Formatting                                                                                     |
| `pnpm check:deps`               | Dependency graph, exact versions, no install scripts                                           |
| `pnpm test:coverage`            | Tests with 80% gates, globally and per package                                                 |
| `pnpm check:bundle`             | Compressed size of the web UI against its budget (run `pnpm build` first)                      |
| `pnpm test:pack`                | External plugin against the packed SDK, up to a resolved artifact (run `pnpm build` first)     |
| `pnpm check:*`                  | Also `licenses`, `packages`, `browser` and `release`, see [supply chain](docs/supply-chain.md) |
| `pnpm bench:search`             | Measure the search fan-out (run `pnpm build` first)                                            |
| `pnpm bench:ranking`            | Measure the ranking (run `pnpm build` first)                                                   |
| `pnpm bench:artifacts`          | Measure the checks of artifacts (run `pnpm build` first)                                       |
| `pnpm container:smoke <image>`  | Run and inspect a built container image                                                        |
| `pnpm container:accept <image>` | Take the image through everything an operator does ([acceptance](docs/final-acceptance.md))    |
| `pnpm container:bench <image>`  | [Benchmarks](docs/benchmarks.md) of the image within its limits                                |
| `pnpm test:interop`             | Prowlarr, Sonarr and Radarr against synthetic sources (needs Docker; run `pnpm build` first)   |

Tests run offline, but need the Chromium build above, `openssl` and a non-root user. Those of the plugin store need Linux. `test:pack` installs packages, so it needs the registry or a warm pnpm store.

Layout and dependency rules are in [ADR 001](docs/adr/001-monorepo.md); the other decisions are in
[`docs/adr`](docs/adr). [Final acceptance](docs/final-acceptance.md) and [acceptance per issue](docs/acceptance.md) map requirements to tests.
[Running providers](docs/provider-execution.md) explains how server code calls a
provider. MIT licensed.

The container image also contains software of others, under the GPL, the LGPL, the MPL and more. Its
[source code](docs/licensing.md#get-the-source-code) is published next to each image. Report vulnerabilities as
[SECURITY.md](SECURITY.md) says.
