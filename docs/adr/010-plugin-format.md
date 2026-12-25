# ADR 010: plugin format and SDK runtime identity

Status: accepted (issue #2); the filesystem loader is delivered by issue #6

## Context

Real providers are external, independently licensed packages loaded from a local directory.

## Decision

- A plugin is a **single self-contained ESM file** whose default export is a `Provider`. All
  dependencies, including the SDK, are bundled. There are no runtime imports to resolve.
- Its manifest is also shipped as data so it can be checked before the code is imported.
- The plugin therefore runs its **own copy of the SDK**. Nothing crossing the boundary may rely on
  `instanceof`, shared Zod instances or module-level state. The host checks errors structurally
  and re-validates manifests, pages, artifacts and health results with its own schemas.
- The application owns a `ProviderLoader` port that yields candidates:
  `{ origin, manifest, load() }`. The registry validates the manifest, SDK range, ID uniqueness
  and configuration, and only then calls `load()` for enabled providers. The loaded manifest must
  equal the declared one.
- Issue #2 ships a static in-memory adapter. Issue #6 adds the directory loader with the operator
  allowlist and pinned SHA-256 digests.

## Alternatives

- **SDK as a shared peer dependency.** Smaller bundles and working `instanceof`, but requires
  module resolution from the plugin directory and a dependency tree to verify.
- **Separate processes.** Real isolation; deferred beyond the MVP.

## Trust boundary

**Plugins run in the server process and are not sandboxed.** A plugin can read process memory,
environment variables and secrets, and can ignore SDK restrictions. The SDK boundary keeps honest
providers consistent; it does not contain hostile code. Install only code you trust.
