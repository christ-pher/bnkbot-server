import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { signApnsJwt, type ApnsPayload } from "../src/apns.ts";
import { createPushRelayServer } from "../src/index.ts";

test("signApnsJwt produces a valid ES256 JWT verifiable with its public key", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwt = signApnsJwt(privateKey, "KEY1234567", "TEAM123456", 1700000000);
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
    alg: string;
    kid: string;
  };
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
    iss: string;
    iat: number;
  };
  assert.equal(header.alg, "ES256");
  assert.equal(header.kid, "KEY1234567");
  assert.equal(claims.iss, "TEAM123456");
  assert.equal(claims.iat, 1700000000);

  const sig = Buffer.from(parts[2], "base64url");
  assert.equal(sig.length, 64); // raw IEEE-P1363 r||s for P-256
  const ok = crypto.verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    sig
  );
  assert.equal(ok, true);
});

test("relay enforces auth, token validation, payload sanitization, 410 unregistered, and rate limits", async () => {
  const sent: ApnsPayload[] = [];
  const validToken = "a".repeat(64);
  const deadToken = "b".repeat(64);

  const relay = createPushRelayServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "relay-secret",
    rateLimitPerIp: 10,
    rateLimitPerToken: 2,
    apnsSender: async (payload) => {
      sent.push(payload);
      if (payload.deviceToken === deadToken) {
        return { ok: false, status: 410, reason: "Unregistered", unregistered: true };
      }
      return { ok: true, status: 200, apnsId: "apns-123" };
    },
  });

  const { port } = await relay.start();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = {
    authorization: "Bearer relay-secret",
    "content-type": "application/json",
  };

  try {
    // Health check works without auth
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; authRequired: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.authRequired, true);

    // Missing/wrong auth rejected
    const unauth = await fetch(`${base}/v1/push`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceToken: validToken, title: "Hi", body: "Test" }),
    });
    assert.equal(unauth.status, 401);

    // Invalid device token rejected
    const badTok = await fetch(`${base}/v1/push`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceToken: "not-hex!", title: "Hi", body: "Test" }),
    });
    assert.equal(badTok.status, 400);

    // Valid push succeeds, strips unknown metadata keys, and sanitizes sender metadata for Communication Notifications
    const okRes = await fetch(`${base}/v1/push`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deviceToken: validToken,
        title: "Homelab Squad",
        body: "Ops: Woot deal found!",
        data: { groupId: "group-1", type: "group_reply", evilKey: "drop-me" },
        sender: {
          name: "Homelab Squad",
          color: "#5E5CE6",
          isGroup: true,
          memberCount: 7,
          members: [
            { name: "Boonk", color: "#0A84FF" },
            { name: "Ops", color: "invalid-color" },
            { name: "Research assistant for infrastructure and networks", color: "#ABCDEF" },
            { name: "Atlas", color: "#34C759" },
            { name: "Nova", color: "#FF9F0A" },
            { name: "ExtraSix", color: "#FF3B30" },
          ],
        },
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].data, { groupId: "group-1", type: "group_reply" });
    assert.equal(sent[0].threadId, "group:group-1");
    assert.deepEqual(sent[0].sender, {
      name: "Homelab Squad",
      color: "#5E5CE6",
      isGroup: true,
      memberCount: 7,
      members: [
        { name: "Boonk", color: "#0A84FF", avatarSeed: 400726324 },
        { name: "Ops", color: "#0A84FF", avatarSeed: 3089275291 },
        { name: "Research assistant for infrastructure an", color: "#ABCDEF", avatarSeed: 280305922 },
        { name: "Atlas", color: "#34C759", avatarSeed: 3407328204 },
        { name: "Nova", color: "#FF9F0A", avatarSeed: 2173952735 },
      ],
    });

    // 410 Unregistered propagated cleanly so bnkbot-server can prune stale tokens
    const deadRes = await fetch(`${base}/v1/push`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceToken: deadToken, title: "Boonk", body: "Ping" }),
    });
    assert.equal(deadRes.status, 410);
    const deadJson = (await deadRes.json()) as { unregistered: boolean };
    assert.equal(deadJson.unregistered, true);

    // Per-device rate limit kicks in on 3rd push to validToken
    const ok2 = await fetch(`${base}/v1/push`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceToken: validToken, title: "2", body: "Two" }),
    });
    assert.equal(ok2.status, 200);
    const limited = await fetch(`${base}/v1/push`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceToken: validToken, title: "3", body: "Three" }),
    });
    assert.equal(limited.status, 429);
  } finally {
    await relay.close();
  }
});
