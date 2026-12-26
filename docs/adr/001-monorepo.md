# ADR 001: pnpm workspace monorepo

Status: accepted (issue #2)

## Context

The runtime, the provider contract and the conformance toolkit must evolve together, while the
SDK and toolkit must be consumable by independently maintained providers outside this repository.

## Decision

One pnpm workspace, one Docker image:

| Path                        | Package                        | May depend on                                                    |
| --------------------------- | ------------------------------ | ---------------------------------------------------------------- |
| `packages/sdk`              | `@trickstarr/sdk`              | `zod`, `semver`                                                  |
| `packages/provider-testing` | `@trickstarr/provider-testing` | SDK, `ajv`, `ajv-formats`                                        |
| `providers/mock`            | `@trickstarr/provider-mock`    | SDK, `zod`; the toolkit in tests only                            |
| `apps/server`               | `@trickstarr/server`           | SDK and server libraries; no provider at runtime                 |
| `apps/web`                  | `@trickstarr/web`              | UI libraries, and types of the server ([ADR 020](020-web-ui.md)) |

Inside the server, `api -> application -> domain/SDK`, and `infrastructure` implements
application ports. Only `composition-root.ts` wires them together. Lint and `pnpm check:deps`
enforce both graphs. Only `infrastructure/scraper` may import `playwright-core` and
`@ghostery/adblocker`.

All real source integrations live outside this repository. `providers/mock` is synthetic.

## Alternatives

- **Single package with folders.** Simpler, but the SDK could not be packed or versioned on its
  own, and boundaries would rest on convention.
- **Separate repositories for SDK and server.** Real isolation, but every contract change would
  need coordinated releases before the contract is stable.

## Consequences

Builds use TypeScript project references and emit ESM with declarations. SDK and toolkit are
published under `@trickstarr` ([ADR 027](027-npm-scope.md)), by the pipeline of
[ADR 030](030-continuous-release.md). The other packages are `private` and never published.
