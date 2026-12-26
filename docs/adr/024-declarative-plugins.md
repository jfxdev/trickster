# ADR 024: Declarative plugins and runtime identity

Status: proposed in issue #13. Builds on ADRs 010, 016, 019 and 022.

## Decision

Declarative mode reads the complete desired plugin set from the mounted configuration at startup. Each entry names a
provider ID, exact provider version, enabled state, manifest and code digests, and an explicitly trusted archive with
a digest. The existing acquisition adapters handle npm, GitHub releases and local bundles. The archive digest applies
when fetching a bundle. On restart, verified manifest and code files are sufficient to reuse a stored version offline.

The exclusive store owner reconciles the set in one transaction. It verifies existing files and stages missing or
damaged versions. Before publishing the lockfile, the process registers the proposed enabled set using the normal
loader. Failed acquisition or validation preserves the committed state. If acquisition or staging fails before any
provider is imported, a server with a prior installed set can start with that committed set. An activation failure
stops the process and preserves that set for recovery by reverting the declaration. Starting fallback code after a
failed import could put two versions in one process. The same code and publisher trust rules apply as in managed mode.

A declaration owns desired state completely. Removed IDs leave the store, disabled entries remain installed, and an
explicit version change can select a retained version or fetch another explicitly pinned version. Keep the previous
version for offline rollback when the store's version limit permits. Installed versions
with the same ID and version cannot silently change digest. Successful reconciliation of an unchanged set leaves its
lockfile unchanged and makes no acquisition calls. The existing lockfile format records who owns the store, so a
managed directory cannot silently be taken over in declarative mode, or vice versa.

The operator sees the committed plugin state in the web UI and administrative API. Administrative mutations and
acquisition previews are refused in declarative mode. Applying a new declaration requires a restart.

The manifest ID identifies the provider. Its exact version and both digests identify the implementation. Release
references and search scopes bind to that implementation so a plugin republished under the same ID and version
cannot consume references or reuse shared cached pages from other bytes. Public release GUIDs keep their existing
provider ID and source reference semantics.

## Alternatives

- Repeated managed commands can publish half of the desired set or leave it active after a later failure.
- Resolving versions at startup would make the same declaration produce different results and require network access
  on ordinary restarts.
- Using the provider version alone allows reused version labels to route old opaque references to different code.
