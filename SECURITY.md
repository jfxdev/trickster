# Security policy

## Report a vulnerability

**Please do not open a public issue.** Use [_Report a vulnerability_](https://github.com/jfxdev/trickstarr/security/advisories/new)
on the _Security_ tab of this repository. Only the maintainer and you can read it. If GitHub does not offer that button,
open an issue that asks for a private way to report something, without any details.

Useful are the version (`docker inspect` shows it in the label `org.opencontainers.image.version`), what an attacker needs
and gets, and the steps to repeat it. **Leave out** your password, API key, cookies, signed addresses and names of sources.

One person maintains Trickstarr in their free time, so there is no promise of a time to answer. You will be named in the
advisory unless you do not want that.

## Supported versions

Only the newest release gets fixes, as a new release. Nothing is fixed in older versions, and versions never change. So
update, or [pin a version](docs/supply-chain.md#when-something-goes-wrong) only for as long as you have to.

The same is true for the newest version of `@trickstarr/sdk` and `@trickstarr/provider-testing` on npm.

## What counts

- **Yes:** the server, its API and web UI, the sandbox and the network rules of the scraper, the check of plugin files before
  they are loaded, the SDK, the container image, and how releases are made.
- **No, on purpose:** what a plugin can do once it is loaded. [Plugins run inside the server and are not
  sandboxed](docs/adr/010-plugin-format.md). Report a problem in a plugin to its author.
- **Known problems in Debian or npm packages:** the [scans](docs/supply-chain.md#what-is-checked) find these. A report helps if
  you can show that one is reachable in Trickstarr, or that a release lacks a fix that Debian has.

[Network security](docs/adr/006-network-security.md) and [Supply chain](docs/supply-chain.md) describe what is protected and
how, and how to check where a release comes from.
