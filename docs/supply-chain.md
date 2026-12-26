# Supply chain and releases

Every push to main is released automatically once [nothing is in the way](#what-has-to-be-true). So far something is, so
nothing has been published.

## What is pinned

| Input                           | Pinned by                      | Where                             |
| ------------------------------- | ------------------------------ | --------------------------------- |
| Node.js and Ubuntu base images  | Digest                         | `Dockerfile`                      |
| Ubuntu packages                 | Archive snapshot               | `UBUNTU_SNAPSHOT` in `Dockerfile` |
| pnpm, Chrome Headless Shell     | SHA-256                        | `Dockerfile`                      |
| npm packages                    | Lockfile, no install scripts   | `pnpm-lock.yaml`                  |
| Filter lists                    | Commit and SHA-256             | `filters.lock.json`               |
| GitHub Actions                  | Commit                         | `.github/workflows/`              |
| BuildKit, SBOM generator, Trivy | Digest                         | `scripts/`, `container.yml`       |
| Seccomp profile                 | Digest of the upstream profile | `tests/integration/`              |

The same commit gives the same image digest. CI checks that every week. Attestations contain build
times, so the digest of the index around them differs; `scripts/container-digest.sh` prints the one
that must not.

## What is checked

| Check                                                                  | When                                        | On a finding |
| ---------------------------------------------------------------------- | ------------------------------------------- | ------------ |
| `pnpm audit` on production (moderate) and all (high) packages          | Every change, weekly                        | Fails        |
| `pnpm check:licenses`                                                  | Every change, weekly                        | Fails        |
| `pnpm check:packages`, `pnpm test:pack`                                | Every change, weekly                        | Fails        |
| Trivy on the image: fixable HIGH and CRITICAL, and secrets             | Every change, weekly                        | Fails        |
| Smoke test, with a planted secret that must not reach the image or log | Every change, weekly                        | Fails        |
| `pnpm check:browser`                                                   | Every change, weekly; before release        | Warns; fails |
| Prowlarr, Sonarr and Radarr                                            | Changes to the server; every commit on main | Fails        |

**The packages inside the web UI are not in the SBOM,** because the image contains only the compiled files. `pnpm audit`
and `check:licenses` cover them, and `/licenses/web/license.md` in the image lists them with their versions.

**Trivy and `pnpm audit` do not see Chromium**, and it is not in the SBOM either. `check:browser`
therefore compares its milestone with what was Chrome's stable release 14 days ago. This is a lower
bound: Playwright ships one build per milestone and not Chrome's later patches to it, so some known
problems remain even when the check passes. The sandbox and the network policy are what limits them.

## Keep it current

**Ubuntu packages.** Set `UBUNTU_SNAPSHOT` to a recent time. Do this when Trivy reports something.

**Base images.** Replace tag and digest: `docker buildx imagetools inspect node:<version>-trixie`.
Node.js 26 is the production baseline: an LTS release, supported until April 2029.

**Upgrade the browser.** Library and browser belong together, so change them in one pull request:

1. Set the new `playwright-core` version in `apps/server/package.json` and run `pnpm install`.
2. Read `browserVersion` of `chromium-headless-shell` in its `browsers.json` and set
   `CHROMIUM_VERSION` in the `Dockerfile`.
3. Download both archives from the URLs in the `Dockerfile` and replace their SHA-256.
4. Run the tests, then build and smoke-test the image.

The build and a test fail if the two do not match.

## Browser advisories

As of 2026-12-25 `playwright-core` 1.66.1 pins Chromium 161.0.8219.4. Chrome stable is 159.0.8154.112,
so the browser is not behind a milestone. There is no advisory for `playwright-core` itself.

## Build and test an image

```sh
scripts/container-build.sh image.tar
skopeo copy oci-archive:image.tar docker-daemon:trickstarr:local
node scripts/container-smoke.mjs trickstarr:local
```

`docker compose build` is enough to run it; the script adds the pinned BuildKit, SBOM and provenance.

## Release

[ADR 030](adr/030-continuous-release.md) explains the decisions. Nobody chooses a version, creates a tag or approves a
run:

1. A push to main starts `candidate.yml`. It runs every gate for that commit and keeps the image and the packages as
   artifacts. It publishes nothing.
2. `release.yml` finds the commit, builds the image once more with its version, tests and scans it, and publishes exactly
   that archive as `ghcr.io/jfxdev/trickstarr:<version>`, with SBOM, provenance and a release on GitHub. Then it moves
   `latest`.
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
| Everything | A ruleset protects `main` and requires every check of a pull request                               |
| Everything | The environment `release` exists, admits only `main`, and waits for nobody                         |
| Everything | `release/blockers.json` has nothing for the target, in the commit and on main                      |
| Everything | Every gate has passed for the commit                                                               |
| The image  | A ruleset keeps tags such as `2026.12.26.1` from being changed or deleted                          |
| The image  | `check:browser --strict` passes, and the image with its version passes the smoke test and the scan |
| A package  | It is not `private`, and npm knows it already                                                      |

### Set up once

Only the maintainer can do this.

The commands need the [GitHub CLI](https://cli.github.com/), signed in as an administrator of the repository, and run in
a checkout of it. Everything can also be set in the web interface; a ruleset with _Settings, Rules, Rulesets, New ruleset,
Import a ruleset_ and the same file.

1. **Protect main** with [`release/rulesets/main.json`](../release/rulesets/main.json):

   ```sh
   gh api --method POST repos/jfxdev/trickstarr/rulesets --input release/rulesets/main.json
   ```

   It asks for a pull request with resolved conversations and for the six checks that every pull request has, and blocks
   force pushes and deletion. Nobody can bypass it, including you. It asks for no approval, because you cannot approve
   your own pull request; with a second maintainer, raise `required_approving_review_count` to 1 and turn on
   `require_code_owner_review`. _Torznab applications_ is not required, because it only runs for some changes and would
   be waited for forever. Rebasing is not offered: each of its commits would be due for a release. Classic branch
   protection does not open the gate.

2. **Protect the versions** with [`release/rulesets/release-tags.json`](../release/rulesets/release-tags.json):

   ```sh
   gh api --method POST repos/jfxdev/trickstarr/rulesets --input release/rulesets/release-tags.json
   ```

   Tags that begin with a digit can be created, but never moved or deleted. Do not restrict creation, or the workflow
   cannot create them. The gate also accepts the patterns `refs/tags/*` and _All tags_, but no excluded tags.

3. **Environment** `release`, for `main` only, without reviewers or a wait timer:

   ```sh
   gh api --method PUT repos/jfxdev/trickstarr/environments/release \
     -F 'deployment_branch_policy[protected_branches]=false' \
     -F 'deployment_branch_policy[custom_branch_policies]=true'
   gh api --method POST repos/jfxdev/trickstarr/environments/release/deployment-branch-policies \
     -f name=main -f type=branch
   ```

   In the web interface this is _Selected branches and tags_. _Protected branches only_ is refused, because it admits
   every protected branch.

4. **Immutable releases.** The workflow adds all files before it publishes a release, so it works with them:
   `gh api --method PUT repos/jfxdev/trickstarr/immutable-releases`.
5. **Actions:** the token may only read by default. The workflows ask for what they need:

   ```sh
   gh api --method PUT repos/jfxdev/trickstarr/actions/permissions/workflow \
     -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
   ```

6. **Placeholders on npm:** step 1 [below](#the-first-version-on-npm).
7. **Clear the blockers of the image:** settle [the browser](licensing.md#chrome-headless-shell-not-permitted-as-far-as-we-can-tell),
   [the base image](licensing.md#ubuntu-modified-versions-need-approval-or-a-rebuild) and
   [the source code](licensing.md#source-code-of-the-packages), and remove their entries from `release/blockers.json` in a
   pull request, each with its evidence. The packages do not wait for this.
8. **Trusted publishers on npm:** steps 2 and 3 below. **Only when nothing else is left,** because they expire after two
   days without a release.
9. **Close #9 as completed.** The next run of _Release_, at the latest after an hour, publishes what has no blocker.
10. **GHCR:** after the first release, make the package `trickstarr` public. Check that it is linked to this repository.

Then look at the result:

```sh
gh api repos/jfxdev/trickstarr/rules/branches/main --jq '.[].type'
gh api repos/jfxdev/trickstarr/rulesets --jq '.[] | [.id, .target, .enforcement, .name] | @tsv'
gh api repos/jfxdev/trickstarr/rulesets/<id> --jq .bypass_actors    # has to be [] for both
gh api repos/jfxdev/trickstarr/environments/release/deployment-branch-policies --jq '.branch_policies[].name'
gh api repos/jfxdev/trickstarr/immutable-releases --jq .enabled
pnpm check:release
```

The gate cannot see bypass lists or whether immutable releases are on. Check these yourself.

**Watch the first release of a commit that changes a workflow file.** The pipeline tags commits with the token of the
workflow. Whether GitHub lets that token tag such a commit is not verified. If it refuses, nothing is reserved or
released, and the run says so.

#### The first version on npm

A [trusted publisher](https://docs.npmjs.com/trusted-publishers) can only be added to a package that
[exists](https://docs.npmjs.com/cli/v11/commands/npm-trust), so the pipeline cannot publish the first version of anything.
A person makes both packages once, as an owner of the npm organization `trickstarr`, with two-factor authentication and
npm 11.15 or later (`npm install --global npm@^11.15.0`, then `npm login`).

1. **Make placeholders,** at any time. They also keep the names. They are deliberately not real versions, because these
   have to come from the pipeline, with provenance:

   ```sh
   for name in sdk provider-testing; do
     (cd "$(mktemp -d)" &&
       echo "{\"name\": \"@trickstarr/$name\", \"version\": \"0.0.0\", \"description\": \"Placeholder\"}" > package.json &&
       npm publish --access public --tag placeholder)
   done
   ```

2. **Trust the workflow, right before the first release.** npm forgets a new trusted publisher
   [after two days](https://docs.npmjs.com/trusted-publishers#trusted-publisher-configuration-expiry) if nothing was
   published with it. `--allow-publish` is necessary: without it, npm only accepts versions that a person approves later.

   ```sh
   for name in sdk provider-testing; do
     npm trust github "@trickstarr/$name" --repo jfxdev/trickstarr --file release.yml --env release --allow-publish
   done
   ```

   In the web interface: _Settings, Trusted Publisher, GitHub Actions_ with user `jfxdev`, repository `trickstarr`,
   workflow `release.yml`, environment `release`, and _npm publish_ as an allowed action. npm does not check any of this
   until the first release, so compare every letter, also with `npm trust list @trickstarr/sdk`.

3. **If the two days are over:** `npm trust list <package>`, `npm trust revoke --id <id> <package>`, and step 2 again.
4. **After the first real versions,** choose _Settings, Publishing access, Require two-factor authentication and disallow
   tokens_ for both packages, which does not concern the workflow, and run
   `npm deprecate @trickstarr/sdk@0.0.0 Placeholder`, and the same for the toolkit.

### When something goes wrong

Look at the summary of the latest run of _Release_: it lists every commit without a complete release and the reason.

| What it says                                                                            | What to do                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failed its checks`                                                                     | Run the failed jobs of its _Candidate_ again if it was a coincidence. Otherwise fix it in a new commit                                                                                      |
| `waiting for its checks`, `without checks`                                              | Nothing. Missing checks are started after an hour                                                                                                                                           |
| `incomplete`                                                                            | Nothing. The next run finishes it, at the latest after an hour                                                                                                                              |
| `given up` (three failed attempts; a time limit and a run cancelled by hand count, too) | Fix the cause, then start _Release_ with the full SHA as `commit`                                                                                                                           |
| `held by its own blockers`                                                              | Nothing. A later commit without the blocker is released                                                                                                                                     |
| `The tag … was not made by a release`                                                   | Find out who made it. Its number is skipped                                                                                                                                                 |
| `… in the registry, not …`                                                              | Somebody changed a version in GHCR. Find out who, and delete the wrong tag. The next run puts the right image back, unless the commit is `given up`: then start _Release_ with its full SHA |
| `ENEEDAUTH` from npm                                                                    | The trusted publisher is missing, has expired or differs in a letter. See [above](#the-first-version-on-npm)                                                                                |
| `npm has other content as …`                                                            | That version was published from elsewhere. Raise the version of the package                                                                                                                 |

- **Withdraw a release:** versions do not change, so revert the commit. The next release becomes `latest`. Until then,
  operators can pin the version before it. To stop all releases at once, disable the workflow _Release_ or add a blocker.
- **Roll back an instance:** set `TRICKSTARR_IMAGE` to an earlier version or digest. See
  [Plugin management](plugin-management.md) for what a downgrade means for `/data`.
- GitHub turns schedules off in repositories without activity for 60 days. The next push starts releases anyway.

### Verify a release

```sh
gh attestation verify oci://ghcr.io/jfxdev/trickstarr:<version> --repo jfxdev/trickstarr
docker buildx imagetools inspect ghcr.io/jfxdev/trickstarr:<version> --format '{{ json .SBOM }}'
git cat-file -p <version>    # commit and digest
npm audit signatures         # where the packages are installed
```

### Compatibility

The notes of each release name the SDK of its server. The [table in ADR 008](adr/008-compatibility.md#compatibility-matrix)
says what fits together.
