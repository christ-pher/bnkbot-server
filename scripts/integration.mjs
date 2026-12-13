import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBnkServer } from "../src/index.ts";
import { closeBrain, upsertMemory } from "../src/brain.ts";
import WebSocket from "ws";

const { BnkApi } = await import(resolve(process.argv[2], "src/api.ts"));
let discoveries = 0;
const mock = createServer((req, res) => {
  discoveries++;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const dataDir = mkdtempSync(join(tmpdir(), "bnk-client-"));
const app = createBnkServer({
  host: "127.0.0.1",
  port: 0,
  enableCronLoop: false,
  dataDir,
  authToken: "fixture",
});
try {
  const { port } = await app.start();
  const base = "http://127.0.0.1:" + port;
  const api = new BnkApi(base, "fixture");
  app.store.updateInferenceConfig({
    baseUrl: "http://127.0.0.1:" + mock.address().port,
    apiKey: "fixture",
  });
  await assert.rejects(new BnkApi(base).operations("activity"), /Unauthorized/);
  assert.equal((await api.getHealth()).service, "bnk-agentd");
  const upgrades = await api.browserUpgrades();
  assert.equal(upgrades.automatic, false);
  assert.ok(upgrades.rows.every(row => !row.eligible || row.status === "available"));
  await assert.rejects(new BnkApi(base).browserUpgrades({ automatic: false }), /Unauthorized/);
  assert.equal(discoveries, 0);
  const [models] = await Promise.all([api.getModels(), api.getModels()]);
  assert.equal(discoveries, 1);
  assert.ok(models.models.some((m) => m.id === "fixture" && m.live));
  const {
    agents: [{ id }],
  } = await api.listAgents();
  const ws = new WebSocket(api.wsUrl());
  await once(ws, "open");
  const announced = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("No cron event")), 3000);
    ws.on("message", (raw) => {
      const data = JSON.parse(String(raw));
      if (data.type === "cron_updated") {
        clearTimeout(timeout);
        resolve(data.cron);
      }
    });
  });
  const { cron } = await api.createCron({
    agentId: id,
    name: "test",
    schedule: "0 9 * * *",
    prompt: "fixture",
  });
  assert.equal((await announced).id, cron.id);
  ws.close();
  await once(ws, "close");
  const schedule = "30 9 * * *";
  const { cron: updated } = await api.updateCron(cron.id, { schedule });
  assert.equal(updated.nextRunAt, (await api.operations("schedule-preview", { schedule })).times[0]);
  await api.deleteCron(cron.id);
  assert.equal((await api.listCrons()).crons.length, 0);
  const db = app.store.getAgentPaths(id).brainDb;
  const mem = upsertMemory(db, { content: "integration test" });
  await api.preference(id, { id: mem.id, field: "pinned", value: true });
  assert.equal((await api.operations("memories", { agent: id })).memories[0].pinned, 1);
  await api.preference(id, { muted: true });
  assert.deepEqual((await api.operations("activity")).muted, [id]);
  const response = await fetch(base + "/api/shortcut/prompt", {
    method: "POST",
    headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    body: JSON.stringify({ agent: "missing", message: "fixture" }),
  });
  assert.equal(response.status, 404);
  console.log("Mobile and daemon integration passed");
} finally {
  for (const agent of app.store.listAgents()) closeBrain(app.store.getAgentPaths(agent.id).brainDb);
  await app.close();
  mock.close();
  rmSync(dataDir, { recursive: true, force: true });
}
