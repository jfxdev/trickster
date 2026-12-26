# Supply chain and releases

Every push to main is released automatically once [nothing is in the way](#what-has-to-be-true). So far something is, so
nothing has been published.

## What is pinned

| Input                           | Pinned by                      | Where                              |
| ------------------------------- | ------------------------------ | ---------------------------------- |
| Node.js and Debian base images  | Digest                         | `Dockerfile`                       |
| Debian packages                 | Archive snapshot               | `DEBIAN_SNAPSHOT` in `Dockerfile`  |
| Chromium, a Debian package      | Exact version in that snapshot | `CHROMIUM_VERSION` in `Dockerfile` |
| pnpm                            | SHA-256                        | `Dockerfile`                       |
| npm packages                    | Lockfile, no install scripts   | `pnpm-lock.yaml`                   |
| Filter lists                    | Commit and SHA-256             | `filters.lock.json`                |
| Source code of Debian packages  | Debian's signed index          | The same snapshot                  |
| Source code of MPL packages     | Commit and SHA-256             | `release/npm-sources.json`         |
| GitHub Actions                  | Commit                         | `.github/workflows/`               |
| BuildKit, SBOM generator, Trivy | Digest                         | `scripts/`, `container.yml`        |
| Seccomp profile                 | Digest of the upstream profile | `tests/integration/`               |

The same commit gives the same image digest, if it is built from a fresh clone and without a cache. CI checks that every week. Attestations contain build
times, so the digest of the index around them differs; `scripts/container-digest.sh` prints the one
that must not.

## What is checked

| Check                                                                  | When                                        | On a finding |
| ---------------------------------------------------------------------- | ------------------------------------------- | ------------ |
| `pnpm audit` on production (moderate) and all (high) packages          | Every change, weekly                        | Fails        |
| `pnpm check:licenses`                                                  | Every change, weekly                        | Fails        |
| `pnpm check:packages`, `pnpm test:pack`                                | Every change, weekly                        | Fails        |
| Trivy on the image: fixable HIGH and CRITICAL, and secrets             | Every change, weekly                        | Fails        |
| Every package in the image has its notices and its exact source code   | Every change, weekly                        | Fails        |
| Source code uploaded, downloaded and unpacked (a local registry)       | Weekly                                      | Fails        |
| Smoke test, with a planted secret that must not reach the image or log | Every change, weekly                        | Fails        |
| [Acceptance](final-acceptance.md) of the image, as an operator runs it | Every change, weekly; before release        | Fails        |
| Browser tests of the scraper, with the browser of the image            | Every change, weekly                        | Fails        |
| `pnpm check:browser`                                                   | Every change, weekly; before release        | Warns; fails |
| Prowlarr, Sonarr and Radarr                                            | Changes to the server; every commit on main | Fails        |

**The packages inside the web UI are not in the SBOM,** because the image contains only the compiled files. `pnpm audit`
and `check:licenses` cover them, and `/licenses/web/license.md` in the image lists them with their versions.

**Chromium is a Debian package,** so it is in the SBOM and Trivy knows its problems. But Trivy only fails for those that
somebody has rated HIGH or CRITICAL, and that can take days. `check:browser` does not wait for it: it fails before a
release if Debian has had a newer Chromium for more than 7 days, or no new one for 45 days, because then Debian may have
stopped. The sandbox and the network policy limit what an unknown problem can do.

**Problems without a fix do not fail the scan.** Debian lists more of these than Ubuntu did, see
[ADR 012](adr/012-container-distribution.md#the-browser).

## Keep it current

**Debian packages and the browser.** Do this when Trivy or `check:browser` reports something:

1. Set `CHROMIUM_VERSION` to the version of Debian that `pnpm check:browser` names.
2. Set `DEBIAN_SNAPSHOT` to a time after that version came out. A snapshot has only one version of Chromium, so the build
   fails if the two do not belong together.
3. Build and smoke-test the image, and run `scripts/container-browser-tests.sh` with it.

**Base images.** Replace tag and digest: `docker buildx imagetools inspect node:<version>-trixie`.
Node.js 26 is the production baseline: an LTS release, supported until April 2029.

**Upgrade `playwright-core`.** It can move without the browser, as long as the browser tests in the image pass. If they do
not, stay on the old version until Debian has a newer Chromium. `pnpm test` uses the browser that Playwright downloads,
so run both.

## Build and test an image

```sh
scripts/container-build.sh image.tar
skopeo copy oci-archive:image.tar docker-daemon:trickstarr:local
node scripts/container-smoke.mjs trickstarr:local
scripts/container-browser-tests.sh trickstarr:local    # needs `pnpm install`
```

`docker compose build` is enough to run it; the script adds the pinned BuildKit, SBOM and provenance.

## Release

[ADR 030](adr/030-continuous-release.md) explains the decisions. Nobody chooses a version, creates a tag or approves a
run:

1. A push to main starts `candidate.yml`. It runs every gate for that commit and keeps the image and the packages as
   artifacts. It publishes nothing.
2. `release.yml` finds the commit, builds the image once more with its version, tests and scans it. It publishes the
   [source code](adr/031-corresponding-source.md) of its packages as `ghcr.io/jfxdev/trickstarr:<version>-source`, and then
   exactly that archive as `ghcr.io/jfxdev/trickstarr:<version>`, with SBOM, provenance and a release on GitHub. Then it
   moves `latest`.
3. If `packages/sdk` or `packages/provider-testing` has a version that npm does not have, the tested tarballs go to npm.

The application has the UTC date as its version: `2026.12.26`, and for further releases on that day `2026.12.26.1`,
`2026.12.26.2` and so on. **The packages have SemVer.** To publish one, change the version in its `package.json`, and
`SDK_VERSION` with that of the SDK. The toolkit needs a new version whenever the SDK gets one. If a package changes
without a new version, CI warns and npm keeps what it has.

### What has to be true

`release.yml` checks this in every run and lists what is missing. What cannot be confirmed counts as a blocker.
`pnpm check:release` lists the settings, the recorded blockers and the state of the packages, for your files. It does
**not** look at the gates of a commit, `check:browser --strict`, or the smoke test and scan of the image with its version:
see the runs of _Candidate_ and _Release_ for these.

| For        | Condition                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------- |
| Everything | Issue #9 is closed as completed                                                                    |
| Everything | `main` is protected                                                                                |
| Everything | The environment `release` exists, admits only `main`, and waits for nobody                         |
| Everything | `release/blockers.json` has nothing for the target, in the commit and on main                      |
| Everything | Every gate has passed for the commit                                                               |
| The image  | A ruleset keeps tags such as `2026.12.26.1` from being changed or deleted                          |
| The image  | `check:browser --strict` passes, and the image with its version passes the smoke test and the scan |
| A package  | It is not `private`, and npm knows it already                                                      |

### Set up once

Only the maintainer can do this.

1. **Protect main:** _Settings, Rules, New branch ruleset_ for `main`. Require a pull request and the checks _Quality_
   (three times), _Web UI (WebKit)_, _Image (amd64)_, _Acceptance (amd64)_ and _Packages, licenses and advisories_. Block force pushes and
   deletion. _Torznab applications_ only runs for some changes, so do not require it.
2. **Protect the versions:** a tag ruleset for `refs/tags/[0-9]*` with _Restrict updates_ and _Restrict deletions_, active
   with an empty bypass list and no excluded tags. The gate accepts this pattern, `refs/tags/*` and _All tags_. Do not
   restrict creation, or the workflow cannot create tags.
3. **Environment:** create `release`. Under _Selected branches and tags_ add `main` and nothing else; _Protected branches
   only_ is refused, because it admits every protected branch. Add neither reviewers nor a wait timer.
4. **Immutable releases:** turn them on in the settings of the repository. The workflow adds all files before it publishes
   a release, so it works with them.
5. **Actions:** leave the default permissions of the token at reading. The workflows ask for what they need.
6. **npm:** see below.
7. **GHCR:** after the first release, make the package `trickstarr` public. Check that it is linked to this repository, and
   that `oras pull ghcr.io/jfxdev/trickstarr:<version>-source` works without signing in.
8. **Reports of vulnerabilities:** turn on _Private vulnerability reporting_ in the security settings.
   [SECURITY.md](../SECURITY.md) points there.
9. **Clear the blockers:** settle what `release/blockers.json` lists, if anything, and remove it there in a pull request.
   Close #9 as completed.

The gate cannot see bypass lists or whether immutable releases are on. Check these yourself.

**Watch the first release of a commit that changes a workflow file.** The pipeline tags commits with the token of the
workflow. Whether GitHub lets that token tag such a commit is not verified. If it refuses, nothing is reserved or
released, and the run says so.

#### The first version on npm

npm lets a package trust a workflow only after the package exists, so the pipeline cannot create one. Once, for each of
the two packages, with an account of the organization `trickstarr` that has two-factor authentication:

1. Publish an empty placeholder from an empty directory, not a real version. `package.json` needs only `name`, the
   version `0.0.0` and `"description": "Placeholder"`: `npm publish --access public --tag placeholder`.
2. In the settings of the package, add a trusted publisher: GitHub Actions, `jfxdev/trickstarr`, workflow `release.yml`,
   environment `release`. Disallow tokens.
3. After the first real version, deprecate the placeholder: `npm deprecate <package>@0.0.0 "Placeholder"`.

The real versions then all come from the pipeline, with provenance.

### When something goes wrong

Look at the summary of the latest run of _Release_: it lists every commit without a complete release and the reason.

| What it says                               | What to do                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failed its checks`                        | Run the failed jobs of its _Candidate_ again if it was a coincidence. Otherwise fix it in a new commit                                                                                      |
| `waiting for its checks`, `without checks` | Nothing. Missing checks are started after an hour                                                                                                                                           |
| `incomplete`                               | Nothing. The next run finishes it, at the latest after an hour                                                                                                                              |
| `given up`                                 | Fix the cause, then start _Release_ with the full SHA as `commit`                                                                                                                           |
| `held by its own blockers`                 | Nothing. A later commit without the blocker is released                                                                                                                                     |
| `The tag … was not made by a release`      | Find out who made it. Its number is skipped                                                                                                                                                 |
| `… in the registry, not …`                 | Somebody changed a version in GHCR. Find out who, and delete the wrong tag. The next run puts the right image back, unless the commit is `given up`: then start _Release_ with its full SHA |
| `does not have the source code …`          | Somebody deleted it from GHCR. See [Restore lost source code](#restore-lost-source-code)                                                                                                    |
| `Debian's index has no source of …`        | A package in the image is not from the snapshot. Look at how it got there. Do not go around the check                                                                                       |
| `release/npm-sources.json has no source …` | Record the commit that the new version was built from: `npm view <package> gitHead`, and compare it with the tag of its repository                                                          |
| `npm has other content as …`               | That version was published from elsewhere. Raise the version of the package                                                                                                                 |

- **Withdraw a release:** versions do not change, so revert the commit. The next release becomes `latest`. Until then,
  operators can pin the version before it. To stop all releases at once, disable the workflow _Release_ or add a blocker.
- **Roll back an instance:** set `TRICKSTARR_IMAGE` to an earlier version or digest. See
  [Plugin management](plugin-management.md) for what a downgrade means for `/data`.
- GitHub turns schedules off in repositories without activity for 60 days. The next push starts releases anyway.

### Keep the source code

**The source has to stay for as long as anybody can get the image.** The [licenses](licensing.md#what-the-licenses-ask-for)
ask for this, and it is the only rule: three years are for written offers, and there are none.

- **Never delete or change a tag that ends with `-source`** while the image of that version exists in GHCR, with or without a
  tag. Do not set up anything that cleans up GHCR by age, or that deletes what has no tag.
- **To remove a version for good,** delete the image first. **Its source belongs to other versions as well:** GHCR deletes
  whatever has the same digest, with all its tags. So delete it only if no other version names it. This lists them:
  `git for-each-ref refs/tags --format='%(refname:short) %(contents)' | grep -E '^[0-9.]+ |Source-Digest'`.
- **If the repository or the package moves or closes,** take the image offline before the source.
- Every run of _Release_ checks that each version still has its source.

### Restore lost source code

The same packages always give the same digest, and `snapshot.debian.org` keeps every version. With `skopeo`, signed in to
`ghcr.io` with a token that may write packages, on an up-to-date main:

```sh
gh release download <version> --pattern '*.sources.json' --output sources.json
SOURCES=sources.json LAYOUT="$(mktemp -d)" node scripts/release/cli.ts source
git cat-file -p <version>    # has to name the same Source-Digest
```

Then start _Release_ with the full SHA of the commit as `commit`. It puts the tag back. If the digest is another one, the tools
have changed since that release: use them as they were in the commit of main at that time. Until the source is back, take the
image offline if this lasts.

### Verify a release

```sh
gh attestation verify oci://ghcr.io/jfxdev/trickstarr:<version> --repo jfxdev/trickstarr
gh attestation verify oci://ghcr.io/jfxdev/trickstarr:<version>-source --repo jfxdev/trickstarr
docker buildx imagetools inspect ghcr.io/jfxdev/trickstarr:<version> --format '{{ json .SBOM }}'
git cat-file -p <version>    # commit, and the digests of image and source code
npm audit signatures         # where the packages are installed
```

### Compatibility

The notes of each release name the SDK of its server. The [table in ADR 008](adr/008-compatibility.md#compatibility-matrix)
says what fits together.
