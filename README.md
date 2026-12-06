# BNKBot Server (`bnk-agentd`)

Self-hosted autonomous agent daemon for Linux / Proxmox VMs, built on Node 24, Docker, and the [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent). Designed to pair with the **BNKBot** native iOS app over Home LAN or Tailscale.

## Features
- **Docker-per-agent isolation:** Every agent runs in its own container (`bnk-pi-agent:latest`) with persistent `/workspace`, `/pi-agent`, and `/pi-sessions` volumes and CPU/RAM/PID limits.
- **SQLite + FTS5 "Brain" (`/pi-agent/brain.db`):** Fast BM25 full-text + read-only SQL memory (`memories`, `lessons`, `episodes`, `entities`) with automatic turn indexing and pre-compaction checkpoints.
- **Hermes-style closed learning loop:** Structured lessons in `brain.db` + patch-not-rewrite procedural skill manager (`bnk_manage_skill`) + 7 pre-baked default skills.
- **Stealth Chromium browser (`bnk-browse`):** Playwright + Chromium baked into every agent container with persistent profile/cookies at `/workspace/.browser-profile`.
- **Host-only encrypted Credential Vault:** Per-agent AES-256-GCM vault (`data/agents/<id>/vault.enc`) with host-only `.vault.key` (never mounted into Docker), private iOS modal collection, ephemeral `CRED_*` env injection, and automatic secret redaction.
- **Built-in Pi extensions + package installer:** Ships with `bnk-ask-user`, `bnk-safety-gate`, `bnk-secret-guard`, and `bnk-context-guard` (toggleable per agent) plus `POST /api/agents/:id/packages` (`pi install npm:...` / `git:...`).
- **Rebuild-proof Cron & Long-Running Tasks:** Pre-installed Linux `cron` + `procps` with automatic crontab persistence across container restarts/rebuilds, plus serialized host-daemon scheduled prompts (`bnk_manage_cron`).
- **Upstream inference proxy:** Containerized agents call `/internal/v1` on the host daemon so real inference API keys never enter container filesystems.

## Prerequisites (Debian / Ubuntu / Proxmox VM)
- **Node.js 24+** (`curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs`)
- **Docker** (`curl -fsSL https://get.docker.com | sh && sudo usermod -aG docker $USER`)
- **Git** (`sudo apt-get install -y git`)
- An OpenAI-compatible inference server (local llama.cpp / BNK / Ollama / vLLM / cloud API)

## One-Line Production Install

```bash
curl -fsSL https://raw.githubusercontent.com/christ-pher/bnkbot-server/main/install.sh | bash
```

Or clone manually:
```bash
git clone https://github.com/christ-pher/bnkbot-server.git ~/bnkbot-server
cd ~/bnkbot-server && ./install.sh
```

The installer:
1. Installs dependencies and builds `bnk-pi-agent:latest` (Pi + Playwright stealth Chromium + `cron` + `procps` + `sqlite3`).
2. Prompts for port, API bearer token, and inference endpoint (auto-imports `~/.pi/agent/models.json` if present).
3. Installs and enables `bnk-agentd.service` (systemd) and the global `bnkbot-update` command.
4. Opens UFW on `docker0` and `tailscale0` if UFW is active.
5. Prints a `bnkbot://pair?...` link (and QR code if `qrencode` is installed) for 1-tap iOS pairing.

## One-Command Updates

```bash
bnkbot-update
```

- Pulls latest commits (`git pull --ff-only`), updates npm dependencies if `package.json` changed, rebuilds `bnk-pi-agent:latest` automatically if `Dockerfile.pi` or `docker/` changed, and restarts `bnk-agentd.service`.
- To also recreate existing agent containers on a newly rebuilt Docker image (preserving all workspaces, `brain.db`, crontabs, and vault secrets):
  ```bash
  bnkbot-update --rebuild-containers
  ```

## Key Environment Variables (`/etc/bnk-agentd/env`)
| Variable | Default | Purpose |
|---|---|---|
| `BNK_PORT` | `8787` | HTTP + WebSocket listen port |
| `BNK_HOST` | `0.0.0.0` | Bind address (LAN + Tailscale) |
| `BNK_SERVER_TOKEN` | *(empty)* | Optional Bearer auth token (stored in iOS Keychain) |
| `BNK_INFERENCE_BASE_URL` | `http://127.0.0.1:8080/v1` | OpenAI-compatible inference server |
| `BNK_INFERENCE_API_KEY` | *(empty)* | Upstream inference API key (host-only) |
| `BNK_DEFAULT_MODEL` | `local-model` | Default model ID |
| `BNK_RUN_TIMEOUT_MS` | `900000` | Max duration for scheduled cron/task runs (15 min) |

## Useful Commands
```bash
sudo systemctl status bnk-agentd     # daemon status
journalctl -u bnk-agentd -f          # live logs
npm test                             # run unit + live Docker Pi RPC tests
```
