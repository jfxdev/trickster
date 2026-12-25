# Managing plugins

There are two ways to say which plugins run. They exclude each other.

|                      | `manual` (default)                        | `managed`                              |
| -------------------- | ----------------------------------------- | -------------------------------------- |
| Files                | A directory you fill; may be read-only    | The plugin store in the data directory |
| What is allowed      | `plugins.allow` in the configuration file | What has been installed                |
| What is enabled      | `providers.<id>.enabled`                  | The plugin store                       |
| `config`, `priority` | `providers.<id>`                          | `providers.<id>`                       |

Manual mode is described in [External providers](external-providers.md#install-a-plugin). This page is about
managed mode.

> **Status.** The store and its operations exist, but nothing exposes them to an operator yet. That needs
> issues #11 (npm, GitHub and local packages) and #12 (API and command line). Until then use manual mode.

**A plugin runs inside the server process and is not sandboxed.** Installing one is a decision to trust it.
Anyone who can write to the data directory can make the server run code of their choice.

## Turn it on

```yaml
version: 1
data:
  directory: /data # or TRICKSTER_DATA_DIR; absolute
plugins:
  mode: managed # or TRICKSTER_PLUGIN_MODE
  store: # optional, these are the defaults
    maxPlugins: 50 # at most 100
    maxVersionsPerPlugin: 5 # at most 20
    maxTotalBytes: 268435456 # at most 4 GiB
providers:
  example-id: { priority: 0, config: {} } # no `enabled` here
```

The directory must exist, be writable for the server and belong to one server. Use a local file system.
Configuration of a plugin that is not installed is ignored with a warning.

## How changes take effect

Operations change what is **desired**. What is **active** changes only when the server starts. In between, the
status says `restartRequired`.

| Operation       | Effect on the desired state                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `inspect`       | None. Shows manifest and digests of a package                                                                            |
| `install`       | Stores a version after your approval. A new plugin starts out disabled                                                   |
| `enable`        | Checks the desired version, which runs after the next start                                                              |
| `disable`       | It does not run after the next start, and is not even read                                                               |
| `selectVersion` | Checks another installed version and makes it the desired one. Remembers the one before                                  |
| `removeVersion` | Deletes a version that is neither desired, previous nor running. Refused by a process that does not know what is running |
| `remove`        | Deletes a plugin with all its versions                                                                                   |

Versions are immutable: other content under an installed version is refused. Installing the same content
again repairs damaged files.

## Errors

They have the code `PLUGIN_MANAGEMENT_FAILED` and one of these reasons.

| Reason                                                                    | What to do                                                                                                       |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `STORE_BUSY`                                                              | Another change is being made. Try again; after a crash this takes up to 15 seconds                               |
| `LOCK_LOST`                                                               | The process was suspended or very slow. Nothing was changed; try again                                           |
| `STORE_UNAVAILABLE`                                                       | Check that the data directory exists and is writable. Then look at the status: in rare cases the change was made |
| `DISK_FULL`, `QUOTA_EXCEEDED`                                             | Free space, remove versions or raise the limits. Nothing is removed for you                                      |
| `LOCKFILE_INVALID`, `LOCKFILE_UNSUPPORTED`, `LOCKFILE_MISSING`            | See below                                                                                                        |
| `ARTIFACT_INVALID`                                                        | Stored files are missing or were changed. Find out why, then install the version again                           |
| `NOT_APPROVED`, `DIGEST_MISMATCH`, `SOURCE_INVALID`                       | The installation was not confirmed, or not for these files                                                       |
| `MANIFEST_INVALID`, `SDK_INCOMPATIBLE`, `TOO_LARGE`                       | The plugin does not fit this server. Ask its author                                                              |
| `VERSION_CONFLICT`, `VERSION_IN_USE`, `UNKNOWN_PLUGIN`, `UNKNOWN_VERSION` | The request contradicts what is installed                                                                        |

At startup the loader checks enabled plugins again and reports `PLUGINS_INVALID` or `PROVIDERS_INVALID`, as in
[manual mode](external-providers.md#when-startup-fails). No plugin runs then.

## Recover

**After a crash** there is nothing to do. The state is the one before or after the interrupted change, and
leftovers are removed at the next start or change. If the interrupted change was a repair, the version is still
damaged, and a restart does not help: install it again.

**When the server does not start** because of the lockfile or an enabled plugin, stop it and go back to the
state before the last change:

```sh
cd /data
cp plugins.lock.json plugins.lock.json.broken   # keep it, to find out what happened
cp plugins/recovery/plugins.lock.json plugins.lock.json
```

Compare the two files first. The copy holds one step only, and after a repair or an interrupted change it can be
the same as the current state. Then it undoes nothing, and you need a backup.

The copy does not bring back files either. Those of a removed plugin or version are deleted at once. If the copy
mentions them, take them from a backup of `plugins/artifacts`, or install the version again; until then it fails
with `ARTIFACT_INVALID`, and stops startup if it is the desired version of an enabled plugin. After
`LOCKFILE_UNSUPPORTED` go back to the version of Trickster that wrote the file instead. Never delete the
lockfile to get rid of an error: without it the server cannot tell which files it may keep, and refuses to
start.

## Back up

Copy `plugins.lock.json` and `plugins/artifacts` **together, while the server is stopped** or nothing is being
changed. The other directories are not needed. Restore both together as well: files that the lockfile does
not mention are deleted.

The lockfile contains no credentials, and Trickster adds none to the artifacts. But they are other people's
code, and may contain something confidential. Protect a backup as you protect the data directory.

To start over, stop the server and delete `plugins.lock.json` and `plugins`.

## Go back to an older Trickster

Versions without managed mode refuse the settings above and ignore the plugin store. Before you start one,
remove `data`, `plugins.mode` and `plugins.store` from the configuration file, and set up the plugins as in
[manual mode](external-providers.md#install-a-plugin), with their files in the plugin directory. The store can
stay where it is for a later upgrade.
