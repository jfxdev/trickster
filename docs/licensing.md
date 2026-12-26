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

`@ghostery/adblocker` and its helpers are MPL-2.0. They are shipped unmodified. npm has only their compiled files. The
source of the exact versions is [offered with the image](#get-the-source-code); it comes from
<https://github.com/ghostery/adblocker>, <https://github.com/ghostery/url-parser> and <https://github.com/remusao/mono>, at
the commits in `release/npm-sources.json`. **Whoever updates one of them must update the commit there, too.**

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

### What the licenses ask for

Read in the texts that Debian's `base-files` 13.8+deb13u8 puts into the image, in `/usr/share/common-licenses/`:

| License          | For passing on binaries by download                                                                                              | Met by                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| GPL-2.0, § 3     | "Equivalent access to copy the source code from the same place", with "the scripts used to control compilation and installation" | The source packages, in the repository of the image                                                |
| GPL-3.0, § 6d    | "Equivalent access to the Corresponding Source in the same way through the same place", for as long as the binaries are offered  | The same                                                                                           |
| LGPL-2.1, § 4, 6 | As the GPL-2.0. A program that uses the library must leave it replaceable, and say that it uses it                               | The same; shared libraries; this page                                                              |
| LGPL-3.0, § 4    | As the GPL-3.0 for the library, and the same for programs that use it                                                            | The same                                                                                           |
| MPL-2.0, § 3.2   | The source has to be available, and recipients have to be told how to get it                                                     | The same; this page                                                                                |
| All of these     | Their text and the copyright notices                                                                                             | `/usr/share/common-licenses/`, `/usr/share/doc/<package>/copyright`, `LICENSE` in each npm package |

A link to Debian is not enough: the GPL-2.0 has no rule for the server of a third party. The GPL-3.0 has one. No package
is under the AGPL: it is only named in the text of the MPL-1.1.

The rules of the GPL-3.0 for devices ("User Products", § 6) do not concern an image for download. Whoever sells a device
with Trickstarr on it has to look at them.

### Get the source code

**The source of every Debian package in the image, and of the npm packages under the MPL-2.0, is at
`ghcr.io/jfxdev/trickstarr:<version>-source`,** next to the image `ghcr.io/jfxdev/trickstarr:<version>`, at no charge and
without an account. The version is in the label `org.opencontainers.image.version` of the image. A local build has the
version `0.0.0-dev`, and whoever passes it on has to offer the source themselves.

```sh
oras pull ghcr.io/jfxdev/trickstarr:<version>-source   # 1.5 GB, see https://oras.land
sha256sum --check SHA256SUMS
dpkg-source --extract tini_0.19.0-3.dsc                # the package dpkg-dev
```

The files are those that Debian has published, with its patches and build scripts in `debian/`. `SOURCES.json` says which
one belongs to which package. How the image is put together from the packages is in the `Dockerfile`, in the tag of this
repository with the name of the version.

Without `oras`, `skopeo copy docker://ghcr.io/jfxdev/trickstarr:<version>-source dir:source` downloads the same files, named
after their SHA-256. For a single one, `curl` is enough. Its SHA-256 is in `trickstarr-<version>.sources.sha256` in the
[release](https://github.com/jfxdev/trickstarr/releases):

```sh
token=$(curl -s 'https://ghcr.io/token?scope=repository:jfxdev/trickstarr:pull' | jq -r .token)
curl -L -H "Authorization: Bearer $token" -o <file> https://ghcr.io/v2/jfxdev/trickstarr/blobs/sha256:<SHA-256>
```

**Whoever passes the image on,** for example in a registry of their own, has the same duties. Copy the tag with `-source` to the
same place: `skopeo copy --all docker://ghcr.io/jfxdev/trickstarr:<version>-source docker://<registry>/<name>:<version>-source`.

How this works, and how long the source is kept, is in [ADR 031](adr/031-corresponding-source.md) and in
[Supply chain](supply-chain.md#keep-the-source-code).

### What is not settled

**This holds back the image,** in `release/blockers.json`. The source is found, checked and uploaded by the release itself,
but these questions are about the law and not about the program. The maintainer has to decide them, with legal advice if
in doubt. Record the answers here, and remove the blocker in the same pull request.

1. **Is an artifact "equivalent access"?** It is in the same repository, without cost or account. But it is no image, and
   `docker pull` only takes it with newer versions of Docker (tried with 29.10). So some people need another free program
   for the source than for the image.
2. **Images of candidates.** GitHub lets everybody who is signed in download the image that CI has built for a commit, for
   7 days. Next to it is only the list with the addresses at Debian. Is a test result passed on in the sense of the
   licenses? If so, the artifacts have to go, or their source has to be next to them, too.
3. **Is Debian's record complete?** For what is linked into a package statically we rely on `Built-Using`. Chromium names
   nothing there, although parts of the Rust compiler's library are in it. Those are under permissive licenses.
4. **Patents,** for example on video formats in Chromium and its libraries, were not looked into.

### The browser

**The browser is Debian's `chromium-headless-shell`.** Its `copyright` file, read on 2026-12-26 for 156.0.8078.159-1~deb13u1,
puts Chromium under the BSD-3-Clause license, which allows redistribution in binary form with the notice, and lists the
licenses of what it contains. The image has that file. Some parts are under the LGPL, and its source is offered like that
of all packages.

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
