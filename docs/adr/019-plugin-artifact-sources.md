# ADR 019: plugin artifact sources

Status: accepted (issue #11)

## Context

The plugin manager (ADR 016) stores a plugin when somebody hands it two files. An operator has something
else: the name of an npm package, a file of a GitHub release, or a `.tgz` on their own computer. The way from
one to the other crosses the network and opens foreign archives, before anybody has decided to trust them. The
administrative API (#12), the web UI (#39) and declarative mode (#13) all need it.

## Decision

### Stages

Each stage has one part, and none does the work of another.

| Stage       | Part                                                                                               | Result                                  |
| ----------- | -------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Acquisition | `ArtifactSource`, one for each of npm, GitHub and uploads                                          | Bytes, and the digest that is published |
| Integrity   | [`PluginAcquisition`](../../apps/server/src/application/plugins/acquisition/plugin-acquisition.ts) | Bytes that are the expected ones        |
| Unpacking   | `ArchiveReader`                                                                                    | The two files of a plugin, in memory    |
| Validation  | `PluginManager.inspect`                                                                            | Manifest, digests, SDK range            |
| Staging     | `PluginManager.install`, and the store below it                                                    | An installed version                    |
| Activation  | Not here: `enable`, `selectVersion` and a restart                                                  |                                         |

`PluginAcquisition` has two operations. `preview` does the first four stages and keeps nothing. `install` does
them **again** and goes on to the fifth. There is no state between the two, so there is nothing to expire, and
the digest in the approval ties them together. Nothing is written to disk before the store takes over, which
keeps its lock, quotas and crash recovery the only ones.

### Selections

An operator names a source and never a URL. The hosts are constants, and neither a caller nor the
configuration can add one.

| Type     | Fields                       | Refused                                                                   |
| -------- | ---------------------------- | ------------------------------------------------------------------------- |
| `npm`    | `package`, `version`         | Ranges, tags such as `latest`, other registries, Git and URL dependencies |
| `github` | `repository`, `tag`, `asset` | "The newest release", source archives, drafts, private repositories       |
| `local`  | `content`, bytes or a stream | Paths                                                                     |

What the store could not record as the origin of a version cannot be selected either. Both use the same rules
(`isPluginProvenance`).

### Integrity and approval

- **What a source publishes is always checked.** npm has to publish a SHA-512 digest; SHA-1 alone is refused.
  GitHub publishes SHA-256 for files uploaded since the middle of 2025. A preview says if there is none.
- **An installation needs an approval that names the digest of the archive,** for every source. So there is
  always one digest that did not come with the download itself, and what was previewed is what is installed.
  Without a valid approval nobody is contacted.
- Every known digest has to match, and before the archive is opened. An operator cannot approve an
  archive that contradicts its source.

A published digest shows that the archive is what the source says, not that the source is honest. An operator
who copies the digest from the preview trusts the source; one who gets it from the author elsewhere does not
have to. `integrity` in the preview says which of the two has happened.

### Network

npm and GitHub are reached through the dialer, TLS and HTTP code of the shared scraper, so the rules of
[ADR 006](006-network-security.md) hold unchanged: HTTPS on port 443, every resolved address public, the
connection pinned to a checked address, and every redirect checked again.

| Host                                                                    | For                                   |
| ----------------------------------------------------------------------- | ------------------------------------- |
| `registry.npmjs.org`                                                    | Descriptions and archives of packages |
| `api.github.com`                                                        | Descriptions of releases              |
| `release-assets.githubusercontent.com`, `objects.githubusercontent.com` | Files, by redirect only               |

- **Descriptions are never redirected.** GitHub redirects the old name of a repository to the new one. Following
  that would install something under a name that may belong to somebody else by now.
- They have a **governor of their own** (ADR 003): the same rate limits, retries and cooldowns, but providers and
  installations cannot use up each other's requests.
- No credentials are sent, and none can be configured. Signed URLs that GitHub redirects to appear in no error,
  log or result.

### Archives

A `.tgz` contains `manifest.json` and `plugin.mjs` once, side by side, at the top or in one directory, which is
what `npm pack` makes. Everything else is passed over. `package.json` is **not read**: its scripts and
dependencies mean nothing here, and npm is not involved.

The tar reader is written for this, and refuses more than an ordinary one:

- Only files and directories. Links of either kind, devices, pipes and sparse files end the reading.
- **Every** name is checked, although none is used as a path: absolute names, `..`, backslashes, drives,
  control characters.
- Whatever two readers could understand differently: a file or attribute that appears twice, two sizes,
  content after the end, damaged checksums.

### Limits

| Bound                                  | Value                 |
| -------------------------------------- | --------------------- |
| Description of a package or release    | 2 MiB                 |
| Archive                                | 16 MiB                |
| Everything it expands to, used or not  | 64 MiB                |
| Entries                                | 1000                  |
| `manifest.json`, `plugin.mjs`          | 128 KiB, 10 MiB       |
| Redirects of a download                | 3                     |
| Time, until the store takes over       | 2 minutes             |
| Acquisitions at once; more are refused | 2                     |
| Requests to each source                | 1 per second, burst 8 |

They are constants: the size of a plugin is limited anyway, and no operator has needed others yet. Expansion is
a stream that stops at the limit, so a bomb costs no more memory than an ordinary archive.

A cancelled acquisition leaves nothing behind. Once the store has begun, an installation is completed, because
its transaction is what makes it safe. Shutting down ends acquisitions first and then waits for the store.

### Nothing is executed

No package manager, shell, build or lifecycle script, and no code of the plugin. Lint keeps files,
processes, sockets and module loading out of `infrastructure/plugin-sources`, and the module that imports plugins out
of everything but the loader. Starting the server contacts no source, so installed plugins run offline.

## Contracts for later issues

- **#12, API.** `Application.acquisition` exists in managed mode. Like the manager, it does not know who is calling:
  demand the password. Selections are checked at runtime, so a parsed body can be passed on. For an upload, pass on
  the stream of the request, and end `signal` when the client goes away. Every `reason` of
  `PluginAcquisitionError` maps to a status code, and `retryAfterMs` to `Retry-After`. `PluginManagementError` comes
  through unchanged. The deadline of a request has to be longer than two minutes.
- **#39, web UI.** `InstallationPreview` is plain data: origin, sizes, digests, manifest and `installation`, which says
  whether the plugin is new, another version, already installed or in conflict. Show `integrity`, and let the
  operator confirm the digest that they saw. An upload has to be sent twice, for the preview and for the
  installation.
- **#13, declarative mode.** An entry is a selection, the digest of the archive, and `expected` for the digests of the
  two files.
- **#14, lifecycle** ([ADR 022](022-plugin-lifecycle.md)). Installing never changes the desired version.
- **#18, template.** The layout above is what a package has to have.

A new source is a new kind of selection and of `PluginProvenance`, hence a new version of the lockfile's schema.

## Alternatives

- **Running `npm install` or `npm pack`.** Would bring npm, its cache, configuration and scripts into the image, to
  download one file.
- **A tar library.** `tar` and `tar-stream` are good, but accept what is refused here, and `tar` is made to write
  to disk. The part that is needed is small, and its tests read archives of GNU tar and npm.
- **Any registry or URL.** Needs credentials, and turns the server into a client for whatever an
  operator, or somebody with their session, asks for.
- **Keeping the archive between preview and installation.** Saves a download, but needs a second quota, expiry and
  cleanup. ADR 016 decided against it for the store as well.
- **Accepting a published digest as the approval.** One step less, but then nobody would have confirmed _which_
  archive, and a file replaced between preview and installation would go unnoticed.
- **Verifying npm's registry signatures and provenance attestations.** Would show that the registry's
  description has not been changed on its way, which TLS does already, or which repository built a package. Useful
  later as another field of `integrity`; needs keys that are kept up to date.

## Consequences

- Packages with capital letters in their names, which npm no longer accepts for new packages, cannot be selected.
- GitHub allows 60 requests per hour and address without credentials. An installation with a preview takes four of
  them. A refusal suspends GitHub for five minutes or more, but nothing else.
- Networks that reach the internet only through a proxy cannot use npm or GitHub, as with providers. Uploads work.
- An npm package may have another name and version than the plugin in it. The preview shows both.
