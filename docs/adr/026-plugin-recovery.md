# ADR 026: Plugin safe mode and verified recovery

Status: proposed for issue #19.

## Decision

Set `TRICKSTARR_SAFE_MODE=true` to start the core and operator UI without plugin discovery, acquisition,
reconciliation or import. Search reports `UNAVAILABLE`. Persistent modes still take exclusive ownership
of the store. Managed plugin operations remain available. In declarative mode, ordinary plugin mutations
remain refused and the mounted declaration remains authoritative.

Preflight checks the configured and committed sets using the same manifest, pin, SDK and configuration
checks as normal startup. It does not import code or acquire bundles. In declarative mode, a mismatch
between the committed set and the declaration is reported because preflight cannot verify the offline
transition. Match ID, desired version, enabled state and both content digests.

Backup format v1 contains a checksummed lockfile and all the exact manifest and artifact bytes it references.
It excludes the mounted YAML, provider settings, environment, secrets, sessions and caches. Protect backups
because plugin code may contain confidential material. Restore is an explicitly authorized safe-mode write
under the store's existing ownership and change queue. It checks archive framing, quotas, pins and startup
compatibility, stages files on the same filesystem and replaces the lockfile atomically. The snapshot mode
must match the store mode. In declarative mode the mounted declaration must also match the restored set.
In managed mode a restore refuses other content for a version that the readable lockfile has, like an
installation, because operators name versions when they roll back. The declaration names the content itself.
A failed restore removes the files it has added, unless the lockfile refers to them.
Store generations can change during restore. Provider identity remains pinned to the exact version and digests.

The mounted YAML remains at schema v1. Both managed and declarative lockfile schema v1 remain readable
and writable. Schema v2 records the artifact layout explicitly as `versioned-digests`. A normal start and
ordinary mutations preserve the current schema. An operator may explicitly migrate v1 to v2 in safe mode.
Migration verifies every referenced artifact and the startup preflight before using the same synchronized
lockfile replacement. It keeps the exact prior lockfile in the recovery area and uses the same artifact
directories and ownership mode. A portable backup retains its original schema, so an explicitly restored
pre-migration backup can be opened by an older compatible server. Unknown schema versions, unknown artifact
layouts, and changes of ownership mode are refused. There is no automatic destructive migration.

## Alternatives

- An unverified directory copy can capture incomplete state and unrelated private files.
- Automatic conversion at startup would prevent an operator from deciding when to stop supporting the
  previous version.
- Switching ownership mode during restore would bypass the authorization implied by the mounted declaration.
