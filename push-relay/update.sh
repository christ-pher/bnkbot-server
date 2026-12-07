#!/usr/bin/env bash
set -euo pipefail

# One-command updater for an existing BNKBot APNs Push Relay VM.
# Preserves /etc/bnkbot-push-relay/env and /etc/bnkbot-push-relay/apns.p8 completely untouched.

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash update.sh)"
  exit 1
fi

TMP_DIR="$(mktemp -d /tmp/bnkbot-relay-update.XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Fetching latest push-relay from christ-pher/bnkbot-server..."
git clone --depth 1 https://github.com/christ-pher/bnkbot-server.git "$TMP_DIR" >/dev/null
cp -r "$TMP_DIR/push-relay/src" "$TMP_DIR/push-relay/package.json" /opt/bnkbot-push-relay/
chown -R root:bnkrelay /opt/bnkbot-push-relay
chmod -R u=rwX,g=rX,o= /opt/bnkbot-push-relay

echo "==> Restarting bnkbot-push-relay.service..."
systemctl restart bnkbot-push-relay
sleep 1
curl -sf http://127.0.0.1:8790/health && echo ""
echo "  [ok] Relay updated!"
