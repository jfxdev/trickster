# ADR 016: plugin manager and persistent artifact store

Status: accepted (issue #10)

## Context

Plugins can be loaded from a read-only directory that the operator fills by hand (ADR 010). Later issues
add installation from npm and GitHub (#11), an administrative API and CLI (#12), declarative
reconciliation (#13), upgrades and rollback (#14), and backup and migrations (#19). They all need the
same thing underneath: a place that remembers what is installed and wanted, and that survives crashes,
full disks and two processes at once. There is no database.

## Decision

### Desired and active state

- **Desired** state is what the operator wants: installed versions, which one is to run, whether it is
  enabled. It is persistent.
- **Active** state is what a process has loaded. It is known to that process only and never written down,
  because a file could claim something that is no longer true.
- `restartRequired` is the difference between the two. Operations change the desired state and nothing
  else: **no operation loads, unloads or runs code.** A process that runs no plugins, such as a command-line
  tool, does not know the active state and says so (`undefined`).

### Parts

| Part                                                                               | Responsibility                                                             |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [`managed-plugin.ts`](../../apps/server/src/domain/managed-plugin.ts)              | Types, provenance, `PluginManagementError` with a typed `reason`           |
| [`PluginManager`](../../apps/server/src/application/plugins/plugin-manager.ts)     | Operations and their rules. Knows no HTTP, no paths and no artifact source |
| [`PluginStore`](../../apps/server/src/application/plugins/plugin-store.ts)         | Port: read, change atomically, verify                                      |
| [`infrastructure/plugin-store`](../../apps/server/src/infrastructure/plugin-store) | Files, lock and lockfile                                                   |
| [`plugin-composition.ts`](../../apps/server/src/plugin-composition.ts)             | Turns desired state into what the existing loader takes                    |

### Layout

```text
<data directory>/                         /data by default
  plugins.lock.json                       the committed state, mode 0600
  .plugins.lock.json.<number>.tmp         the next one, while it is being written
  plugins/                                directories 0700
    artifacts/<id>/<version>/<number>-<artifact digest>/{manifest.json,plugin.mjs}   files 0400
    staging/<number>/                     one package, while it is being checked
    recovery/plugins.lock.json            the lockfile before the last change
    lock/<number>                         see below
```

`<number>` is that of the change that created the entry (see [Lock](#lock)). ID, version and digest are
validated before they become part of a path, and the lockfile contains no
paths at all. Links below the data directory are refused.

### Lockfile

JSON with `schemaVersion: 1`, validated strictly. Plugins and versions are lists, because an object would
silently drop a duplicate key. Equal states give equal bytes. It records both digests, sizes, the SDK
range, the number of the change, the time of installation and the source. A source is described by names, never by a URL, so a
credential or signed link has no place in it.

Anything unexpected stops the server and every operation, and the file is left as it is:

- `LOCKFILE_INVALID`: damaged, unknown keys, contradictions;
- `LOCKFILE_UNSUPPORTED`: another `schemaVersion`, or another `mode` than `managed`;
- `LOCKFILE_MISSING`: there are artifacts, but no lockfile. An empty state would delete them.

### Transactions

Every change goes through one function:

1. Refuse an unusable lockfile. Take the lock. On first use write an empty lockfile.
2. Remove everything that the lockfile does not refer to and no later change created: leftovers of
   interrupted changes.
3. Compute the new state from the committed one. Rules and quotas are applied here.
4. For a new version: write it to `staging`, `fsync`, **read it back and compare the digests**, rename it to
   its place, `fsync` the directory.
5. Copy the current lockfile to `recovery`. For a repair the copy is the new one instead: the one before
   would lead to the damaged files.
6. Write the new lockfile to a temporary file and `fsync` it. Check the lock, rename in the same synchronous
   step, `fsync` the directory. **This rename is the commit.**
7. Remove what is no longer referred to. Release the lock.

So an artifact is always complete before the lockfile mentions it, and is deleted only after the lockfile
has stopped mentioning it. No separate journal is needed. A failure before the commit leaves the old
state and at most one unused package. An error after the rename is always
`STORE_UNAVAILABLE`, even for a full disk, and means that the outcome is not known; reading the state tells.

A repair is no exception. When a version is installed again and its stored files are damaged, the new ones get
a place of their own, and the commit points the version to them.

### Lock

Node.js has no file locks, and process IDs mean nothing between containers that share a volume. The lock is
a lease:

- The holder creates `lock/<highest number + 1>` exclusively and touches it every 3 seconds. The highest
  number counts, and a number is never reused.
- A holder that has not touched its file for 15 seconds is considered dead, and the next number may be taken.
  After a crash in the middle of a change, changes are refused for up to 15 seconds.
- A holder trusts its own lease for only 10 seconds since the last touch, and checks it right before each
  commit. One that was suspended gets `LOCK_LOST` and commits nothing.

No check can stop a system call that a suspended process has already begun, so the checks are not what the
files depend on. **Every holder works under names that carry its own number, and never deletes anything with
a higher one.** What it does after it has been replaced therefore cannot touch the files of its successors:
its package and temporary files are leftovers that the next change removes.

What remains is the commit itself, because all holders replace the same lockfile. The check and the rename are
one synchronous step, so this takes a process that the system suspends exactly between two system calls, for
more than five seconds, while another one makes a change. That change can then be lost. The process checks
again afterwards and reports `STORE_UNAVAILABLE`, and startup verifies the enabled plugins as always, but
neither brings the lost change back. This gap is accepted; [Alternatives](#alternatives) says what would
close it.

The lock is held for **one change**, not for the life of the server, so that a command-line tool can work
next to a running server. A second process is refused at once (`STORE_BUSY`). Within a process up to
16 changes wait for each other. Reading and starting need no lock. If a change
removes files while the server verifies them, startup reads the state again, up to three times in all.

### Startup

`plugins.mode` is `manual` (the default, unchanged) or `managed`. In managed mode the store decides, and
setting `plugins.allow`, `plugins.directory` or `providers.<id>.enabled` as well is a configuration error.

The enabled plugins become an ordinary `PluginSource` for the loader of ADR 010. There is no second loader:
digests, manifest, SDK range and configuration are checked again by the same code, before anything is
imported, and any failure stops startup.

Disabled plugins are not handed to the loader at all. In manual mode they are still verified; here that
would make it impossible to get rid of a damaged or incompatible plugin by disabling it. As a consequence
the provider registry does not list them; the manager does.

### Limits

One package has the limits of the loader: 128 KiB and 10 MiB. The number of plugins and versions and the
total size are configurable within ceilings. A full store refuses new versions and **never removes an old one
by itself**.

## Contracts for later issues

- **#11, artifact sources** ([ADR 019](019-plugin-artifact-sources.md)). A source adapter turns an operator's selection into `{ files, source }` and calls
  `install`. It hands over **bytes, not a path**, so no caller can make the store read a file of its
  choice. Bounding the download and unpacking is up to the adapter; the manager checks sizes and digests
  again. `source` describes npm, GitHub and local origins already. A new kind of source is a new schema
  version.
- **#12, API and CLI.** Every method of `PluginManager` is one operation, and `reason` maps to a status code.
  `inspect` shows what is about to be trusted, `approval` carries the operator's explicit confirmation and,
  if given, the expected digests. The manager does not know who calls: adapters demand the password.
  `Application.plugins` is absent in manual mode. Only the server knows what it runs. A process that
  does not know (`active` is `undefined`) cannot remove single versions (`VERSION_IN_USE`), because one of them
  may be running and be the only one that is known to work. A command-line tool should therefore ask the
  server while there is one. If it is certain that there is none, it says so with an empty list.
- **#13, declarative mode.** The lockfile's `mode` says who owns the desired state. A declarative store is
  refused by this version, and a reconciler can recognize a managed one instead of overwriting it.
- **#14, lifecycle.** `install` never changes what is desired; `selectVersion` does, in one commit, and
  records `previousVersion`: the running version, compared by content, which is known to work, or else the one
  desired before.
  Both stay in the store until something else is selected. An upgrade or rollback policy, draining and
  recovery from a failed start build on that.
- **#19, backup and migration.** A backup is `plugins.lock.json` and `plugins/artifacts`, taken together
  while nothing changes. `staging`, `recovery` and `lock` are not part of it. A migration starts where
  `parseLockfile` finds another `schemaVersion`.

## Trust

Installing a plugin means giving its code all the rights of the server (ADR 010). Digests show that the files
are the approved ones, not that they are harmless. **Whoever can write to the data directory can run code in
the server**: the checks protect against accidents and against other users, not against a process with the
same user ID, and a plugin is one.

## Alternatives

- **SQLite.** Transactions and locks for free, but a database file cannot be read or compared by people, and
  `node:sqlite` is not stable in every supported Node.js version.
- **A write-ahead journal.** Needed if several files had to change together. Here one rename decides.
- **A lock for the life of the server.** Simpler to reason about, but a tool could then only work while the
  server is stopped, and a crash would delay the next start.
- **A lock with a process ID.** Frees the lock at once after a crash, but every container starts its
  server with the same few IDs.
- **One state file per change.** Every change would create `<number>.json` exclusively, and the highest number
  would count. A writer that comes too late could then only add an older file, which nobody reads, so the gap
  described under [Lock](#lock) would not exist. But there would no longer be one lockfile that people can
  read, compare, back up and restore, and #13 and #19 would have to deal with several. That is too much for a
  gap that needs two processes that change plugins at once and a pause at exactly the wrong moment.
- **A lock that the kernel enforces.** Would close the gap too, but needs a native dependency.
- **Resetting a damaged lockfile from the copy.** Convenient, but would silently undo a change.
- **Removing old versions automatically.** The one that is removed may be the only one that works.
- **Staging that lasts across requests.** Would let an operator approve later what was uploaded before, but
  needs expiry and another quota. An adapter can present the files twice; the digests tie them together.

## Consequences

- The state of a killed process is safe, and tests stop it before every single write. Power failures rely on
  `fsync` as the file system implements it, which tests cannot show.
- The data directory needs a file system with atomic renames and exclusive creation. Network file systems
  are not tested.
- After `remove`, the copy in `recovery` refers to files that are gone. After an interrupted change it can
  equal the current state, so that there is no older one to go back to.
- A plugin that is intact but fails while it is imported stops startup, as in manual mode. Until #14 and #19
  the way out is to restore the previous lockfile by hand ([Managing plugins](../plugin-management.md)).
