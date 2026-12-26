# Managing plugins

| Mode               | Where plugins come from                                | Where you choose what runs                                                   |
| ------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `manual` (default) | Read-only plugin directory                             | `plugins.allow` and `providers.<id>.enabled`                                 |
| `managed`          | Persistent plugin store                                | [Web UI](web-ui.md#plugins) or [administrative API](#the-administrative-api) |
| `declarative`      | Persistent plugin store populated from pinned archives | [`plugins.desired`](#declarative-mode-gitops) in the configuration file      |

Plugin-specific configuration and priority use `providers.<id>` in every mode.
See [External providers](external-providers.md#install-a-plugin) for manual mode.

**A plugin runs inside the server process and is not sandboxed.** Installing one is a decision to trust it.
Anyone who can write to the data directory can make the server run code of their choice.

## Declarative mode (GitOps)

Mount the configuration file read-only and keep the data directory on a persistent local Linux volume. Use a fresh
directory for a new declarative store. An existing lockfile records the mode that owns it. A startup in the other mode
fails with `LOCKFILE_UNSUPPORTED`. To switch modes, back up the old directory and configure a separate directory.

```yaml
version: 1
plugins:
  mode: declarative # or TRICKSTARR_PLUGIN_MODE=declarative
  bundleDirectory: /bundles # only required for local archive paths, mounted read-only
  desired:
    - id: example-id
      version: 1.2.3
      enabled: true
      trusted: true
      manifestSha256: '1111111111111111111111111111111111111111111111111111111111111111'
      artifactSha256: '2222222222222222222222222222222222222222222222222222222222222222'
      archiveDigest: '3333333333333333333333333333333333333333333333333333333333333333'
      source: { type: local, path: example-id-1.2.3.tgz }
providers:
  example-id: { priority: 0, config: {} }
```

Replace the example digests with the SHA-256 of `manifest.json`, `plugin.mjs`, and the bundle. An archive pin also
accepts the `sha256:…` and npm `sha512-…` forms. Use only archives from sources you are authorized to use.
For remote acquisition, set `source` to one explicit [npm or GitHub selection](#where-plugins-come-from). For example,
`{ type: npm, package: '@owner/plugin', version: 1.2.3 }` selects an exact package version, and
`{ type: github, repository: owner/plugin, tag: v1.2.3, asset: plugin.tgz }` selects an exact release asset.
The manifest's provider ID and version must match the declaration. The npm package name and version are independent
of the provider's ID and version. Local paths are relative to `bundleDirectory` and symlinks below it are refused.

- Apply changes by deploying the configuration and restarting one server. An entry with `enabled: false` keeps its
  plugin installed without loading its code. Omit an ID to remove it. Use `desired: []` to remove the entire set.
  Omit `plugins.allow`, the manual plugin directory and all `providers.<id>.enabled` settings.
- To update or roll back, change the pins in the declaration. Trickstarr uses verified files already in the store
  before acquiring any archive. A boot with intact pinned files works offline, even when the original archives are
  unavailable. A damaged stored copy can be repaired from the pinned archive. Each declared plugin retains its
  previous version for offline rollback, unless `maxVersionsPerPlugin` is one. Older versions can be fetched again
  using their original pins.
- A change is published after the complete set passes verification, and the enabled plugins register successfully.
  Failed acquisitions or staging leave the previous lockfile intact. With a prior installed set, the server tries
  to start with that set and reports the failed reconciliation in the Plugins page, administrative API and logs.
  A first declaration that cannot be acquired fails startup.
- A registration or import failure stops startup and preserves the previous lockfile. Redeploy the previous
  declaration and its compatible provider configuration to recover. Keep that configuration and the data volume
  together in your recovery plan.
- Lists and details in the Plugins page remain available. Administrative changes and previews return
  `409 PLUGINS_DECLARATIVE`. Updating a registry tag or archive alone cannot update a running plugin.

The version and both file digests identify the implementation used for search scopes and release references. Public
release GUIDs remain stable. Existing references issued by versions of Trickstarr that omitted plugin digests must be
refreshed with a new search after upgrade.

## Turn on managed mode

```yaml
version: 1
data:
  directory: /data # or TRICKSTARR_DATA_DIR; absolute
plugins:
  mode: managed # or TRICKSTARR_PLUGIN_MODE
  store: # optional, these are the defaults
    maxPlugins: 50 # at most 100
    maxVersionsPerPlugin: 5 # at most 20
    maxTotalBytes: 268435456 # at most 4 GiB
providers:
  example-id: { priority: 0, config: {} } # no `enabled` here
```

The directory must exist and be writable for the server.

**One server for each data directory.** It locks the directory while it runs, and a second one with the same directory
does not start (`STORE_BUSY`). Do not change files in it while the server runs. A tool that manages plugins has to
use the [administrative API](#the-administrative-api), and cannot open the store itself.

**The directory must be on a local file system of a Linux machine,** because elsewhere nobody can be sure of the lock.
Otherwise the server does not start (`STORE_UNSUPPORTED`).

| Data directory                                                                 | Works                             |
| ------------------------------------------------------------------------------ | --------------------------------- |
| ext4, XFS, Btrfs, ZFS, F2FS, bcachefs; a Docker volume or bind mount on them   | Yes. Tested on ext4               |
| tmpfs, or the file system of the container itself                              | Yes, but everything is lost later |
| NFS, SMB/CIFS, also through a volume driver                                    | No                                |
| FUSE: mergerfs, sshfs, the user shares of Unraid (use a disk or pool directly) | No                                |
| Docker Desktop, bind mount of a directory of macOS or Windows                  | No. Use a named volume            |
| Two machines at once, in whatever way                                          | No                                |

Configuration of a plugin that is not installed is ignored with a warning.

## How changes take effect

Commands change what is **desired**. New or other code becomes **active** only when the server starts: until then the
answers say `restartRequired`. **Nobody restarts the server for you.** Only leaving service does not wait for that.

| Command          | Effect                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| Preview          | None. Shows manifest and digests of a package                                                     |
| Install          | Stores a version after your approval. A new plugin starts out disabled                            |
| Enable           | Checks the desired version, which runs after the next start                                       |
| Disable          | **At once:** no new calls. Running ones may finish for five seconds. Not read at the next start   |
| Update           | Checks another installed version, which runs after the next start. Remembers the one before       |
| Roll back        | Checks the remembered version, which runs after the next start. Needs its number                  |
| Remove a version | Deletes a version that is neither desired, previous nor running                                   |
| Remove           | **At once:** like disabling. Deletes all versions; the files of the running one at the next start |

Versions are immutable: other content under an installed version is refused. Installing the same content
again repairs damaged files. If a command fails, the state is the one before it; `STORE_UNAVAILABLE` is the exception
[below](#errors).

The status names a `state` for each plugin:

| State                | Meaning                                                                  | After a restart                               |
| -------------------- | ------------------------------------------------------------------------ | --------------------------------------------- |
| `disabled`           | Installed, off                                                           | The same                                      |
| `activation-pending` | On, but not serving                                                      | `active`                                      |
| `active`             | On, serving with the desired version                                     | The same                                      |
| `version-pending`    | Serving with the version from before, while another one is desired       | `active`                                      |
| `draining`           | Takes no new calls and finishes `activeCalls`                            | `disabled` or gone; `active` if enabled again |
| `stopped`            | Takes no calls. **Its code is still in memory, and may go on by itself** | `disabled` or gone                            |

- **Disabling cannot be taken back without a restart.** If you enable the plugin again, `enabled` is `true`, but
  the state stays `draining` until its last call has ended, and is `activation-pending` from then on.
- **Searches are `partial` until the restart** if a plugin was disabled or removed. They report `PROVIDER_STOPPED` for it.
- If you distrust a plugin, disabling it is not enough. Restart the server as well, and see what the plugin had access to.

### Update

1. Install the new version. Nothing else changes, and the old one goes on.
2. Read the changes of its author, and adjust `providers.<id>.config` if necessary.
3. Select the version with `update`, and restart when it suits you. Until then you can select the old one again.
4. Look at the status. The new version should be `active`, and the old one is remembered.

IDs of releases and cursors that clients got before are refused afterwards, and they have to search again.

### Roll back

1. Take back what you changed in the configuration for the new version.
2. Roll back to the version that the status shows as `previousVersion`, and restart.
3. Remove the version that did not work, if you like.

Only one step is remembered, and a rollback uses it up. You can select any other installed version instead. Nothing is
rolled back by itself. If the server does not start with the new version, see
[Safe mode](#safe-mode).

## The administrative API

`/docs` describes every request and answer under _Administration_, and _Try it out_ works there. Two rules apply to all:

- **Only the password** lets you in, as HTTP Basic with the name `admin`. The API key never does.
- **Every change needs the header `X-Trickstarr-CSRF: 1`.** It keeps other sites from using a password that your browser
  remembers.

Without TLS the answer is `TLS_REQUIRED`: see [Behind a reverse proxy](reverse-proxy.md#operators-need-tls).

```sh
api=https://trickstarr.example.org/admin/v1
# Asks for the password. In a script, use a file that only you can read: --netrc-file
admin() { curl -sS --fail-with-body -u admin -H 'X-Trickstarr-CSRF: 1' "$@"; }

# 1. Look at it. Nothing is kept or run.
source='{"type": "npm", "package": "@example/trickstarr-plugin", "version": "1.2.0"}'
admin "$api/plugin-previews" --json "{\"source\": $source}"

# 2. Compare the digest with the author's. 3. Approve exactly this archive.
admin "$api/plugin-installations" \
  --json "{\"source\": $source, \"approval\": {\"trusted\": true, \"archiveDigest\": \"$digest\"}}"

# 4. Enable it, and restart the server.
admin -X POST "$api/plugins/example-id/enable"
```

A file on GitHub is `{"type": "github", "repository": "owner/name", "tag": "v1.2.0", "asset": "plugin.tgz"}`. An
archive of your own is the body itself:

```sh
admin "$api/plugin-previews/upload" -H 'Content-Type: application/gzip' --data-binary @plugin.tgz
admin "$api/plugin-installations/upload?trusted=true" --url-query "archiveDigest=$digest" \
  -H 'Content-Type: application/gzip' --data-binary @plugin.tgz
```

The rest, with `example-id` as the plugin:

| Request                                     | Body                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /plugins`, `GET /plugins/example-id`   |                                                                                                 |
| `POST /plugins/example-id/disable`          |                                                                                                 |
| `POST /plugins/example-id/update`           | `{"version": "…", "approval": {"trusted": true, "manifestSha256": "…", "artifactSha256": "…"}}` |
| `POST /plugins/example-id/rollback`         | `{"version": "…"}`, which has to be `previousVersion`                                           |
| `DELETE /plugins/example-id/versions/1.2.0` |                                                                                                 |
| `DELETE /plugins/example-id`                |                                                                                                 |

`--url-query` needs curl 7.87. It encodes the `+` that a `sha512-…` digest may contain, and that would become a space otherwise.

[An update](#update) takes the two digests of the installed version from `GET /plugins/example-id`. Every change answers with the new state of all plugins. Repeating one is safe.

### Three questions, three answers

| Question                          | In the answer | What it means                                                             |
| --------------------------------- | ------------- | ------------------------------------------------------------------------- |
| Is it the file that I mean?       | `integrity`   | Its digests, and whether they equal the source's or the one you sent      |
| Who has made it?                  | `publisher`   | **Always `unverified`.** Trickstarr checks no signatures and attestations |
| Do I want it to run in my server? | `approval`    | Only you can say so                                                       |

**A matching digest does not say who has made a plugin or what it does.** `limitations` name what was not checked:

| Code                                                      | Meaning                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `NO_PUBLISHED_DIGEST`                                     | GitHub shows no digest for this file, as for older ones. Compare it with the author's |
| `PUBLISHED_DIGEST_NOT_RECORDED`                           | Installed from GitHub. Whether there was a digest then is not known any more          |
| `UPLOADED`                                                | You sent the file, so no source vouches for it                                        |
| `NPM_SIGNATURE_NOT_CHECKED`, `NPM_PROVENANCE_NOT_CHECKED` | npm may have a signature or an attestation. `npm audit signatures` can check them     |
| `GITHUB_ATTESTATION_NOT_CHECKED`                          | GitHub may have an attestation. `gh attestation verify` can check it                  |

## Where plugins come from

You choose one exact package. There is no catalog, no search and no automatic update.

| Source   | You name                                     | Vouched for by                                        |
| -------- | -------------------------------------------- | ----------------------------------------------------- |
| npm      | Package and exact version                    | The SHA-512 digest in the public registry             |
| GitHub   | Repository, tag and file of a public release | The SHA-256 digest that GitHub shows, if there is one |
| Uploaded | A `.tgz` file that you send                  | Nobody but you                                        |

1. **Preview.** Trickstarr downloads the archive, checks its digest, and shows the manifest, the hosts the plugin
   wants to reach, all digests, and whether it is installed already. It keeps nothing and runs nothing.
2. **Compare the digest** with the one its author published, somewhere other than the source itself if possible.
   If `published` and `expected` are both `absent`, only this comparison protects you.
3. **Approve** the archive by its digest. It is fetched and checked again, and only installed if it is the same.
4. Enable the plugin, or select the version if it is an [update](#update), and restart.

You can skip the preview if you have the digest from the author: hexadecimal SHA-256, or `sha512-…` as npm shows it.
[External providers](external-providers.md#build) describes what the archive has to contain.

The server needs HTTPS access to `registry.npmjs.org`, or to `api.github.com`,
`release-assets.githubusercontent.com` and `objects.githubusercontent.com`. It connects directly, not through a proxy,
and without credentials, so private packages and repositories have to be uploaded. Installed plugins need none of this.

### When a plugin cannot be fetched

The API answers with these codes, and the log with `PLUGIN_ACQUISITION_FAILED` and the reason. The store has not been
changed.

| Reason                                              | What to do                                                                                                                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SELECTION_INVALID`                                 | Name one exact version, tag or file, and no URL                                                                                                                                                                     |
| `NOT_APPROVED`                                      | Confirm the installation with the digest of the archive                                                                                                                                                             |
| `DIGEST_MISMATCH`                                   | **Do not install it.** The archive is not the published or approved one. Ask the author                                                                                                                             |
| `INTEGRITY_MISSING`                                 | npm has no SHA-512 digest of this version, which is probably very old. Ask for a new release                                                                                                                        |
| `PACKAGE_NOT_FOUND`                                 | Check the names. The source may be private, or have been renamed                                                                                                                                                    |
| `ARCHIVE_INVALID`, `ARCHIVE_UNSAFE`                 | The archive is damaged, or contains links or unsafe names. Ask the author                                                                                                                                           |
| `LAYOUT_INVALID`                                    | It is not a Trickstarr plugin, or was not packed as described                                                                                                                                                       |
| `TOO_LARGE`                                         | The archive exceeds 16 MiB, 64 MiB unpacked or 1000 entries, or the plugin [its own limits](external-providers.md#install-a-plugin). If npm or GitHub describes it with more than 2 MiB, upload the archive instead |
| `RATE_LIMITED`                                      | Wait. GitHub allows 60 requests per hour and address                                                                                                                                                                |
| `SOURCE_REFUSED`                                    | The source denied access or asked for a challenge. GitHub also does this at its rate limit, so waiting may help. Otherwise get the archive in a way you are authorized to, and upload it                            |
| `SOURCE_UNAVAILABLE`, `TIMEOUT`, `ACQUISITION_BUSY` | Try again. Downloads take at most two minutes, two at a time                                                                                                                                                        |
| `SOURCE_INVALID`                                    | The source answered unexpectedly. Try again later, or upload the archive                                                                                                                                            |
| `DESTINATION_REFUSED`                               | The source led to a host other than those above, or a name to an address that is not public. Check the DNS server; if the file is kept elsewhere, upload it                                                         |
| `CANCELLED`                                         | The request was ended, or the server is stopping                                                                                                                                                                    |

## Errors

The API answers with these codes. At startup and in the log they are the reason of `PLUGIN_MANAGEMENT_FAILED`.

| Reason                                                                    | What to do                                                                                                                        |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `STORE_BUSY`                                                              | At startup: another server uses the data directory. Stop it first. Later: too many changes are waiting, or the server is stopping |
| `STORE_UNSUPPORTED`                                                       | The data directory is on a file system that cannot be locked reliably, or `flock` of util-linux is missing. See above             |
| `LOCK_LOST`                                                               | The data directory was replaced while the server was running. Nothing was changed. Restart the server                             |
| `STORE_UNAVAILABLE`                                                       | Check that the data directory exists and is writable. Then look at the status: in rare cases the change was made                  |
| `DISK_FULL`, `QUOTA_EXCEEDED`                                             | Free space, remove versions or raise the limits. Nothing is removed for you                                                       |
| `LOCKFILE_INVALID`, `LOCKFILE_UNSUPPORTED`, `LOCKFILE_MISSING`            | See below                                                                                                                         |
| `ARTIFACT_INVALID`                                                        | Stored files are missing or were changed. Find out why, then install the version again                                            |
| `NOT_APPROVED`, `DIGEST_MISMATCH`, `SOURCE_INVALID`                       | The installation was not confirmed, or not for these files                                                                        |
| `MANIFEST_INVALID`, `SDK_INCOMPATIBLE`, `TOO_LARGE`                       | The plugin does not fit this server. Ask its author                                                                               |
| `ROLLBACK_UNAVAILABLE`                                                    | No earlier version is remembered, or not the one you named. Look at the status, or select a version                               |
| `VERSION_CONFLICT`, `VERSION_IN_USE`, `UNKNOWN_PLUGIN`, `UNKNOWN_VERSION` | The request contradicts what is installed. Look at the state again                                                                |

`PLUGINS_NOT_MANAGED` means manual mode, `TLS_REQUIRED` a connection without TLS, and `FORBIDDEN` a change without the
header `X-Trickstarr-CSRF: 1`. `requestId` finds the request in the log, where every change leaves the line
`administrative operation`.

At startup the loader checks enabled plugins again and reports `PLUGINS_INVALID` or `PROVIDERS_INVALID`, as in
[manual mode](external-providers.md#when-startup-fails). No plugin runs then.

## Recover

**After a crash** there is nothing to do. The state is the one before or after the interrupted change, and
leftovers are removed at the next start or change. The lock of a process that was killed is free at once. If the interrupted change was a repair, the version is still
damaged, and a restart does not help: install it again.

### Safe mode

Stop the normal server, set `TRICKSTARR_SAFE_MODE=true`, then start the same version with the same
data directory and configuration. Sign in and open **Plugins → Plugin recovery**. Liveness and
readiness still answer. Search reports that external providers are unavailable. No external
provider discovery, acquisition, reconciliation or import occurs during startup. Safe mode holds
the same exclusive store lock as a normal server. With the example Compose deployment, set the flag in
`docker/.env` and recreate the stopped service with `docker compose up -d`.

If a managed plugin stops startup, disable it or roll back from the Plugins page. For declarative
plugins, revert the mounted declaration before restarting.
Use **Check next startup** to verify pinned files, manifests, SDK compatibility and provider
configuration before restarting. In declarative mode preflight needs committed artifacts matching
the mounted declaration. It does not fetch new bundles. The check runs without importing plugin code, so a bundle that
throws during import can still fail at the next normal start. When ready, stop the server, remove
`TRICKSTARR_SAFE_MODE` and start again. Manual mode still uses the mounted configuration and plugin
directory. Change those files outside Trickstarr if a manual plugin prevents normal startup.

### Back up and restore

In managed or declarative safe mode, **Download backup** makes one versioned snapshot of the committed
lockfile and all referenced artifacts, including disabled and previous versions. Keep a backup
before upgrading or replacing plugin state. It excludes the YAML file, provider settings,
password, API key, other environment variables, secret files, sessions and cache. Back up the
deployment configuration and secrets separately through your normal secure backup system.
Plugins are trusted code and may include data of their own. Protect the backup as you protect the
plugin store.

To restore, stop the normal server and enter safe mode in the store’s ownership mode. Choose a backup under **Plugin
recovery**, confirm that you trust its source and select **Restore backup**. Restore replaces the
committed plugin state. A declarative backup must match the mounted declaration by plugin ID,
desired version, enabled state, and manifest and artifact digests. For an older declaration,
mount that revision of the configuration before restoring its backup. Restore verifies the file,
lockfile schema, quotas, manifests, artifact digests,
and compatibility of enabled versions with the current SDK and configured provider settings.
Disabled versions remain installed and can still require an SDK change before being enabled.
Activation occurs at the next normal start.

In managed mode, restore refuses a backup with other content for an installed version
(`VERSION_CONFLICT`), as an installation does. To take the content of the backup, remove that plugin
first. Download a backup of the current state before you do.

A rejected restore leaves the prior committed state in place. An interrupted one leaves either the
prior or the fully restored state, never a mixture: the process may have ended after the commit, while
it was cleaning up. **After any interruption or filesystem error, refresh the Plugins page to see which
state is committed** before you retry or leave safe mode.

A backup can be much larger than a plugin. If a reverse proxy limits request bodies, allow it
[for the restore](reverse-proxy.md#examples).

The password-protected API also offers `GET /admin/v1/plugins/maintenance/preflight`,
`GET /admin/v1/plugins/maintenance/backup`,
`POST /admin/v1/plugins/maintenance/restore?trusted=true` and
`POST /admin/v1/plugins/maintenance/migrate`. Send the restore file as `application/octet-stream`.
Both POST requests require `X-Trickstarr-CSRF: 1`. The browser uses its same-origin session and
CSRF token.

### Migrate a lockfile

Download a backup before upgrading the schema. In safe mode run **Check next startup**. A
successfully checked schema v1 lockfile offers **Migrate lockfile to v2**. The server verifies
every referenced file, keeps the prior lockfile under `plugins/recovery/plugins.lock.json` and
atomically publishes v2. Version 2 records the artifact layout. The paths, digests and ownership
mode stay the same. Normal startups and edits keep the current schema, and mounted YAML remains
at schema v1.

To return to a server that only understands v1, restore the pre-migration backup in safe mode
before starting that server. A backup keeps its original lockfile schema.

### When the lockfile cannot be used

Safe mode can start with an unreadable, damaged or missing lockfile. What to do depends on the file:

- **Damaged or missing:** open **Plugin recovery** and restore a verified backup.
- **Unreadable,** because of its permissions, or because it is a link, not a regular file or larger than
  4 MiB: restore refuses to replace it. Stop the server and make `plugins.lock.json` a regular file that
  the server's user can read. Or restore a compatible backup into a fresh data directory.

A readable prior lockfile is preserved under
`plugins/recovery/plugins.lock.json`. This is a single metadata copy. To recover previously
removed artifact files or undo a completed restore, use a complete backup. Unreferenced artifact files can be collected after a successful restore.

After `LOCKFILE_UNSUPPORTED`, start the version of Trickstarr that wrote the store, or restore a
compatible backup into a fresh data directory. Trickstarr refuses to overwrite the state of
an unsupported schema, artifact layout or ownership mode.

## Go back to an older Trickstarr

Versions without managed mode refuse the settings above and ignore the plugin store. Before you start one,
remove `data`, `plugins.mode` and `plugins.store` from the configuration file, and set up the plugins as in
[manual mode](external-providers.md#install-a-plugin), with their files in the plugin directory. The store can
stay where it is for a later upgrade.
