#!/usr/bin/env bash
set -euo pipefail

# BNKBot Server 1-command updater (installed globally as `bnkbot-update`).
# Wrapped in main() so bash loads the full script into memory before `git pull`
# updates this file on disk (preventing byte-offset syntax errors during self-update).
#
# Usage:
#   bnkbot-update                       # pull code, install deps if changed, rebuild image if Dockerfile changed, restart daemon
#   bnkbot-update --rebuild-image       # force rebuild of bnk-pi-agent:latest Docker image
#   bnkbot-update --rebuild-containers  # also recreate running agent containers on the new image

main() {
  local SOURCE="${BASH_SOURCE[0]}"
  while [[ -L "$SOURCE" ]]; do
    local DIR
    DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
    SOURCE="$(readlink "$SOURCE")"
    [[ "$SOURCE" != /* ]] && SOURCE="${DIR}/${SOURCE}"
  done
  local SERVER_DIR
  SERVER_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"

  local FORCE_IMAGE=0
  local REBUILD_CONTAINERS=0
  local BRANCH=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --rebuild-image) FORCE_IMAGE=1 ;;
      --rebuild-containers) REBUILD_CONTAINERS=1 ;;
      --branch) BRANCH="$2"; shift ;;
      -h|--help)
        echo "Usage: bnkbot-update [--rebuild-image] [--rebuild-containers] [--branch <name>]"
        exit 0
        ;;
    esac
    shift
  done

  echo "==> Updating BNKBot Server in ${SERVER_DIR}"
  cd "${SERVER_DIR}"

  export BUN_INSTALL="${BUN_INSTALL:-${HOME}/.bun}"
  export PATH="${BUN_INSTALL}/bin:${PATH}"
  export NVM_DIR="${NVM_DIR:-${HOME}/.nvm}"
  # shellcheck disable=SC1091
  [[ -s "${NVM_DIR}/nvm.sh" ]] && source "${NVM_DIR}/nvm.sh"

  local JS_BIN
  JS_BIN="$(command -v bun || command -v node || true)"
  if [[ -z "$JS_BIN" ]]; then
    echo "ERROR: Neither bun nor node found in PATH."
    exit 1
  fi

  if [[ ! -d .git ]]; then
    echo "ERROR: ${SERVER_DIR} is not a git repository."
    exit 1
  fi

  local OLD_HEAD NEW_HEAD CHANGED_FILES=""
  OLD_HEAD="$(git rev-parse HEAD)"
  if [[ -n "$BRANCH" ]]; then
    git fetch origin "$BRANCH"
    git checkout "$BRANCH"
    git pull --ff-only origin "$BRANCH"
  else
    git pull --ff-only
  fi
  NEW_HEAD="$(git rev-parse HEAD)"

  if [[ "$OLD_HEAD" != "$NEW_HEAD" ]]; then
    CHANGED_FILES="$(git diff --name-only "$OLD_HEAD" "$NEW_HEAD")"
    echo "==> Updated ${OLD_HEAD:0:7} -> ${NEW_HEAD:0:7}"
  else
    echo "  [ok] Already on latest commit (${NEW_HEAD:0:7})"
  fi

  # 1. Reinstall dependencies if package.json / lockfile changed
  if echo "$CHANGED_FILES" | grep -qE '^(package(-lock)?\.json|bun\.lockb?)$'; then
    echo "==> Dependencies changed — installing..."
    if command -v bun >/dev/null 2>&1; then
      bun install
    elif [[ -f package-lock.json ]]; then
      npm ci --no-audit --no-fund
    else
      npm install --no-audit --no-fund
    fi
  fi

  # 2. Rebuild Docker image automatically if Dockerfile.pi or docker/ changed,
  #    or if the built image's bnk.docker_hash label is stale/missing (or --rebuild-image).
  local DESIRED_DOCKER_HASH BUILT_DOCKER_HASH=""
  DESIRED_DOCKER_HASH="$(git rev-parse HEAD:Dockerfile.pi HEAD:docker 2>/dev/null | sha256sum | awk '{print $1}' || true)"
  if command -v docker >/dev/null 2>&1; then
    BUILT_DOCKER_HASH="$(docker image inspect -f '{{index .Config.Labels "bnk.docker_hash"}}' bnk-pi-agent:latest 2>/dev/null || true)"
  fi
  local IMAGE_REBUILT=0
  if [[ "$FORCE_IMAGE" -eq 1 ]] \
    || echo "$CHANGED_FILES" | grep -qE '^(Dockerfile\.pi|docker/)' \
    || { [[ -n "$DESIRED_DOCKER_HASH" ]] && [[ "$BUILT_DOCKER_HASH" != "$DESIRED_DOCKER_HASH" ]]; }; then
    echo "==> Rebuilding Docker image bnk-pi-agent:latest..."
    local PREV_IMAGE_ID="" NEW_IMAGE_ID=""
    PREV_IMAGE_ID="$(docker image inspect -f '{{.Id}}' bnk-pi-agent:latest 2>/dev/null || true)"
    docker build --build-arg "BNK_DOCKER_HASH=${DESIRED_DOCKER_HASH}" -t bnk-pi-agent:latest -f Dockerfile.pi .
    if [[ -n "$PREV_IMAGE_ID" ]]; then
      NEW_IMAGE_ID="$(docker image inspect -f '{{.Id}}' bnk-pi-agent:latest 2>/dev/null || true)"
      if [[ -n "$NEW_IMAGE_ID" && "$NEW_IMAGE_ID" != "$PREV_IMAGE_ID" ]]; then
        docker tag "$PREV_IMAGE_ID" bnk-pi-agent:previous || true
      fi
    fi
    IMAGE_REBUILT=1
  fi

  # 3. Restart systemd daemon if installed
  local SUDO=""
  [[ "${EUID:-$(id -u)}" -ne 0 ]] && command -v sudo >/dev/null 2>&1 && SUDO="sudo"

  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files bnk-agentd.service 2>/dev/null | grep -q bnk-agentd.service; then
    echo "==> Restarting bnk-agentd.service..."
    $SUDO systemctl restart bnk-agentd.service
    sleep 1
    $SUDO systemctl --no-pager --lines=5 status bnk-agentd.service || true
  else
    echo "  [info] bnk-agentd.service not installed via systemd — restart your server process manually."
  fi

  # 4. Read port & optional token for health check + optional container rebuilds
  local PORT="8787"
  local TOKEN=""
  local envf
  for envf in /etc/bnk-agentd/env "${HOME}/.config/bnk-agentd/env" "${SERVER_DIR}/.env"; do
    if [[ -r "$envf" ]]; then
      # shellcheck disable=SC1090
      source "$envf" || true
      PORT="${BNK_PORT:-$PORT}"
      TOKEN="${BNK_SERVER_TOKEN:-$TOKEN}"
      break
    fi
  done

  local AUTH_HEADER=()
  [[ -n "$TOKEN" ]] && AUTH_HEADER=(-H "Authorization: Bearer ${TOKEN}")

  echo "==> Health check:"
  local HEALTH_JSON
  HEALTH_JSON="$(curl -sf --retry 10 --retry-delay 1 --retry-connrefused "${AUTH_HEADER[@]}" "http://127.0.0.1:${PORT}/api/health" || true)"
  if [[ -n "$HEALTH_JSON" ]]; then
    printf '%s' "$HEALTH_JSON" | "$JS_BIN" -e 'const h = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(`  [ok] ${h.service} on ${h.hostname} · Pi ${h.piVersion} · Docker ${h.docker?.imageReady ? "Ready" : "Off"} · Agents: ${h.counts?.agents ?? 0}`);'
  else
    echo "  [warn] Health check did not respond yet on port ${PORT}. Check: journalctl -u bnk-agentd -n 20"
  fi

  # 5. Optionally recreate running agent containers on the refreshed image (data preserved!)
  if [[ "$REBUILD_CONTAINERS" -eq 1 ]]; then
    echo "==> Recreating agent containers on bnk-pi-agent:latest (workspaces, brain.db, crontabs, and vault preserved)..."
    local AGENTS_JSON AGENT_IDS aid
    AGENTS_JSON="$(curl -sf --retry 5 --retry-delay 1 --retry-connrefused "${AUTH_HEADER[@]}" "http://127.0.0.1:${PORT}/api/agents" || true)"
    if [[ -z "$AGENTS_JSON" ]]; then
      echo "  [warn] Could not query /api/agents on port ${PORT} (check BNK_SERVER_TOKEN / journalctl -u bnk-agentd -n 20)."
    else
      AGENT_IDS="$(printf '%s' "$AGENTS_JSON" | "$JS_BIN" -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); for (const a of d.agents || []) if (a.runtime === "docker") console.log(a.id);')"
      for aid in $AGENT_IDS; do
        echo "  -> Rebuilding container for ${aid}..."
        curl -sf -X POST "${AUTH_HEADER[@]}" "http://127.0.0.1:${PORT}/api/agents/${aid}/rebuild" >/dev/null
      done
    fi
  elif [[ "$IMAGE_REBUILT" -eq 1 ]]; then
    echo "  [tip] Docker image updated. Run 'bnkbot-update --rebuild-containers' (or tap 'Rebuild Docker Container' in the app) to upgrade existing containers."
  fi
}

main "$@"
