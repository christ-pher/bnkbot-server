# BNKBot Hardened APNs Push Relay

Stateless, zero-dependency APNs push relay designed to run on a dedicated VM so your Apple `.p8` key **never** leaves your own relay server — even if other users self-host `bnkbot-server` against your TestFlight / App Store iOS app.

## Security Design
- **Zero dependencies:** Pure Bun / Node 24 built-in `node:http2` + `node:crypto` (ES256 JWT signing).
- **Zero storage / zero payload logging:** Never stores or logs notification titles, bodies, or full device tokens.
- **Locked bundle ID:** `apns-topic` is fixed server-side to `APNS_BUNDLE_ID=com.bnkbot.app`.
- **Hardened systemd sandbox:** Runs as unprivileged user `bnkrelay` with `ProtectSystem=strict`, `NoNewPrivileges=true`, `ProtectHome=true`, `PrivateTmp=true`, `MemoryMax=128M`, and read-only access to `/etc/bnkbot-push-relay/apns.p8` (`0640 root:bnkrelay`).
- **Strict validation & rate limits:** 8 KB max payload, hex APNs token validation, metadata key allowlist, per-IP and per-device-token sliding-window rate limits, plus optional timing-safe `RELAY_AUTH_TOKEN` for private mode.

## Quick Setup on a Fresh Ubuntu/Debian VM
```bash
sudo bash install.sh
```
1. Place your Apple APNs `.p8` key at `/etc/bnkbot-push-relay/apns.p8`:
   ```bash
   sudo chown root:bnkrelay /etc/bnkbot-push-relay/apns.p8
   sudo chmod 640 /etc/bnkbot-push-relay/apns.p8
   ```
2. Edit `/etc/bnkbot-push-relay/env` with your `APNS_KEY_ID` and `APNS_TEAM_ID` (leave `RELAY_AUTH_TOKEN` set for private use, or clear it if you want a public rate-limited relay for other BNKBot users).
3. Start and check health:
   ```bash
   sudo systemctl restart bnkbot-push-relay
   curl -s http://127.0.0.1:8790/health
   ```
4. Point `BNK-01` (or any `bnkbot-server`) at your relay in `/etc/bnk-agentd/env`:
   ```env
   BNK_PUSH_RELAY_URL=https://push.yourdomain.com/v1/push
   BNK_PUSH_RELAY_TOKEN=<your-relay-token>
   ```
   *(If both VMs are on your private Tailscale tailnet, `http://<relay-tailscale-ip>:8790/v1/push` works over WireGuard immediately without needing a public domain or TLS cert!)*
