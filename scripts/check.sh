#!/usr/bin/env bash
set -euo pipefail
server="$(cd "$(dirname "$0")/.." && pwd)"
mobile="$(cd "${1:?Pass the mobile checkout directory}" && pwd)"
cd "$server"
node scripts/contracts.mjs "$mobile"
npm run typecheck
npm test
(cd push-relay && bun test)
(cd "$mobile" && npm run typecheck && npm run lint && npm test)
node scripts/integration.mjs "$mobile"
