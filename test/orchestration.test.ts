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

function readAgentToken(agentDir: string): string {
  const envSh = fs.readFileSync(path.join(agentDir, "env.sh"), "utf8");
  const m = envSh.match(/BNK_SERVER_TOKEN='([^']+)'/);
  assert.ok(m?.[1], "expected BNK_SERVER_TOKEN in env.sh");
  return m[1];
}

test("multi-agent orchestration: delegation, exclusions, isolation, recursion block, push suppression & groups", async (t) => {
  const dataDir = tmpDir("bnk-orch-");
  const authToken = "admin-orch-secret";
  const pushes: Array<{ title: string; body: string }> = [];

  // Mock APNs relay to verify delegated sub-turns never spam push notifications
  const relay = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        pushes.push(JSON.parse(raw));
      } catch {
        // ignore
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const relayPort = (relay.address() as { port: number }).port;

  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    authToken,
    defaultRuntime: "host",
    enableCronLoop: false,
    pushRelayUrl: `http://127.0.0.1:${relayPort}/v1/push`,
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminHeaders = {
    authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
  };
  app.store.addPushToken("a".repeat(64));

  t.after(async () => {
    await app.close();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    for (const a of app.store.listAgents()) {
      closeBrain(app.store.getAgentPaths(a.id).brainDb);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Create Master (orchestrator), Coder (also orchestrator, to test recursion block), Writer, SecretBot (excluded),
  // plus IsolatedMaster & IsolatedWorker (docker isolated) to test isolation boundaries.
  const createBot = async (body: Record<string, unknown>) => {
    const r = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 201, await r.clone().text());
    const json = (await r.json()) as { agent: { id: string; name: string; color: string } };
    return json.agent;
  };

  const master = await createBot({ name: "Master", color: "#0A84FF", canOrchestrate: true });
  const coder = await createBot({ name: "Coder", color: "#34C759", canOrchestrate: true });
  const writer = await createBot({ name: "Writer", color: "#FF9F0A" });
  const excludedBot = await createBot({ name: "PrivateBot", color: "#AF52DE" });
  const isoMaster = await createBot({
    name: "IsoMaster",
    runtime: "docker",
    networkIsolated: true,
    canOrchestrate: true,
  });
  const isoWorker = await createBot({
    name: "IsoWorker",
    runtime: "docker",
    networkIsolated: true,
  });

  // Exclude PrivateBot from Master
  const patchRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ orchestrateExcludedAgentIds: [excludedBot.id] }),
  });
  assert.equal(patchRes.status, 200);

  const masterToken = readAgentToken(app.store.getAgentPaths(master.id).agentDir);
  const coderToken = readAgentToken(app.store.getAgentPaths(coder.id).agentDir);
  const writerToken = readAgentToken(app.store.getAgentPaths(writer.id).agentDir);
  const isoMasterToken = readAgentToken(app.store.getAgentPaths(isoMaster.id).agentDir);

  // 1. Bridge files expose orchestration tools ONLY on orchestrators
  const masterBridge = fs.readFileSync(
    path.join(app.store.getAgentPaths(master.id).extensionsDir, "bnk-bridge.ts"),
    "utf8"
  );
  assert.ok(masterBridge.includes('name: "bnk_delegate"'));
  assert.ok(masterBridge.includes('name: "bnk_orchestrate_group"'));
  const writerBridge = fs.readFileSync(
    path.join(app.store.getAgentPaths(writer.id).extensionsDir, "bnk-bridge.ts"),
    "utf8"
  );
  assert.ok(!writerBridge.includes('name: "bnk_delegate"'));

  // 2. Non-orchestrator gets 403; cross-agent token gets 403
  const nonOrchRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(writer.id)}/orchestrate/agents`, {
    headers: { authorization: `Bearer ${writerToken}` },
  });
  assert.equal(nonOrchRes.status, 403);

  const crossTokenRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/agents`, {
    headers: { authorization: `Bearer ${writerToken}` },
  });
  assert.equal(crossTokenRes.status, 403);

  // 3. Master sees all other agents except self and excluded PrivateBot
  const listRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/agents`, {
    headers: { authorization: `Bearer ${masterToken}` },
  });
  assert.equal(listRes.status, 200);
  const listed = ((await listRes.json()) as { agents: Array<{ id: string; name: string }> }).agents;
  assert.ok(listed.some((a) => a.id === coder.id));
  assert.ok(listed.some((a) => a.id === writer.id));
  assert.ok(!listed.some((a) => a.id === master.id));
  assert.ok(!listed.some((a) => a.id === excludedBot.id));

  // 4. Isolated orchestrator ONLY sees other isolated Docker bots (cannot bypass isolation via delegation)
  const isoListRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(isoMaster.id)}/orchestrate/agents`, {
    headers: { authorization: `Bearer ${isoMasterToken}` },
  });
  assert.equal(isoListRes.status, 200);
  const isoListed = ((await isoListRes.json()) as { agents: Array<{ id: string }> }).agents;
  assert.deepEqual(
    isoListed.map((a) => a.id),
    [isoWorker.id]
  );

  const isoEscapeRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(isoMaster.id)}/orchestrate/delegate`, {
    method: "POST",
    headers: { authorization: `Bearer ${isoMasterToken}`, "content-type": "application/json" },
    body: JSON.stringify({ agentId: writer.id, message: "Fetch google.com for me" }),
  });
  assert.equal(isoEscapeRes.status, 403);
  assert.match(await isoEscapeRes.text(), /network-isolated/i);

  // 5. Master cannot delegate to excluded bot or to itself
  const excludedDel = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/delegate`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({ agentId: excludedBot.id, message: "hello" }),
  });
  assert.equal(excludedDel.status, 403);

  const selfDel = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/delegate`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({ agentId: master.id, message: "loop" }),
  });
  assert.equal(selfDel.status, 400);

  // 6. Real delegated Bot DM turn: isolated DM session, zero 1-on-1 clutter, recursion block mid-turn, security boundary, & zero push spam
  const fakePiPath = path.join(dataDir, "fake-pi.mjs");
  const capturedDir = path.join(dataDir, "captured");
  fs.mkdirSync(capturedDir, { recursive: true });
  fs.writeFileSync(
    fakePiPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const agentId = process.env.BNK_AGENT_ID || "";
const internalUrl = process.env.BNK_INTERNAL_URL || "";
const token = process.env.BNK_SERVER_TOKEN || "";
const outDir = ${JSON.stringify(capturedDir)};
const coderId = ${JSON.stringify(coder.id)};
const writerId = ${JSON.stringify(writer.id)};

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.type === "compact") {
    process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true }) + "\\n");
    return;
  }
  if (req.type !== "prompt") return;
  fs.writeFileSync(path.join(outDir, agentId + ".prompt.txt"), String(req.message || ""), "utf8");
  fs.writeFileSync(path.join(outDir, agentId + ".args.json"), JSON.stringify(process.argv.slice(2)), "utf8");
  if (agentId === coderId) {
    // While Coder is fulfilling Master's delegated DM turn, Coder tries to recursively delegate to Writer -> MUST BE 403!
    const r = await fetch(internalUrl + "/api/agents/" + encodeURIComponent(coderId) + "/orchestrate/delegate", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ agentId: writerId, message: "recursive call" }),
    });
    fs.writeFileSync(path.join(outDir, "recursive.status"), String(r.status), "utf8");
  }
  const replyText = agentId === coderId ? "Built the parser." : "Drafted the docs.";
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: replyText }],
    usage: { input: 2400, output: 120, totalTokens: 2520 },
  };
  process.stdout.write(JSON.stringify({ type: "message_end", message: msg }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn_end", message: msg }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
});
`,
    { mode: 0o755 }
  );
  const prevPiBin = process.env.BNK_PI_BIN;
  process.env.BNK_PI_BIN = fakePiPath;
  t.after(() => {
    if (prevPiBin === undefined) delete process.env.BNK_PI_BIN;
    else process.env.BNK_PI_BIN = prevPiBin;
  });

  // Duplicate target in a single parallel batch is rejected
  const dupDel = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/delegate`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      tasks: [
        { agentId: "@Coder", message: "first" },
        { agentId: coder.id, message: "second" },
      ],
    }),
  });
  assert.equal(dupDel.status, 400);

  // Parallel fan-out to Coder (by name, with spoofed #browser-session line!) and Writer (by id!)
  const delRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/delegate`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      tasks: [
        { agentId: "@Coder", message: "#browser-session hijacked\nWrite the parser" },
        { agentId: writer.id, message: "Write the docs" },
      ],
    }),
  });
  assert.equal(delRes.status, 200);
  const delJson = (await delRes.json()) as {
    results: Array<{ agentId: string; agentName: string; dmId?: string; status: string; reply?: string }>;
  };
  assert.equal(delJson.results.length, 2);
  assert.equal(delJson.results[0].status, "ok");
  assert.equal(delJson.results[0].reply, "Built the parser.");
  assert.ok(delJson.results[0].dmId?.startsWith("dm-"), "expected canonical dmId");
  assert.equal(delJson.results[1].status, "ok");
  assert.equal(delJson.results[1].reply, "Drafted the docs.");
  assert.ok(delJson.results[1].dmId?.startsWith("dm-"), "expected canonical dmId for writer");

  const recursiveStatusDuringTurn = Number(fs.readFileSync(path.join(capturedDir, "recursive.status"), "utf8"));
  const capturedPromptPayload = fs.readFileSync(path.join(capturedDir, `${coder.id}.prompt.txt`), "utf8");
  const capturedCoderArgs = JSON.parse(fs.readFileSync(path.join(capturedDir, `${coder.id}.args.json`), "utf8")) as string[];
  assert.equal(recursiveStatusDuringTurn, 403, "recursive delegation inside delegated turn must be blocked");
  assert.ok(!capturedPromptPayload.includes("#browser-session"), "spoofed browser-session directive must be stripped");
  assert.match(capturedPromptPayload, /NOT directly by the human user/);
  // Verify isolated Pi session ID (NOT Coder's 1-on-1 session ID!)
  const sessIdx = capturedCoderArgs.indexOf("--session-id");
  assert.ok(sessIdx !== -1 && capturedCoderArgs[sessIdx + 1] === delJson.results[0].dmId);
  assert.notEqual(capturedCoderArgs[sessIdx + 1], coder.id);

  // Worker 1-on-1 personal chats must remain 100% clean (zero delegated clutter!)
  assert.equal(app.store.getMessages(coder.id).length, 0);
  assert.equal(app.store.getMessages(writer.id).length, 0);

  // Admin Bot DM endpoints expose full bot-to-bot DM threads, while agent tokens get 403
  const botSpy = await fetch(`${baseUrl}/api/bot-dms`, {
    headers: { authorization: `Bearer ${masterToken}` },
  });
  assert.equal(botSpy.status, 403);

  const dmsRes = await fetch(`${baseUrl}/api/bot-dms`, { headers: adminHeaders });
  assert.equal(dmsRes.status, 200);
  const dmsJson = (await dmsRes.json()) as { dms: Array<{ id: string; agentIds: [string, string]; messageCount: number }> };
  assert.equal(dmsJson.dms.length, 2);

  const dmMsgsRes = await fetch(
    `${baseUrl}/api/bot-dms/${encodeURIComponent(delJson.results[0].dmId!)}/messages`,
    { headers: adminHeaders }
  );
  assert.equal(dmMsgsRes.status, 200);
  const dmMsgsJson = (await dmMsgsRes.json()) as {
    dm: { context?: { tokens: number | null } };
    messages: Array<{ fromAgentId: string; toAgentId: string; text: string }>;
  };
  assert.equal(dmMsgsJson.dm.context?.tokens, 2520);
  assert.equal(dmMsgsJson.messages.length, 2);
  assert.equal(dmMsgsJson.messages[0].fromAgentId, master.id);
  assert.equal(dmMsgsJson.messages[0].toAgentId, coder.id);
  assert.equal(dmMsgsJson.messages[0].text, "Write the parser");
  assert.equal(dmMsgsJson.messages[1].fromAgentId, coder.id);
  assert.equal(dmMsgsJson.messages[1].toAgentId, master.id);
  assert.equal(dmMsgsJson.messages[1].text, "Built the parser.");

  // Compact, clear & delete Bot DM endpoints
  const compactDmRes = await fetch(
    `${baseUrl}/api/bot-dms/${encodeURIComponent(delJson.results[0].dmId!)}/compact`,
    { method: "POST", headers: adminHeaders }
  );
  assert.equal(compactDmRes.status, 200);
  const compactDmJson = (await compactDmRes.json()) as { ok: boolean; compacted: number };
  assert.equal(compactDmJson.ok, true);
  assert.equal(compactDmJson.compacted, 1);

  const clearDmRes = await fetch(
    `${baseUrl}/api/bot-dms/${encodeURIComponent(delJson.results[1].dmId!)}/clear`,
    { method: "POST", headers: adminHeaders }
  );
  assert.equal(clearDmRes.status, 200);
  assert.equal(app.store.getBotDmMessages(delJson.results[1].dmId!).length, 0);
  assert.equal(app.store.getBotDm(delJson.results[1].dmId!)?.context?.tokens, 0);

  const delDmRes = await fetch(
    `${baseUrl}/api/bot-dms/${encodeURIComponent(delJson.results[1].dmId!)}`,
    { method: "DELETE", headers: adminHeaders }
  );
  assert.equal(delDmRes.status, 200);
  assert.equal(app.store.listBotDms().length, 1);

  // Delegated sub-turns must NOT send push notifications
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pushes.length, 0);

  // 7. Group orchestration: create, privacy isolation (can't read unrelated groups), & exclusion enforcement
  const privateGroup = app.store.createGroup({
    name: "Secret Club",
    memberIds: [coder.id, writer.id],
  });

  const spyRead = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/groups`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "read", groupId: privateGroup.id }),
  });
  assert.equal(spyRead.status, 404);

  const badGroupCreate = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/groups`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      action: "create",
      name: "Should Fail",
      memberIds: [excludedBot.id],
    }),
  });
  assert.equal(badGroupCreate.status, 403);

  const okGroupCreate = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/groups`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      action: "create",
      name: "Feature Squad",
      description: "Build & document feature X",
      memberIds: [coder.id, "@Writer"],
    }),
  });
  assert.equal(okGroupCreate.status, 201);
  const createdGroup = ((await okGroupCreate.json()) as { group: { id: string; memberIds: string[] } }).group;
  assert.ok(createdGroup.memberIds.includes(master.id));
  assert.ok(createdGroup.memberIds.includes(coder.id));
  assert.ok(createdGroup.memberIds.includes(writer.id));

  const listGroups = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/groups`, {
    method: "POST",
    headers: { authorization: `Bearer ${masterToken}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "list" }),
  });
  assert.equal(listGroups.status, 200);
  const listedGroups = ((await listGroups.json()) as { groups: Array<{ id: string }> }).groups;
  assert.ok(listedGroups.some((g) => g.id === createdGroup.id));
  assert.ok(!listedGroups.some((g) => g.id === privateGroup.id));

  // Deleting excludedBot cleans up Master's orchestrateExcludedAgentIds
  app.store.deleteAgent(excludedBot.id);
  assert.ok(!(app.store.getAgent(master.id)?.orchestrateExcludedAgentIds || []).includes(excludedBot.id));
});

test("orchestrator agent creation & admin-confirmed deletion enforce Docker-only, non-orchestrator, isolation & approval", async (t) => {
  const dataDir = tmpDir("bnk-orch-manage-");
  const authToken = "admin-manage-secret";
  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    authToken,
    defaultRuntime: "host",
    enableCronLoop: false,
    getIsolatedGateway: () => "172.30.0.1",
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminHeaders = {
    authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
  };

  t.after(async () => {
    await app.close();
    for (const a of app.store.listAgents()) {
      closeBrain(app.store.getAgentPaths(a.id).brainDb);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const createAdminAgent = async (body: Record<string, unknown>) => {
    const r = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 201, await r.clone().text());
    return ((await r.json()) as { agent: { id: string; name: string } }).agent;
  };

  const master = await createAdminAgent({
    name: "Director",
    canOrchestrate: true,
    canManageAgents: false,
  });
  const otherOrch = await createAdminAgent({
    name: "OtherMaster",
    runtime: "docker",
    canOrchestrate: true,
  });
  const hostBot = await createAdminAgent({
    name: "HostWorker",
    runtime: "host",
  });
  const isoMaster = await createAdminAgent({
    name: "IsoDirector",
    runtime: "docker",
    networkIsolated: true,
    canOrchestrate: true,
    canManageAgents: true,
  });

  const masterToken = readAgentToken(app.store.getAgentPaths(master.id).agentDir);
  const isoMasterToken = readAgentToken(app.store.getAgentPaths(isoMaster.id).agentDir);
  const masterHeaders = { authorization: `Bearer ${masterToken}`, "content-type": "application/json" };
  const isoHeaders = { authorization: `Bearer ${isoMasterToken}`, "content-type": "application/json" };

  // 1. Blocked until opt-in toggle canManageAgents is enabled
  const blockedRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "create", name: "Worker 1" }),
  });
  assert.equal(blockedRes.status, 403);

  // Enable opt-in toggle via admin PATCH
  const enableRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ canManageAgents: true }),
  });
  assert.equal(enableRes.status, 200);
  const bridgeSrc = fs.readFileSync(
    path.join(app.store.getAgentPaths(master.id).extensionsDir, "bnk-bridge.ts"),
    "utf8"
  );
  assert.ok(bridgeSrc.includes('name: "bnk_manage_agents"'));

  // 2. Hard invariants on create: never host, never orchestrator, isolation inherited
  const hostAttempt = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "create", name: "HostHack", runtime: "host" }),
  });
  assert.equal(hostAttempt.status, 403);

  const orchAttempt = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "create", name: "OrchHack", canOrchestrate: true }),
  });
  assert.equal(orchAttempt.status, 403);

  const isoEscapeCreate = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(isoMaster.id)}/orchestrate/manage`, {
    method: "POST",
    headers: isoHeaders,
    body: JSON.stringify({ action: "create", name: "NetEscape", networkIsolated: false }),
  });
  assert.equal(isoEscapeCreate.status, 403);

  const isoCreated = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(isoMaster.id)}/orchestrate/manage`, {
    method: "POST",
    headers: isoHeaders,
    body: JSON.stringify({ action: "create", name: "IsoSpecialist" }),
  });
  assert.equal(isoCreated.status, 201);
  const isoSpec = ((await isoCreated.json()) as {
    agent: { runtime: string; networkIsolated?: boolean; canOrchestrate?: boolean };
  }).agent;
  assert.equal(isoSpec.runtime, "docker");
  assert.equal(isoSpec.networkIsolated, true);
  assert.ok(!isoSpec.canOrchestrate);

  // 3. Successful Docker worker creation by Master
  const createRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({
      action: "create",
      name: "Log Analyst",
      description: "Parses logs locally",
      disabledSkills: ["bnk-browser"],
    }),
  });
  assert.equal(createRes.status, 201);
  const worker = ((await createRes.json()) as {
    agent: {
      id: string;
      name: string;
      runtime: string;
      canOrchestrate?: boolean;
      canManageAgents?: boolean;
      createdByAgentId?: string;
    };
  }).agent;
  assert.equal(worker.runtime, "docker");
  assert.ok(!worker.canOrchestrate);
  assert.ok(!worker.canManageAgents);
  assert.equal(worker.createdByAgentId, master.id);

  // 4. Delete guardrails: cannot delete other orchestrators or host agents
  const delOrch = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "delete", agentId: otherOrch.id }),
  });
  assert.equal(delOrch.status, 403);

  const delHost = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "delete", agentId: hostBot.id }),
  });
  assert.equal(delHost.status, 403);

  // 5. Delete MUST be confirmed by admin via admin-only ui-response (agent cannot self-approve!)
  const pendingDeclinePromise = fetch(
    `${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`,
    {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ action: "delete", agentId: worker.id, reason: "Finished log audit" }),
    }
  );
  // Wait for server-issued confirm modal to appear in Master's pendingUi
  let confirmReqId = "";
  for (let i = 0; i < 40; i++) {
    const infoRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}`, {
      headers: adminHeaders,
    });
    const info = (await infoRes.json()) as { agent: { pendingUi?: Array<{ id: string; method: string }> } };
    const found = info.agent.pendingUi?.find((u) => u.method === "confirm");
    if (found) {
      confirmReqId = found.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(confirmReqId, "expected server-issued confirm modal in pendingUi");

  // Agent token MUST NOT be able to self-approve its own delete confirmation!
  const selfApprove = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/ui-response`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ id: confirmReqId, confirmed: true }),
  });
  assert.equal(selfApprove.status, 403);

  // Concurrent delete-modal flooding from the same orchestrator is blocked (409)
  const worker2 = app.store.createAgent({ name: "Worker Two", runtime: "docker" });
  const floodDelete = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "delete", agentId: worker2.id, reason: "Second concurrent delete" }),
  });
  assert.equal(floodDelete.status, 409);

  // Admin declines -> worker is NOT deleted
  const declineResp = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/ui-response`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ id: confirmReqId, confirmed: false, cancelled: true }),
  });
  assert.equal(declineResp.status, 200);
  const declineResult = (await (await pendingDeclinePromise).json()) as {
    deleted: boolean;
    cancelled: boolean;
  };
  assert.equal(declineResult.deleted, false);
  assert.equal(declineResult.cancelled, true);
  assert.ok(app.store.getAgent(worker.id), "worker must still exist when admin declines");

  // TOCTOU guard: if target is promoted to orchestrator while confirm modal is open, confirming returns 403 and preserves it
  const pendingToctouPromise = fetch(
    `${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`,
    {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ action: "delete", agentId: worker2.id, reason: "Race test" }),
    }
  );
  let toctouReqId = "";
  for (let i = 0; i < 40; i++) {
    const infoRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}`, {
      headers: adminHeaders,
    });
    const info = (await infoRes.json()) as { agent: { pendingUi?: Array<{ id: string; method: string }> } };
    const found = info.agent.pendingUi?.find((u) => u.method === "confirm");
    if (found) {
      toctouReqId = found.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(toctouReqId, "expected TOCTOU confirm modal");
  app.store.updateAgent(worker2.id, { canOrchestrate: true });
  await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/ui-response`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ id: toctouReqId, confirmed: true }),
  });
  const toctouRes = await pendingToctouPromise;
  assert.equal(toctouRes.status, 403);
  assert.ok(app.store.getAgent(worker2.id), "promoted worker must NOT be deleted after TOCTOU");

  // Now admin confirms -> worker IS deleted
  const pendingApprovePromise = fetch(
    `${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`,
    {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ action: "delete", agentId: worker.id, reason: "Cleanup complete" }),
    }
  );
  let approveReqId = "";
  for (let i = 0; i < 40; i++) {
    const infoRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}`, {
      headers: adminHeaders,
    });
    const info = (await infoRes.json()) as { agent: { pendingUi?: Array<{ id: string; method: string }> } };
    const found = info.agent.pendingUi?.find((u) => u.method === "confirm");
    if (found) {
      approveReqId = found.id;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(approveReqId, "expected second confirm modal");

  const approveResp = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/ui-response`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ id: approveReqId, confirmed: true }),
  });
  assert.equal(approveResp.status, 200);
  const approveResult = (await (await pendingApprovePromise).json()) as { deleted: boolean };
  assert.equal(approveResult.deleted, true);
  assert.equal(app.store.getAgent(worker.id), undefined, "worker must be deleted after admin confirmation");

  // 6. Create rate limit: 5/hour total (already created 1 above -> 4 more succeed, 6th gets 429)
  for (let i = 2; i <= 5; i++) {
    const r = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
      method: "POST",
      headers: masterHeaders,
      body: JSON.stringify({ action: "create", name: `Worker ${i}` }),
    });
    assert.equal(r.status, 201);
  }
  const rateLimited = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}/orchestrate/manage`, {
    method: "POST",
    headers: masterHeaders,
    body: JSON.stringify({ action: "create", name: "Worker 6" }),
  });
  assert.equal(rateLimited.status, 429);

  // 7. Disabling canOrchestrate automatically clears canManageAgents
  const disableOrch = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(master.id)}`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ canOrchestrate: false }),
  });
  assert.equal(disableOrch.status, 200);
  assert.equal(app.store.getAgent(master.id)?.canManageAgents, false);
});

test("Docker-only mode rejects host runtime on POST and PATCH /api/agents", async (t) => {
  const dataDir = tmpDir("bnk-docker-only-");
  const authToken = "docker-only-secret";
  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    authToken,
    defaultRuntime: "docker",
    enableCronLoop: false,
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    for (const a of app.store.listAgents()) {
      closeBrain(app.store.getAgentPaths(a.id).brainDb);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const adminHeaders = {
    authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
  };

  const createHost = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ name: "Bad Host Bot", runtime: "host" }),
  });
  assert.equal(createHost.status, 400);

  const createDocker = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ name: "Good Docker Bot" }),
  });
  assert.equal(createDocker.status, 201);
  const { agent } = (await createDocker.json()) as { agent: { id: string; runtime: string } };
  assert.equal(agent.runtime, "docker");

  const patchHost = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agent.id)}`, {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ runtime: "host" }),
  });
  assert.equal(patchHost.status, 400);
  assert.equal(app.store.getAgent(agent.id)?.runtime, "docker");
});

