# Development

[`AGENTS.md`](../AGENTS.md) has the rules for changes, and [`docs/adr`](adr) the decisions behind them. To write a provider,
see [External providers](external-providers.md) instead.

## Run from source

You need Node.js 26 (also tested: 22 and 24) and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @trickstarr/server exec playwright-core install chromium-headless-shell
pnpm filters:fetch   # optional: full ad and tracker lists
export TRICKSTARR_PASSWORD="$(openssl rand -base64 24)"
export TRICKSTARR_API_KEY="$(openssl rand -hex 32)"
export TRICKSTARR_ALLOW_INSECURE_HTTP=true   # only while nobody but this machine connects
pnpm start
```

Then open <http://127.0.0.1:8080/>, and sign in with the password.

- **Run as a non-root user.** Chromium does not start its sandbox as root, and the sandbox cannot be turned off. It also
  needs unprivileged user namespaces; some distributions restrict them.
- `pnpm filters:fetch` downloads pinned EasyList and EasyPrivacy, which have [their own licenses](licensing.md#easylist-and-easyprivacy).
  Without it only a short built-in list is active, and the server says so at startup.

## Scripts

| Script                          | Purpose                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `pnpm build`                    | Compile the server, the packages and the web UI                                              |
| `pnpm typecheck`                | Type-check sources and tests                                                                 |
| `pnpm lint`                     | Lint, including import boundaries                                                            |
| `pnpm format:check`             | Formatting                                                                                   |
| `pnpm check:deps`               | Dependency graph, exact versions, no install scripts                                         |
| `pnpm test:coverage`            | Tests with 80% gates, globally and per package                                               |
| `pnpm check:bundle`             | Compressed size of the web UI against its budget (run `pnpm build` first)                    |
| `pnpm test:pack`                | External plugin against the packed SDK, up to a resolved artifact (run `pnpm build` first)   |
| `pnpm check:*`                  | Also `licenses`, `packages`, `browser` and `release`, see [supply chain](supply-chain.md)    |
| `pnpm bench:search`             | Measure the search fan-out (run `pnpm build` first)                                          |
| `pnpm bench:ranking`            | Measure the ranking (run `pnpm build` first)                                                 |
| `pnpm bench:artifacts`          | Measure the checks of artifacts (run `pnpm build` first)                                     |
| `pnpm container:smoke <image>`  | Run and inspect a built container image                                                      |
| `pnpm container:accept <image>` | Take the image through everything an operator does ([acceptance](final-acceptance.md))       |
| `pnpm container:bench <image>`  | [Benchmarks](benchmarks.md) of the image within its limits                                   |
| `pnpm test:interop`             | Prowlarr, Sonarr and Radarr against synthetic sources (needs Docker; run `pnpm build` first) |

Tests run offline, but need the Chromium build above, `openssl` and a non-root user. Those of the plugin store need Linux.
`test:pack` installs packages, so it needs the registry or a warm pnpm store.

## Find your way

- [ADR 001](adr/001-monorepo.md) has the layout of the workspace and its dependency rules.
- [Running providers](provider-execution.md) explains how server code calls a provider.
- [Web UI](web-ui.md#develop) has the layout of the frontend and its development server.
- [Final acceptance](final-acceptance.md) and [acceptance per issue](acceptance.md) map requirements to tests.
- [Supply chain and releases](supply-chain.md) describes what is pinned and checked, and how each commit on main is released.
