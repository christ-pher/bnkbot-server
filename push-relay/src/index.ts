import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApnsClient, type ApnsPayload, type ApnsSendResult, type ApnsSenderMeta } from "./apns.ts";

const MAX_BODY_BYTES = 8 * 1024; // 8 KB max (Apple APNs payload limit is 4 KB)
const HEX_TOKEN_RE = /^[a-fA-F0-9]{64,200}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_DATA_KEYS = new Set(["agentId", "groupId", "cronId", "taskId", "requestId", "type"]);

export interface RelayOptions {
  host?: string;
  port?: number;
  authToken?: string;
  rateLimitPerIp?: number;
  rateLimitPerToken?: number;
  trustProxy?: boolean;
  apnsSender?: (payload: ApnsPayload) => Promise<ApnsSendResult>;
  apnsConfig?: {
    keyPath?: string;
    keyPem?: string;
    keyId: string;
    teamId: string;
    bundleId: string;
    defaultSandbox?: boolean;
  };
}

function safeSecretEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxPerMin: number;

  constructor(maxPerMin: number) {
    this.maxPerMin = maxPerMin;
  }

  allow(key: string, now = Date.now()): boolean {
    if (this.maxPerMin <= 0) return true;
    const cutoff = now - 60_000;
    const list = (this.hits.get(key) || []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxPerMin) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    // Prune map occasionally so memory stays bounded under scanner traffic
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) {
        if (v.length === 0 || v[v.length - 1] <= cutoff) this.hits.delete(k);
      }
    }
    return true;
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Payload too large") as Error & { status?: number };
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("JSON object required");
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        const err = new Error("Invalid JSON body") as Error & { status?: number };
        err.status = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function getClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      return xff.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress || "unknown";
}

function sanitizeData(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_DATA_KEYS.has(k)) continue;
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim().slice(0, 96);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Same UTF-16 FNV-1a input as AgentAvatar. Hash before shortening the display name.
function avatarSeed(name: string) {
  const key = name.trim().toLowerCase() || "bnk-bot";
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash >>> 0) || 0x9e3779b9;
}

function sanitizeSender(raw: unknown): ApnsSenderMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 48) : "";
  const color = typeof rec.color === "string" && HEX_COLOR_RE.test(rec.color.trim()) ? rec.color.trim() : "#0A84FF";
  if (!name) return undefined;
  const isGroup = rec.isGroup === true;
  let members: ApnsSenderMeta["members"];
  if (Array.isArray(rec.members)) {
    const cleaned = rec.members
      .slice(0, 5)
      .map((m) => {
        if (!m || typeof m !== "object") return null;
        const mr = m as Record<string, unknown>;
        const mName = typeof mr.name === "string" ? mr.name.trim().slice(0, 40) : "";
        const mColor =
          typeof mr.color === "string" && HEX_COLOR_RE.test(mr.color.trim()) ? mr.color.trim() : "#0A84FF";
        return mName ? { name: mName, color: mColor, avatarSeed: avatarSeed(String(mr.name)) } : null;
      })
      .filter((x) => x !== null);
    if (cleaned.length > 0) members = cleaned;
  }
  const rawCount = typeof rec.memberCount === "number" && Number.isFinite(rec.memberCount)
    ? Math.min(999, Math.max(1, Math.floor(rec.memberCount)))
    : undefined;
  return {
    name,
    color,
    ...(isGroup ? { isGroup: true } : {}),
    ...(members ? { members } : {}),
    ...(rawCount ? { memberCount: rawCount } : {}),
  };
}

export function createPushRelayServer(opts: RelayOptions = {}) {
  const host = opts.host ?? process.env.RELAY_HOST ?? "0.0.0.0";
  const port = opts.port ?? Number.parseInt(process.env.RELAY_PORT || "8790", 10);
  const authToken = (opts.authToken ?? process.env.RELAY_AUTH_TOKEN ?? "").trim();
  const trustProxy = opts.trustProxy ?? process.env.RELAY_TRUST_PROXY === "1";
  const ipLimiter = new SlidingWindowLimiter(
    opts.rateLimitPerIp ?? Number.parseInt(process.env.RELAY_RATE_LIMIT_IP || "60", 10)
  );
  const tokenLimiter = new SlidingWindowLimiter(
    opts.rateLimitPerToken ?? Number.parseInt(process.env.RELAY_RATE_LIMIT_TOKEN || "30", 10)
  );

  let apnsClient: ApnsClient | null = null;
  const sendApns: (payload: ApnsPayload) => Promise<ApnsSendResult> =
    opts.apnsSender ??
    (() => {
      apnsClient = new ApnsClient(
        opts.apnsConfig ?? {
          keyPath: process.env.APNS_KEY_PATH || "/etc/bnkbot-push-relay/apns.p8",
          keyId: process.env.APNS_KEY_ID || "",
          teamId: process.env.APNS_TEAM_ID || "",
          bundleId: process.env.APNS_BUNDLE_ID || "com.bnkbot.app",
          defaultSandbox: process.env.APNS_ENV === "sandbox",
        }
      );
      return (p: ApnsPayload) => apnsClient!.send(p);
    })();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const method = req.method || "GET";

    if (url.pathname === "/health" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        service: "bnkbot-push-relay",
        authRequired: Boolean(authToken),
      });
      return;
    }

    if (url.pathname !== "/v1/push" || method !== "POST") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    // Optional shared secret for private relay mode
    if (authToken) {
      const hdr = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      if (!safeSecretEqual(hdr, `Bearer ${authToken}`)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
    }

    const clientIp = getClientIp(req, trustProxy);
    if (!ipLimiter.allow(clientIp)) {
      sendJson(res, 429, { error: "Rate limit exceeded" });
      return;
    }

    try {
      const body = await readJsonBody(req);
      const deviceToken = typeof body.deviceToken === "string" ? body.deviceToken.trim() : "";
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
      const msgBody = typeof body.body === "string" ? body.body.trim().slice(0, 256) : "";
      const sandbox = body.sandbox === true;
      const data = sanitizeData(body.data);
      const sender = sanitizeSender(body.sender);
      const threadId =
        typeof body.threadId === "string" && body.threadId.trim()
          ? body.threadId.trim().slice(0, 80)
          : data?.groupId
          ? `group:${data.groupId}`
          : data?.agentId
          ? `agent:${data.agentId}`
          : undefined;

      if (!HEX_TOKEN_RE.test(deviceToken)) {
        sendJson(res, 400, { error: "Valid hex APNs deviceToken is required" });
        return;
      }
      if (!title && !msgBody) {
        sendJson(res, 400, { error: "title or body is required" });
        return;
      }

      if (!tokenLimiter.allow(deviceToken.toLowerCase())) {
        sendJson(res, 429, { error: "Per-device rate limit exceeded" });
        return;
      }

      const result = await sendApns({
        deviceToken: deviceToken.toLowerCase(),
        title: title || "BNKBot",
        body: msgBody || title,
        data,
        sender,
        threadId,
        sandbox,
      });

      if (result.ok) {
        sendJson(res, 200, { ok: true, apnsId: result.apnsId });
        return;
      }
      if (result.unregistered) {
        sendJson(res, 410, { ok: false, unregistered: true, reason: result.reason });
        return;
      }
      // Log only status & reason — never notification contents or device tokens
      console.error(`[push-relay] APNs error status=${result.status} reason=${result.reason || "unknown"}`);
      sendJson(res, 502, { ok: false, reason: result.reason || "APNs delivery failed" });
    } catch (err) {
      const e = err as Error & { status?: number };
      sendJson(res, e.status || 400, { error: e.message || "Bad request" });
    }
  });

  return {
    server,
    async start(): Promise<{ host: string; port: number }> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      const boundPort = addr && typeof addr === "object" ? addr.port : port;
      return { host, port: boundPort };
    },
    async close(): Promise<void> {
      apnsClient?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const relay = createPushRelayServer();
  const { host, port } = await relay.start();
  console.log(`bnkbot-push-relay listening on http://${host}:${port}`);
  const shutdown = async () => {
    await relay.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
