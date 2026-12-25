# Licensing of the distributed artifacts

Trickster's own code is MIT licensed. This page covers what the container image and the npm packages
carry besides it. It records what was checked and is not legal advice.

## Container image

| Component                                           | License                                         | Where its text is in the image             |
| --------------------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| Trickster                                           | MIT                                             | `/licenses/LICENSE`                        |
| Node.js and what it bundles                         | MIT and others                                  | `/licenses/node/LICENSE`                   |
| npm packages                                        | MIT, ISC, BSD-3-Clause, Apache-2.0, MPL-2.0     | `LICENSE` in each package, `node_modules/` |
| Ubuntu packages                                     | Various, mostly LGPL, MIT and BSD               | `/usr/share/doc/<package>/copyright`       |
| Chrome Headless Shell                               | Chromium's open source licenses. **See below.** | Next to the binary, in `/opt/browsers/`    |
| EasyList and EasyPrivacy, only if a build adds them | **See below**                                   | `/licenses/licensing.md` (this page)       |

`pnpm check:licenses` fails on any production npm package whose license is not on the reviewed list
in `scripts/check-licenses.mjs`.

`@ghostery/adblocker` and its helpers are MPL-2.0. They are shipped unmodified; their source is
published at <https://github.com/ghostery/adblocker> and <https://github.com/remusao/mono>.

## Chrome Headless Shell: confirmation needed

`playwright-core` 1.63 no longer uses a Chromium built by Playwright. It uses Google's _Chrome for
Testing_ headless shell. That archive contains:

- `LICENSE.headless_shell`, the open source notices of Chromium and its dependencies, which allow
  redistribution with the notice. The image keeps this file next to the binary.
- `ABOUT`, which says "Google Chrome. Copyright 2026 Google LLC. All rights reserved" and refers to
  Chrome's Terms of Service.

Nothing in the archive states that this binary may be passed on in someone else's public image.
Building the image for yourself downloads it from Google. **Publishing** the image passes it on, so
this must be settled first, and `release/blockers.json` holds publication until it is. The options:

1. Confirm that Google's terms allow it, and record the source here.
2. Leave the browser out of the published image and have the operator provision it, like the filter
   lists.
3. Ship a Chromium built from the open source tree by a distribution, and verify that build against
   the pinned `playwright-core`.

## EasyList and EasyPrivacy

The lists are **not in the image** by default.

- Both files name <https://easylist.to/pages/licence.html> as their license.
- Search results describe that page as offering GPL-3.0-or-later or CC BY-SA 3.0-or-later, crediting
  "The EasyList authors", for everything in the EasyList repository unless noted otherwise. The page
  itself **could not be opened** from the environment where this was prepared, so the terms are
  recorded as unverified.

Until someone has read that page and recorded the result here, an operator who wants the full lists
downloads them from their pinned source into a volume, which is not redistribution:

```sh
docker compose -f docker/compose.yaml run --rm filters
docker compose -f docker/compose.yaml restart trickster
```

The digests in `filters.lock.json` are checked after the download and again at every start. A file
that does not match stops the service. Without the lists a short list written for this project is
active, and the server says so in its log.

To bundle them in an image you build yourself, pass `--build-arg BUNDLE_FILTER_LISTS=true`. Anyone who
gives such an image to others takes on the terms of the license: under CC BY-SA, credit "The EasyList
authors", link the license, say whether the files were changed (these are not), and offer the lists
under the same license.

## npm packages

`@trickster/sdk` and `@trickster/provider-testing` contain only code from this repository and include
its MIT license. Their dependencies are installed from the registry, not bundled. A plugin bundle
**does** include its dependencies, so its author is responsible for their notices.
