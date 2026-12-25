# Example of an external provider

A complete provider project outside the workspace. `pnpm test:pack` copies it to a temporary directory, builds
it against the packed SDK, runs the packed conformance checks and then takes the bundle through the whole server:
[`external-acceptance.mjs`](../support/external-acceptance.mjs).

- **Source:** none. `files.external.example` does not exist, and everything it "answers" is in `fixtures/`.
- **Scope:** movies, two on a page, and torrent metadata.
- **Fixtures:** invented for this repository, under its license. `reel.torrent` describes two synthetic files that
  exist nowhere (170,000 bytes counting up modulo 251, and the text "synthetic"), and was written by libtorrent
  2.1.3 as a hybrid of BitTorrent versions 1 and 2. It names no tracker.

[External providers](../../docs/external-providers.md) explains how to write, build and install one.
