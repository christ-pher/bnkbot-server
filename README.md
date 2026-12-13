# BNKBot Server (`bnk-agentd`)

Self-hosted autonomous agent daemon for Linux / Proxmox VMs, built on **Bun** (also Node 24 compatible), Docker, and the [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent). Designed to pair with the **BNKBot** native iOS app over Home LAN or Tailscale.

## Features
- **Docker-per-agent isolation:** Every agent runs in its own container (`bnk-pi-agent:latest`) with persistent `/workspace`, `/pi-agent`, and `/pi-sessions` volumes and CPU/RAM/PID limits.
- **SQLite + FTS5 "Brain" (`/pi-agent/brain.db`):** Fast BM25 full-text + read-only SQL memory (`memories`, `lessons`, `episodes`, `entities`) with automatic turn indexing and pre-compaction checkpoints.
- **Hermes-style closed learning loop:** Structured lessons in `brain.db` + patch-not-rewrite procedural skill manager (`bnk_manage_skill`) + 7 pre-baked default skills.
- **Headed stealth Chrome (`bnk-browse`):** Patchright + real Google Chrome running on Xvfb, with a coherent locale/timezone/screen persona, optional authenticated proxy, soft WebGL/device normalization, human-paced mouse/typing/scroll behavior, persistent profile/cookies at `/workspace/.browser-profile`, a fingerprint audit (`bnk-browse doctor`), and local no-third-party challenge helpers (`bnk-browse challenge`) for Cloudflare/DataDome/reCAPTCHA/hCaptcha-style gates. See `docker/STEALTH.md`.
- **Host-only encrypted Credential Vault:** Per-agent AES-256-GCM vault (`data/agents/<id>/vault.enc`) with host-only `.vault.key` (never mounted into Docker), private iOS modal collection, ephemeral `CRED_*` env injection, and automatic secret redaction.
- **Built-in Pi extensions + package installer:** Ships with `bnk-ask-user`, `bnk-safety-gate`, `bnk-secret-guard`, and `bnk-context-guard` (toggleable per agent) plus `POST /api/agents/:id/packages` (`pi install npm:...` / `git:...`).
- **Rebuild-proof Cron & Long-Running Tasks:** Pre-installed Linux `cron` + `procps` with automatic crontab persistence across container restarts/rebuilds, plus serialized host-daemon scheduled prompts (`bnk_manage_cron`).
- **Upstream inference proxy:** Containerized agents call `/internal/v1` on the host daemon so real inference API keys never enter container filesystems.

## One-Line Production Install (Bare Debian / Ubuntu / Proxmox VM)

Zero prerequisites required — automatically installs `curl`, `git`, `unzip`, **Bun**, **Docker Engine**, `qrencode`, systemd service, UFW rules, and `bnkbot-update`:

```bash
# Works even on a completely fresh VM without curl:
wget -qO- https://raw.githubusercontent.com/christ-pher/bnkbot-server/main/install.sh | bash
```
*(Or with `curl`: `curl -fsSL https://raw.githubusercontent.com/christ-pher/bnkbot-server/main/install.sh | bash`)*

The installer:
1. Installs missing OS prerequisites (`curl`, `git`, Node.js 24, Docker Engine) and clones into `~/bnkbot-server`.
2. Builds `bnk-pi-agent:latest` (Pi + Patchright headed stealth Chrome on Xvfb + a realistic desktop font set + `cron` + `procps` + `sqlite3`).
3. Prompts for port, API bearer token, and inference endpoint (auto-imports `~/.pi/agent/models.json` if present).
4. Installs and enables `bnk-agentd.service` (systemd) and the global `bnkbot-update` command.
5. Opens UFW on `docker0` and `tailscale0` if UFW is active.
6. Prints a `bnkbot://pair?...` link and QR code for 1-tap iOS pairing.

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

### Agent container updates

In **Settings → Server updates → Agent container updates**, **Upgrade All When Idle** queues only the running outdated Docker agents shown at confirmation. Eligibility is based on a different local Docker image ID or browser protocol and a compatible target image. Stopped containers are not started automatically. Nothing scans individual package versions. The entire container is recreated using the tools and libraries bundled in the VM image. **Automatic updates** is off by default. Enabling it records the current image and watches for subsequent compatible image changes once a minute. It does not pull images or update the VM server. Turning it off cancels waiting automatic jobs and leaves manually queued jobs alone.

The VM keeps the queue and preference in `browser-upgrades.json` under its data directory. The worker checks every 15 seconds and rebuilds one container at a time, blocking prompts, group turns, manual rebuilds, and agent deletion while an upgrade is active. It waits for agent and group work, compaction, and outstanding requests for input. Browser commands, pending downloads, paused reviews, sign-ins, and standalone browser scripts block the upgrade. The worker closes idle browser sessions after five minutes without interaction and verifies browser processes exit before teardown. Status and preview polling do not count.

The browser screen and Server updates show the reason for a wait. Older protocol 2 browsers use session history. Open tabs without history need five minutes of observation. If activity cannot be verified, close the browser manually. Cancel an individual waiting job or retry/dismiss a failed job from Server updates. A failed rebuild pauses the remaining queue until you retry or dismiss the failure. After rebuilding, the server verifies the container is running and `pi --version` succeeds. `server/update.sh` tags the previous `bnk-pi-agent:latest` image as `bnk-pi-agent:previous` after a successful build for quick rollback (`docker tag bnk-pi-agent:previous bnk-pi-agent:latest`).

Rebuilds preserve mounted workspaces and sessions. Container-only changes and open tabs are lost. To reinstall Debian packages automatically, put a list such as the following in `agents/<agent-id>/apt-packages.txt` under the VM data directory, outside the agent's workspace.

```text
ffmpeg
poppler-utils
```

Use up to 100 plain package names. The server validates the list before rebuilding and installs it inside the new container. This also applies to manual container rebuilds. No list means no extra installation. This does not inventory existing packages or restore global npm or pip installs.
