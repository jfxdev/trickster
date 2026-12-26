# Runbook

What to do when something happens. The commands stand for the ones you start Trickstarr with; with more Compose
files or another project name, use those.

```sh
alias dc='docker compose -f docker/compose.yaml'
```

Look first: `dc ps`, `dc logs --since 10m trickstarr`, and the page _Diagnostics_. [What to look at](observability.md#what-to-look-at)
translates metrics into causes. Every JSON error has a `requestId`, which is in the log lines that belong to it.

## It does not start

The last line of the log has the reason in `code` and `issues`.

| Code or sign                         | What to do                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| `CONFIG_INVALID`                     | `issues` names each setting. Nothing is ignored, so correct the file or variable |
| `PLUGINS_INVALID`, or a crash in one | [Start in safe mode](#a-plugin-keeps-it-from-starting)                           |
| `STORE_BUSY`                         | Another container uses the volume. Stop that one                                 |
| `STORE_UNSUPPORTED`                  | `/data` must be on a local Linux file system                                     |
| `the browser could not be started`   | It runs, but without Chromium: [Sandbox](container.md#sandbox)                   |

## A plugin keeps it from starting

1. Set `TRICKSTARR_SAFE_MODE=true` and run `dc up -d --wait`. No plugin is loaded.
2. In the web UI under _Plugins_, disable the plugin or go back to its former version. In declarative mode, correct the declaration
   instead.
3. _Check next startup_ must say that it passed. It checks files and manifests, but does not run plugins.
4. Remove the variable, and run `dc up -d --wait` again.

[Safe mode](plugin-management.md#safe-mode) has the details.

## A source has changed

Sign: `PARSE_FAILED` or `INVALID_OUTPUT` for one provider, while others work. The cache may answer for a while.

1. Under _Diagnostics_, probe the health and run a test search. `TIMEOUT` or `UNAVAILABLE` mean that the source is not reachable. That is
   something else, and mostly passes.
2. Look for a new version of the plugin, and [update](plugin-management.md). Otherwise disable it and tell its maintainer. Do not
   attach pages of the source that contain anything private.

## A source refuses

Sign: health `rate-limited` or `blocked`. **Do not restart:** the cooldown would be forgotten, and the source asked again too early.

- `rate-limited`: wait. If it returns, lower `scraper.requestsPerSecond`, or search less.
- `blocked`: the source asks for a challenge or denies access. Open it yourself, and find out whether you may still use it this
  way. Trickstarr does not get around it. _Reset circuit_ does not either.

## Too much load, memory or time

- `503 OVERLOADED` and growing `trickstarr_queue_refused_total`: too many searches at once. Clients should come back
  after `Retry-After`.
- The container is at its memory limit: usually a page in Chromium. It is ended, and the next search starts a new browser. If it
  happens often, set `scraper.browserContexts: 1`, or disable the provider.
- Always slow: compare with the [benchmarks](benchmarks.md). A slow source or its rate limit is more likely than the CPU.

## Redis has failed

Nothing to do for searches. `trickstarr_shared_cache_unavailable_total` grows, and it connects again by itself. If Redis hangs, searches
take half a second longer: restart it, or take it out as [described](container.md#redis).

## A secret has leaked

1. If a plugin may be the cause, take it out **before** you write new secrets: it would read those as well. Plugins run in the same process,
   so assume that it knew both. In managed mode, start in safe mode and disable or remove it. Otherwise take it out of the declaration
   or the allowlist.
2. Write new secrets, both if you are not sure which. With `docker/.env`, run `dc up -d --wait`: **`restart` alone keeps the old
   ones.** With [files](container.md#secrets-in-files), run `dc restart trickstarr`: there it is `up` that changes nothing.
3. Sign in with the new password. Sessions have ended, and links and release IDs are invalid.
4. Give the new API key to every application. Because GUIDs depend on it, they see all releases as new.

## Upgrade

1. Read the notes of the release and the [compatibility matrix](adr/008-compatibility.md#compatibility-matrix).
2. Keep the image that is running, under a name of its own:

   ```sh
   docker tag "$(docker inspect --format '{{.Image}}' "$(dc ps -q trickstarr)")" trickstarr:before-upgrade
   ```

3. Start the present version in safe mode, [download a backup](plugin-management.md#back-up-and-restore) and note the versions of your plugins. Keep a
   copy of `docker/.env` and the configuration as well: the backup has neither.
4. Start the new version in safe mode. _Check next startup_ says whether your plugins fit. If it asks for a migration of the
   lockfile, do it there. The old one is kept.
5. Leave safe mode, and run a test search.

**The configuration** has `version: 1`. If a later server wants another one, it refuses to start and says so, before it has changed
anything.

## Go back to the former version

1. Put back the configuration and `docker/.env` from before the upgrade. In declarative mode this has to come first, because a backup is only
   accepted if it fits the declaration.
2. If you migrated the lockfile since, the former version may refuse it. So restore the backup from before the upgrade, with
   the newer version in safe mode.
3. Start the former image, `TRICKSTARR_IMAGE=trickstarr:before-upgrade`, in safe mode. _Check next startup_ must pass.
4. Leave safe mode, and run a test search. IDs, links and cursors of the newer version may be answered with an error. Search again.

**A plugin alone:** in managed mode, _Roll back_ and restart. In declarative mode, put its former version back into the declaration, and in
manual mode its former files and allowlist entry. Then restart.

## Restore on a new machine

You need two things, because **the backup from the web UI contains only plugins:** that file, and your own copy of the configuration,
`docker/.env` or the files with the secrets, and in declarative or manual mode the bundles or plugin files.

1. Put the configuration and the secrets in place, with the same mode for plugins.
2. In manual mode, put the plugin files in place and start. The rest is for the other two modes.
3. Start the same version with an empty volume and `TRICKSTARR_SAFE_MODE=true`.
4. Restore the backup under _Plugins_, check the next startup, and leave safe mode.

With the same API key, applications recognize their releases. Cache and sessions are not kept.
