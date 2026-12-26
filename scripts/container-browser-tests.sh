#!/usr/bin/env bash
# Runs the browser tests of the scraper inside an image, with the browser that is in it. Playwright does not test
# Debian's Chromium, so this does. Needs the installed workspace. Usage: scripts/container-browser-tests.sh <image>
set -euo pipefail

image=${1:?Usage: container-browser-tests.sh <image>}
cd "$(dirname "$0")/.."
# The tests make certificates. The image has the library for that, but not the program.
node=$(sed -n 's/^FROM \(node:.*\) AS toolchain$/\1/p' Dockerfile)
docker build --quiet --tag "$image-browser-tests" - << EOF
FROM $node AS tools
FROM $image
COPY --from=tools /usr/bin/openssl /usr/bin/openssl
COPY --from=tools /etc/ssl/openssl.cnf /etc/ssl/openssl.cnf
USER root
RUN mkdir -p /usr/lib/ssl && ln -sf /etc/ssl/openssl.cnf /usr/lib/ssl/openssl.cnf
USER 10001:10001
EOF
docker run --rm --network none --read-only --tmpfs /tmp:exec,mode=1777 --cap-drop ALL \
  --security-opt no-new-privileges --security-opt seccomp=docker/seccomp.json \
  --volume "$PWD:/repository:ro" --workdir /repository --env CI=true --entrypoint node \
  "$image-browser-tests" node_modules/vitest/vitest.mjs run --project node --configLoader runner --no-cache \
  apps/server/tests/network/browser
