# Supply chain and releases

Nothing has been published. Publication is blocked until final acceptance (issue #9).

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

| Check                                                                  | When                                 | On a finding |
| ---------------------------------------------------------------------- | ------------------------------------ | ------------ |
| `pnpm audit` on production (moderate) and all (high) packages          | Every change, weekly                 | Fails        |
| `pnpm check:licenses`                                                  | Every change, weekly                 | Fails        |
| `pnpm check:packages`, `pnpm test:pack`                                | Every change, weekly                 | Fails        |
| Trivy on the image: fixable HIGH and CRITICAL, and secrets             | Every change, weekly                 | Fails        |
| Smoke test, with a planted secret that must not reach the image or log | Every change, weekly                 | Fails        |
| `pnpm check:browser`                                                   | Every change, weekly; before release | Warns; fails |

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

## Browser advisories: upgrade needed

As of 2026-12-25 `playwright-core` 1.63.0 pins Chromium 153.0.8010.12, while Chrome stable is
159.0.8154.112. Chrome's December update alone lists 236 security fixes, 22 of them critical. **This
image must not be exposed to untrusted pages in production before the upgrade.** There is no advisory
for `playwright-core` itself.

1.66.1, with Chromium 161.0.8219.4, was tried in a separate copy that includes the egress proxy of
issue #24: the 393 server tests, the type check and the container smoke test pass without any other
change. The upgrade is left to a pull request of its own, because it changes a shared dependency and the
lockfile.

## Build and test an image

```sh
scripts/container-build.sh image.tar
skopeo copy oci-archive:image.tar docker-daemon:trickster:local
node scripts/container-smoke.mjs trickster:local
```

`docker compose build` is enough to run it; the script adds the pinned BuildKit, SBOM and provenance.

## Release

`release.yml` has two modes. Started by hand it is a rehearsal: it lists what blocks a release, builds
and tests everything, and publishes nothing. A tag publishes one target:

| Tag                           | Publishes                                                             |
| ----------------------------- | --------------------------------------------------------------------- |
| `v<version>`                  | `ghcr.io/jfxdev/trickster:<version>`, amd64, with SBOM and provenance |
| `sdk-v<version>`              | `@trickster/sdk`                                                      |
| `provider-testing-v<version>` | `@trickster/provider-testing`, after the SDK it depends on            |

Exactly the archive and tarballs that were tested are uploaded. Only the publishing job can write. The
image goes out with the workflow's own token. The packages use npm trusted publishing, so there is no
npm token to leak.

A tag publishes only if `scripts/release-gate.mjs` confirms **all** of this; what it cannot confirm
counts as a blocker:

- the tag is the current version of its target, and its commit is on `main`;
- issue #9 is closed as completed;
- the `release` environment requires a reviewer;
- `release/blockers.json` lists nothing for the target;
- a package is no longer marked `private`;
- for the image, `check:browser --strict` passes.

`pnpm check:release` shows the current state.

### Before the first release

1. Finish issues #7 and #9, and upgrade the browser.
2. Settle the [Chrome Headless Shell terms](licensing.md#chrome-headless-shell-confirmation-needed).
3. **Choose an npm scope.** The `trickster` organization on npm exists and belongs to someone else, so
   `@trickster/*` cannot be published. Either obtain it or rename the packages. A rename changes the
   public contract and needs an ADR. GitHub's npm registry only accepts the owner's scope, `@jfxdev`.
4. In the repository settings, create the `release` environment with a required reviewer and allow only
   the three tag patterns. Protect those tags with a ruleset.
5. On npm, configure `release.yml` and the `release` environment as trusted publisher of both packages.
   Check first whether npm needs the package to exist for that; if so, the first version needs another
   way in.
6. Remove `private` from both packages, and the resolved entries from `release/blockers.json`.
7. After the first image, make the GHCR package public.

### Verify a release

```sh
gh attestation verify oci://ghcr.io/jfxdev/trickster:<version> --repo jfxdev/trickster
docker buildx imagetools inspect ghcr.io/jfxdev/trickster:<version> --format '{{ json .SBOM }}'
npm audit signatures
```

### Compatibility

The [matrix in ADR 008](adr/008-compatibility.md#compatibility-matrix) relates server and SDK versions.
Update it with every minor release.
