import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";

export interface ApnsConfig {
  keyPath?: string;
  keyPem?: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  defaultSandbox?: boolean;
}

export interface ApnsSenderMember {
  avatarSeed?: number;
  name: string;
  color: string;
}

export interface ApnsSenderMeta {
  name: string;
  color: string;
  isGroup?: boolean;
  members?: ApnsSenderMember[];
  memberCount?: number;
}

export interface ApnsPayload {
  deviceToken: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  sender?: ApnsSenderMeta;
  threadId?: string;
  sandbox?: boolean;
  sound?: string;
  badge?: number;
}

export interface ApnsSendResult {
  ok: boolean;
  status: number;
  apnsId?: string;
  reason?: string;
  unregistered?: boolean;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Generates an Apple APNs ES256 provider JWT (RFC 7515 / Apple Provider Token spec).
 * Uses Node/Bun built-in crypto with IEEE-P1363 raw (r||s) ECDSA signature encoding.
 */
export function signApnsJwt(privateKey: crypto.KeyObject, keyId: string, teamId: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = base64Url(JSON.stringify({ iss: teamId, iat: nowSec }));
  const signingInput = `${header}.${claims}`;
  const sig = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64Url(sig)}`;
}

export class ApnsClient {
  private readonly privateKey: crypto.KeyObject;
  private readonly keyId: string;
  private readonly teamId: string;
  private readonly bundleId: string;
  private readonly defaultSandbox: boolean;
  private cachedJwt: { token: string; issuedAt: number } | null = null;
  private sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(cfg: ApnsConfig) {
    const pem = cfg.keyPem ?? (cfg.keyPath ? fs.readFileSync(cfg.keyPath, "utf8") : "");
    if (!pem.includes("PRIVATE KEY")) {
      throw new Error("Valid APNs .p8 private key PEM is required");
    }
    if (!cfg.keyId.trim() || !cfg.teamId.trim() || !cfg.bundleId.trim()) {
      throw new Error("APNS_KEY_ID, APNS_TEAM_ID, and APNS_BUNDLE_ID are required");
    }
    this.privateKey = crypto.createPrivateKey(pem);
    this.keyId = cfg.keyId.trim();
    this.teamId = cfg.teamId.trim();
    this.bundleId = cfg.bundleId.trim();
    this.defaultSandbox = Boolean(cfg.defaultSandbox);
  }

  getAuthToken(): string {
    const nowSec = Math.floor(Date.now() / 1000);
    // Apple requires tokens to be refreshed at most once every 20m and no later than 60m.
    if (this.cachedJwt && nowSec - this.cachedJwt.issuedAt < 45 * 60) {
      return this.cachedJwt.token;
    }
    const token = signApnsJwt(this.privateKey, this.keyId, this.teamId, nowSec);
    this.cachedJwt = { token, issuedAt: nowSec };
    return token;
  }

  private getSession(sandbox: boolean): http2.ClientHttp2Session {
    const origin = sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) {
      return existing;
    }
    const session = http2.connect(origin);
    session.on("error", () => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin);
    });
    session.on("close", () => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin);
    });
    this.sessions.set(origin, session);
    return session;
  }

  send(payload: ApnsPayload): Promise<ApnsSendResult> {
    const sandbox = payload.sandbox ?? this.defaultSandbox;
    const session = this.getSession(sandbox);
    const aps: Record<string, unknown> = {
      alert: {
        title: payload.title,
        body: payload.body,
      },
      sound: payload.sound || "default",
      ...(typeof payload.badge === "number" ? { badge: payload.badge } : {}),
      ...(payload.sender ? { "mutable-content": 1 } : {}),
      ...(payload.threadId ? { "thread-id": payload.threadId } : {}),
    };
    const body = JSON.stringify({
      aps,
      ...(payload.data || {}),
      ...(payload.sender ? { bnkSender: payload.sender } : {}),
    });

    return new Promise<ApnsSendResult>((resolve) => {
      let settled = false;
      const done = (res: ApnsSendResult) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      const req = session.request({
        ":method": "POST",
        ":path": `/3/device/${payload.deviceToken}`,
        authorization: `bearer ${this.getAuthToken()}`,
        "apns-topic": this.bundleId,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body, "utf8")),
      });

      req.setTimeout(10_000, () => {
        req.close();
        done({ ok: false, status: 504, reason: "APNs request timed out" });
      });

      let status = 500;
      let apnsId: string | undefined;
      const chunks: Buffer[] = [];

      req.on("response", (headers) => {
        status = Number(headers[":status"] ?? 500);
        if (typeof headers["apns-id"] === "string") apnsId = headers["apns-id"];
      });
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("error", (err) => {
        done({ ok: false, status: 502, reason: err.message });
      });
      req.on("end", () => {
        if (status === 200) {
          done({ ok: true, status, apnsId });
          return;
        }
        let reason = `HTTP ${status}`;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: string };
          if (parsed.reason) reason = parsed.reason;
        } catch {
          // ignore
        }
        const unregistered =
          status === 410 || reason === "Unregistered" || reason === "BadDeviceToken";
        done({ ok: false, status, apnsId, reason, unregistered });
      });

      req.end(body);
    });
  }

  close(): void {
    for (const s of this.sessions.values()) {
      try {
        s.close();
      } catch {
        // ignore
      }
    }
    this.sessions.clear();
  }
}
