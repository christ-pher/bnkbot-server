import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBnkServer } from "../src/index.ts";
import { GroupRuntimeManager } from "../src/group-runtime.ts";
import { Store } from "../src/store.ts";
import type { ServerEvent } from "../src/types.ts";
import { closeBrain } from "../src/brain.ts";

for (const source of ["cron", "wake"] as const) {
  test(source + " publishes only the settled alert and keeps tool names in Activity", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-alert-"));
    const app = createBnkServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: dir,
      authToken: "fixture",
      defaultRuntime: "host",
      enableCronLoop: false,
    });
    const { port } = await app.start();
    const id = app.store.listAgents()[0].id;
    t.after(async () => {
      await app.close();
      closeBrain(app.store.getAgentPaths(id).brainDb);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const proc = (app.runtime as any).getOrCreate(id);
    const events: ServerEvent[] = [];
    const broadcast = proc.emit;
    proc.emit = (event: ServerEvent) => {
      events.push(event);
      broadcast(event);
    };
    proc.refreshContextStats = async () => {};
    const send = (type: string, props = {}) => proc.handleLine(JSON.stringify({ type, ...props }));
    const messages = () => app.store.getMessages(id);
    const turn = (text: string, extra = {}) => {
      send("turn_start");
      send("message_update", { assistantMessageEvent: { type: "text_delta", delta: text } });
      send("message_update", {
        assistantMessageEvent: { type: "thinking_delta", delta: "private thoughts" },
      });
      const message = {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private thoughts" },
          { type: "text", text },
        ],
        ...extra,
      };
      send("message_end", { message });
      send("turn_end", { message });
    };
    const run = (finish: () => void, aborted = false) => {
      events.length = 0;
      const before = messages().length;
      proc.sendCommand = async () => {
        send("agent_start");
        send("turn_start");
        send("tool_execution_start", {
          toolName: "read",
          toolCallId: "demo",
          args: { path: "private file" },
        });
        send("tool_execution_update", {
          toolCallId: "demo",
          partialResult: { content: [{ type: "text", text: "internal" }] },
        });
        send("tool_execution_end", { toolCallId: "demo", result: "internal" });
        send("turn_end", { message: { role: "assistant", content: "Checking deals" } });
        turn("I will alert you");
        finish();
        assert.equal(messages().length, before);
        send("agent_settled", { aborted });
        return { disposition: "started" };
      };
      return app.runtime.promptAndWait(id, {
        source,
        message: "[Automation: test] internal trigger",
        timeoutMs: 2000,
      });
    };
    const activity = async () => {
      const response = await fetch("http://127.0.0.1:" + port + "/api/activity", {
        headers: { Authorization: "Bearer fixture" },
      });
      assert.equal(response.status, 200);
      return (await response.json()).runs[0];
    };
    const alert = "Deal found for $99";
    assert.equal(await run(() => turn(alert)), alert);
    assert.equal(messages().length, 1);
    const [m] = messages();
    assert.equal(m.text, alert);
    assert.equal(m.source, source);
    assert.equal(m.thinking, undefined);
    assert.equal(m.toolCalls, undefined);
    assert.equal(events.filter((e) => e.type === "message_final").length, 1);
    assert.equal(events.find((e) => e.type === "run_settled")?.finalText, alert);
    assert.doesNotMatch(
      JSON.stringify(events),
      /Checking deals|I will alert|private thoughts|internal|private file/,
    );
    const logged = await activity();
    assert.deepEqual(logged.tools, ["read"]);
    assert.equal(logged.status, "completed");
    assert.equal(logged.source, source);
    for (const text of ["Duplicate. [SILENT]", "HEARTBEAT_OK", ""]) {
      assert.equal(await run(() => turn(text)), "");
      assert.equal(messages().length, 1);
      assert.equal(events.find((e) => e.type === "run_settled")?.finalText, undefined);
      assert.ok(
        !events.some((e) =>
          [
            "message_final",
            "message_created",
            "tool_start",
            "tool_update",
            "tool_end",
            "thinking_delta",
            "text_delta",
          ].includes(e.type),
        ),
      );
    }
    assert.equal(await run(() => turn("Incomplete"), true), "");
    assert.equal((await activity()).status, "interrupted");
    assert.equal(await run(() => turn("Calling tool", { stopReason: "toolUse" })), "");
    assert.equal(messages().length, 1);
    await assert.rejects(
      run(() => turn("partial text", { stopReason: "error", errorMessage: "Provider failed" })),
      /Provider failed/,
    );
    assert.equal(messages().length, 2);
    assert.equal(messages()[1].error, "Provider failed");
    assert.equal(messages()[1].text, "");
    assert.equal((await activity()).status, "failed");
    assert.equal(await run(() => turn("Next alert")), "Next alert");
    assert.equal(messages().length, 3);
    assert.equal(
      await run(() => {
        turn("Incomplete", { stopReason: "error", errorMessage: "Transient failure" });
        turn("Recovered", { stopReason: "stop" });
      }),
      "Recovered",
    );
    assert.equal(messages().length, 4);
    assert.equal(messages()[3].text, "Recovered");
    // A chat steer must not expose the tool turn already in flight, nor feed
    // the subsequent chat answer back into a cron or wake notification.
    events.length = 0;
    proc.sendCommand = async (cmd: { streamingBehavior?: string }) => {
      if (!cmd.streamingBehavior) {
        send("agent_start");
        send("turn_start");
        await app.runtime.prompt(id, { message: "User steer", streamingBehavior: "steer" });
        send("message_update", { assistantMessageEvent: { type: "text_delta", delta: "private tail" } });
        send("turn_end", {
          message: { role: "assistant", content: "private tail", stopReason: "toolUse" },
        });
        send("message_start", {
          message: { role: "user", content: [{ type: "text", text: "User steer" }] },
        });
        turn("Chat response");
        send("agent_settled");
      }
      return { disposition: "started" };
    };
    assert.equal(
      await app.runtime.promptAndWait(id, { source, message: "Background check", timeoutMs: 2000 }),
      "",
    );
    assert.doesNotMatch(JSON.stringify(events), /private tail/);
    assert.deepEqual(
      messages()
        .slice(-2)
        .map((m) => [m.source, m.text]),
      [
        ["chat", "User steer"],
        ["chat", "Chat response"],
      ],
    );
    proc.sendCommand = async () => ({ disposition: "started" });
    events.length = 0;
    await app.runtime.prompt(id, { message: "Ordinary chat" });
    send("agent_start");
    turn("Normal first answer");
    turn("Normal follow-up");
    send("agent_settled");
    assert.deepEqual(
      messages()
        .slice(-3)
        .map((m) => m.text),
      ["Ordinary chat", "Normal first answer", "Normal follow-up"],
    );
    assert.ok(events.some((e) => e.type === "text_delta"));
  });
}

test("group chat sends a single push per settled bot turn instead of every intermediate step", async (t) => {
  const pushed: Array<{ title: string; body: string; data?: Record<string, unknown>; threadId?: string }> = [];
  const relay = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const parsed = JSON.parse(raw) as {
        title: string;
        body: string;
        data?: Record<string, unknown>;
        threadId?: string;
      };
      pushed.push({ title: parsed.title, body: parsed.body, data: parsed.data, threadId: parsed.threadId });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ delivered: 1, invalidTokens: [] }));
    });
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", () => r()));
  const relayPort = (relay.address() as { port: number }).port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-group-push-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    authToken: "fixture",
    defaultRuntime: "host",
    enableCronLoop: false,
    pushRelayUrl: `http://127.0.0.1:${relayPort}`,
  });
  const { port } = await app.start();
  const agent = app.store.listAgents()[0];
  const outsider = app.store.createAgent({ name: "Outsider", runtime: "host" });
  app.store.addPushToken("a".repeat(64));
  const group = app.store.createGroup({ name: "Ops Crew", memberIds: [agent.id] });
  t.after(async () => {
    await app.close();
    relay.close();
    closeBrain(app.store.getAgentPaths(agent.id).brainDb);
    closeBrain(app.store.getAgentPaths(outsider.id).brainDb);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const emit = (app.runtime as any).emit as (e: ServerEvent) => void;
  const step = (text: string) =>
    emit({
      type: "group_message_created",
      groupId: group.id,
      message: {
        id: crypto.randomUUID(),
        role: "assistant",
        agentId: agent.id,
        agentName: agent.name,
        text,
        timestamp: Date.now(),
      },
    });

  // Two intermediate steps + final message -> no push until settled, then exactly 1 push with the final text.
  step("Checking logs...");
  step("Running diagnostics...");
  step("All services are healthy.");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(pushed.length, 0);

  emit({ type: "group_turn_done", groupId: group.id, agentId: agent.id, settled: true, failed: false });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].title, "Ops Crew");
  assert.equal(pushed[0].body, `${agent.name}: All services are healthy.`);

  // Failed/aborted turn sends no push.
  step("Partial aborted reply");
  emit({ type: "group_turn_done", groupId: group.id, agentId: agent.id, settled: true, failed: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pushed.length, 1);

  // Mid-run bnk_notify with groupId routes to the group and blocks non-members.
  const headers = { Authorization: "Bearer fixture", "content-type": "application/json" };
  const blocked = await fetch(`http://127.0.0.1:${port}/api/agents/${outsider.id}/notify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ body: "Sneaky ping", groupId: group.id }),
  });
  assert.equal(blocked.status, 403);

  const okNotify = await fetch(`http://127.0.0.1:${port}/api/agents/${agent.id}/notify`, {
    method: "POST",
    headers,
    body: JSON.stringify({ body: "Mid-run update", groupId: group.id }),
  });
  assert.equal(okNotify.status, 200);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].title, "Ops Crew");
  assert.equal(pushed[1].body, `${agent.name}: Mid-run update`);
  assert.equal(pushed[1].data?.groupId, group.id);
  assert.equal(pushed[1].threadId, `group:${group.id}`);

  // Generated bnk-bridge.ts defaults both bnk_send_file and bnk_notify to process.env.BNK_GROUP_ID.
  const bridge = fs.readFileSync(path.join(app.store.getAgentPaths(agent.id).extensionsDir, "bnk-bridge.ts"), "utf8");
  assert.match(bridge, /targetGroupId\s*=\s*params\.groupId\s*\|\|\s*process\.env\.BNK_GROUP_ID/);
  assert.match(bridge, /api\/agents\/\$\{encodeURIComponent\(agentId\)\}\/notify[\s\S]*?groupId/);
});

test("group orchestration handles Markdown @mentions and posts a pause notice at maxTurns", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-group-cap-"));
  const store = new Store(dir);
  const a1 = store.listAgents()[0];
  const a2 = store.createAgent({ name: "Hermes", runtime: "host" });
  const group = store.createGroup({ name: "Duo", memberIds: [a1.id, a2.id] });
  t.after(() => {
    closeBrain(store.getAgentPaths(a1.id).brainDb);
    closeBrain(store.getAgentPaths(a2.id).brainDb);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const groupRuntime = new GroupRuntimeManager({
    store,
    emit: () => {},
    getInternalUrl: () => "",
    getAgentToken: () => "",
  });

  // Ping-pong with bold Markdown @mentions until the 6-turn cap is reached for 2 members.
  const speakers: string[] = [];
  (groupRuntime as any).executeSingleAgentTurn = async (
    _run: unknown,
    _gid: string,
    agent: { id: string; name: string },
  ) => {
    speakers.push(agent.name);
    const other = agent.id === a1.id ? a2.name : a1.name;
    return { replyText: `Over to **@${other}**!`, toolsUsed: [] };
  };

  await (groupRuntime as any).runOrchestration(group, [a1, a2], [a1]);
  assert.equal(speakers.length, 6);
  const msgs = store.getGroupMessages(group.id);
  const pause = msgs.at(-1);
  assert.equal(pause?.role, "system");
  assert.match(pause?.text || "", /Paused after 6 turns \(@Boonk up next\)/);
});

test("group-scoped crons validate membership, run into the group chat, push to the group, and clean up on group delete", async (t) => {
  const pushed: Array<{ title: string; body: string; data?: Record<string, unknown>; threadId?: string }> = [];
  const relay = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const parsed = JSON.parse(raw) as {
        title: string;
        body: string;
        data?: Record<string, unknown>;
        threadId?: string;
      };
      pushed.push({ title: parsed.title, body: parsed.body, data: parsed.data, threadId: parsed.threadId });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ delivered: 1, invalidTokens: [] }));
    });
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", () => r()));
  const relayPort = (relay.address() as { port: number }).port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-group-cron-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    authToken: "fixture",
    defaultRuntime: "host",
    enableCronLoop: false,
    pushRelayUrl: `http://127.0.0.1:${relayPort}`,
  });
  const { port } = await app.start();
  const member = app.store.listAgents()[0];
  const outsider = app.store.createAgent({ name: "Outsider", runtime: "host" });
  app.store.addPushToken("b".repeat(64));
  const group = app.store.createGroup({ name: "Alpha Team", memberIds: [member.id] });
  t.after(async () => {
    await app.close();
    relay.close();
    closeBrain(app.store.getAgentPaths(member.id).brainDb);
    closeBrain(app.store.getAgentPaths(outsider.id).brainDb);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const headers = { Authorization: "Bearer fixture", "content-type": "application/json" };

  // Non-member cannot create a cron targeting the group.
  const denied = await fetch(`http://127.0.0.1:${port}/api/crons`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agentId: outsider.id,
      groupId: group.id,
      name: "Daily check",
      schedule: "0 9 * * *",
      prompt: "Report status",
    }),
  });
  assert.equal(denied.status, 403);

  // Member creates a group-scoped cron via API.
  const createdRes = await fetch(`http://127.0.0.1:${port}/api/crons`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agentId: member.id,
      groupId: group.id,
      name: "Morning brief",
      schedule: "0 9 * * *",
      prompt: "Summarize updates",
    }),
  });
  assert.equal(createdRes.status, 201);
  const { cron } = (await createdRes.json()) as { cron: { id: string; groupId?: string } };
  assert.equal(cron.groupId, group.id);

  // Generated bnk-bridge.ts defaults bnk_manage_cron create to process.env.BNK_GROUP_ID.
  const bridge = fs.readFileSync(path.join(app.store.getAgentPaths(member.id).extensionsDir, "bnk-bridge.ts"), "utf8");
  assert.match(bridge, /bnk_manage_cron[\s\S]*?targetGroupId\s*=\s*params\.groupId\s*\|\|\s*process\.env\.BNK_GROUP_ID/);

  // Deleting the group cleans up group-scoped crons cleanly.
  assert.equal(app.store.listCrons(member.id).length, 1);
  app.store.deleteGroup(group.id);
  assert.equal(app.store.listCrons(member.id).length, 0);
});

test("group chat saves attached files to every member workspace and delivers user images to every speaking member once", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-group-attach-"));
  const store = new Store(dir, { defaultRuntime: "host" });
  const a1 = store.listAgents()[0];
  const a2 = store.createAgent({ name: "Scout", runtime: "host" });
  const group = store.createGroup({ name: "Squad", memberIds: [a1.id, a2.id] });
  t.after(() => {
    closeBrain(store.getGroupBrainPath(group.id));
    closeBrain(store.getAgentPaths(a1.id).brainDb);
    closeBrain(store.getAgentPaths(a2.id).brainDb);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const groupRuntime = new GroupRuntimeManager({
    store,
    emit: () => {},
    getInternalUrl: () => "http://127.0.0.1:1",
    getAgentToken: () => "tok",
  });

  const seenByAgent: Array<{ id: string; prompt: string; imageCount: number }> = [];
  (groupRuntime as any).executeSingleAgentTurn = async (
    _run: unknown,
    _gid: string,
    agent: { id: string },
    promptText: string,
    images?: Array<{ data?: string }>
  ) => {
    seenByAgent.push({ id: agent.id, prompt: promptText, imageCount: images?.length ?? 0 });
    return { replyText: "ok", toolsUsed: [] };
  };

  const payloadB64 = Buffer.from("hello group").toString("base64");
  const { userMessage } = groupRuntime.sendPrompt(group.id, {
    message: "",
    images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    files: [{ name: "notes.txt", mimeType: "text/plain", data: payloadB64 }],
  });

  // Base64 stripped from stored file metadata; file written to both member workspaces.
  assert.equal(userMessage.files?.length, 1);
  assert.equal(userMessage.files?.[0].data, undefined);
  assert.equal(
    fs.readFileSync(path.join(store.getAgentPaths(a1.id).workspace, "uploads", "notes.txt"), "utf8"),
    "hello group"
  );
  assert.equal(
    fs.readFileSync(path.join(store.getAgentPaths(a2.id).workspace, "uploads", "notes.txt"), "utf8"),
    "hello group"
  );

  // Wait briefly for the async orchestration loop to finish both member turns.
  for (let i = 0; i < 40 && seenByAgent.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(seenByAgent.length, 2);
  assert.equal(seenByAgent[0].imageCount, 1);
  assert.equal(seenByAgent[1].imageCount, 1);
  assert.match(seenByAgent[0].prompt, /notes\.txt/);
  assert.match(seenByAgent[1].prompt, /notes\.txt/);
});

test("adding a busy agent to a group defers stop until turn settles, and forced stop emits run_settled", async (t) => {
  const { PiRuntimeManager } = await import("../src/pi-runtime.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-defer-stop-"));
  const store = new Store(dir, { defaultRuntime: "host" });
  const agent = store.listAgents()[0];
  const events: Array<{ type: string; isStreaming?: boolean; aborted?: boolean }> = [];
  t.after(() => {
    closeBrain(store.getAgentPaths(agent.id).brainDb);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const runtime = new PiRuntimeManager({
    store,
    emit: (ev) => events.push(ev as any),
    hasConnectedClients: () => true,
    getInternalUrl: () => "http://127.0.0.1:1",
    getAgentToken: () => "tok",
  });

  // 1. Defer stop when agent is actively streaming (simulating adding a busy cron agent to a group).
  const proc = (runtime as any).getOrCreate(agent.id);
  proc.isStreaming = true;
  await runtime.stopAgent(agent.id, false, { deferIfBusy: true });
  // Must STILL be streaming and registered while turn is in flight.
  assert.equal(runtime.isStreaming(agent.id), true);
  assert.equal((runtime as any).processes.has(agent.id), true);

  // When agent_settled arrives, turn settles cleanly and THEN the deferred stop removes the process.
  const idlePromise = runtime.waitForIdle(agent.id, 5000);
  (proc as any).handleLine(JSON.stringify({ type: "agent_settled" }));
  await idlePromise;
  assert.equal(runtime.isStreaming(agent.id), false);
  assert.equal((runtime as any).processes.has(agent.id), false);

  // 2. Forced stop() while streaming must emit agent_status(false) and run_settled(aborted:true).
  events.length = 0;
  const proc2 = (runtime as any).getOrCreate(agent.id);
  proc2.isStreaming = true;
  await runtime.stopAgent(agent.id, false);
  assert.equal(runtime.isStreaming(agent.id), false);
  assert.ok(events.some((e) => e.type === "agent_status" && e.isStreaming === false));
  assert.ok(events.some((e) => e.type === "run_settled" && e.aborted === true));
});
