# ADR 016: plugin manager and persistent artifact store

Status: accepted (issue #10). The [lock](#ownership) was replaced in the follow-up to #10: a lease with a gap became a
lock of the kernel, held for the life of the server.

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
- `restartRequired` is the difference between the two. Operations change the desired state, and
  **no operation loads, unloads or runs code.** One that takes a running plugin out of the desired state also ends its
  service at once ([ADR 022](022-plugin-lifecycle.md)). Only the server has the store open, so whoever
  can change the desired state always knows the active one, too.

### Parts

| Part                                                                               | Responsibility                                                             |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [`managed-plugin.ts`](../../apps/server/src/domain/managed-plugin.ts)              | Types, provenance, `PluginManagementError` with a typed `reason`           |
| [`PluginManager`](../../apps/server/src/application/plugins/plugin-manager.ts)     | Operations and their rules. Knows no HTTP, no paths and no artifact source |
| [`PluginStore`](../../apps/server/src/application/plugins/plugin-store.ts)         | Port: read, change atomically, verify                                      |
| [`infrastructure/plugin-store`](../../apps/server/src/infrastructure/plugin-store) | Files, ownership and lockfile                                              |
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
```

`<number>` is that of the change that created the entry. It is one more than every number in use, so no two changes
ever write to the same path. `plugins/lock`, from the first version of the store, is removed. ID, version and digest are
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

1. Check that the data directory is still the one that is [owned](#ownership). Refuse an unusable lockfile. On first
   use write an empty one.
2. Remove everything that is neither installed nor running: leftovers of interrupted changes, and what the last
   server ran.
3. Compute the new state from the committed one. Rules and quotas are applied here.
4. For a new version: write it to `staging`, `fsync`, **read it back and compare the digests**, rename it to
   its place, `fsync` the directory.
5. Copy the current lockfile to `recovery`. For a repair the copy is the new one instead: the one before
   would lead to the damaged files.
6. Write the new lockfile to a temporary file and `fsync` it. Check the ownership again, rename in the same
   synchronous step, `fsync` the directory. **This rename is the commit.**
7. Remove what is neither installed nor running any more.

So an artifact is always complete before the lockfile mentions it, and is deleted only after the lockfile
has stopped mentioning it. No separate journal is needed. A failure before the commit leaves the old
state and at most one unused package. An error after the rename is always
`STORE_UNAVAILABLE`, even for a full disk, and means that the outcome is not known; reading the state tells.

A repair is no exception. When a version is installed again and its stored files are damaged, the new ones get
a place of their own, and the commit points the version to them.

### Ownership

**One server owns the store from its start to its end, and is the only one that writes.** Everybody else, such as a
command-line tool, asks that server through its API.

- The server opens the data directory and takes an exclusive `flock(2)` on it. Node.js has no function for that, so
  the program `flock` of util-linux does it for the open directory that it inherits. The lock belongs to the open
  file, so it stays with the server when the program has ended.
- **The kernel keeps it for as long as the server lives.** Nobody can take over from a process that is suspended,
  however long, so there is no writer that comes too late. No clock is involved.
- **The kernel frees it when the process ends,** also after `SIGKILL`. The next start need not wait. Programs that the
  server starts do not inherit the open directory, so a browser that outlives it does not keep the lock.
- A second server ends at startup with `STORE_BUSY`, before it has read or changed anything.
- The lock is on the directory itself. There is no lock file that somebody could delete or replace. If the whole
  directory is replaced while the server runs, changes are refused with `LOCK_LOST`.

**It fails closed.** `STORE_UNSUPPORTED` stops the start if nobody could rely on the lock:

- on a file system that is not on the list: ext2, ext3, ext4, XFS, Btrfs, ZFS, F2FS, bcachefs, tmpfs, overlayfs. NFS
  and SMB are missing because there it depends on the server and on mount options whether others notice a lock.
  FUSE, 9p and virtiofs are missing because one type stands for programs that do and programs that do not. That
  includes directories of the host in Docker Desktop, and the user shares of Unraid and mergerfs;
- if a second attempt by the same process gets the lock, too, in spite of the list;
- without the program `flock`, or on another system than Linux.

Within the server, changes wait for each other, up to 16. Reading needs no turn.

### Files of running plugins

The loader gets its files from `activate`, and from then on **no change removes them until the next start**, not even
`remove` or a repair, which stores the new files next to the old ones. `removeVersion` refuses a version that runs
(`VERSION_IN_USE`). So a server that has a plugin loaded can still read what it runs, and a removal can be undone from
the disk. These files do not count towards `maxTotalBytes`: together the store can need the limit twice until the next
start. This protects from the store itself, not from someone who deletes files by hand.

The server gives up the store last when it stops, after requests and providers have ended, because the next owner
removes what is no longer installed.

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
  `Application.plugins` is absent in manual mode. **A command-line tool or another client must use the API.** It
  cannot open the store next to a running server: that ends with `STORE_BUSY`.
- **#13, declarative mode.** The lockfile's `mode` says who owns the desired state. A declarative store is
  refused by this version, and a reconciler can recognize a managed one instead of overwriting it.
- **#14, lifecycle.** `install` never changes what is desired; `selectVersion` does, in one commit, and
  records `previousVersion`: the running version, compared by content, which is known to work, or else the one
  desired before.
  Both stay in the store until something else is selected. Rollback, draining and the states of a plugin are in
  [ADR 022](022-plugin-lifecycle.md).
- **#19, backup and migration.** A backup is `plugins.lock.json` and `plugins/artifacts`, taken together
  while nothing changes. `staging` and `recovery` are not part of it. A restore needs a stopped server, which
  opening the store proves. A migration starts where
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
- **A lease,** as in the first version: a file that its holder touches every few seconds, and that counts as abandoned
  after 15. A holder that the system suspended between its last check and the rename could then replace the state of
  its successor. No check closes that gap, because time passes between any check and what follows it. It also kept
  changes waiting after a crash, and depended on clocks.
- **A lock for each change** would let a tool work next to the server. But then somebody could remove what the server
  runs, and a tool cannot know what that is.
- **A lock with a process ID.** Means nothing between containers, which all start their server with the same few IDs.
- **One state file per change,** created exclusively, would make late writers harmless without a lock, but there
  would no longer be one lockfile that people can read, compare, back up and restore.
- **A native module for `flock` or `fcntl`.** Has to be built for every platform and version of Node.js, and runs in the
  process. The program is part of every common Linux distribution. `fcntl` locks also end as soon as the process closes
  any descriptor of the file.
- **An exclusive lock through SQLite.** Would work, but the module is not stable in every supported version of Node.js,
  and its file would exist for nothing else.
- **Trusting every file system** and only documenting which ones work. The failure would be silent, and rare enough that
  nobody would connect it with its cause.
- **Resetting a damaged lockfile from the copy.** Convenient, but would silently undo a change.
- **Removing old versions automatically.** The one that is removed may be the only one that works.
- **Staging that lasts across requests.** Would let an operator approve later what was uploaded before, but
  needs expiry and another quota. An adapter can present the files twice; the digests tie them together.

## Consequences

- The state of a killed process is safe, and tests stop it before every single write. Power failures rely on
  `fsync` as the file system implements it, which tests cannot show.
- The managed mode needs Linux, util-linux and a local file system. Tests run on ext4 and, in a container, on a Docker
  volume. The other file systems on the list are there because of their documentation, not because of a test.
- Two machines that mount the same block device are not noticed, and destroy an ordinary file system anyway.
- A container that is replaced must have ended before its successor starts, or the successor ends with `STORE_BUSY`
  and has to be started again. Rolling updates with two replicas are not possible.
- The server starts a program at startup, twice, which takes a few milliseconds. It gets no environment variables of
  the server.
- A server of the first version does not know this lock. Stop it before the new one starts.
- After `remove`, the copy in `recovery` refers to files that are gone. After an interrupted change it can
  equal the current state, so that there is no older one to go back to.
- A plugin that is intact but fails while it is imported stops startup, as in manual mode. Until #19
  the way out is to edit the lockfile by hand
  ([Managing plugins](../plugin-management.md#when-a-plugin-stops-the-start)).
