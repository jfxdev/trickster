# ADR 010: plugin format and SDK runtime identity

Status: accepted (issue #2); extended with the directory loader (issue #6)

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
- Issue #2 ships a static in-memory adapter. Issue #6 adds the directory loader below.

## Directory loader

A plugin is a directory with `manifest.json` and `plugin.mjs`. The operator lists each plugin with
the SHA-256 digest of **both** files. Pinning the artifact alone would let a changed manifest be
noticed only when it is compared with the loaded one, after the plugin has run.

Startup has three steps, and any failure stops it:

1. **Verify every listed plugin** (`infrastructure/plugins`): confined path, size, digests, JSON,
   and the ID named by the allowlist. The first problem of each plugin is reported, in allowlist
   order, as `PLUGINS_INVALID` with a typed code each. Disabled plugins are verified too.
2. **Check the contract** (`provider-registry`): manifest schema, SDK range, duplicate IDs and
   configuration, reported as `PROVIDERS_INVALID`.
3. **Import the enabled plugins**, one by one. No plugin code runs before steps 1 and 2 have passed
   for all of them.

- **Only the allowlist is read.** The directory is not scanned, so an unlisted plugin has no effect.
- **Paths** are plain relative names. The canonical path of each file must equal the expected one,
  which refuses symbolic links at any level. On Linux the location of the opened file is checked
  again before it is read, so a directory swapped for a link in between is refused too. Links leading to the plugin directory itself are
  followed, because the operator chose it. Kubernetes `ConfigMap` volumes use links inside the
  mount and are therefore refused.
- **The verified bytes are the bytes that run.** Each file is read once, and the module is imported
  from memory as a `data:` URL. Replacing a file after the check has no effect, and nothing is
  written, so the directory can be mounted read-only.
- **Self-contained is enforced for ordinary imports.** Relative, package and `https:` imports do not
  resolve from memory, and a static one fails before the bundle runs. Node built-ins and absolute
  `file:` URLs do resolve; what they load is not covered by the digest.
- A module that is still waiting, for example on a top-level `await`, after 10 seconds stops startup.
  A synchronous loop cannot be interrupted in the same process and blocks startup until the operator
  stops it.

Only `import-artifact.ts` may use `import()`; lint enforces this.

### Fit with planned work

- **Managed installation (#10, #13, #14)** produces the same `PluginSource` from its lockfile and
  reuses the loader ([ADR 016](016-plugin-store.md)). `path` allows one directory per version.
- **`ProviderExecutor` (#16)**: verification returns bytes and does not import them, so another
  executor can receive the same verified artifact.
- **Safe mode (#19)**: a provider that is not enabled is never imported.

## Alternatives

- **SDK as a shared peer dependency.** Smaller bundles and working `instanceof`, but requires
  module resolution from the plugin directory and a dependency tree to verify.
- **Separate processes.** Real isolation; deferred beyond the MVP.
- **Import by path after hashing.** Simpler, but the file can change between the check and the import.
- **Copy to a private directory, then import.** Needs writable storage and has the same gap.
- **Scan the directory.** Convenient, but dropping a file into it would be enough to be considered.

## Trust boundary

**Plugins run in the server process and are not sandboxed.** A plugin can read process memory,
environment variables and secrets, and can ignore SDK restrictions. The SDK boundary keeps honest
providers consistent; it does not contain hostile code. Install only code you trust.
