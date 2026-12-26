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

1. Write new ones, both if you are not sure which, and restart. Sessions end, and links and release IDs become invalid.
2. Give the new API key to every application. Because GUIDs depend on it, they see all releases as new.
3. Plugins run in the same process. If one is the cause, assume that it knew both secrets.

## Upgrade

1. Read the notes of the release and the [compatibility matrix](adr/008-compatibility.md#compatibility-matrix).
2. Note the digest of the running image: `dc images --no-trunc trickstarr`.
3. Start the present version in safe mode, [download a backup](plugin-management.md#back-up-and-restore) and note the versions of your plugins. Keep a
   copy of `docker/.env` and the configuration as well: the backup has neither.
4. Start the new version in safe mode. _Check next startup_ says whether your plugins fit. If it asks for a migration of the
   lockfile, do it there. The old one is kept.
5. Leave safe mode, and run a test search.

**The configuration** has `version: 1`. If a later server wants another one, it refuses to start and says so, before it has changed
anything.

## Go back to the former version

1. If you migrated the lockfile since, the former version may refuse it. So first restore the backup from before the upgrade, with
   the newer version in safe mode.
2. Start the former image by its digest in safe mode. _Check next startup_ must pass.
3. Leave safe mode, and run a test search. IDs, links and cursors of the newer version may be answered with an error. Search again.

A plugin alone goes back with _Roll back_ and a restart.

## Restore on a new machine

Start the same version with an empty volume and `TRICKSTARR_SAFE_MODE=true`, restore the backup under _Plugins_, check the next startup, and
leave safe mode. With the same API key, applications recognize their releases. Cache and sessions are not part of a
backup, and nothing else has to be saved.
