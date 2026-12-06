#!/usr/bin/env bash
set -euo pipefail

# BNKBot Server Daemon (bnk-agentd) zero-prereq turnkey installer for Debian/Ubuntu/Proxmox VMs.
# Auto-installs curl, git, Node.js 24, Docker, systemd service, UFW rules, and `bnkbot-update`.
#
# One-line install (works even on bare VMs without curl/git/node/docker):
#   wget -qO- https://raw.githubusercontent.com/christ-pher/bnkbot-server/main/install.sh | bash
#   # or with curl:
#   curl -fsSL https://raw.githubusercontent.com/christ-pher/bnkbot-server/main/install.sh | bash

REPO_URL="${BNKBOT_REPO_URL:-https://github.com/christ-pher/bnkbot-server.git}"
INSTALL_DIR="${BNKBOT_DIR:-${HOME}/bnkbot-server}"
NON_INTERACTIVE=0
SKIP_BUILD=0

ARGS=("$@")
while [[ $# -gt 0 ]]; do
  case "$1" in
    --non-interactive|-y) NON_INTERACTIVE=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --dir) INSTALL_DIR="$2"; shift ;;
    -h|--help)
      echo "Usage: $0 [--non-interactive|-y] [--skip-build] [--dir /path/to/bnkbot-server]"
      exit 0
      ;;
  esac
  shift
done

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "ERROR: Please run as root or install sudo first."
    exit 1
  fi
fi

apt_install() {
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "ERROR: Automatic dependency install currently supports Debian/Ubuntu (apt-get). Missing: $*"
    exit 1
  fi
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$@"
}

# 0. Bootstrap base OS tools (curl, git, ca-certificates, gnupg, openssl) BEFORE cloning
MISSING_BASE=()
for cmd_pkg in "curl:curl" "git:git" "gpg:gnupg" "openssl:openssl"; do
  cmd="${cmd_pkg%%:*}"
  pkg="${cmd_pkg##*:}"
  command -v "$cmd" >/dev/null 2>&1 || MISSING_BASE+=("$pkg")
done
if [[ ! -f /etc/ssl/certs/ca-certificates.crt ]]; then
  MISSING_BASE+=("ca-certificates")
fi
if (( ${#MISSING_BASE[@]} > 0 )); then
  echo "==> Installing base prerequisites (${MISSING_BASE[*]})..."
  apt_install "${MISSING_BASE[@]}"
fi

# Detect whether we are running from a cloned repo or via `curl/wget | bash`
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
fi

if [[ -z "$SCRIPT_DIR" || ! -f "${SCRIPT_DIR}/package.json" || ! -f "${SCRIPT_DIR}/Dockerfile.pi" ]]; then
  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    echo "==> Updating existing clone in ${INSTALL_DIR}..."
    git -C "${INSTALL_DIR}" pull --ff-only
  else
    echo "==> Cloning BNKBot Server into ${INSTALL_DIR}..."
    git clone "${REPO_URL}" "${INSTALL_DIR}"
  fi
  exec bash "${INSTALL_DIR}/install.sh" "${ARGS[@]}"
fi

prompt() {
  local label="$1"
  local default="$2"
  local out=""
  if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
    echo "$default"
    return
  fi
  if [[ -n "$default" ]]; then
    read -r -p "${label} [${default}]: " out </dev/tty || true
    echo "${out:-$default}"
  else
    read -r -p "${label}: " out </dev/tty || true
    echo "$out"
  fi
}

echo "==> BNKBot Server Installer"
echo "    Server directory: ${SCRIPT_DIR}"

# 1. Ensure Node.js LTS (>= 22 required for native TypeScript + node:sqlite) via nvm
export NVM_DIR="${NVM_DIR:-${HOME}/.nvm}"
[[ -s "${NVM_DIR}/nvm.sh" ]] && source "${NVM_DIR}/nvm.sh"

NEED_NODE=0
if ! command -v node >/dev/null 2>&1; then
  NEED_NODE=1
else
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if (( NODE_MAJOR < 22 )); then
    echo "  [info] Found Node $(node -v) (< 22) — installing latest Node.js LTS via nvm..."
    NEED_NODE=1
  fi
fi

if [[ "$NEED_NODE" -eq 1 ]]; then
  if [[ ! -s "${NVM_DIR}/nvm.sh" ]]; then
    echo "==> Installing nvm..."
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  fi
  # shellcheck disable=SC1091
  source "${NVM_DIR}/nvm.sh"
  echo "==> Installing latest Node.js LTS via nvm..."
  nvm install --lts
  nvm alias default 'lts/*'
  nvm use default
fi
NODE_BIN="$(command -v node)"
echo "  [ok] Node $("$NODE_BIN" -v) (${NODE_BIN})"

# 2. Ensure Docker Engine is installed & running
if ! command -v docker >/dev/null 2>&1; then
  echo "==> Installing Docker Engine..."
  curl -fsSL https://get.docker.com | $SUDO sh
fi
if command -v systemctl >/dev/null 2>&1; then
  $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
fi

DOCKER_CMD="docker"
if ! docker info >/dev/null 2>&1; then
  if [[ -n "$SUDO" ]] && $SUDO docker info >/dev/null 2>&1; then
    $SUDO usermod -aG docker "${USER}" >/dev/null 2>&1 || true
    DOCKER_CMD="$SUDO docker"
    echo "  [ok] Added '${USER}' to docker group (using sudo docker for this first-run build)"
  else
    echo "ERROR: Docker daemon is not responding. Check: sudo systemctl status docker"
    exit 1
  fi
fi
echo "  [ok] Docker $($DOCKER_CMD --version | awk '{print $3}' | tr -d ',')"

# Optional: install qrencode quietly for terminal QR pairing code
if ! command -v qrencode >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends qrencode >/dev/null 2>&1 || true
fi

# 3. Install server dependencies
echo "==> Installing Node dependencies..."
if [[ -f "${SCRIPT_DIR}/package-lock.json" ]]; then
  npm ci --prefix "${SCRIPT_DIR}" --no-audit --no-fund
else
  npm install --prefix "${SCRIPT_DIR}" --no-audit --no-fund
fi

# 4. Build per-agent Docker image (Pi + Playwright stealth Chromium + cron + sqlite3)
if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Building Docker image bnk-pi-agent:latest (takes ~2-3 min on first run)..."
  $DOCKER_CMD build -t bnk-pi-agent:latest -f "${SCRIPT_DIR}/Dockerfile.pi" "${SCRIPT_DIR}"
else
  echo "==> Skipping Docker image build (--skip-build)"
fi

# 5. Configuration
PORT="$(prompt 'Listen port' "${BNK_PORT:-8787}")"
DEFAULT_TOKEN="${BNK_SERVER_TOKEN:-$(openssl rand -hex 24 2>/dev/null || "$NODE_BIN" -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')}"
TOKEN="$(prompt 'API bearer token (type "none" to disable auth on trusted LAN)' "$DEFAULT_TOKEN")"
if [[ "$TOKEN" == "none" ]]; then
  TOKEN=""
fi

INF_URL=""
INF_KEY=""
INF_MODEL=""
if [[ -f "${HOME}/.pi/agent/models.json" ]]; then
  echo "  [ok] Detected existing ~/.pi/agent/models.json — bnk-agentd will auto-import inference config."
else
  INF_URL="$(prompt 'OpenAI-compatible inference base URL (e.g. http://127.0.0.1:8080/v1)' "${BNK_INFERENCE_BASE_URL:-http://127.0.0.1:8080/v1}")"
  INF_KEY="$(prompt 'Inference API key (optional for local Ollama/llama.cpp)' "${BNK_INFERENCE_API_KEY:-}")"
  INF_MODEL="$(prompt 'Default model ID' "${BNK_DEFAULT_MODEL:-local-model}")"
fi

# 6. Write env file + systemd unit + global bnkbot-update command
USE_SYSTEM_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && [[ -z "$SUDO" || "$NON_INTERACTIVE" -eq 1 ]]; then
  USE_SYSTEM_SYSTEMD=1
elif command -v systemctl >/dev/null 2>&1; then
  INSTALL_SYS="$(prompt 'Install as system-wide systemd service + bnkbot-update CLI? (y/n)' 'y')"
  [[ "$INSTALL_SYS" =~ ^[Yy] ]] && USE_SYSTEM_SYSTEMD=1
fi

chmod +x "${SCRIPT_DIR}/install.sh" "${SCRIPT_DIR}/update.sh" 2>/dev/null || true

if [[ "$USE_SYSTEM_SYSTEMD" -eq 1 ]]; then
  RUN_USER="${USER:-root}"
  ENV_DIR="/etc/bnk-agentd"
  ENV_FILE="${ENV_DIR}/env"
  $SUDO mkdir -p "$ENV_DIR"
  TMP_ENV="$(mktemp)"
  {
    echo "BNK_PORT=${PORT}"
    echo "BNK_HOST=0.0.0.0"
    [[ -n "$TOKEN" ]] && echo "BNK_SERVER_TOKEN=${TOKEN}"
    [[ -n "$INF_URL" ]] && echo "BNK_INFERENCE_BASE_URL=${INF_URL}"
    [[ -n "$INF_KEY" ]] && echo "BNK_INFERENCE_API_KEY=${INF_KEY}"
    [[ -n "$INF_MODEL" ]] && echo "BNK_DEFAULT_MODEL=${INF_MODEL}"
  } > "$TMP_ENV"
  $SUDO install -m 600 -o root -g root "$TMP_ENV" "$ENV_FILE"
  rm -f "$TMP_ENV"

  TMP_UNIT="$(mktemp)"
  sed \
    -e "s|__USER__|${RUN_USER}|g" \
    -e "s|__SERVER_DIR__|${SCRIPT_DIR}|g" \
    -e "s|__ENV_FILE__|${ENV_FILE}|g" \
    -e "s|__NODE_BIN__|${NODE_BIN}|g" \
    "${SCRIPT_DIR}/bnk-agentd.service" > "$TMP_UNIT"
  $SUDO install -m 644 "$TMP_UNIT" /etc/systemd/system/bnk-agentd.service
  rm -f "$TMP_UNIT"

  # Install global 1-command updater
  $SUDO ln -sf "${SCRIPT_DIR}/update.sh" /usr/local/bin/bnkbot-update

  # Open UFW for Docker bridge + Tailscale if UFW is active
  if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q "Status: active"; then
    echo "==> UFW is active — allowing Docker bridge (docker0) and Tailscale (tailscale0) on port ${PORT}..."
    $SUDO ufw allow in on docker0 to any port "${PORT}" proto tcp comment "bnkbot container bridge" >/dev/null || true
    $SUDO ufw allow in on tailscale0 to any port "${PORT}" proto tcp comment "bnkbot tailscale" >/dev/null || true
  fi

  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now bnk-agentd.service
  echo "  [ok] systemd service bnk-agentd.service enabled & started"
  echo "  [ok] Installed 'bnkbot-update' CLI at /usr/local/bin/bnkbot-update"
else
  ENV_DIR="${HOME}/.config/bnk-agentd"
  ENV_FILE="${ENV_DIR}/env"
  mkdir -p "$ENV_DIR"
  {
    echo "BNK_PORT=${PORT}"
    echo "BNK_HOST=0.0.0.0"
    [[ -n "$TOKEN" ]] && echo "BNK_SERVER_TOKEN=${TOKEN}"
    [[ -n "$INF_URL" ]] && echo "BNK_INFERENCE_BASE_URL=${INF_URL}"
    [[ -n "$INF_KEY" ]] && echo "BNK_INFERENCE_API_KEY=${INF_KEY}"
    [[ -n "$INF_MODEL" ]] && echo "BNK_DEFAULT_MODEL=${INF_MODEL}"
  } > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "  [ok] Wrote ${ENV_FILE}"
  echo "  Start manually with: set -a && source ${ENV_FILE} && set +a && cd ${SCRIPT_DIR} && node src/index.ts"
fi

# 7. Detect LAN + Tailscale addresses and output pairing link
LAN_IP="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' | grep -v '^172\.17\.' | head -n 1 || true)"
TS_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
LAN_URL="${LAN_IP:+http://${LAN_IP}:${PORT}}"
TS_URL="${TS_IP:+http://${TS_IP}:${PORT}}"

PAIR_URL="$("$NODE_BIN" -e '
  const u = new URL("bnkbot://pair");
  if (process.argv[1]) u.searchParams.set("lan", process.argv[1]);
  if (process.argv[2]) u.searchParams.set("ts", process.argv[2]);
  if (process.argv[3]) u.searchParams.set("token", process.argv[3]);
  console.log(u.toString());
' "${LAN_URL}" "${TS_URL}" "${TOKEN}")"

echo ""
echo "================================================================"
echo " BNKBot Server Ready"
echo "================================================================"
[[ -n "$LAN_URL" ]] && echo "  LAN URL:       ${LAN_URL}"
[[ -n "$TS_URL"  ]] && echo "  Tailscale URL: ${TS_URL}"
[[ -n "$TOKEN"   ]] && echo "  Auth Token:    ${TOKEN}" || echo "  Auth Token:    (none)"
echo ""
echo "  iOS Pairing Link (copy and tap 'Paste Pairing Link' in Settings):"
echo "  ${PAIR_URL}"
echo ""
echo "  Update anytime with: bnkbot-update"
echo "================================================================"

if command -v qrencode >/dev/null 2>&1; then
  echo ""
  qrencode -t ANSIUTF8 "${PAIR_URL}"
fi
