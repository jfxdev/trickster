# External providers

A provider connects Trickstarr to exactly one source. Real providers are separate projects with their
own license and maintainers; this repository contains only synthetic examples.

**A plugin runs inside the server process and is not sandboxed.** It can read the server's memory,
environment and secrets, and can bypass the SDK. Verification proves that a plugin is the one you
chose, not that it is safe. Only use sources you are authorized to access.

## Write one

Depend on `@trickstarr/sdk` and your own code only. `@trickstarr/provider-testing` is a development
dependency. Neither package is published yet, so build and pack them from this repository:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @trickstarr/sdk --filter @trickstarr/provider-testing exec pnpm pack --pack-destination /path/to/tarballs
```

Depend on the two files in your own project. The testing package also depends on the SDK, which pnpm
would look for in the registry, so point it to the same file in your `pnpm-workspace.yaml`:

```yaml
packages: ['.']
overrides:
  '@trickstarr/sdk': file:/path/to/tarballs/trickstarr-sdk-<version>.tgz
```

[A minimal provider](minimal-provider.md) shows the least that a provider needs.
[`tests/external-consumer`](../tests/external-consumer) is a complete example that CI builds outside the
workspace and takes from a search to a verified artifact. [`providers/mock`](../providers/mock) shows more
kinds of content and tests.

```text
manifest.json     plain data, shipped next to the bundle
plugin.ts         default export: defineProvider({ manifest, search, resolve, health })
fixtures/ tests/  recorded or invented responses, conformance scenarios
README.md         scope, authorization, hosts, limits, fixture origin and license
```

Import the manifest, so that the file and the code cannot disagree. The server compares the two and
refuses a plugin whose manifests differ.

```ts
import { defineProvider, providerManifestSchema } from '@trickstarr/sdk';
import manifest from './manifest.json' with { type: 'json' };

export default defineProvider({
  manifest: providerManifestSchema.parse(manifest),
  // search, resolve, health
});
```

The [SDK reference](../packages/sdk/README.md) describes the manifest, data and errors.

- Call `assertActive(context)` first, and reach the source only through `context.scraper`.
- Return one bounded page per call. Do not retry, schedule or start background work.
- The server caches your pages. For anything else worth keeping, use `context.cache`: in memory only,
  values up to 256 KiB, for at most a day, and gone after a restart or a new version.
- Keep unknown values `null`. Report rate limits, refusals and challenges; never work around them.
- Reject references and cursors you did not issue.
- **Use the same reference for the same release,** in every search and in every version of the plugin, for example
  its number at the source. Clients recognize releases by what the server derives from your ID and the reference
  ([ADR 017](adr/017-release-identity.md)). Leave out whatever changes: positions, times, session IDs. If the form
  of your references has to change, all of your releases look new once, so mention it in the release notes.
- Return from `resolve` everything that `search` said about the release. The server may have forgotten it.
- Return from `resolve` a magnet link or the torrent metadata itself, byte for byte as the source has it.
  What is malformed, or does not have the info hash you declared, is refused. See
  [Resolving releases](resolution.md).
- Report changed markup as `PARSE_FAILED`, so that it is not mistaken for a network failure.
- Do no work at import time. A top-level `await` that takes longer than 10 seconds stops startup, and
  a synchronous loop blocks it for good.

## Test

Run the [conformance checks](../packages/provider-testing/README.md) against fixtures for a normal,
an empty, a malformed and a changed response. They need no network. Keep a test against the real
source optional and out of CI. Remove personal data, cookies and tokens from recorded fixtures.

## Build

The artifact is one ES module with every dependency, including the SDK, inside it:

```sh
esbuild plugin.ts --bundle --platform=node --format=esm --outfile=plugin.mjs --metafile=meta.json
```

The module is loaded from memory. Relative, package and remote imports fail, `import.meta.url` is not
a file, and there are no neighboring files to read. In `meta.json`, the `imports` of the output must
be empty or start with `node:`.

Release `manifest.json` and `plugin.mjs` with their digests, and never replace released files:

```sh
sha256sum manifest.json plugin.mjs
```

For [managed installation](plugin-management.md#where-plugins-come-from), also release both files in a `.tgz` archive,
side by side, at the top or in one directory. Other files are ignored; links and special files are refused.

```sh
npm pack --ignore-scripts                             # with "files": ["manifest.json", "plugin.mjs"]
tar -czf plugin-1.0.0.tgz manifest.json plugin.mjs    # or attach this to a GitHub release
sha256sum *.tgz                                       # publish this as well, not only next to the file
```

At most 16 MiB, 64 MiB unpacked and 1000 entries. `package.json` is not read: nothing in it is installed or run, so the
bundle must be self-contained.

## Compatibility

`sdk` in the manifest is the range you have tested, with an upper bound. While the SDK is `0.x`, each
minor version may break providers, so use `^0.2.0` rather than a wider range. The server refuses an
incompatible plugin before running it. See [ADR 008](adr/008-compatibility.md).

## Install a plugin

This is the manual way. [Managing plugins](plugin-management.md) describes the plugin store and its API.

1. Put both files in their own directory:

   ```text
   /plugins/external/manifest.json    at most 128 KiB
   /plugins/external/plugin.mjs       at most 10 MiB
   ```

2. Allow it by digest, and enable it. Compare the digests with those the author published.

   ```yaml
   version: 1
   plugins:
     directory: /plugins # or TRICKSTARR_PLUGIN_DIR; absolute
     allow:
       - id: external
         path: external # relative to the directory; defaults to the ID
         manifestSha256: <sha256 of manifest.json>
         artifactSha256: <sha256 of plugin.mjs>
   providers:
     external: { enabled: true, config: {} }
   ```

3. Restart. Plugins are only loaded at startup.

Mount the directory read-only; the server never writes to it. Symbolic links below it are refused.
Plugins that are not listed are ignored.

To update, install the new version, change the digests and restart. IDs that clients got for the former version can
no longer be resolved; a new search gives new ones, with the same GUIDs. To keep the old one for a
rollback, give each version its own `path`, such as `external/1.1.0`. To stop using a plugin, set
`enabled: false`; to remove it, delete both entries.

## When startup fails

A listed plugin that cannot be verified stops the server, even if it is disabled, and no plugin runs.

| Code                 | Cause                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| `DIRECTORY_INVALID`  | The plugin directory is unset, relative or unreadable                   |
| `DUPLICATE_ID`       | The ID is allowed more than once                                        |
| `UNSAFE_PATH`        | `path` is not a plain relative path, or a symbolic link is involved     |
| `NOT_FOUND`          | A file is missing                                                       |
| `UNREADABLE`         | A file cannot be read or is not a regular file                          |
| `TOO_LARGE`          | A file exceeds its limit                                                |
| `DIGEST_MISMATCH`    | A file is not the one you allowed. Find out why before changing the pin |
| `MANIFEST_MALFORMED` | `manifest.json` is not a JSON object                                    |
| `ID_MISMATCH`        | The manifest declares another ID                                        |

These are reported as `PLUGINS_INVALID`. `PROVIDERS_INVALID` means that the files are genuine but the
manifest, SDK range, configuration or the module itself is not acceptable.

## Deprecate

Set `deprecation` in the manifest and release a new version. The server still loads it and logs a
warning. Announce a removal date and, if there is one, the replacement.
