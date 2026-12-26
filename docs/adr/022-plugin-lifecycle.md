# ADR 022: plugin lifecycle, updates and rollback

Status: accepted (issue #14). Builds on the plugin store (ADR 016) and on provider execution (ADR 013), and adds no
storage, lock or scheduler of its own.

## Context

The store remembers which version of a plugin is desired, and a start puts that into effect. Missing were a way back
after an update that does not work, an effect of disabling before the next restart, and one description of where a
plugin is between the two. The administrative API (#12), the web UI (#39), declarative reconciliation (#13) and safe mode
(#19) all need the same answer.

## Decision

`PluginManager` stays the only way to change plugins. A second service around it would leave a way to disable a plugin
without stopping it.

- **New or other code runs only after a restart.** Nothing is loaded, replaced or unloaded in a running server, and the
  server never restarts itself. It says `restartRequired`, and somebody has to act.
- **Leaving service takes effect at once.** Once it has been stored that a running plugin is disabled or removed, it gets
  no new calls.
- **An update leaves the running version in service** until the restart. So there is no gap, and an update that is taken
  back before the restart has had no effect.
- **State is derived, not stored.** The lockfile keeps what is desired and is unchanged by this decision. What runs is
  known to the process. A stored state could contradict both.

### States

`state` of a plugin in `PluginManager.status()`:

| State                | Desired            | What this process does                           | `restartRequired` |
| -------------------- | ------------------ | ------------------------------------------------ | ----------------- |
| `disabled`           | Off                | Nothing                                          | No                |
| `activation-pending` | On                 | Nothing, or it has stopped serving               | Yes               |
| `active`             | On                 | Serves with the desired version                  | No                |
| `version-pending`    | On, other version  | Serves with the version it was started with      | Yes               |
| `draining`           | Off, or removed \* | Finishes `activeCalls` calls, takes no more      | Yes               |
| `stopped`            | Off, or removed    | Takes no calls; the code is loaded until the end | Yes               |

\* Or on again: a plugin that was disabled and enabled in the same run stays out of service, and `enabled` tells.

```mermaid
stateDiagram-v2
    [*] --> disabled: install
    disabled --> activation_pending: enable
    activation_pending --> disabled: disable (not loaded)
    activation_pending --> stopped: disable (loaded)
    activation_pending --> active: restart
    active --> version_pending: selectVersion, rollback
    version_pending --> active: restart, or the running version is selected again
    active --> draining: disable, remove
    version_pending --> draining: disable, remove
    draining --> stopped: the last call has ended
    draining --> activation_pending: the last call has ended, enabled again
    stopped --> activation_pending: enable
    stopped --> disabled: restart
    disabled --> [*]: remove
    stopped --> [*]: restart, if removed
```

`install`, `removeVersion`, and `selectVersion` or `rollback` of a plugin that does not serve change no state. `remove`
works in every state. Whatever is loaded is listed under `removed` until the next start, as `draining` or `stopped`.

### Commands

Each is one change of the store: complete or not made, one after the other, and safe to repeat. Each resolves to the
new `PluginManagementStatus` and rejects with `PluginManagementError`.

| Command                                 | Checked first                          | Desired state                                                     | At once | Repeated             |
| --------------------------------------- | -------------------------------------- | ----------------------------------------------------------------- | ------- | -------------------- |
| `install(request)`                      | Approval, manifest, SDK, quota         | Adds a version. A new plugin is off                               | –       | No change, or repair |
| `enable(id)`                            | Files and SDK of the desired version   | On                                                                | –       | No change            |
| `disable(id)`                           | –                                      | Off                                                               | Drains  | No change            |
| `selectVersion(id, version, approval?)` | Files and SDK of that version          | That version; `previousVersion` is the running one, or the former | –       | No change            |
| `rollback(id, version)`                 | Same, and that it is `previousVersion` | That version; `previousVersion` is `null`                         | –       | No change            |
| `removeVersion(id, version)`            | Neither desired, previous nor running  | Without that version                                              | –       | `UNKNOWN_VERSION`    |
| `remove(id)`                            | –                                      | Without the plugin                                                | Drains  | `UNKNOWN_PLUGIN`     |

An **update** is two commands, `install` and `selectVersion`. If it is interrupted between them, the new version is in the
store and nothing else has changed.

New reason: `ROLLBACK_UNAVAILABLE`. There is no `previousVersion`, or it is not the version that was named.

**Rollback names its target** although there is only one, because a request that is sent twice would otherwise go back and
then forward again. It forgets the version it leaves, which is the one that did not work: it stays installed, can be
selected like any other, and can be removed after the restart. A rollback to an older version is a `selectVersion`.

`previousVersion` is the version that runs when another one is selected, because that one has started, or the one desired
before if none runs. It cannot be removed. Nothing is ever rolled back without a command.

### Draining

After the commit, and before the command returns, the manager drains the provider in the executor. It gets this ability through a port of
its own (`PluginRuntime`), so that nothing else in the application can stop a provider:

- New calls are refused with `PROVIDER_STOPPED`, and so are those that still wait for a slot.
- Running ones may finish for five seconds (`DRAIN_GRACE_MS`, the same as at shutdown) and then end with
  `PROVIDER_STOPPED`. Their own deadlines hold, too.
- The command does not wait for that. `status()` shows `draining` with the number of calls, then `stopped`.
- **Nothing kept answers instead.** Cached pages and health results, and calls that others have started, are found under
  a key that changes when the provider leaves service (`ProviderCalls.era`).
- A search that includes the provider goes on with the others and is `partial`. Its cursor stays valid until the restart.

It is stored first, so that a plugin whose change could not be stored goes on. If the store cannot say whether it was
(`STORE_UNAVAILABLE`), the manager reads the state and acts on what it finds. If that fails, too, the plugin goes on until
the next status or change, which sees what was stored. Changes that wait see it in their order, so none of them hides it.

There is no way back into service without a restart, not even for the same version: a stopped executor slot is final
(ADR 013), and one rule is easier to rely on than an exception for code that happens to be loaded.

### References, cursors and caches

| What                  | After a change of version                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Release reference     | Names ID, version and pinned implementation (ADR 024). A mismatch answers `VERSION_MISMATCH`, a missing one `UNKNOWN_PROVIDER` |
| Cursor of a search    | Bound to ID, version, pinned implementation and configuration of all providers. `CURSOR_MISMATCH`                              |
| Pages, health results | Keys contain the version. In memory, or in Redis below a name of the run (ADR 004)                                             |
| `context.cache`       | In memory, below ID and version                                                                                                |
| GUID of a release     | Stays the same, on purpose (ADR 017)                                                                                           |

After a rollback, references of the older version that have not expired work again, because its code understands them.

### Failed activation

At the start the loader checks digests, manifest, SDK range and configuration again, and then imports. Whatever fails
**stops the start, and nothing in the store is changed**: the lockfile and all installed versions, `previousVersion`
included, are still there. The error names the plugin. No other version is started in its place, because an operator who
approved one version must not get another one unasked.

All commands work without a running plugin, so a process that opens the store without activating it can disable or roll
back what stops the start. That is what safe mode (#19) needs. Until it exists, the
[lockfile is edited by hand](../plugin-management.md#when-a-plugin-stops-the-start).

### Shutdown

1. Not ready any more; searches and new calls are refused.
2. Requests, running calls, the network and acquisitions end, together, within the grace period. A drain that has begun
   is part of it.
3. The cache connection is closed.
4. The manager refuses changes, waits for the current one and gives up the store. Last, because the next server removes
   what is no longer installed.

## Contracts for later issues

- **#12, administrative API.** One route per command. Suggested status codes: 404 for `UNKNOWN_PLUGIN` and `UNKNOWN_VERSION`; 409 for
  `VERSION_CONFLICT`, `VERSION_IN_USE` and `ROLLBACK_UNAVAILABLE`; 413 for `TOO_LARGE`; 422 for `ARTIFACT_INVALID`,
  `SDK_INCOMPATIBLE`, `MANIFEST_INVALID`, `NOT_APPROVED` and `DIGEST_MISMATCH`; 502 for `SOURCE_INVALID`; 507 for `QUOTA_EXCEEDED` and
  `DISK_FULL`; 503 for the rest. `STORE_UNAVAILABLE` may mean that the change was made, so the client has to read the
  status. A successful command answers 200 with the status, also when a restart is required: the change is complete.
- **#39, web UI.** Show `state`, and offer a rollback if `previousVersion` is not `null`. Send that version. Ask for the status
  again while something is `draining`. After disabling, enabling again does not undo it before a restart; say so before.
- **#13, declarative mode.** A reconciler computes one complete `PluginState` and makes it one `PluginStore.update`. What has
  to leave service follows from the complete state, not from the command, so the same step applies to any number of
  plugins.
- **#19, safe mode.** Create the manager with `active: []` and do not call `activate`. Every enabled plugin is then
  `activation-pending`. The schema of the lockfile has not changed, so there is nothing to migrate.

## Alternatives

- **Stopping the old version when another is selected.** Would leave a gap until somebody restarts the server, for no gain.
- **Loading the new version next to the old one.** Node.js cannot unload a module, so memory, timers and changed globals
  of the old one would stay. A restart is the only clean state.
- **Resuming a plugin that was disabled by mistake.** Safe for the same content, but calls given up earlier may still run, and
  the status would need a further case.
- **Waiting for the drain in the command.** An HTTP request would hang for seconds, and a client that gives up would not
  know what happened.
- **Rolling back by itself when a start fails.** Would run code that the operator has not asked for, and hide the failure.
  Unattended servers that restart in a loop show it.
- **Storing a state, or the last version that worked.** Needs a write at every start, a new schema version and a rule for
  contradictions. `previousVersion` holds the one that ran.

## Consequences

- A disabled plugin takes part in searches as failed, with `PROVIDER_STOPPED`, until the restart. They are `partial`, and
  say why.
- Its code stays in memory, and what it does outside of calls goes on. **Plugins are not sandboxed** (ADR 013): draining
  ends calls, not code. Only a restart does.
- A plugin whose configuration is wrong can be enabled, and then stops the next start. The configuration file may be changed
  before that start, so the running server cannot know.
- One step back is remembered. For more, select a version.
- Plugin authors have to raise the version when they change the plugin (ADR 010). The application also binds
  references and cursors to the verified file digests (ADR 024).
