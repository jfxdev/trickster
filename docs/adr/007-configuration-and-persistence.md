# ADR 007: configuration and persistence

Status: accepted (issue #8)

## Context

One operator runs one container and configures it once. A mistake must show at startup and not during a search, the two
credentials must not end up where others can read them, and nobody wants to run a database for a personal service. This
ADR records rules that grew with the server, and adds secrets in files.

## Decision

### Where a setting comes from

Later sources win:

1. **Defaults of the application.**
2. **Defaults of a provider's manifest.** They fill in what the operator leaves out of `providers.<id>.config`.
3. **The mounted YAML file** that `TRICKSTARR_CONFIG_FILE` names. It has a `version`, and unknown keys are refused.
4. **Environment variables.** They exist for what depends on the deployment, such as addresses, directories, the log
   level and the plugin mode. Limits, ranking and providers are only in the file. An empty variable counts as not set,
   because Compose passes on empty ones.

**Limits work differently.** Rates, concurrency and cache lifetimes in a manifest state what a source tolerates. Between
them and the settings of the operator the stricter value applies, whichever source it comes from.

**Ceilings are part of the code.** A value beyond one is refused and not reduced, so nobody believes in a limit that
does not apply. No source can change them.

**Everything is checked before the service listens.** An invalid setting ends the process with exit code 1 and one line
of JSON that names the setting. It never repeats the value. Settings cannot change while the service runs.

### Secrets

There are two required secrets, `TRICKSTARR_PASSWORD` and `TRICKSTARR_API_KEY`, and one optional, `TRICKSTARR_REDIS_URL`,
which may contain a password. Each can also be read from a file, which the variable of the same name with `_FILE` at the
end names. That is how Docker secrets reach a container.

- **Both ways at once are refused** for the same secret. A precedence would let a forgotten variable win over the file
  that was just changed, or the reverse, and a rotation would seem to work without having any effect.
- **The same rules apply** to the content. One line break at the end is removed, since editors add it. Nothing else is.
- **A file must be a regular one of at most 4 KiB.** Symbolic links are followed: the path is the operator's own, and
  Kubernetes mounts secrets as links.
- **Errors name the variable and never the path,** which could be the secret itself in the wrong variable.
- **The YAML file has no place for these secrets.** It is likely to be shared or kept in version control.
- **Files are read once, at startup.** To rotate a secret, change it and restart. There is one of each at any time, so
  clients need the new one right after.

Keys for cursors, release IDs, GUIDs and links are derived from the API key. A new one ends them (ADR 017).

### What is kept

**In the modes without a plugin store nothing is.** There is no database. In the managed and declarative modes `/data`
has the plugin store, with one lockfile and immutable artifacts (ADR 016).

| State                                               | After a restart                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| Installed plugins and which of them are enabled     | Kept in `/data`                                                   |
| Settings and secrets                                | Read again                                                        |
| Release IDs, cursors, Torznab links                 | Valid until they expire, unless the API key or the plugin changed |
| GUIDs                                               | The same, unless the API key changed (ADR 017)                    |
| Cached pages, also those in Redis                   | Gone (ADR 004)                                                    |
| Sessions of the web UI                              | Gone, sign in again (ADR 021)                                     |
| Rate limits, cooldowns, breakers, counters          | Start over (ADR 003)                                              |
| Running searches, resolutions and plugin operations | Finished if the time to drain is enough, otherwise given up       |

Backups therefore need `/data` ([safe mode and backups](026-plugin-recovery.md)), the YAML file and the secrets. A
backup of the plugin store contains neither of the other two.

### In Compose

- **The default is one service** with the credentials in `docker/.env`.
- **`compose.secrets.yaml`** on top of it replaces them with Docker secrets.
- **The profile `redis`** adds the optional cache. It has a password, no port on the host, no volume, and a limit on
  memory with eviction. Nothing in it is worth keeping, because no page in Redis survives a restart of the server.

Memory of 2 GiB, the limits for CPU and PIDs, the sandbox and the time to drain are in
[Run Trickstarr in a container](../container.md) and [ADR 012](012-container-distribution.md).

## Alternatives

- **A variable for every setting.** Lists and nested limits do not fit into variables, and there would be two ways to
  write all of them.
- **Reducing values to their ceiling.** Starts in more cases, with other settings than those the operator reads.
- **Letting the file win over the variable, or the reverse.** Common in other images. See above for why not.
- **Looking into `/run/secrets` without being told.** Less to configure, but the source of a secret would depend on
  what happens to be mounted.
- **Docker secrets as the default in Compose.** Compose mounts such files with their owner and mode on the host, so
  they must be readable for user 10001. That is a hurdle for a first start on one's own machine.
- **Reloading secrets while running, or accepting the old key for a while.** More state and more ways to be wrong, to
  spare one user a restart that takes seconds.
- **SQLite or another database.** Nothing needs queries or transactions across records. The plugin store replaces one
  file atomically.

## Consequences

- Files keep credentials out of `docker inspect` and out of the environment of the process. They do not hide them from
  root on the host, or from plugins, which run in the same process and can read the same files.
- The password of the Redis in Compose is still in the environment. It protects entries that are encrypted with a key
  only the running server has.
- `docker compose up` no longer stops early if a credential is empty in `docker/.env`, because `compose.secrets.yaml`
  needs that. The server refuses to start instead, and names what is missing. It still stops early without the variable.
- A restart forgets cooldowns, so restarting often can annoy a source.
- The version of the file changes only with an incompatible format. There has been one version so far. A server refuses
  any other, and a new one needs instructions for the migration.
