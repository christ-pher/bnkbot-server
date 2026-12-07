#!/usr/bin/env bash
set -euo pipefail

# One-command updater for an existing BNKBot APNs Push Relay VM (installed as `bnkbot-relay-update`).
# Preserves /etc/bnkbot-push-relay/env and /etc/bnkbot-push-relay/apns.p8 completely untouched.
# Wrapped in main() so bash loads the full script into memory before self-updating /usr/local/bin/bnkbot-relay-update.

main() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    if command -v sudo >/dev/null 2>&1; then
      exec sudo "$0" "$@"
    fi
    echo "Please run as root (e.g. sudo bnkbot-relay-update)"
    exit 1
  fi

  _RELAY_TMP_DIR="$(mktemp -d /tmp/bnkbot-relay-update.XXXXXX)"
  trap 'rm -rf "${_RELAY_TMP_DIR:-}"' EXIT

  echo "==> Fetching latest push-relay from christ-pher/bnkbot-server..."
  git clone --depth 1 https://github.com/christ-pher/bnkbot-server.git "$_RELAY_TMP_DIR" >/dev/null
  cp -r "$_RELAY_TMP_DIR/push-relay/src" "$_RELAY_TMP_DIR/push-relay/package.json" /opt/bnkbot-push-relay/
  chown -R root:bnkrelay /opt/bnkbot-push-relay
  chmod -R u=rwX,g=rX,o= /opt/bnkbot-push-relay

  # Install/refresh global `bnkbot-relay-update` CLI command
  install -m 0755 "$_RELAY_TMP_DIR/push-relay/update.sh" /usr/local/bin/bnkbot-relay-update

  echo "==> Restarting bnkbot-push-relay.service..."
  systemctl restart bnkbot-push-relay

  local PORT="8790"
  if [[ -r /etc/bnkbot-push-relay/env ]]; then
    # shellcheck disable=SC1091
    source /etc/bnkbot-push-relay/env || true
    PORT="${RELAY_PORT:-8790}"
  fi

  curl -sf --retry 5 --retry-delay 1 --retry-connrefused "http://127.0.0.1:${PORT}/health" && echo ""
  echo "  [ok] Relay updated! Next time just run: bnkbot-relay-update"
}

main "$@"
