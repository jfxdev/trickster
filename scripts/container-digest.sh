#!/usr/bin/env bash
# Prints the digest of the image in an OCI archive, without its attestations, which hold build times.
# Usage: scripts/container-digest.sh <archive.tar>
set -euo pipefail

archive=${1:?Usage: container-digest.sh <archive.tar>}
index=$(tar -xOf "$archive" index.json | jq -r '.manifests[0].digest')
tar -xOf "$archive" "blobs/sha256/${index#sha256:}" | jq -r --arg digest "$index" '
  if .manifests then .manifests[] | select(.platform.os != "unknown").digest else $digest end'
