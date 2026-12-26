# ADR 029: the project is called Trickstarr

Status: accepted (issue #8)

## Context

[ADR 027](027-npm-scope.md) moved the published packages to `@trickstarr` and left every other name as it was, so
the project and its scope were spelled differently. Nothing has been released yet, neither image nor packages.

## Decision

Everything is called `trickstarr`: the project, the repository, the image, the internal packages, the
configuration and the wordmark. This replaces the first two points of the decision in ADR 027.

| Before                                     | Now                                         |
| ------------------------------------------ | ------------------------------------------- |
| `TRICKSTER_*`                              | `TRICKSTARR_*`                              |
| `trickster_*` metrics                      | `trickstarr_*`                              |
| `X-Trickster-CSRF`                         | `X-Trickstarr-CSRF`                         |
| `ghcr.io/jfxdev/trickster`                 | `ghcr.io/jfxdev/trickstarr`                 |
| Compose project and service `trickster`    | `trickstarr`, so the volume changes as well |
| `@trickster/{server,web,provider-mock}`    | `@trickstarr/{server,web,provider-mock}`    |
| `Trickster/0.2` as user agent              | `Trickstarr/0.2`                            |
| Session cookie, UI preferences, Redis keys | The same with `trickstarr`                  |

The old names are not accepted anywhere. An instance that already runs has to be
[migrated by hand](../container.md#from-trickster-to-trickstarr).

Three things keep the old spelling, because changing them would do harm:

- **The label in the key derivation** (`trickster/<purpose>`). Every GUID depends on it, and a GUID stays the
  same until the API key is rotated ([ADR 017](017-release-identity.md)). Nobody sees the label.
- **The first bytes of a plugin backup** (`TRICKSTR`), so that existing backups can be restored.
- **The check for placeholder secrets** refuses values that begin with either name.

## Alternatives

- **Accept `TRICKSTER_*` for a while.** Needs rules for precedence and warnings, for a service without a release.
- **Keep the old name for the project.** Leaves two spellings for good.

## Consequences

- Operators sign in again, choose their UI preferences again, and start with an empty Redis cache.
- Links to the repository, and the provenance of the npm packages, need the repository on GitHub to have the new
  name. GitHub redirects the old address.
