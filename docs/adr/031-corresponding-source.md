# ADR 031: source code next to the image

Status: accepted (issue #8). Extends the releases of [ADR 030](030-continuous-release.md).

## Context

The image contains 182 packages of Debian and 10 npm packages under the MPL-2.0. More than half of the Debian packages
mention a license of the GNU project. Whoever passes on their binaries has to offer the exact source code
([what the licenses say](../licensing.md#what-the-licenses-ask-for)). It has to be there for every release, without anybody
thinking of it, and for as long as the image is.

On 2026-12-26 this was 1.5 GB in 628 files. Chromium alone is 690 MB. Most releases have the packages of the one before.

## Decision

**All of it, not only what is under a copyleft license.** The source of every Debian package is offered. The licenses of a
package are in a text for people, often a dozen for one package. A program that decides from it which ones need their
source would be wrong some day, and leaving out the others would save little.

**Exact versions, from the image itself.** The job that builds the image reads the database of `dpkg` in it. From that
follow the source packages, also for rebuilds (`0.19.0-3+b8` comes from `0.19.0-3`) and for what Debian names in
`Built-Using` and `Static-Built-Using`: `tini` contains parts of an older C library than the one in the image. apt of the
image then asks the same dated archive for its index of sources and checks the signature of Debian. The result has to
agree with the SBOM, which another program made. For npm packages, `release/npm-sources.json` records the commit and the
SHA-256 of its archive, because npm has only their compiled files.

If anything is missing, the image is not accepted. This runs for every pull request and takes seconds, because nothing is
downloaded but the index.

**One OCI artifact in the repository of the image,** `ghcr.io/jfxdev/trickstarr:<version>-source`. Its layers are the files
of the source packages as Debian publishes them. So the digest of the artifact follows from the signed index, before
anything is downloaded, and that has three effects:

- Whether the source is there already is one question to the registry. If it is, nothing is downloaded or uploaded.
- The same packages have the same digest, in every release and in every attempt.
- A file with other content does not fit, wherever it comes from.

The artifact says nothing about the version or commit of Trickstarr. What belongs together is in the tag in Git, which
names the digests of the image and of the source. A list with the origin of every file, and the checksums, are also part
of the release on GitHub.

**The source comes first.** It is uploaded before the image, and gets its tag before the image does. `reserve` and `complete`
refuse to go on without it. So there is no moment at which somebody can get an image and not its source, whichever step a
run ends after.

**The job that publishes runs nothing from the image.** It gets the list from the job that built the image, and only
downloads and uploads files with these digests.

**Older releases are watched.** Every run looks at the tags. If a version has lost its source, it is reported and repaired,
as [ADR 030](030-continuous-release.md) does with `latest`.

## Alternatives

- **A link to Debian.** Enough for the GPL-3.0, but not for the GPL-2.0, which asks for the same place. It would also make
  others responsible for what we have to keep.
- **A written offer for three years.** Somebody would have to answer requests, also after the end of the project.
- **The source inside the image.** Beyond doubt, but the image would grow from 320 MB to 1.9 GB for everybody.
- **An image with the source, for `docker pull` and `docker cp`.** Needs archives around the files, whose digests are only
  known after downloading everything. One layer for each package would be more than Docker can mount, and one layer for all
  would be uploaded again for each change. The artifact can be downloaded with `oras`, `skopeo` or `curl`.
- **Files of the release on GitHub.** Another place than that of the image, and 1.5 GB again for every release.
- **`apt-get source` while the image is built.** Fits Debian, but downloads everything for each pull request.

## Consequences

- A release with a new package takes a minute or two longer. The other ones take seconds longer.
- GHCR grows with every update of Chromium by about 700 MB. Files that did not change are stored once.
- Deleting something in GHCR needs care: [one artifact belongs to many versions](../supply-chain.md#keep-the-source-code).
- That Debian names everything that was linked in statically is Debian's responsibility. It does so by its policy, and we
  cannot check it.
- An update of an MPL package needs its new commit in `release/npm-sources.json`. The image is not accepted before.
