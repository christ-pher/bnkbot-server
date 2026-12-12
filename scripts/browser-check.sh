#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image="bnk-browser-additive:isolated"
tar -cf - Dockerfile.pi docker | docker build -t "$image" -f Dockerfile.pi -
docker run --rm --network none --init --shm-size 512m -v "$PWD/test/browser:/t:ro" "$image" bash /t/review.sh
docker run --rm --network none --init --shm-size 512m -v "$PWD/test/browser:/t:ro" "$image" bash /t/run.sh --general
if [[ -n "${1:-}" ]]; then BNK_DOCKER_IMAGE="$image" node scripts/browser-integration.mjs "$1"; fi
