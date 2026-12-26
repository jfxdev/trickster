# ADR 030: continuous releases with calendar versions

Status: accepted (issue #8). Replaces the release by tag of [ADR 012](012-container-distribution.md).

## Context

Every push to main has to be released without anybody choosing a number, creating a tag or approving a run. GitHub
Actions gives fewer guarantees than that needs:

- A concurrency group keeps one waiting run by default. A newer one replaces it.
- Runs end in any order, can be cancelled, and `[skip ci]` in a commit message prevents them.
- A job can end between any two steps, for example after the image is public and before `latest` has moved.

## Decision

### Two kinds of versions

|              | Application                                                 | `@trickstarr/sdk`, `@trickstarr/provider-testing`      |
| ------------ | ----------------------------------------------------------- | ------------------------------------------------------ |
| Version      | UTC date: `2026.12.26`, then `2026.12.26.1`, `2026.12.26.2` | SemVer, each its own ([ADR 008](008-compatibility.md)) |
| Chosen by    | The release                                                 | The author of a change, in `package.json`              |
| Released     | Every commit on main                                        | When the version is new                                |
| Tells a user | How old it is                                               | Whether a provider still fits                          |

The application has no API that others build against by version, except the SDK, which has its own. npm accepts
neither four numbers nor `2026.01.05`, so calendar versions would not work there. The `package.json` files of server
and web UI say `0.0.0` for good. The version is given to the build of the image, which puts it into the labels and into
`build.json`, from where the server, its metrics and the web UI have it. Everything else is `0.0.0-dev`.

The date is that of the plan, a few minutes before the image is public. Sources see it in the
user agent, `Trickstarr/2026.12.26.1`, so that whoever runs one can tell which release sends them requests. The price:
every source learns exactly which release is installed, and so which known flaws it may have.

### Candidates and releases are separate workflows

`candidate.yml` runs every gate for every push to main, without a concurrency group, and publishes nothing. Its job
_Accepted_ is the proof that a commit may be released. The images and packages of a candidate can be examined before
anything has ever been published. This is how the final acceptance (#9) and the first release do not wait for each
other: #9 accepts a candidate, and only then does the gate open.

`release.yml` **does not belong to a push**. Each run compares main with what has been released, takes one commit, and
starts the next run if there may be more. Candidates start it to save time, and a schedule starts it every hour. A
run that is lost, replaced or cancelled therefore costs time and no commit.

- **Due** is every commit in the first-parent history of main since the first release. The first release is the newest
  commit that can be released. A push of several commits without a merge commit counts as several.
- **Order:** the fewest failed attempts first, then versions that are reserved already, then the oldest commit.
- **A failure holds up nobody.** GitHub cancels a job that reaches its time limit, so a cancelled attempt counts like a
  failed one, also when a person cancelled it. Otherwise a commit whose image never gets ready would be tried forever. Attempts are counted as commit statuses (`release/image`, `release/packages`). After
  three, a person has to ask for another one by starting the workflow with the commit.
- **Checks that never ran are started,** at most three times. Checks that failed are not: somebody runs them again, or
  a later commit fixes the cause.
- **Blockers belong to a commit.** One that lists a blocker in its own `release/blockers.json` is never released. A
  blocker on the tip of main also holds back older commits that are not out yet.
- After 30 days a commit without a release stays without one. Every run lists what is not released, and why.

### Tags in Git are the ledger

An annotated tag `2026.12.26.1` on a commit, with the digest of the image in its message, says that the three belong
together. The remote creates a tag only if there is none, so of two writers one loses, whatever GitHub's concurrency
groups do. Whoever loses plans again and builds again; an image never gets another version than it was tested with.

| Step                                                            | If the run ends after it                                      |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| 1. Build the image with its version, test it, scan it           | Nothing has happened. The next run starts over                |
| 2. Upload it to GHCR without a tag                              | The same. An image that nobody can find by a name stays there |
| 3. **Create the tag in Git**                                    | Commit, version and image are fixed. A later run continues    |
| 4. Attest the image                                             | A later run attests it once more, which does no harm          |
| 5. Tag it in GHCR; a tag with another digest is an error        | A later run finds it and goes on                              |
| 6. Publish the release on GitHub, as a draft until it has files | A draft is deleted and made again                             |
| 7. Move `latest`                                                | A later run notices that `latest` is behind                   |

Because step 2 comes before step 3, finishing a release never needs a build, or an artifact that may have expired.

**`latest` belongs to the newest commit in main, not to the highest number or the last run.** A commit whose checks end
late gets a higher number than its successors, and `latest` stays where it is.

Numbers are never used twice. A tag that somebody made by hand is reported and its number skipped. One for a later day
stops nothing before that day.

### Packages

A run publishes the versions of the oldest accepted commit that npm does not have, SDK first, because the toolkit
depends on its exact version. It uploads the tarballs that were tested, and then asks npm what it has: only the
integrity counts, not the answer to the upload. A version that npm has is never uploaded again. After that, a provider
is built with the packages from npm. `latest` on npm never goes back to a lower version.

That npm has a version does not say that it works. So a commit status says when publishing starts and how it ended. A
run that ended in between, or whose check failed, is taken up again: what npm has is compared and tested, not uploaded.
The toolkit is only published if npm has exactly the SDK it was tested with.

The two halves are independent. A blocker of the image does not hold back the SDK.

### No approval, but protection

The gate of [supply-chain.md](../supply-chain.md#what-has-to-be-true) no longer asks for a reviewer and refuses an
environment that waits for one. It asks for what replaces that: a main
with the rules in `release/rulesets/main.json`, of which it names each one that is missing, an environment that only main can
use, and a ruleset for the tags. What it cannot confirm is a blocker.

## Alternatives

- **One run for each push, in a concurrency group.** Loses commits. `queue: max` keeps up to 100, but not after a
  cancellation, and does nothing for a run that ends halfway.
- **Release only the newest commit.** Simpler, but skips commits without saying so, which the policy forbids.
- **Reserve the version before the tests.** Failed tests would use up numbers, and `2026.12.26` might not exist.
- **Add the version to the tested image afterwards.** That is another image, with a configuration nobody has tested.
- **A file or branch as the ledger.** A second truth next to the tags, and one more thing that writes to the repository.
- **`workflow_run` instead of starting `release.yml`.** Works, but such runs are a well-known way to attack a repository,
  and it is not certain that npm accepts them for trusted publishing.
- **Semantic versions from commit messages.** Somebody would still have to maintain them, as messages.

## Consequences

- The image is built twice for each commit: as a candidate, and with its version. A release takes about 20 minutes, and
  commits are released one after the other.
- Two runs that release the same commit at the same moment, on both sides of midnight and despite the concurrency group,
  could reserve two versions. Only one of them gets a release.
- Whoever can write to the repository can create tags. The ruleset keeps them from changing or deleting any.
- If the untagged image of a reserved version is deleted from GHCR before the release is finished, that release cannot be
  finished. The next commit is released as usual.
