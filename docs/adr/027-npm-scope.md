# ADR 027: npm scope of the published packages

Status: accepted (issue #8). [ADR 029](029-project-name.md) later renamed the rest of the project too.

## Context

External providers need the SDK and the testing toolkit from a registry. Both were named `@trickster/*`, but
the npm organization `trickster` belongs to someone else, so they could not be published. The name is part
of the public contract: every provider imports it. Nothing has been published yet, so a rename is as cheap
now as it will ever be.

## Decision

The published packages move to the npm organization `trickstarr`, which the maintainer owns:

| Before                        | Now                            |
| ----------------------------- | ------------------------------ |
| `@trickster/sdk`              | `@trickstarr/sdk`              |
| `@trickster/provider-testing` | `@trickstarr/provider-testing` |

- Only these two change. The project, the image, the `TRICKSTER_*` variables and the release tags keep their
  names.
- `@trickster/server`, `@trickster/web` and `@trickster/provider-mock` keep theirs. They are `private`, are
  linked inside the workspace and never come from or go to a registry.
- The versions stay. The exports and the behavior are the same, and a new minor version would make the server
  refuse every manifest that declares `^0.2.0` ([ADR 008](008-compatibility.md)).
- There is no alias or forwarding package, because the old names were never published.

## Migration

A provider built against packed tarballs replaces the two names in its `package.json`, overrides and imports.
Its manifest does not change. A plugin that is already built keeps working: it carries its own copy of the
SDK, and the server recognizes that by its behavior, not by the name of the package.

## Alternatives

- **Obtain `trickster`.** It depends on someone else, without a date.
- **`@jfxdev`.** Ties the contract to a personal account. It is the only scope that GitHub's npm registry
  would accept, but that registry asks for a token even to read public packages.
- **Unscoped names.** Anyone may take similar ones, and nothing shows that the packages belong together.
- **Rename the internal packages too.** Consistent, but it changes more files for names nobody else sees.

## Consequences

The scope is spelled differently from the project, which invites typing errors. The documentation and the
lint rules use the full names. Publishing is still blocked by the
[release gate](../supply-chain.md#release).
