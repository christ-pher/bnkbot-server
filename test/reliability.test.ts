import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { computeNextRun, matchesCron } from "../src/cron.ts";
import { createBnkServer } from "../src/index.ts";
import { Store } from "../src/store.ts";
import { Operations } from "../src/operations.ts";
import { readJson, writeJsonAtomic } from "../src/persistence.ts";
import { upsertMemory, searchBrainFts, closeBrain } from "../src/brain.ts";
import type { OperationsApi } from "../src/contract.ts";

function temp(t: test.TestContext) {
  const path = mkdtempSync(join(tmpdir(), "bnk-check-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
test("scheduled timestamps match New York, fractional offsets, DST and leap years", () => {
  for (const [schedule, zone, from, expected] of [
    ["0 9 * * *", "America/New_York", "2026-12-10T00:00Z", "2026-12-10T14:00Z"],
    ["0 9 * * *", "Asia/Kathmandu", "2026-12-10T00:00Z", "2026-12-10T03:15Z"],
    ["30 2 * * *", "America/New_York", "2026-03-08T06:00Z", "2026-03-09T06:30Z"],
    ["30 1 * * *", "America/New_York", "2026-11-01T05:30Z", "2026-11-01T06:30Z"],
    ["0 0 29 2 *", "UTC", "2026-12-10T00:00Z", "2028-02-29T00:00Z"],
  ]) {
    const result = computeNextRun(schedule, new Date(from), zone);
    assert.equal(result, new Date(expected).toISOString());
    assert.ok(matchesCron(schedule, new Date(result!), zone));
  }
  assert.equal(computeNextRun("0 0 31 2 *", new Date(), "UTC"), null);
  assert.throws(() => computeNextRun("1x * * * *"));
});
test("missing, corrupt and wrong-shaped data are distinct and backups rotate", (t) => {
  const dir = temp(t),
    file = join(dir, "agents.json");
  assert.deepEqual(readJson(file, []), []);
  for (const value of [[{ id: "a" }], [{ id: "b" }], [{ id: "c" }]]) writeJsonAtomic(file, value);
  assert.deepEqual(readJson(file + ".bak", []), [{ id: "b" }]);
  assert.deepEqual(readJson(file + ".bak.2", []), [{ id: "a" }]);
  for (const bad of ["{", "null", "{}", "[null]", "[{}]"]) {
    writeFileSync(file, bad);
    assert.throws(() => new Store(dir), /agents.json/);
    assert.equal(readFileSync(file, "utf8"), bad);
  }
});
test("run accounting distinguishes intermediate turns and recovers unfinished runs", (t) => {
  const dir = temp(t),
    store = new Store(dir),
    file = join(dir, "ops.db"),
    agentId = store.listAgents()[0].id;
  let ops = new Operations(file);
  ops.queue("first", agentId, "cron", store);
  ops.queue("second", agentId, "cron", store);
  const query = new URL("http://localhost/api/activity");
  ops.observe({ type: "agent_status", agentId, source: "cron", isStreaming: true }, store);
  const active = (ops.query(query, store, new Set([agentId])) as OperationsApi["activity"]).runs;
  assert.equal(active.find((r) => r.id === "first")?.status, "awaiting input");
  assert.equal(active.find((r) => r.id === "second")?.status, "queued");
  ops.finishQueued("second", true);
  ops.usage("agent:" + agentId, 42);
  ops.observe(
    { type: "tool_start", agentId, toolCall: { name: "read", args: {}, id: "1", status: "running" } },
    store,
  );
  ops.observe({ type: "run_settled", agentId, aborted: false }, store);
  ops.observe({ type: "group_status", groupId: "1", isRunning: true, activeAgentId: agentId }, store);
  ops.observe({ type: "group_turn_done", groupId: "1", agentId }, store);
  ops.queue("orphan", agentId, "wake", store);
  ops.db.close();
  ops = new Operations(file);
  const { runs } = ops.query(new URL("http://localhost/api/activity"), store) as OperationsApi["activity"];
  assert.equal(runs.find((r) => r.id === "orphan")?.status, "interrupted");
  assert.equal(runs.find((r) => r.source === "group")?.status, "interrupted");
  const first = runs.find((r) => r.id === "first")!;
  assert.equal(first.status, "completed");
  assert.equal(first.tokens, 42);
  assert.deepEqual(first.tools, ["read"]);
  assert.equal(runs.find((r) => r.id === "second")?.status, "failed");
  ops.db.close();
});
test("operations API, memory lifecycle, search, preferences and schedule preview", async (t) => {
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "test",
    dataDir: temp(t),
    enableCronLoop: false,
  });
  const { port } = await app.start();
  const agentId = app.store.listAgents()[0].id;
  const file = app.store.getAgentPaths(agentId).brainDb;
  t.after(async () => {
    closeBrain(file);
    await app.close();
  });
  const base = "http://127.0.0.1:" + port + "/api/";
  const request = async (path: string, body?: object) => {
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer test", "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    assert.ok(res.ok, path + " " + res.status);
    return (await res.json()) as any;
  };
  assert.equal((await fetch(base + "activity")).status, 401);
  app.store.updateUserProfile({ timezone: "Asia/Kathmandu" });
  const preview = await request("schedule-preview?schedule=0+9+*+*+*");
  assert.equal(preview.times.length, 3);
  assert.equal(preview.timezone, "Asia/Kathmandu");
  assert.equal(new Set(preview.times).size, 3);
  await request("preferences", { agentId, muted: true });
  assert.deepEqual((await request("activity")).muted, [agentId]);
  const { id } = upsertMemory(file, { content: "kiwifruit" });
  for (const value of [true, false]) {
    await request("preferences", { agentId, id, field: "archived", value });
    assert.equal(searchBrainFts(file, "kiwifruit").length, value ? 0 : 1);
  }
  await request("preferences", { agentId, id, field: "pinned", value: true });
  const [m] = (await request("memories?agent=" + agentId)).memories;
  assert.ok(m.last_used);
  assert.equal(m.pinned, 1);
  app.store.appendMessage(agentId, { id: "x", role: "assistant", text: "test phrase", timestamp: 100 });
  assert.equal((await request("conversations?q=PHRASE")).hits[0].messageId, "x");
  assert.equal((await request("conversations?kind=agent&id=" + agentId)).hits.length, 1);
  assert.equal((await request("health")).inference.status, "unchecked");
});
test("encrypted snapshot roundtrip refuses overwrite and wrong passphrase", (t) => {
  const dir = temp(t),
    source = join(dir, "source"),
    target = join(dir, "restore"),
    archive = join(dir, "backup.gpg"),
    pass = join(dir, "pass");
  mkdirSync(source);
  writeFileSync(join(source, "agents.json"), "[]");
  writeFileSync(join(source, ".vault.key"), "fixture");
  writeFileSync(pass, "temporary test only");
  const run = (...args: string[]) =>
    execFileSync("./scripts/snapshot.sh", args, {
      stdio: "pipe",
      env: { ...process.env, GNUPGHOME: join(dir, "gpg"), BNK_PASSPHRASE_FILE: pass },
    });
  mkdirSync(join(dir, "gpg"), { mode: 0o700 });
  run("backup", source, archive);
  run("restore", archive, target);
  assert.equal(readFileSync(join(target, ".vault.key"), "utf8"), "fixture");
  assert.throws(() => run("restore", archive, target));
  writeFileSync(pass, "incorrect");
  assert.throws(() => run("restore", archive, join(dir, "bad")));
});
