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
| Debian packages             | Various, mostly LGPL, MIT and BSD. **See below**           | `/usr/share/doc/<package>/copyright`       |
| Chromium, a Debian package  | BSD-3-Clause and others. **See below**                     | `/usr/share/doc/chromium-headless-shell/`  |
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

## Debian packages and Chromium

Everything from Debian comes from the component `main`, which only takes software that may be passed on, changed or not,
under Debian's [Free Software Guidelines](https://www.debian.org/social_contract). The packages are unmodified. The
image keeps the `copyright` file of each and the texts in `/usr/share/common-licenses/`.

### Source code: not offered yet

**This holds back the image,** in `release/blockers.json`. Whoever passes on binaries under the GPL or LGPL has to offer
their exact source code, whatever the distribution. For a download the license texts in the image ask for this:

- **GPL-2.0, section 3:** access to the source "from the same place", or a written offer that is valid for three years. A
  link to Debian's server is not enough.
- **GPL-3.0, section 6d:** the server of a third party is enough, with "clear directions next to the object code", for as
  long as the binaries are offered.

The SBOM names every package with its version, and `https://snapshot.debian.org/package/<source package>/<version>/`
has the source of each. One way to meet both: publish the source packages next to the image in GHCR. They only
change with the packages of the image, so most releases would need no upload. Nothing does this yet.

### The browser

**The browser is Debian's `chromium-headless-shell`.** Its `copyright` file, read on 2026-12-26 for 156.0.8078.159-1~deb13u1,
puts Chromium under the BSD-3-Clause license, which allows redistribution in binary form with the notice, and lists the
licenses of what it contains. The image has that file. Some parts are under the LGPL, so the source has to be offered
for it, too. Patents, for example on video formats, were
not looked into.

### Why not Google's build

`playwright-core` would download Google's _Chrome for Testing_ headless shell, and the image had that before its first
release. It was replaced on 2026-12-26, because the right to pass it on is **not established**. That anyone can download it, or
that other projects publish it, grants no such right. Checked for version 161.0.8219.4:

| Source                                                                        | What it says                                                                                                 |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `LICENSE.headless_shell` in the archive                                       | Chromium's BSD-3-Clause license, and the notices of its dependencies                                         |
| `ABOUT` in the same archive                                                   | "Google Chrome. Copyright 2026 Google LLC. All rights reserved", and refers to the terms at `chrome://terms` |
| [Chrome's additional terms](https://www.google.com/chrome/terms/), 2025-09-30 | Apply to "the executable code version of Chrome". Say nothing about passing it on                            |
| Google's general terms, <https://policies.google.com/terms>                   | **Not read:** could not be reached from where this was checked                                               |
| An official statement on redistributing Chrome for Testing                    | **None found**                                                                                               |

Developers and CI still download it from Google for tests, which passes nothing on. **It must not get into the image
again** without written confirmation from Google that is recorded here. The comparison of the browsers is in
[ADR 012](adr/012-container-distribution.md#the-browser).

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
