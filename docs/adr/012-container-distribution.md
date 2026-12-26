# ADR 012: container image and distribution

Status: accepted (issue #8)

## Context

Trickstarr is deployed as one container on hardware its operator owns, and opens hostile pages in a
browser. Nobody but the operator watches it. The image must be small enough, reproducible, and safe
without tuning, and nothing may be published before final acceptance (issue #9).

## Decision

**Base.** Debian 13, slim, with packages from a dated archive snapshot, because the browser is a package of Debian and
needs its libraries. The Node.js binary is copied from the official image, which has the same base. Node.js 26 is the
baseline: active LTS, and what `.node-version` names.

**Browser.** Debian's `chromium-headless-shell`, in one exact version. A link leads the locked `playwright-core` to it,
so the server starts it like the one Playwright would download. [Below](#the-browser) is why.

**Sandbox.** User 10001, no capabilities, no new privileges, read-only file system, and Docker's default
seccomp profile plus permission for user, PID and network namespaces and `chroot`. The smoke test
checks that every renderer is in its own PID namespace with its own seccomp filter, and that the
browser refuses to start under the default profile.

**Init.** `tini` is part of the image, so processes are reaped even without `docker run --init`.

**Reproducible.** Pinned inputs, a pinned BuildKit, and timestamps set to those of the commit.

**Filter lists.** The pinned EasyList and EasyPrivacy are in the image, which their license allows with
the notice in [licensing.md](../licensing.md). Digests are checked during the build and at every start.

**Publishing fails closed.** One gate checks the acceptance issue, the protection of the repository and a recorded list
of blockers. Tested artifacts are published as they are, not rebuilt. Since [ADR 030](030-continuous-release.md) this
happens for every commit on main, without a reviewer.

**Source code.** The exact source of all packages is published next to the image, before it
([ADR 031](031-corresponding-source.md)).

**Architectures.** Only amd64 is supported and can be built. CI used to evaluate arm64 in a job that was
allowed to fail; that was removed to keep the MVP to what it ships. arm64 is planned for after the MVP
([issue #38](https://github.com/jfxdev/trickstarr/issues/38)): it needs a pinned browser, a mandatory
CI job, and publishing both.

## The browser

The image first had Google's _Chrome for Testing_ headless shell, on Ubuntu 24.04. Whether that may be passed on in a
public image could not be established ([licensing](../licensing.md#why-not-googles-build)). The maintainer approved
Debian's build instead on 2026-12-26. Each browser was tried in the same image on amd64 with 4 CPUs. All three passed the
container smoke test, with the sandbox on, and all 69 browser tests of the scraper.

|                                              | Debian's build (chosen)                    | Chrome for Testing      | Snapshot of the Chromium project                    |
| -------------------------------------------- | ------------------------------------------ | ----------------------- | --------------------------------------------------- |
| Version                                      | 156.0.8078.159                             | 161.0.8219.4            | 161.0.8219.0, revision 1771710                      |
| Right to pass it on                          | In `main`, with a `copyright` file         | Not established         | Chromium's licenses, but the archive has no notices |
| Security fixes                               | Debian's security team, every 1 to 2 weeks | One build per milestone | None: builds of the main branch                     |
| Seen by the scan and the SBOM                | Yes                                        | No                      | No                                                  |
| What Playwright tests                        | No, five milestones older                  | Yes                     | Nearly                                              |
| Image, compressed / unpacked                 | 317 / 847 MB                               | 317 / 849 MB            | 314 / 924 MB                                        |
| Start of the service                         | 2.0 s                                      | 2.2 s                   | 2.2 s                                               |
| Container with two pages                     | 561 MiB                                    | 472 MiB                 | 470 MiB                                             |
| HIGH and CRITICAL problems without a fix yet | 74                                         | 0                       | 0                                                   |

Sizes and times are from single runs. The last row is what Trivy says about the packages of the system on that day, and
the two distributions rate and list problems differently, so it compares the bases only roughly. None of the 74 is in
Chromium, and none has an update. The snapshot does not work on its own: it needed files of the full Chromium.

What follows from the choice:

- Playwright does not test this pair. So CI runs the browser tests of the scraper a second time, inside the image and with
  its browser. They decide whether an upgrade of either side is possible.
- Debian stays on a milestone for longer than Chrome does, so a page may meet an older browser. It gets the security
  fixes in the meantime.
- `check:browser` no longer compares milestones. It asks Debian's archive whether the image has missed an update.

## Alternatives

- **Microsoft's Playwright image.** Maintained, but contains three browsers and development tools, and
  runs as root by default.
- **Distroless or Alpine.** Smaller, but the browser needs glibc and some 40 libraries. LLVM, which Mesa
  pulls in, is the largest package in the image, but removing it would break package dependencies.
- **Playwright's published seccomp profile.** Allows every kind of namespace and `setns`, and is based
  on an older default.
- **Let the operator download the filter lists.** Avoids the license notice, but most would run without
  them, and a volume of old lists would stop the service after an upgrade that changes the digests.
- **`SYS_ADMIN` or `--no-sandbox`.** Common advice, and gives up what protects the host.

## Consequences

- Operators must pass the seccomp profile. Without it everything but browser rendering works.
- Security updates need a change here: a newer snapshot with its Chromium, base image or `playwright-core`. The browser is
  updated often, and a release waits for that once an update is a week old.
- Docker secrets, the Compose profile for Redis and what is kept are described in
  [ADR 007](007-configuration-and-persistence.md).
