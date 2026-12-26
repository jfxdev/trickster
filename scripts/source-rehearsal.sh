#!/usr/bin/env bash
# Uploads the source code of an image to a registry on this computer, the way release.yml does, and gets it back like
# somebody who asks for it. Usage: scripts/source-rehearsal.sh <sources.json>
# Needs Docker, skopeo, jq and dpkg-dev, and 4 GB of disk.
set -euo pipefail

REGISTRY='registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586'

SOURCES=$(realpath "${1:?Usage: source-rehearsal.sh <sources.json>}")
cd "$(dirname "$0")/.."
work=$(mktemp -d)
registry=$(docker run --detach --publish 127.0.0.1::5000 "$REGISTRY")
trap 'docker rm --force --volumes "$registry" > /dev/null; rm -rf "$work"' EXIT

IMAGE="localhost:$(docker port "$registry" 5000/tcp | sed 's/.*://')/trickstarr"
LAYOUT=$work/layout
GITHUB_OUTPUT=$work/output
export SOURCES IMAGE LAYOUT GITHUB_OUTPUT
until curl --silent --fail "http://${IMAGE%/*}/v2/" > /dev/null; do sleep 1; done

node scripts/release/cli.ts source
digest=$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT")
rm -r "$LAYOUT"

# A second run finds it there and downloads nothing.
node scripts/release/cli.ts source | tee "$work/second"
grep -q 'was there already' "$work/second"
test ! -e "$LAYOUT"

skopeo copy --quiet --src-tls-verify=false "docker://$IMAGE@$digest" "dir:$work/blobs"
mkdir "$work/files"
jq -r '.layers[] | [.digest[7:], .annotations["org.opencontainers.image.title"]] | @tsv' "$work/blobs/manifest.json" |
  while IFS=$'\t' read -r blob name; do mv "$work/blobs/$blob" "$work/files/$name"; done
cd "$work/files"
sha256sum --quiet --check SHA256SUMS
cmp SOURCES.json "$SOURCES"

# Every description of a package has all its files next to it, and they can be unpacked. The signatures are those of
# Debian's developers; what counts here is the one of the archive, which `inventory` has checked.
for description in *.dsc; do
  sed -n '/^Checksums-Sha256:/,/^[^ ]/s/^ \([0-9a-f]\{64\}\) [0-9]* \(.*\)$/\1  \2/p' "$description" |
    sha256sum --quiet --check
done
for description in tini_*.dsc glibc_*.dsc; do
  dpkg-source --no-check --extract "$description" "$work/${description%.dsc}" > /dev/null
  test -f "$work/${description%.dsc}/debian/rules"
done
echo "The source code can be used: $digest, $(ls | wc -l) files, $(du -sm . | cut -f1) MB"
