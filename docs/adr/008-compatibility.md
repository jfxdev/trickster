# ADR 008: versioning, compatibility and deprecation

Status: accepted (issue #2)

## Decision

- The SDK, the testing toolkit and every provider are versioned independently with SemVer. The application has calendar
  versions, which say nothing about compatibility ([ADR 030](030-continuous-release.md)).
- A manifest declares the SDK range it supports, for example `"sdk": "^0.1.0"`. The registry
  rejects a provider whose range does not include the host's `SDK_VERSION`, before loading it.
- Ranges without a bound (`*`, `>=0.1.0`) are rejected.
- Breaking contract changes need a major version and a migration ADR. Additive changes are minor.
  Fixes are patches.
- **While the SDK is `0.x`, a minor version is breaking**, which matches how `^0.1.0` resolves.
- `manifestVersion` and the server configuration `version` are separate integers. An unknown value
  is rejected.
- Deprecated contract members stay for at least one minor release, marked `@deprecated`, and are
  listed in the release notes. A deprecated provider sets `deprecation` in its manifest; it still
  loads, and the server logs a warning.

## Compatibility matrix

The SDK in the application decides. The notes of a release name it, and the web UI shows it.

| SDK in the application | Providers that fit | `manifestVersion` | Config `version` | Releases              |
| ---------------------- | ------------------ | ----------------- | ---------------- | --------------------- |
| 0.1.x                  | `^0.1.0`           | 1                 | 1                | None                  |
| 0.2.x                  | `^0.2.0`           | 1                 | 1                | From the first one on |

`@trickstarr/provider-testing` depends on the exact version of the SDK that it was tested with.

## Alternatives

Exact-version pinning is safer but forces every external provider to rebuild on each patch.

## Consequences

Manifests are validated strictly, so a manifest using a field added in a newer SDK is rejected by
an older host. That provider's `sdk` range must exclude the older host anyway.
