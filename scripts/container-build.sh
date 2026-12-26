#!/usr/bin/env bash
# Builds the image into an OCI archive, with an SBOM and provenance. The same commit gives the same
# image digest. Usage: scripts/container-build.sh <archive.tar> [docker buildx build options]
set -euo pipefail

BUILDKIT='moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c'
SBOM_GENERATOR='docker/buildkit-syft-scanner:1.9.0@sha256:e930c2697be77cb7271d316ecfa78768b5eac73de3b16018ed38eb0ea0b5a7cb'

archive=${1:?Usage: container-build.sh <archive.tar> [options]}
shift
cd "$(dirname "$0")/.."

builder=${TRICKSTARR_BUILDER:-trickstarr}
docker buildx inspect "$builder" > /dev/null 2>&1 ||
  docker buildx create --name "$builder" --driver docker-container --driver-opt "image=$BUILDKIT"

SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
export SOURCE_DATE_EPOCH

# Never pass a secret as a build argument: provenance records all of them.
docker buildx build \
  --builder "$builder" \
  --build-arg "VERSION=$(node -p 'require("./apps/server/package.json").version')" \
  --build-arg "REVISION=$(git rev-parse HEAD)" \
  --sbom "generator=$SBOM_GENERATOR" \
  --provenance mode=max \
  --output "type=oci,dest=$archive,rewrite-timestamp=true" \
  --progress plain \
  "$@" .
