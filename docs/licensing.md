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

`BSD-2-Clause` is the license of `entities`, which the compiler of Vue uses while building. It is not part of the
bundle or the image.

`BlueOak-1.0.0` is a permissive license, used by helpers of `@fastify/static` (`glob`, `minimatch`, `lru-cache`
and others). It asks that whoever gets a copy also gets its text or a link to it: <https://blueoakcouncil.org/license/1.0.0>.

## Chrome Headless Shell: confirmation needed

`playwright-core` no longer uses a Chromium built by Playwright. It uses Google's _Chrome for
Testing_ headless shell. That archive contains:

- `LICENSE.headless_shell`, the open source notices of Chromium and its dependencies, which allow
  redistribution with the notice. The image keeps this file next to the binary.
- `ABOUT`, which says "Google Chrome. Copyright 2026 Google LLC. All rights reserved" and refers to
  Chrome's Terms of Service.

Nothing in the archive states that this binary may be passed on in someone else's public image.
Building the image for yourself downloads it from Google. **Publishing** the image passes it on, so
this must be settled first, and `release/blockers.json` holds publication until it is. The options:

1. Confirm that Google's terms allow it, and record the source here.
2. Leave the browser out of the published image and have the operator provision it.
3. Ship a Chromium built from the open source tree by a distribution, and verify that build against
   the pinned `playwright-core`.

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

## npm packages

`@trickstarr/sdk` and `@trickstarr/provider-testing` contain only code from this repository and include
its MIT license. Their dependencies are installed from the registry, not bundled. A plugin bundle
**does** include its dependencies, so its author is responsible for their notices.
