import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeBrain } from "../src/brain.ts";
import { createBnkServer } from "../src/index.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("inference defaultThinkingLevel & periodic auto-sync update models, /props n_ctx, and default-tracking agents", async (t) => {
  const dataDir = tmpDir("bnk-inf-sync-");
  const authToken = "inf-sync-secret";

  let mockStatus = 200;
  let mockModels: Array<Record<string, unknown>> = [
    { id: "Qwen3-32B", meta: { n_ctx_train: 262144 } },
  ];
  let mockPropsCtx = 65536;

  const mockInference = http.createServer((req, res) => {
    if (mockStatus !== 200) {
      res.writeHead(mockStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "restarting" }));
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: mockModels }));
      return;
    }
    if (req.url === "/props") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ default_generation_settings: { n_ctx: mockPropsCtx } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockInference.listen(0, "127.0.0.1", resolve));
  const infPort = (mockInference.address() as { port: number }).port;
  const infBaseUrl = `http://127.0.0.1:${infPort}/v1`;

  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    authToken,
    defaultRuntime: "host",
    enableCronLoop: false,
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
  };

  t.after(async () => {
    await app.close();
    await new Promise<void>((resolve) => mockInference.close(() => resolve()));
    for (const a of app.store.listAgents()) {
      closeBrain(app.store.getAgentPaths(a.id).brainDb);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Configure provider pointing at mock inference server
  const initPut = await fetch(`${baseUrl}/api/config/inference`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ baseUrl: infBaseUrl }),
  });
  assert.equal(initPut.status, 200);
  const initJson = (await initPut.json()) as {
    inference: { defaultModel: string; defaultThinkingLevel: string; models: Array<{ id: string; contextWindow?: number }> };
  };
  // Active /props n_ctx (65536) must take precedence over static meta.n_ctx_train (262144)
  assert.equal(initJson.inference.defaultModel, "Qwen3-32B");
  assert.equal(initJson.inference.defaultThinkingLevel, "off");
  assert.equal(initJson.inference.models[0]?.contextWindow, 65536);

  // Create two bots: one on default thinking ("off"), one explicitly on "high"
  const botDefaultRes = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "DefaultBot" }),
  });
  const botDefault = ((await botDefaultRes.json()) as { agent: { id: string; thinkingLevel: string } }).agent;
  assert.equal(botDefault.thinkingLevel, "off");

  const botCustomRes = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "CustomBot", thinkingLevel: "high" }),
  });
  const botCustom = ((await botCustomRes.json()) as { agent: { id: string; thinkingLevel: string } }).agent;
  assert.equal(botCustom.thinkingLevel, "high");

  // Invalid defaultThinkingLevel is rejected with 400
  const badThink = await fetch(`${baseUrl}/api/config/inference`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ defaultThinkingLevel: "turbo" }),
  });
  assert.equal(badThink.status, 400);

  // Changing defaultThinkingLevel to "medium" migrates DefaultBot, preserves CustomBot, and applies to new bots
  const setThink = await fetch(`${baseUrl}/api/config/inference`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ defaultThinkingLevel: "medium" }),
  });
  assert.equal(setThink.status, 200);
  assert.equal(app.store.getAgent(botDefault.id)?.thinkingLevel, "medium");
  assert.equal(app.store.getAgent(botCustom.id)?.thinkingLevel, "high");

  const botNewRes = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "NewBot" }),
  });
  const botNew = ((await botNewRes.json()) as { agent: { id: string; thinkingLevel: string } }).agent;
  assert.equal(botNew.thinkingLevel, "medium");

  // Periodic sync: no change -> changed === false
  const noopSync = await app.syncModelsNow();
  assert.equal(noopSync.reachable, true);
  assert.equal(noopSync.changed, false);

  // Temporary outage: keeps existing configured models intact
  mockStatus = 503;
  const offlineSync = await app.syncModelsNow();
  assert.equal(offlineSync.reachable, false);
  assert.equal(offlineSync.changed, false);
  assert.equal(app.store.getInferenceConfig().defaultModel, "Qwen3-32B");

  // Inference server comes back with a swapped model + larger active /props n_ctx
  mockStatus = 200;
  mockModels = [{ id: "Qwen4-35B-A3B", meta: { n_ctx_train: 262144 } }];
  mockPropsCtx = 131072;
  const swapSync = await app.syncModelsNow();
  assert.equal(swapSync.reachable, true);
  assert.equal(swapSync.changed, true);

  const afterCfg = app.store.getInferenceConfig();
  assert.equal(afterCfg.defaultModel, "Qwen4-35B-A3B");
  assert.equal(afterCfg.models[0]?.contextWindow, 131072);
  // Agents on the old default model auto-migrated to the newly loaded live model
  assert.equal(app.store.getAgent(botDefault.id)?.model, `${afterCfg.provider}/Qwen4-35B-A3B`);
  assert.equal(app.store.getAgent(botNew.id)?.model, `${afterCfg.provider}/Qwen4-35B-A3B`);
});
