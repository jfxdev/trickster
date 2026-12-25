# Trickster

A standalone, API-first discovery and torrent metadata resolution service for **authorized**
distribution sources. It returns normalized release descriptions and validated artifact
references; it never transfers payloads.

> **Status:** foundation only (issue #2). The provider contract, registry, conformance toolkit and
> a secured HTTP skeleton exist. There is no scraper, search or resolution API, Docker image or
> plugin loading from disk yet. See epic #1.

Trickster ships no real source integrations. Providers are independently maintained plugins, and
you are responsible for being authorized to use the sources they access. **Plugins run inside the
server process and are not sandboxed**: install only code you trust
([ADR 010](docs/adr/010-plugin-format.md)).

## Requirements

Node.js 26 (also tested: 22 and 24) and pnpm 10.

## Run

```sh
pnpm install --frozen-lockfile
pnpm build
export TRICKSTER_PASSWORD="$(openssl rand -base64 24)"
export TRICKSTER_API_KEY="$(openssl rand -hex 32)"
pnpm start
curl http://127.0.0.1:8080/healthz
```

| Endpoint                      | Access                                       |
| ----------------------------- | -------------------------------------------- |
| `GET /healthz`, `GET /readyz` | Public                                       |
| `/api/*`                      | `X-API-Key` header. No routes yet (issue #7) |

Put TLS in front of the service. Rotate a secret by changing it and restarting.

## Configuration

| Variable                | Default     | Notes                                                          |
| ----------------------- | ----------- | -------------------------------------------------------------- |
| `TRICKSTER_PASSWORD`    | required    | At least 12 characters; reserved for operator access           |
| `TRICKSTER_API_KEY`     | required    | At least 32 characters, no spaces; different from the password |
| `TRICKSTER_HOST`        | `127.0.0.1` |                                                                |
| `TRICKSTER_PORT`        | `8080`      |                                                                |
| `TRICKSTER_LOG_LEVEL`   | `info`      | `fatal`, `error`, `warn`, `info`, `debug`, `silent`            |
| `TRICKSTER_CONFIG_FILE` | none        | Optional YAML file                                             |

Environment variables override the file. Unknown keys are rejected.

```yaml
version: 1
server: { host: 127.0.0.1, port: 8080 }
logging: { level: info }
providers:
  example-id:
    enabled: true # providers are disabled unless enabled
    config: {} # validated against the provider's schema
```

Ten wrong API keys from one address within a minute block that address for the rest of the minute.
Behind a reverse proxy all clients share one address, so this blocks everyone.

## Write a provider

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

A provider may import only `@trickster/sdk`, `zod` and its own files. Lint enforces this for
providers in this repository; the conformance checks cover behavior. Neither is a sandbox.

To stop using a provider, set `enabled: false`. To deprecate one, set `deprecation` in its
manifest and publish a new version; remove it after the announced date.

## Develop

| Script               | Purpose                                                         |
| -------------------- | --------------------------------------------------------------- |
| `pnpm build`         | Compile JavaScript and declarations                             |
| `pnpm typecheck`     | Type-check sources and tests                                    |
| `pnpm lint`          | Lint, including import boundaries                               |
| `pnpm format:check`  | Formatting                                                      |
| `pnpm check:deps`    | Dependency graph, exact versions, no install scripts            |
| `pnpm test:coverage` | Tests with 80% gates, globally and per package                  |
| `pnpm test:pack`     | External plugin against the packed SDK (run `pnpm build` first) |

Tests run offline. `test:pack` installs packages, so it needs the registry or a warm pnpm store.

Layout and dependency rules are in [ADR 001](docs/adr/001-monorepo.md); the other decisions are in
[`docs/adr`](docs/adr). MIT licensed.
