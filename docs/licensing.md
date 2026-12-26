# Licensing of the distributed artifacts

Trickstarr's own code is MIT licensed. This page covers what the container image and the npm packages
carry besides it. It records what was checked and is not legal advice.

## Container image

| Component                   | License                                                    | Where its text is in the image             |
| --------------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| Trickstarr                  | MIT                                                        | `/licenses/LICENSE`                        |
| Node.js and what it bundles | MIT and others                                             | `/licenses/node/LICENSE`                   |
| npm packages                | MIT, ISC, BSD-3-Clause, Apache-2.0, BlueOak-1.0.0, MPL-2.0 | `LICENSE` in each package, `node_modules/` |
| Bundled into the web UI     | MIT and ISC                                                | `/licenses/web/license.md`                 |
| Ubuntu packages             | Various, mostly LGPL, MIT and BSD                          | `/usr/share/doc/<package>/copyright`       |
| Chrome Headless Shell       | Chromium's open source licenses. **See below.**            | Next to the binary, in `/opt/browsers/`    |
| EasyList and EasyPrivacy    | CC BY-SA 3.0. **See below**                                | `/licenses/licensing.md` (this page)       |

`pnpm check:licenses` fails on any production npm package whose license is not on the reviewed list
in `scripts/check-licenses.mjs`.

`@ghostery/adblocker` and its helpers are MPL-2.0. They are shipped unmodified; their source is
published at <https://github.com/ghostery/adblocker> and <https://github.com/remusao/mono>.

The page at `/docs` is Swagger UI 5.34.0 (Apache-2.0, Copyright 2020-2021 SmartBear Software Inc.), unmodified.
`@fastify/swagger-ui` contains it but not its notices, so these are in [`licenses/swagger-ui`](licenses/swagger-ui),
copied from `swagger-ui-dist` 5.34.0, and in the image in `/licenses/swagger-ui/`. **Whoever updates
`@fastify/swagger-ui` must update them, too.**

The web UI contains Vue, Vue Router, PrimeVue 4 (all MIT) and icons of Lucide (ISC; some come from Feather, MIT). The
symbol of Trickstarr is Lucide's `VenetianMask`, unmodified except for its stroke width. The build collects the
notices of everything that is in the bundle. **PrimeVue 5 and later need a paid license** and must not be used;
`check:licenses` refuses them.

Verified on 2026-12-26 with the archives from the registry, whose integrity matches the lockfile: `primevue`,
`@primevue/core` and `@primevue/icons` 4.5.5, `@primeuix/styled` 0.7.4, `@primeuix/styles` 2.0.3, `@primeuix/utils`
0.6.4, Vue's packages and `vue-router` 5.7.7 each contain the MIT license, and `@lucide/vue` 1.96.0 the ISC license. The
`LICENSE.md` of `primevue` 5.0.0 is the commercial PrimeUI license.

`BSD-2-Clause` is the license of `entities`, which the compiler of Vue uses while building. It is not part of the
bundle or the image.

`BlueOak-1.0.0` is a permissive license, used by helpers of `@fastify/static` (`glob`, `minimatch`, `lru-cache`
and others). It asks that whoever gets a copy also gets its text or a link to it: <https://blueoakcouncil.org/license/1.0.0>.

## Chrome Headless Shell: confirmation needed

`playwright-core` no longer uses a Chromium built by Playwright. It uses Google's _Chrome for Testing_ headless shell.
Building the image for yourself downloads it from Google. **Publishing** the image passes it on, so the right to do that
must be settled first. `release/blockers.json` holds the image back until it is. That anyone can download the binary, or
that other projects publish it, grants no such right.

Checked on 2026-12-26, for version 161.0.8219.4 with the digest in the `Dockerfile`:

| Source                                                                        | What it says                                                                                                                                                                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LICENSE.headless_shell` in the archive                                       | Notices of Chromium and its dependencies. Opens with Chromium's BSD-3-Clause license, which allows redistribution in binary form with the notice. The image keeps this file |
| `ABOUT` in the same archive                                                   | "Google Chrome. Copyright 2026 Google LLC. All rights reserved", and refers to the terms at `chrome://terms`                                                                |
| [Chrome's additional terms](https://www.google.com/chrome/terms/), 2025-09-30 | Apply to "the executable code version of Chrome", on top of Google's general terms. Say nothing about passing it on. AVC video is licensed for personal, unpaid use only    |
| Google's general terms, <https://policies.google.com/terms>                   | **Not read:** could not be reached from where this was checked                                                                                                              |
| An official statement on redistributing Chrome for Testing                    | **None found**                                                                                                                                                              |

The two files in the archive contradict each other, and nothing from Google resolves it. So the right is **not
established**, and the blocker stays.

### Options

Each browser was put into the same image and tested on amd64 with 4 CPUs. All three passed the whole container smoke
test, with the sandbox on, and all 69 tests of the scraper's browser (`tests/network/browser*.test.ts`).

|                          | Now: Chrome for Testing | Debian's `chromium-headless-shell`         | Snapshot of the Chromium project                        |
| ------------------------ | ----------------------- | ------------------------------------------ | ------------------------------------------------------- |
| Version                  | 161.0.8219.4            | 156.0.8078.159                             | 161.0.8219.0, revision 1771710                          |
| Right to pass it on      | Not established         | In Debian `main`, with a `copyright` file  | Chromium's licenses, but **the archive has no notices** |
| Security fixes           | One build per milestone | Debian's security team, last on 2026-12-18 | None: builds of the main branch                         |
| What Playwright tests    | Yes                     | No, five milestones older                  | Nearly                                                  |
| Image, compressed        | 317 MB                  | 318 MB                                     | 314 MB                                                  |
| Image, uncompressed      | 849 MB                  | 847 MB                                     | 924 MB                                                  |
| Start of the service     | 2.2 s                   | 2.1 s                                      | 2.2 s                                                   |
| Container with two pages | 472 MiB                 | 558 MiB                                    | 470 MiB                                                 |
| Base image               | Ubuntu 24.04            | **Debian 13**, for its libraries           | Ubuntu 24.04                                            |

Sizes and times are from one run each, so small differences mean nothing. The archive of the snapshot does not work on its
own: `icudtl.dat` and other files came from the full Chromium of the same revision.

**Recommended: Debian's build,** unless Google confirms the terms. It is the only one with clear licenses _and_ security
updates. Trivy and the SBOM would see it as a package, too. It costs a different base image, about 90 MiB more memory, and
a browser that `playwright-core` is not tested with, so our own browser tests must carry that on each upgrade.
`check:browser` needs another rule: it compares milestones, and Debian is on an older one than Chrome's stable
release. Packages can be pinned by a time at `snapshot.debian.org`, as Ubuntu's are now.

The other ways: get Google's written confirmation and record it here, or leave the browser out of the published image and
have operators install it. The latter breaks the promise of one complete image that also starts offline.

This would be a different browser architecture, so **the maintainer decides**. Until then nothing about the browser changes.

## EasyList and EasyPrivacy

The image contains `easylist.txt` and `easyprivacy.txt` by **The EasyList authors
(<https://easylist.to/>)**, passed on under the
[Creative Commons Attribution-ShareAlike 3.0 Unported](https://creativecommons.org/licenses/by-sa/3.0/)
license. They are separate files in `/app/apps/server/assets/filters/vendor/`, byte for byte as
published in the `ghostery/adblocker` repository at the commit named in `filters.lock.json`, and they
stay under their own license. The MIT license of Trickstarr does not cover them.

Checked on 2026-12-25 at <https://easylist.to/pages/licence.html>, which both files name as their
license: unless noted otherwise, the contents of the EasyList repository are licensed under
GPL-3.0-or-later **and** CC BY-SA 3.0-or-later, and may be used under either, with "The EasyList authors
(https://easylist.to/)" credited where required. The page names EasyPrivacy among the lists this covers.
Other lists that the repository links to can have other terms; none of them is included.

Whoever passes on the image, or an image built on it, must keep this notice. Whoever changes the lists
must say so and offer the result under the same license.

The lists are not committed to this repository. Outside a container, `pnpm filters:fetch` downloads
them.

## Redis

Not part of the image. `docker/compose.yaml` names the official image of Redis 8 for an optional profile, and Docker
downloads it from Docker Hub for whoever turns that on. Redis 8 is offered under RSALv2, SSPLv1 or AGPL-3.0, which are
not permissive. Whoever passes Redis on, or offers it as a service, must check these.

## npm packages

`@trickstarr/sdk` and `@trickstarr/provider-testing` contain only code from this repository and include
its MIT license. Their dependencies are installed from the registry, not bundled. A plugin bundle
**does** include its dependencies, so its author is responsible for their notices.
