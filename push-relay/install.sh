#!/usr/bin/env bash
set -euo pipefail

# Hardened BNKBot APNs Push Relay installer for a dedicated Linux VM.
# Runs as unprivileged user `bnkrelay` with strict systemd sandboxing.
# Keep your Apple .p8 key strictly in /etc/bnkbot-push-relay/apns.p8 (chmod 640 root:bnkrelay).

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash install.sh)"
  exit 1
fi

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="/opt/bnkbot-push-relay"
CONF_DIR="/etc/bnkbot-push-relay"
ENV_FILE="${CONF_DIR}/env"

echo "==> Installing prerequisites (curl, unzip, bun)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl unzip ca-certificates >/dev/null

if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
fi
BUN_BIN="$(command -v bun || echo /usr/local/bin/bun)"

echo "==> Creating unprivileged system user 'bnkrelay'..."
if ! id -u bnkrelay >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin bnkrelay
fi

echo "==> Deploying relay code to ${APP_DIR}..."
mkdir -p "${APP_DIR}"
cp -r "${SRC_DIR}/src" "${SRC_DIR}/package.json" "${APP_DIR}/"
chown -R root:bnkrelay "${APP_DIR}"
chmod -R u=rwX,g=rX,o= "${APP_DIR}"
if [[ -f "${SRC_DIR}/update.sh" ]]; then
  install -m 0755 "${SRC_DIR}/update.sh" /usr/local/bin/bnkbot-relay-update
fi

echo "==> Preparing config directory ${CONF_DIR}..."
mkdir -p "${CONF_DIR}"
chown root:bnkrelay "${CONF_DIR}"
chmod 750 "${CONF_DIR}"

if [[ ! -f "${ENV_FILE}" ]]; then
  RELAY_TOKEN="$(openssl rand -hex 24)"
  cat > "${ENV_FILE}" <<EOF
# Bind 127.0.0.1 if placing behind Caddy/Nginx TLS, or 0.0.0.0 for Tailscale/direct access.
RELAY_HOST=0.0.0.0
RELAY_PORT=8790
RELAY_TRUST_PROXY=1

# Optional bearer secret (leave blank for a public rate-limited relay; set to keep relay private)
RELAY_AUTH_TOKEN=${RELAY_TOKEN}

# Per-minute rate limits
RELAY_RATE_LIMIT_IP=60
RELAY_RATE_LIMIT_TOKEN=30

# Apple Push Notification service (APNs) credentials
APNS_KEY_PATH=/etc/bnkbot-push-relay/apns.p8
APNS_KEY_ID=REPLACE_WITH_10_CHAR_KEY_ID
APNS_TEAM_ID=REPLACE_WITH_10_CHAR_TEAM_ID
APNS_BUNDLE_ID=com.bnkbot.app
APNS_ENV=production
EOF
  chown root:bnkrelay "${ENV_FILE}"
  chmod 640 "${ENV_FILE}"
fi

echo "==> Installing hardened systemd service..."
cat > /etc/systemd/system/bnkbot-push-relay.service <<EOF
[Unit]
Description=BNKBot Hardened APNs Push Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=bnkrelay
Group=bnkrelay
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${BUN_BIN} ${APP_DIR}/src/index.ts
Restart=always
RestartSec=2

# Strict systemd hardening
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictNamespaces=true
RestrictRealtime=true
LockPersonality=true
ReadOnlyPaths=${CONF_DIR} ${APP_DIR}
MemoryMax=128M
TasksMax=64

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable bnkbot-push-relay.service

echo ""
echo "================================================================"
echo " BNKBot Push Relay installed!"
echo "================================================================"
echo "Next steps:"
echo "  1. Copy your Apple APNs .p8 key to ${CONF_DIR}/apns.p8:"
echo "       chown root:bnkrelay ${CONF_DIR}/apns.p8 && chmod 640 ${CONF_DIR}/apns.p8"
echo "  2. Edit ${ENV_FILE} and set APNS_KEY_ID and APNS_TEAM_ID."
echo "  3. Start the relay:"
echo "       systemctl restart bnkbot-push-relay"
echo "       curl -s http://127.0.0.1:8790/health"
echo "  4. Put Caddy/Nginx/Cloudflare HTTPS in front of port 8790 (or use Tailscale)."
echo "  5. On each BNKBot VM (e.g. BNK-01), add to /etc/bnk-agentd/env:"
echo "       BNK_PUSH_RELAY_URL=https://your-relay-host/v1/push"
echo "       BNK_PUSH_RELAY_TOKEN=<RELAY_AUTH_TOKEN from ${ENV_FILE}>"
echo "     and run: systemctl restart bnk-agentd"
echo ""
