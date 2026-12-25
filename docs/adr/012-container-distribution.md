# ADR 012: container image and distribution

Status: accepted (issue #8)

## Context

Trickster is deployed as one container on hardware its operator owns, and opens hostile pages in a
browser. Nobody but the operator watches it. The image must be small enough, reproducible, and safe
without tuning, and nothing may be published before final acceptance (issue #9).

## Decision

**Base.** Ubuntu 24.04 with packages from a dated archive snapshot. Playwright supports it, and CI
already tests the scraper on it. The Node.js binary is copied from the official image. Node.js 26 is
the baseline: active LTS, and what `.node-version` names.

**Browser.** Only the headless shell, downloaded from Google's bucket with a pinned digest. Playwright's
installer would fetch the same file without checking one. The build fails if the version is not the one
the locked `playwright-core` drives.

**Sandbox.** User 10001, no capabilities, no new privileges, read-only file system, and Docker's default
seccomp profile plus permission for user, PID and network namespaces and `chroot`. The smoke test
checks that every renderer is in its own PID namespace with its own seccomp filter, and that the
browser refuses to start under the default profile.

**Init.** `tini` is part of the image, so processes are reaped even without `docker run --init`.

**Reproducible.** Pinned inputs, a pinned BuildKit, and timestamps set to those of the commit.

**Filter lists.** The pinned EasyList and EasyPrivacy are in the image, which their license allows with
the notice in [licensing.md](../licensing.md). Digests are checked during the build and at every start.

**Publishing fails closed.** One gate checks the acceptance issue, a reviewed environment and a
recorded list of blockers. Tested artifacts are published as they are, not rebuilt.

**Architectures.** Only amd64 is supported. arm64 is built and smoke-tested natively by CI, in a job
that may fail; it passed when this was written. Supporting it means making that job mandatory, publishing both and changing this ADR.

## Alternatives

- **Microsoft's Playwright image.** Maintained, but contains three browsers and development tools, and
  runs as root by default.
- **Debian with its own Chromium.** Avoids the licensing question about Google's build and gets security
  updates faster, but it is not the build Playwright is tested with. It stays an option.
- **Distroless or Alpine.** Smaller, but the browser needs glibc and some 40 libraries. LLVM, which Mesa
  pulls in, is the largest package in the image, but removing it would break package dependencies.
- **Playwright's published seccomp profile.** Allows every kind of namespace and `setns`, and is based
  on an older default.
- **Let the operator download the filter lists.** Avoids the license notice, but most would run without
  them, and a volume of old lists would stop the service after an upgrade that changes the digests.
- **`SYS_ADMIN` or `--no-sandbox`.** Common advice, and gives up what protects the host.

## Consequences

- Operators must pass the seccomp profile. Without it everything but browser rendering works.
- Security updates need a change here: a newer snapshot, base image or `playwright-core`.
- Docker secrets, and ADR 007 on configuration and persistence, remain open in issue #8. So does the
  optional Redis profile, since the server has no Redis adapter.
