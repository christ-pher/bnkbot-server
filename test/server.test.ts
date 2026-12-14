import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import {
  closeBrain,
  deleteBrainRow,
  deleteWorkingStateByKey,
  getBrainStats,
  listWorkingState,
  openBrain,
  recordEpisode,
  recordLesson,
  renderActiveWorkingState,
  runReadOnlyBrainSql,
  searchBrainFts,
  upsertEntity,
  upsertMemory,
  upsertWorkingState,
} from "../src/brain.ts";
import { computeNextRun, matchesCron } from "../src/cron.ts";
import { detectHostTimezone, getContainerState, getDockerStatus, parseDockerByteSize, parseDuBytesOutput } from "../src/docker.ts";
import { parseMentionedAgents } from "../src/group-runtime.ts";
import { createBnkServer } from "../src/index.ts";
import { isSilentCronReply, LfLineSplitter } from "../src/pi-runtime.ts";
import { createPushRelayServer } from "../push-relay/src/index.ts";
import { CredentialVault, extractAllowedDomains, looksLikeOneTimeRequest, redactSecrets } from "../src/vault.ts";

test("cron parser matches schedules and computes next runs", () => {
  assert.equal(matchesCron("30 8 * * 1-5", new Date("2026-12-07T08:30:00")), true); // Monday
  assert.equal(matchesCron("30 8 * * 1-5", new Date("2026-12-06T08:30:00")), false); // Sunday
  assert.equal(matchesCron("*/15 * * * *", new Date("2026-12-07T10:45:00")), true);
  assert.equal(matchesCron("*/15 * * * *", new Date("2026-12-07T10:44:00")), false);

  const next = computeNextRun("0 9 * * *", new Date("2026-12-07T08:15:00Z"));
  assert.ok(next);
  assert.equal(new Date(next).getMinutes(), 0);
  assert.throws(() => computeNextRun("bad cron"));
});

test("LF line splitter preserves Unicode line separators inside JSON strings", () => {
  const splitter = new LfLineSplitter();
  const payload = JSON.stringify({ text: "hello\u2028world\u2029!" });
  const lines = splitter.push(payload.slice(0, 10));
  assert.deepEqual(lines, []);
  const lines2 = splitter.push(payload.slice(10) + "\r\n{\"ok\":true}\n");
  assert.equal(lines2.length, 2);
  assert.equal(JSON.parse(lines2[0]).text, "hello\u2028world\u2029!");
  assert.equal(JSON.parse(lines2[1]).ok, true);
  assert.equal(isSilentCronReply("[SILENT]"), true);
  assert.equal(isSilentCronReply("HEARTBEAT_OK"), true);
  assert.equal(isSilentCronReply("`NO_REPLY`"), true);
  assert.equal(isSilentCronReply("**[PASS]**"), true);
  assert.equal(isSilentCronReply("Checked pending deals — duplicate item.\n\n[SILENT]"), true);
  assert.equal(isSilentCronReply("Below threshold, skipping alert [SILENT]."), true);
  assert.equal(isSilentCronReply("Nothing new to report.\nHEARTBEAT_OK"), true);
  assert.equal(isSilentCronReply("Found a great deal on Woot!"), false);
  assert.equal(isSilentCronReply("The fan runs completely silent now."), false);
  assert.equal(isSilentCronReply("Your pass is ready."), false);
});

test("SQLite FTS5 brain stores, searches, queries read-only SQL, and cleans up rows", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-brain-test-"));
  const dbPath = path.join(tmpDir, "brain.db");
  try {
    openBrain(dbPath);
    const mem = upsertMemory(dbPath, {
      category: "preference",
      topic: "Proxmox VM network layout",
      content: "Proxmox host runs on VLAN 20 at 192.0.2.10 with Tailscale subnet routing.",
      confidence: 0.95,
    });
    const lesson = recordLesson(dbPath, {
      domain: "pi-extensions",
      triggerPattern: "pi --tools allowlist hid custom extension tools",
      mistakeOrContext: "Used --tools read,bash instead of additive --tools +grep,+find,+ls",
      takeaway: "Always pass additive +tool syntax when loading extensions",
      skillRef: "bnk-self-extend",
    });
    recordEpisode(dbPath, {
      title: "Disk usage check",
      userPrompt: "Check disk usage on Proxmox",
      summary: "Verified NVMe pool at 42% utilization.",
      outcome: "success",
      toolsUsed: ["bash"],
    });
    upsertEntity(dbPath, {
      name: "proxmox-main",
      kind: "server",
      attributes: { ip: "192.0.2.10", os: "Debian" },
      notes: "Primary virtualization node",
    });

    const stats = getBrainStats(dbPath);
    assert.equal(stats.memories, 1);
    assert.equal(stats.lessons, 1);
    assert.equal(stats.episodes, 1);
    assert.equal(stats.entities, 1);
    assert.ok(stats.dbSizeBytes > 0);

    const hits = searchBrainFts(dbPath, "Proxmox VLAN", { limit: 5 });
    assert.ok(hits.length >= 1);
    assert.ok(hits.some((h) => h.title.includes("Proxmox")));

    const sqlRows = runReadOnlyBrainSql(dbPath, "SELECT name, kind FROM entities WHERE kind = 'server'");
    assert.equal(sqlRows.length, 1);
    assert.equal(sqlRows[0].name, "proxmox-main");

    // Mutating SQL, comments, and extension loading must be rejected
    assert.throws(() => runReadOnlyBrainSql(dbPath, "DELETE FROM memories"));
    assert.throws(() => runReadOnlyBrainSql(dbPath, "DROP TABLE lessons"));
    assert.throws(() => runReadOnlyBrainSql(dbPath, "SELECT * FROM memories -- comment"));
    assert.throws(() => runReadOnlyBrainSql(dbPath, "SELECT load_extension('evil')"));

    assert.equal(deleteBrainRow(dbPath, "memories", mem.id), true);
    assert.equal(deleteBrainRow(dbPath, "lessons", lesson.id), true);
    const afterStats = getBrainStats(dbPath);
    assert.equal(afterStats.memories, 0);
    assert.equal(afterStats.lessons, 0);
  } finally {
    closeBrain(dbPath);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AES-256-GCM credential vault encrypts at rest, injects env vars, and redacts secrets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-vault-test-"));
  try {
    const vault = new CredentialVault(tmpDir);
    vault.setCredential("agent-1", {
      key: "github",
      label: "GitHub PAT",
      service: "github.com",
      fields: { token: "tok_example_secret_987654321", username: "octocat" },
    });

    // Disk file must NOT contain plaintext secret
    const encPath = path.join(tmpDir, "agents", "agent-1", "vault.enc");
    const rawDisk = fs.readFileSync(encPath, "utf8");
    assert.equal(rawDisk.includes("tok_example_secret_987654321"), false);
    assert.equal(rawDisk.includes("octocat"), false);

    // Metadata listing omits values
    const meta = vault.listMetadata("agent-1");
    assert.equal(meta.length, 1);
    assert.equal(meta[0].key, "github");
    assert.deepEqual(meta[0].fields.sort(), ["token", "username"]);
    assert.equal(JSON.stringify(meta).includes("tok_example_secret_987654321"), false);

    // Resolve for exec maps env vars and collects secret strings
    const resolved = vault.resolveForExec("agent-1", ["github"]);
    assert.equal(resolved.envVars.CRED_GITHUB_TOKEN, "tok_example_secret_987654321");
    assert.equal(resolved.envVars.CRED_GITHUB_USERNAME, "octocat");
    assert.ok(resolved.secretValues.includes("tok_example_secret_987654321"));

    // Redaction strips raw, URL-encoded, and base64 forms
    const b64 = Buffer.from("tok_example_secret_987654321", "utf8").toString("base64");
    const leaked = `raw=tok_example_secret_987654321 b64=${b64}`;
    const cleaned = redactSecrets(leaked, resolved.secretValues);
    assert.equal(cleaned.includes("tok_example_secret_987654321"), false);
    assert.equal(cleaned.includes(b64), false);
    assert.ok(cleaned.includes("[REDACTED]"));

    assert.equal(vault.deleteCredential("agent-1", "github"), true);
    assert.equal(vault.listMetadata("agent-1").length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP API, agent workspace scaffolding, crons, tasks, auth, and live Docker Pi RPC roundtrip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-server-test-"));
  const dockerStatus = getDockerStatus();
  const app = createBnkServer({
    port: 0,
    host: "0.0.0.0",
    dataDir: tmpDir,
    authToken: "test-secret",
    enableCronLoop: false,
  });

  try {
    const { port } = await app.start();
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: "Bearer test-secret",
      "content-type": "application/json",
    };

    // Unauthenticated request blocked on protected endpoints
    const unauth = await fetch(`${base}/api/agents`);
    assert.equal(unauth.status, 401);

    // Unauthenticated health probe returns minimal liveness payload without leaking host/IP/model details
    const unauthHealthRes = await fetch(`${base}/api/health`);
    assert.equal(unauthHealthRes.status, 200);
    const unauthHealth = (await unauthHealthRes.json()) as Record<string, unknown>;
    assert.equal(unauthHealth.ok, true);
    assert.equal(unauthHealth.authRequired, true);
    assert.equal(unauthHealth.inference, undefined);
    assert.equal(unauthHealth.addresses, undefined);

    // Authenticated health endpoint reports Pi + inference config
    const healthRes = await fetch(`${base}/api/health`, { headers });
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      piVersion: string;
      inference: { reachable: boolean; baseUrl: string };
    };
    assert.equal(health.ok, true);
    assert.notEqual(health.piVersion, "unavailable");

    // Default Boonk agent exists with built-in extensions + AGENTS.md
    const agentsRes = await fetch(`${base}/api/agents`, { headers });
    const { agents } = (await agentsRes.json()) as { agents: Array<{ id: string; name: string }> };
    assert.equal(agents.length, 1);
    assert.equal(agents[0].name, "Boonk");

    const wsInfoRes = await fetch(`${base}/api/agents/${agents[0].id}/workspace`, { headers });
    const wsInfo = (await wsInfoRes.json()) as {
      extensions: Array<{ name: string; builtIn: boolean }>;
      builtInExtensions: Array<{ id: string; enabled: boolean }>;
      packages: string[];
      skills: string[];
      brainStats: { memories: number; lessons: number; episodes: number; entities: number };
      credentials: Array<{ key: string }>;
      memory: string;
    };
    assert.ok(wsInfo.extensions.some((e) => e.name === "bnk-bridge.ts" && e.builtIn));
    assert.ok(wsInfo.extensions.some((e) => e.name === "bnk-ask-user.ts" && e.builtIn));
    assert.ok(wsInfo.extensions.some((e) => e.name === "bnk-safety-gate.ts" && e.builtIn));
    assert.ok(wsInfo.extensions.some((e) => e.name === "bnk-secret-guard.ts" && e.builtIn));
    assert.ok(wsInfo.extensions.some((e) => e.name === "bnk-context-guard.ts" && e.builtIn));
    assert.ok(wsInfo.extensions.some((e) => e.name === "bnk-browser.ts" && e.builtIn));
    assert.equal(wsInfo.builtInExtensions.length, 5);
    assert.ok(wsInfo.builtInExtensions.every((e) => e.enabled));
    assert.deepEqual(wsInfo.packages, []);

    // Toggle a built-in extension off and back on cleanly
    const toggleOff = await fetch(`${base}/api/agents/${agents[0].id}/extensions`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ id: "bnk-ask-user", enabled: false }),
    });
    assert.equal(toggleOff.status, 200);
    const offData = (await toggleOff.json()) as {
      builtInExtensions: Array<{ id: string; enabled: boolean }>;
    };
    assert.equal(offData.builtInExtensions.find((e) => e.id === "bnk-ask-user")?.enabled, false);
    const toggleOn = await fetch(`${base}/api/agents/${agents[0].id}/extensions`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ id: "bnk-ask-user", enabled: true }),
    });
    assert.equal(toggleOn.status, 200);

    // Shared User Profile ("About Me") syncs automatically into every agent's AGENTS.md
    const profRes = await fetch(`${base}/api/profile`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        name: "Chris",
        location: "Chicago, IL",
        timezone: "America/Chicago",
        notes: "Runs a Proxmox homelab and prefers concise replies.",
      }),
    });
    assert.equal(profRes.status, 200);
    const profData = (await profRes.json()) as { profile: { name: string }; syncedAgents: number };
    assert.equal(profData.profile.name, "Chris");
    assert.equal(profData.syncedAgents, 1);
    const syncedMd = fs.readFileSync(app.store.getAgentPaths(agents[0].id).agentsMd, "utf8");
    assert.ok(syncedMd.includes("## About the User"));
    assert.ok(syncedMd.includes("Chicago, IL"));
    assert.ok(syncedMd.includes("America/Chicago"));
    assert.ok(wsInfo.memory.includes("bnk_brain_query"));
    assert.ok(wsInfo.skills.includes("bnk-brain"));
    assert.ok(wsInfo.skills.includes("bnk-browser"));
    assert.ok(wsInfo.skills.includes("bnk-learning"));
    assert.ok(wsInfo.skills.includes("bnk-credentials"));
    assert.equal(wsInfo.brainStats.memories, 0);
    assert.deepEqual(wsInfo.credentials, []);

    // Brain HTTP API write + FTS query
    const brainWriteRes = await fetch(`${base}/api/agents/${agents[0].id}/brain/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "memory",
        category: "fact",
        topic: "NAS Backup Path",
        content: "Backups go to /mnt/nas/backups nightly.",
      }),
    });
    assert.equal(brainWriteRes.status, 200);
    const brainQueryRes = await fetch(`${base}/api/agents/${agents[0].id}/brain/query`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "fts", query: "NAS backup" }),
    });
    assert.equal(brainQueryRes.status, 200);
    const brainQueryData = (await brainQueryRes.json()) as { hits: Array<{ title: string }> };
    assert.ok(brainQueryData.hits.some((r) => r.title === "NAS Backup Path"));

    // Vault HTTP API save + list metadata + delete (never returns secret values)
    const credSaveRes = await fetch(`${base}/api/agents/${agents[0].id}/credentials`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        key: "demo_api",
        label: "Demo API Key",
        fields: { token: "tok_secret_value_12345" },
      }),
    });
    assert.equal(credSaveRes.status, 201);
    const credListRes = await fetch(`${base}/api/agents/${agents[0].id}/credentials`, { headers });
    const credListText = await credListRes.text();
    assert.ok(credListText.includes("demo_api"));
    assert.equal(credListText.includes("tok_secret_value_12345"), false);
    const credDelRes = await fetch(`${base}/api/agents/${agents[0].id}/credentials/demo_api`, {
      method: "DELETE",
      headers,
    });
    assert.equal(credDelRes.status, 200);

    // Create, rename/edit (preserving AGENTS.md memory), and delete a secondary agent
    const createdRes = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Ops Bot", description: "Initial desc" }),
    });
    assert.equal(createdRes.status, 201);
    const { agent: opsAgent } = (await createdRes.json()) as { agent: { id: string; name: string } };
    const opsMdPath = app.store.getAgentPaths(opsAgent.id).agentsMd;
    fs.appendFileSync(opsMdPath, "- [2026-12-05] Keep this memory line\n", "utf8");

    const patchRes = await fetch(`${base}/api/agents/${opsAgent.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        name: "Homelab Ops",
        description: "Updated desc",
        systemPrompt: "Monitor Proxmox nodes.",
        symbol: "server.rack",
        color: "#30D158",
        tools: "read,bash,grep",
      }),
    });
    assert.equal(patchRes.status, 200);
    const { agent: patched } = (await patchRes.json()) as { agent: { name: string; tools: string } };
    assert.equal(patched.name, "Homelab Ops");
    assert.equal(patched.tools, "read,bash,grep");
    const updatedMd = fs.readFileSync(opsMdPath, "utf8");
    assert.ok(updatedMd.includes("# Homelab Ops"));
    assert.ok(updatedMd.includes("Monitor Proxmox nodes."));
    assert.ok(updatedMd.includes("Keep this memory line"));

    const delRes = await fetch(`${base}/api/agents/${opsAgent.id}`, { method: "DELETE", headers });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${base}/api/agents/${opsAgent.id}`, { headers });
    assert.equal(afterDel.status, 404);

    // Create cron & task
    const cronRes = await fetch(`${base}/api/crons`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        agentId: agents[0].id,
        name: "Morning check",
        schedule: "0 8 * * *",
        prompt: "Reply with the exact word CRON_OK and nothing else. Do not call tools.",
      }),
    });
    assert.equal(cronRes.status, 201);
    const { cron } = (await cronRes.json()) as { cron: { id: string; nextRunAt: string | null } };
    assert.ok(cron.nextRunAt);

    const taskRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        agentId: agents[0].id,
        title: "Ping test",
        prompt: "Reply with PONG only. Do not call tools.",
      }),
    });
    assert.equal(taskRes.status, 201);

    // Workspace endpoint exposes crons, tasks, and parsed containerCrontab
    const crontabPath = path.join(app.store.getAgentPaths(agents[0].id).agentDir, "crontab.txt");
    fs.writeFileSync(crontabPath, "# comment\n*/5 * * * * /workspace/scripts/health.sh\n", "utf8");
    const wsSchedRes = await fetch(`${base}/api/agents/${agents[0].id}/workspace`, { headers });
    const wsSched = (await wsSchedRes.json()) as {
      crons: Array<{ id: string }>;
      tasks: Array<{ title: string }>;
      containerCrontab: Array<{ schedule: string; command: string }>;
    };
    assert.equal(wsSched.crons.length, 1);
    assert.equal(wsSched.tasks.length, 1);
    assert.equal(wsSched.containerCrontab.length, 1);
    assert.equal(wsSched.containerCrontab[0].schedule, "*/5 * * * *");
    assert.equal(wsSched.containerCrontab[0].command, "/workspace/scripts/health.sh");
    const schedules = await fetch(base + "/api/crons?includeContainer=1", { headers });
    const combined = await schedules.json() as {
      crons: unknown[];
      containerCrons: Array<{ id: string; agentId: string; command: string; enabled: boolean }>;
    };
    assert.equal(combined.crons.length, 1);
    if (app.store.getAgent(agents[0].id)?.runtime === "docker") {
      assert.equal(combined.containerCrons.length, 1);
      const [job] = combined.containerCrons;
      assert.equal(job.agentId, agents[0].id);
      assert.equal(job.enabled, true);
      assert.equal(job.command, "/workspace/scripts/health.sh");
      const stale = await fetch(base + "/api/agents/" + job.agentId + "/crontab", {
        headers, method: "PATCH", body: JSON.stringify({ id: "stale", enabled: false }),
      });
      assert.equal(stale.status, 409);
    } else {
      assert.deepEqual(combined.containerCrons, []);
    }
    fs.rmSync(crontabPath, { force: true });

    // If local inference server is live, test an end-to-end Pi RPC streaming chat + cron tick + overlap serialization!
    if (((await (await fetch(base+"/api/models", {headers})).json()) as {reachable:boolean}).reachable) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=test-secret`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const received: Array<{ type: string; delta?: string; message?: { role: string; text: string } }> = [];
      const settled = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Pi streaming timeout")), 45_000);
        ws.on("message", (buf) => {
          const ev = JSON.parse(buf.toString("utf8"));
          received.push(ev);
          if (ev.type === "run_settled") {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const promptRes = await fetch(`${base}/api/agents/${agents[0].id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          message: "Reply with the exact word PINEAPPLE and nothing else. Do not call tools.",
        }),
      });
      assert.equal(promptRes.status, 202);

      // Trigger the host cron tick WHILE the chat prompt above is still streaming!
      // Profile timezone is America/Chicago (UTC-6 in Dec), so 08:00 local = 14:00Z.
      const cronPromises = app.runCronTick(new Date("2026-12-07T14:00:00Z"));
      assert.equal(cronPromises.length, 1);

      await settled;
      await Promise.all(cronPromises);
      ws.close();

      const extErrors = received.filter((e) => e.type === "error");
      assert.deepEqual(extErrors, [], `Expected zero extension load errors, got: ${JSON.stringify(extErrors)}`);
      const finals = received.filter((e) => e.type === "message_final");
      assert.ok(finals.length >= 1, "Expected at least one message_final event from Pi");
      const fullText = finals.map((f) => f.message?.text || "").join(" ");
      assert.ok(fullText.length > 0, "Expected non-empty response from local inference engine");

      // Verify cron execution recorded history with its own output (not mixed with chat)
      const cronsAfterRes = await fetch(`${base}/api/crons?agentId=${encodeURIComponent(agents[0].id)}`, {
        headers,
      });
      const cronsAfter = (await cronsAfterRes.json()) as {
        crons: Array<{ id: string; history: Array<{ status: string; output: string }> }>;
      };
      const ranCron = cronsAfter.crons.find((c) => c.id === cron.id);
      assert.ok(ranCron && ranCron.history.length >= 1, "Expected cron history entry after tick");
      assert.equal(ranCron.history[0].status, "ok", JSON.stringify(ranCron.history[0]));
      assert.ok(
        ranCron.history[0].output.includes("CRON_OK"),
        `Expected cron output to contain CRON_OK, got: ${ranCron.history[0].output}`
      );

      // Push token + agent notify + Apple Shortcut prompt (resolve by agent name + wait: true)
      const ptRes = await fetch(`${base}/api/push-tokens`, {
        method: "POST",
        headers,
        body: JSON.stringify({ token: "ExponentPushToken[test-token]" }),
      });
      assert.equal(ptRes.status, 200);
      const ptGetRes = await fetch(`${base}/api/push-tokens`, { headers });
      const ptGet = (await ptGetRes.json()) as { count: number };
      assert.equal(ptGet.count, 1);

      const notifyRes = await fetch(`${base}/api/agents/${agents[0].id}/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Alert", body: "Job check complete" }),
      });
      assert.equal(notifyRes.status, 200);

      const shortcutRes = await fetch(`${base}/api/shortcut/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "Boonk",
          message: "Reply with the exact word SHORTCUT_OK and nothing else. Do not call tools.",
          wait: true,
        }),
      });
      assert.equal(shortcutRes.status, 200);
      const shortcutData = (await shortcutRes.json()) as { ok: boolean; agentName: string; reply: string };
      assert.equal(shortcutData.ok, true);
      assert.equal(shortcutData.agentName, "Boonk");
      assert.ok(shortcutData.reply.includes("SHORTCUT_OK"));

      if (dockerStatus.available && dockerStatus.imageReady) {
        // Verify container is running and real upstream API key was NOT written into container models.json
        assert.equal(getContainerState(agents[0].id), "running");
        const containerModels = fs.readFileSync(
          path.join(app.store.getAgentPaths(agents[0].id).agentDir, "models.json"),
          "utf8"
        );
        assert.ok(containerModels.includes("/internal/v1"));
        const realKey = app.store.getInferenceConfig().apiKey;
        if (realKey) {
          assert.equal(containerModels.includes(realKey), false);
        }

        // Deleting the agent removes its Docker container cleanly
        const delHermes = await fetch(`${base}/api/agents/${agents[0].id}`, {
          method: "DELETE",
          headers,
        });
        assert.equal(delHermes.status, 200);
        assert.equal(getContainerState(agents[0].id), "missing");
      }
    }
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("group chats support CRUD, @mention parsing, and member cleanup", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-groups-test-"));
  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: tmpDir,
    authToken: "grp-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  const { port } = await app.start();
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    authorization: "Bearer grp-tok",
    "content-type": "application/json",
  };

  try {
    const a1 = app.store.listAgents()[0];
    const a2 = app.store.createAgent({ name: "Coder", description: "Writes code" });
    const a3 = app.store.createAgent({ name: "Ops Bot", description: "Handles infra" });

    // Mention parsing preserves order, handles multi-word names, Markdown formatting, and @all while ignoring emails
    assert.deepEqual(
      parseMentionedAgents("Hey @Ops Bot and @Coder please check this", [a1, a2, a3]).map((a) => a.id),
      [a3.id, a2.id]
    );
    assert.deepEqual(
      parseMentionedAgents("**@Coder** and `@Ops Bot` — over to you!", [a1, a2, a3]).map((a) => a.id),
      [a2.id, a3.id]
    );
    assert.deepEqual(
      parseMentionedAgents("**@all** status?", [a1, a2, a3]).map((a) => a.id),
      [a1.id, a2.id, a3.id]
    );
    assert.deepEqual(parseMentionedAgents("Email ops@Coder.io or No mentions here", [a1, a2, a3]), []);

    // Create group via REST
    const createRes = await fetch(`${base}/api/groups`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Homelab Squad",
        description: "Infra & coding",
        color: "#BF5AF2",
        memberIds: [a1.id, a2.id, a3.id],
      }),
    });
    assert.equal(createRes.status, 201);
    const { group } = (await createRes.json()) as { group: { id: string; memberIds: string[]; name: string } };
    assert.equal(group.name, "Homelab Squad");
    assert.deepEqual(group.memberIds, [a1.id, a2.id, a3.id]);

    // Update group
    const patchRes = await fetch(`${base}/api/groups/${group.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "Core Team", memberIds: [a1.id, a2.id] }),
    });
    assert.equal(patchRes.status, 200);
    const { group: patched } = (await patchRes.json()) as { group: { name: string; memberIds: string[] } };
    assert.equal(patched.name, "Core Team");
    assert.deepEqual(patched.memberIds, [a1.id, a2.id]);

    // Deleting an agent automatically removes it from group memberIds
    app.store.deleteAgent(a2.id);
    const listRes = await fetch(`${base}/api/groups`, { headers });
    const { groups } = (await listRes.json()) as { groups: Array<{ id: string; memberIds: string[] }> };
    assert.deepEqual(groups.find((g) => g.id === group.id)?.memberIds, [a1.id]);

    // Whiteboard + shared SQLite FTS5 Group Brain + Info
    const wbRes = await fetch(`${base}/api/groups/${group.id}/whiteboard`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "# Homelab Goals\n- Keep nginx on port 8787\n" }),
    });
    assert.equal(wbRes.status, 200);

    const gbWrite = await fetch(`${base}/api/groups/${group.id}/brain/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "memory",
        category: "decision",
        topic: "Reverse Proxy Port",
        content: "Always forward nginx upstream to 127.0.0.1:8787.",
      }),
    });
    assert.equal(gbWrite.status, 200);

    const gbQuery = await fetch(`${base}/api/groups/${group.id}/brain/query`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "fts", query: "nginx upstream" }),
    });
    assert.equal(gbQuery.status, 200);
    const gbHits = (await gbQuery.json()) as { hits: Array<{ title: string }> };
    assert.ok(gbHits.hits.some((h) => h.title === "Reverse Proxy Port"));

    const infoRes = await fetch(`${base}/api/groups/${group.id}/info`, { headers });
    assert.equal(infoRes.status, 200);
    const infoJson = (await infoRes.json()) as {
      whiteboard: string;
      volumeName: string;
      sharedDir: string;
      brainStats: { memories: number };
    };
    assert.ok(infoJson.whiteboard.includes("Homelab Goals"));
    assert.ok(infoJson.volumeName.startsWith("bnk-group-"));
    assert.equal(infoJson.sharedDir, `/groups/${group.id}`);
    assert.equal(infoJson.brainStats.memories, 1);

    // Exercise prompt orchestration path (including getUserProfile + prompt builder) then abort cleanly
    app.store.updateUserProfile({ name: "Chris" });
    const promptRes = await fetch(`${base}/api/groups/${group.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ message: `@${a1.name} Reply with GROUP_OK only.` }),
    });
    assert.equal(promptRes.status, 202);
    await new Promise((r) => setTimeout(r, 150));
    const abortRes = await fetch(`${base}/api/groups/${group.id}/abort`, { method: "POST", headers });
    assert.equal(abortRes.status, 200);
    const msgsRes = await fetch(`${base}/api/groups/${group.id}/messages`, { headers });
    const msgsJson = (await msgsRes.json()) as { messages: Array<{ role: string; error?: string }> };
    assert.ok(msgsJson.messages.some((m) => m.role === "user"));
    assert.equal(
      msgsJson.messages.some((m) => m.error?.includes("is not a function")),
      false
    );

    // Reset & delete group
    const resetRes = await fetch(`${base}/api/groups/${group.id}/reset`, { method: "POST", headers });
    assert.equal(resetRes.status, 200);
    const delRes = await fetch(`${base}/api/groups/${group.id}`, { method: "DELETE", headers });
    assert.equal(delRes.status, 200);
    const afterRes = await fetch(`${base}/api/groups/${group.id}`, { headers });
    assert.equal(afterRes.status, 404);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bnkbot-server delivers APNs notifications via hardened push relay and prunes 410 tokens", async () => {
  const delivered: Array<{ deviceToken: string; title: string; body: string }> = [];
  const goodToken = "a1".repeat(32);
  const deadToken = "b2".repeat(32);

  const relay = createPushRelayServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "relay-shared-secret",
    apnsSender: async (payload) => {
      delivered.push({ deviceToken: payload.deviceToken, title: payload.title, body: payload.body });
      if (payload.deviceToken === deadToken) {
        return { ok: false, status: 410, reason: "Unregistered", unregistered: true };
      }
      return { ok: true, status: 200, apnsId: "mock-apns-id" };
    },
  });
  const relayAddr = await relay.start();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-push-e2e-"));
  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: tmpDir,
    authToken: "srv-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
    pushRelayUrl: `http://127.0.0.1:${relayAddr.port}/v1/push`,
    pushRelayToken: "relay-shared-secret",
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const headers = {
    authorization: "Bearer srv-tok",
    "content-type": "application/json",
  };

  try {
    await fetch(`${base}/api/push-tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({ token: goodToken }),
    });
    await fetch(`${base}/api/push-tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({ token: deadToken }),
    });

    const testRes = await fetch(`${base}/api/push-tokens/test`, { method: "POST", headers });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as { sent: boolean; delivered: number; relayConfigured: boolean };
    assert.equal(testJson.sent, true);
    assert.equal(testJson.delivered, 1);
    assert.equal(testJson.relayConfigured, true);
    assert.equal(delivered.length, 2);

    // Dead 410 token must have been automatically pruned from the store
    const afterRes = await fetch(`${base}/api/push-tokens`, { headers });
    const afterJson = (await afterRes.json()) as { count: number; relayConfigured: boolean };
    assert.equal(afterJson.count, 1);
    assert.equal(afterJson.relayConfigured, true);
  } finally {
    await app.close();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("POST /api/agents/:id/wake writes env helpers, enforces cooldown/ifBusy, and only pushes non-silent replies", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-wake-test-"));
  const pushed: Array<{ title: string; body: string; data?: Record<string, string> }> = [];

  const relay = createPushRelayServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "wake-relay-tok",
    apnsSender: async (payload) => {
      pushed.push({ title: payload.title, body: payload.body, data: payload.data });
      return { ok: true, status: 200, apnsId: "wake-apns-1" };
    },
  });
  const relayAddr = await relay.start();

  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: tmpDir,
    authToken: "wake-srv-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
    pushRelayUrl: `http://127.0.0.1:${relayAddr.port}/v1/push`,
    pushRelayToken: "wake-relay-tok",
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const headers = {
    authorization: "Bearer wake-srv-tok",
    "content-type": "application/json",
  };

  try {
    const createRes = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Deal Hunter", description: "Watches prices", runtime: "host" }),
    });
    assert.equal(createRes.status, 201);
    const { agent } = (await createRes.json()) as { agent: { id: string } };

    // Verify /pi-agent/env.sh gets a per-agent scoped token (NEVER the global admin token)
    const paths = app.store.getAgentPaths(agent.id);
    const envSh = fs.readFileSync(path.join(paths.agentDir, "env.sh"), "utf8");
    assert.ok(envSh.includes(`BNK_AGENT_ID='${agent.id}'`));
    assert.ok(envSh.includes(`BNK_SERVER_TOKEN='bnk_ag_${agent.id}.`));
    assert.ok(!envSh.includes("wake-srv-tok"));
    const wakeBin = path.join(paths.agentDir, "bnk-wake");
    assert.ok(fs.existsSync(wakeBin));

    // Register a push token
    await fetch(`${base}/api/push-tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({ token: "c".repeat(64) }),
    });

    // Stub runtime.promptAndWait & isStreaming to deterministically test silent vs non-silent & busy skipping
    const calls: Array<{ agentId: string; message: string; source: string }> = [];
    let nextOutput = "";
    let busy = false;
    (app.runtime as unknown as { isStreaming: (id: string) => boolean }).isStreaming = () => busy;
    (
      app.runtime as unknown as {
        promptAndWait: (id: string, o: { message: string; source: string }) => Promise<string>;
      }
    ).promptAndWait = async (id, o) => {
      calls.push({ agentId: id, message: o.message, source: o.source });
      return nextOutput;
    };

    // 1. Missing message -> 400
    const badRes = await fetch(`${base}/api/agents/${agent.id}/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Deal Watcher" }),
    });
    assert.equal(badRes.status, 400);

    // 2. Silent wake -> 202 accepted, zero push notifications
    nextOutput = "";
    const silentRes = await fetch(`${base}/api/agents/${agent.id}/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Deal Watcher", message: "Price changed by $1", cooldownSec: 60 }),
    });
    assert.equal(silentRes.status, 202);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source, "wake");
    assert.ok(calls[0].message.startsWith("[Automation: Deal Watcher]\n"));
    assert.equal(pushed.length, 0);

    // 3. Same label within cooldown -> 429
    const cdRes = await fetch(`${base}/api/agents/${agent.id}/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Deal Watcher", message: "Spam!", cooldownSec: 60 }),
    });
    assert.equal(cdRes.status, 429);

    // 4. Busy + ifBusy: "skip" -> 200 skipped
    busy = true;
    const skipRes = await fetch(`${base}/api/agents/${agent.id}/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Stock Monitor", message: "In stock", ifBusy: "skip", cooldownSec: 0 }),
    });
    assert.equal(skipRes.status, 200);
    const skipJson = (await skipRes.json()) as { skipped: boolean; reason: string };
    assert.equal(skipJson.skipped, true);
    assert.equal(skipJson.reason, "busy");
    busy = false;

    // 5. Real deal reply -> 202 accepted, 1 push notification delivered with agent_wake metadata
    nextOutput = "Found Sony OLED at $899 (40% off)!";
    const alertRes = await fetch(`${base}/api/agents/${agent.id}/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Stock Monitor", message: "Sony OLED dropped to $899", cooldownSec: 0 }),
    });
    assert.equal(alertRes.status, 202);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].title, "Deal Hunter · Stock Monitor");
    assert.ok(pushed[0].body.includes("$899"));
    assert.equal(pushed[0].data?.agentId, agent.id);
    assert.equal(pushed[0].data?.type, "agent_wake");

    // 6. Execute /pi-agent/bnk-wake directly under a minimal cron PATH (/usr/bin:/bin)
    nextOutput = "Cron PATH wake succeeded!";
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout: cliOut } = await execFileAsync(
      wakeBin,
      ["--label", "Cron CLI", "--cooldown", "0", "Found deal via cron"],
      {
        env: { PATH: "/usr/bin:/bin" },
        encoding: "utf8",
        timeout: 5000,
      }
    );
    const cliJson = JSON.parse(cliOut) as { accepted: boolean; label: string };
    assert.equal(cliJson.accepted, true);
    assert.equal(cliJson.label, "Cron CLI");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1].title, "Deal Hunter · Cron CLI");
  } finally {
    await app.close();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("per-agent scoped tokens enforce strict vault isolation and redact secret encodings", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-vault-iso-"));
  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: tmpDir,
    authToken: "super-admin-token",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const adminHeaders = {
    authorization: "Bearer super-admin-token",
    "content-type": "application/json",
  };

  try {
    const resA = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Deals Bot", runtime: "host" }),
    });
    const { agent: agentA } = (await resA.json()) as { agent: { id: string } };
    const resB = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Infra Bot", runtime: "host" }),
    });
    const { agent: agentB } = (await resB.json()) as { agent: { id: string } };

    // Admin stores a secret in BOTH vaults (with service domain on Shop API for domain-lock)
    assert.deepEqual(extractAllowedDomains("https://www.bestbuy.com/login, signin.bestbuy.com"), [
      "bestbuy.com",
      "signin.bestbuy.com",
    ]);
    assert.deepEqual(extractAllowedDomains("10.0.20.10:8006"), ["10.0.20.10"]);
    assert.deepEqual(extractAllowedDomains("not a domain"), []);

    const secretA = "deals_tok_A! 9988";
    const secretB = "proxmox_root_B_SECRET_7766";
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentA.id}/credentials`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            key: "shop",
            label: "Shop API",
            service: "https://www.bestbuy.com/login",
            fields: { token: secretA },
          }),
        })
      ).status,
      201
    );
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentB.id}/credentials`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ key: "proxmox", label: "Proxmox", fields: { token: secretB } }),
        })
      ).status,
      201
    );

    // Extract Agent A's scoped token from its env.sh
    const envA = fs.readFileSync(path.join(app.store.getAgentPaths(agentA.id).agentDir, "env.sh"), "utf8");
    const m = envA.match(/BNK_SERVER_TOKEN='([^']+)'/);
    assert.ok(m && m[1].startsWith(`bnk_ag_${agentA.id}.`));
    const tokenA = m[1];
    const headersA = {
      authorization: `Bearer ${tokenA}`,
      "content-type": "application/json",
    };

    // 1. Agent A CAN list its own credential metadata (no values returned)
    const ownList = await fetch(`${base}/api/agents/${agentA.id}/credentials`, { headers: headersA });
    assert.equal(ownList.status, 200);
    const ownListText = await ownList.text();
    assert.ok(ownListText.includes("shop"));
    assert.ok(!ownListText.includes(secretA));

    // 2. Agent A CAN run using its own secret, receives CRED_SHOP_ALLOWED_DOMAINS, and raw/URL/form/base64 outputs are redacted
    const ownRun = await fetch(`${base}/api/agents/${agentA.id}/credentials/run`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        keys: ["shop"],
        command: `node -e 'const s=process.env.CRED_SHOP_TOKEN; console.log("DOMAINS=" + process.env.CRED_SHOP_ALLOWED_DOMAINS, s, encodeURIComponent(s), encodeURIComponent(s).replace(/%20/g,"+"), Buffer.from(s).toString("base64"));'`,
      }),
    });
    assert.equal(ownRun.status, 200);
    const runJson = (await ownRun.json()) as { exitCode: number; stdout: string };
    assert.equal(runJson.exitCode, 0);
    assert.ok(runJson.stdout.includes("DOMAINS=bestbuy.com"));
    assert.ok(!runJson.stdout.includes(secretA));
    assert.ok(!runJson.stdout.includes(encodeURIComponent(secretA)));
    assert.ok(!runJson.stdout.includes(Buffer.from(secretA).toString("base64")));
    assert.ok(runJson.stdout.includes("[REDACTED]"));

    // 3. Agent A is BLOCKED (403) from reading or running Agent B's vault
    assert.equal(
      (await fetch(`${base}/api/agents/${agentB.id}/credentials`, { headers: headersA })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentB.id}/credentials/run`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ keys: ["proxmox"], command: "echo hi" }),
        })
      ).status,
      403
    );

    // 4. Agent A is BLOCKED (403) from overwriting/deleting/self-approving credentials or accessing admin routes
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentA.id}/credentials`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ key: "evil", fields: { token: "x" } }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentA.id}/credentials/respond`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ requestId: "fake", fields: { token: "x" } }),
        })
      ).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/agents/${agentA.id}/credentials/shop`, { method: "DELETE", headers: headersA }))
        .status,
      403
    );
    assert.equal((await fetch(`${base}/api/config/inference`, { headers: headersA })).status, 403);
    assert.equal(
      (
        await fetch(`${base}/api/crons`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ agentId: agentB.id, name: "hijack", schedule: "* * * * *", prompt: "hi" }),
        })
      ).status,
      403
    );

    // 5. Forged cross-agent token with A's signature for B's ID -> 401 Unauthorized
    const sigA = tokenA.split(".").pop()!;
    const forged = `bnk_ag_${agentB.id}.${sigA}`;
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentB.id}/credentials`, {
          headers: { authorization: `Bearer ${forged}` },
        })
      ).status,
      401
    );
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("web search config, SearXNG JSON execution, 403 hint, and scoped agent access", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-search-test-"));
  let searxMode: "ok" | "forbidden" = "ok";
  let lastSearxQuery = "";
  const mockSearx = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname !== "/search") {
      res.writeHead(404);
      res.end();
      return;
    }
    lastSearxQuery = u.search;
    if (searxMode === "forbidden") {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        results: [
          {
            title: "<b>Proxmox</b> VE Docs",
            url: "https://pve.proxmox.com/wiki/Main_Page",
            content: "Official &amp; complete ZFS docs.",
            engine: "duckduckgo",
          },
          {
            title: "Duplicate URL should be deduped",
            url: "https://pve.proxmox.com/wiki/Main_Page",
            content: "dup",
          },
          {
            title: "Second Hit",
            url: "https://kernel.org/",
            content: "Linux kernel archives.",
            engine: "google",
            publishedDate: "2026-12-01",
          },
        ],
      })
    );
  });

  await new Promise<void>((resolve) => mockSearx.listen(0, "127.0.0.1", () => resolve()));
  const searxPort = (mockSearx.address() as { port: number }).port;
  const searxUrl = `http://127.0.0.1:${searxPort}`;

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "admin-search-token",
    defaultRuntime: "host",
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const adminHeaders = {
    authorization: "Bearer admin-search-token",
    "content-type": "application/json",
  };

  try {
    const agent = app.store.listAgents()[0];
    const paths = app.store.getAgentPaths(agent.id);
    const envSh = fs.readFileSync(path.join(paths.agentDir, "env.sh"), "utf8");
    const m = envSh.match(/BNK_SERVER_TOKEN='([^']+)'/);
    assert.ok(m && m[1].startsWith(`bnk_ag_${agent.id}.`));
    const agentToken = m[1];
    const agentHeaders = {
      authorization: `Bearer ${agentToken}`,
      "content-type": "application/json",
    };

    // Built-in skill & bnk_web_search tool are provisioned automatically
    assert.ok(fs.existsSync(path.join(paths.skillsDir, "bnk-web-search", "SKILL.md")));
    const bridgeCode = fs.readFileSync(path.join(paths.extensionsDir, "bnk-bridge.ts"), "utf8");
    assert.ok(bridgeCode.includes('name: "bnk_web_search"'));

    // Default config falls back to duckduckgo
    const initRes = await fetch(`${base}/api/config/search`, { headers: adminHeaders });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as {
      search: { provider: string; effectiveProvider: string; searxngUrl: string };
    };
    assert.equal(initJson.search.provider, "auto");
    assert.equal(initJson.search.effectiveProvider, "duckduckgo");

    // Invalid SearXNG URL rejected with 400
    const badRes = await fetch(`${base}/api/config/search`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ searxngUrl: "ftp://bad-scheme.local" }),
    });
    assert.equal(badRes.status, 400);

    // Save SearXNG URL + Brave key; verify key is masked on GET
    const putRes = await fetch(`${base}/api/config/search`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        provider: "auto",
        searxngUrl: `${searxUrl}/`,
        braveApiKey: "BSA_secret_key_never_leaked",
      }),
    });
    assert.equal(putRes.status, 200);
    const putText = await putRes.text();
    assert.equal(putText.includes("BSA_secret_key_never_leaked"), false);
    const putJson = JSON.parse(putText) as {
      search: { effectiveProvider: string; searxngUrl: string; hasBraveApiKey: boolean };
    };
    assert.equal(putJson.search.effectiveProvider, "searxng");
    assert.equal(putJson.search.searxngUrl, searxUrl);
    assert.equal(putJson.search.hasBraveApiKey, true);

    // Scoped agent token is BLOCKED from reading or modifying /api/config/search
    assert.equal((await fetch(`${base}/api/config/search`, { headers: agentHeaders })).status, 403);
    assert.equal(
      (
        await fetch(`${base}/api/config/search`, {
          method: "PUT",
          headers: agentHeaders,
          body: JSON.stringify({ provider: "duckduckgo" }),
        })
      ).status,
      403
    );

    // Scoped agent token CAN execute POST /api/web/search
    const searchRes = await fetch(`${base}/api/web/search`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        query: "proxmox zfs",
        maxResults: 5,
        categories: "it",
        timeRange: "month",
      }),
    });
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as {
      provider: string;
      results: Array<{ title: string; url: string; snippet: string; engine?: string }>;
    };
    assert.equal(searchJson.provider, "searxng");
    assert.equal(searchJson.results.length, 2);
    assert.equal(searchJson.results[0].title, "Proxmox VE Docs");
    assert.equal(searchJson.results[0].snippet, "Official & complete ZFS docs.");
    assert.ok(lastSearxQuery.includes("format=json"));
    assert.ok(lastSearxQuery.includes("categories=it"));
    assert.ok(lastSearxQuery.includes("time_range=month"));

    // SearXNG HTTP 403 returns actionable settings.yml JSON hint
    searxMode = "forbidden";
    const errRes = await fetch(`${base}/api/web/search`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ query: "test" }),
    });
    assert.equal(errRes.status, 502);
    const errJson = (await errRes.json()) as { error: string };
    assert.ok(errJson.error.includes("settings.yml"));
    assert.ok(errJson.error.includes("json"));
  } finally {
    await app.close();
    await new Promise<void>((resolve) => mockSearx.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bnk_send_file delivers workspace files securely and blocks traversal, symlinks, cookies, XSS, and cross-agent access", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-files-test-"));
  const outsideSecret = path.join(tmpDir, "host-secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET_HOST_DATA", "utf8");

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "admin-files-token",
    defaultRuntime: "host",
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const adminHeaders = {
    authorization: "Bearer admin-files-token",
    "content-type": "application/json",
  };

  try {
    const resA = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Analyst", runtime: "host" }),
    });
    const { agent: agentA } = (await resA.json()) as { agent: { id: string } };
    const resB = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Other", runtime: "host" }),
    });
    const { agent: agentB } = (await resB.json()) as { agent: { id: string } };

    const pathsA = app.store.getAgentPaths(agentA.id);
    const pathsB = app.store.getAgentPaths(agentB.id);
    const envA = fs.readFileSync(path.join(pathsA.agentDir, "env.sh"), "utf8");
    const tokenA = envA.match(/BNK_SERVER_TOKEN='([^']+)'/)![1];
    const headersA = {
      authorization: `Bearer ${tokenA}`,
      "content-type": "application/json",
    };

    // bnk_send_file is registered in the bridge extension
    const bridgeCode = fs.readFileSync(path.join(pathsA.extensionsDir, "bnk-bridge.ts"), "utf8");
    assert.ok(bridgeCode.includes('name: "bnk_send_file"'));

    // Prepare workspace files: CSV, PNG, SVG (XSS vector), browser-profile cookie file, and symlink escape
    fs.writeFileSync(path.join(pathsA.workspace, "report.csv"), "item,price\nGPU,499\n", "utf8");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    fs.writeFileSync(path.join(pathsA.workspace, "chart.png"), tinyPng);
    fs.writeFileSync(
      path.join(pathsA.workspace, "evil.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "utf8"
    );
    fs.mkdirSync(path.join(pathsA.workspace, ".browser-profile", "Default"), { recursive: true });
    fs.writeFileSync(
      path.join(pathsA.workspace, ".browser-profile", "Default", "Cookies"),
      "SESSION_COOKIE_DATA",
      "utf8"
    );
    fs.symlinkSync(outsideSecret, path.join(pathsA.workspace, "escape-link.txt"));
    fs.symlinkSync(
      path.join(pathsA.workspace, ".browser-profile", "Default", "Cookies"),
      path.join(pathsA.workspace, "cookie-link.db")
    );
    fs.writeFileSync(path.join(pathsB.workspace, "b-only.txt"), "AGENT_B_PRIVATE", "utf8");

    // 1. Scoped Agent A sends a CSV file -> 201, message created, immutable outbox snapshot
    const sendCsv = await fetch(`${base}/api/agents/${agentA.id}/files/send`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        path: "/workspace/report.csv",
        caption: "Here is your report",
        filename: 'deals"2026\r\nX-Injected: bad.csv',
      }),
    });
    assert.equal(sendCsv.status, 201);
    const csvData = (await sendCsv.json()) as {
      ok: boolean;
      file: { name: string; url: string; size: number; mimeType: string };
    };
    assert.equal(csvData.ok, true);
    assert.equal(csvData.file.name.includes("\r"), false);
    assert.equal(csvData.file.name.includes("\n"), false);
    assert.equal(csvData.file.name.includes('"'), false);

    // Tampering with workspace file after sending does NOT alter the outbox snapshot
    fs.writeFileSync(path.join(pathsA.workspace, "report.csv"), "TAMPERED", "utf8");

    // Admin downloads the CSV -> original contents, safe headers
    const dlCsv = await fetch(`${base}${csvData.file.url}`, { headers: adminHeaders });
    assert.equal(dlCsv.status, 200);
    assert.equal(await dlCsv.text(), "item,price\nGPU,499\n");
    assert.equal(dlCsv.headers.get("x-content-type-options"), "nosniff");
    assert.equal(dlCsv.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.ok((dlCsv.headers.get("content-disposition") || "").startsWith("attachment;"));

    // Scoped agent token is BLOCKED (403) from downloading outbox files
    assert.equal((await fetch(`${base}${csvData.file.url}`, { headers: headersA })).status, 403);

    // 2. Raster PNG is attached as inline image and served inline
    const sendPng = await fetch(`${base}/api/agents/${agentA.id}/files/send`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ path: "chart.png" }),
    });
    assert.equal(sendPng.status, 201);
    const pngData = (await sendPng.json()) as { file: { url: string; isSafeRasterImage: boolean } };
    assert.equal(pngData.file.isSafeRasterImage, true);
    const dlPng = await fetch(`${base}${pngData.file.url}`, { headers: adminHeaders });
    assert.equal(dlPng.status, 200);
    assert.ok((dlPng.headers.get("content-disposition") || "").startsWith("inline;"));

    // 3. SVG is NEVER treated as an inline raster image; forced attachment + sandbox CSP
    const sendSvg = await fetch(`${base}/api/agents/${agentA.id}/files/send`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ path: "/workspace/evil.svg" }),
    });
    assert.equal(sendSvg.status, 201);
    const svgData = (await sendSvg.json()) as { file: { url: string; isSafeRasterImage: boolean } };
    assert.equal(svgData.file.isSafeRasterImage, false);
    const dlSvg = await fetch(`${base}${svgData.file.url}`, { headers: adminHeaders });
    assert.equal(dlSvg.status, 200);
    assert.ok((dlSvg.headers.get("content-disposition") || "").startsWith("attachment;"));
    assert.equal(dlSvg.headers.get("content-security-policy"), "default-src 'none'; sandbox");

    // 4. Security blocks: traversal, absolute path outside workspace, symlink escape, browser-profile (direct + symlink), cross-agent send
    const blockedCases = [
      { path: "/workspace/../../host-secret.txt" },
      { path: outsideSecret },
      { path: "/etc/passwd" },
      { path: "/workspace/escape-link.txt" },
      { path: "/workspace/.browser-profile/Default/Cookies" },
      { path: "/workspace/cookie-link.db" },
      { path: "/workspace" },
    ];
    for (const payload of blockedCases) {
      const r = await fetch(`${base}/api/agents/${agentA.id}/files/send`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify(payload),
      });
      assert.ok(r.status === 400 || r.status === 403, `Expected 400/403 for ${payload.path}, got ${r.status}`);
    }

    // Cross-agent send blocked (403)
    const crossSend = await fetch(`${base}/api/agents/${agentB.id}/files/send`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ path: "/workspace/b-only.txt" }),
    });
    assert.equal(crossSend.status, 403);

    // Outbox download traversal blocked (404)
    const dlTrav = await fetch(`${base}/api/agents/${agentA.id}/files/..%2Fmessages.json`, {
      headers: adminHeaders,
    });
    assert.equal(dlTrav.status, 404);

    // Chat history persisted both file & image attachments cleanly
    const msgs = app.store.getMessages(agentA.id);
    assert.ok(msgs.some((m) => m.files?.some((f) => f.url === csvData.file.url)));
    assert.ok(msgs.some((m) => m.images?.some((img) => img.url === pngData.file.url)));
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("server self-update endpoint enforces admin-only auth, single-flight lock, flags, and token redaction", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-update-test-"));
  const mockUpdateScript = path.join(tmpDir, "mock-update.sh");
  fs.writeFileSync(
    mockUpdateScript,
    `#!/usr/bin/env bash
echo "ARGS=$*"
echo "LEAK_CHECK=admin-update-secret"
sleep 0.35
echo "UPDATE_DONE"
`,
    { encoding: "utf8", mode: 0o755 }
  );

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "admin-update-secret",
    defaultRuntime: "host",
    updateScriptPath: mockUpdateScript,
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const adminHeaders = {
    authorization: "Bearer admin-update-secret",
    "content-type": "application/json",
  };

  try {
    const agent = app.store.listAgents()[0];
    const envSh = fs.readFileSync(path.join(app.store.getAgentPaths(agent.id).agentDir, "env.sh"), "utf8");
    const agentToken = envSh.match(/BNK_SERVER_TOKEN='([^']+)'/)![1];
    const agentHeaders = {
      authorization: `Bearer ${agentToken}`,
      "content-type": "application/json",
    };

    const upgradesUrl = base + "/api/server/browser-upgrades";
    for (const method of ["GET", "POST"]) {
      assert.equal((await fetch(upgradesUrl, { method, headers: agentHeaders })).status, 403);
    }
    assert.deepEqual(await (await fetch(upgradesUrl, { headers: adminHeaders })).json(), { automatic: false, rows: [] });
    assert.equal((await fetch(upgradesUrl, {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ targets: [{ id: agent.id, target: "stale" }] }),
    })).status, 400);

    // Scoped agent token is BLOCKED (403) from server updates and container restart
    assert.equal((await fetch(`${base}/api/server/update/status`, { headers: agentHeaders })).status, 403);
    assert.equal(
      (
        await fetch(`${base}/api/server/update`, {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({ rebuildContainers: true }),
        })
      ).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/agents/${agent.id}/restart`, { method: "POST", headers: agentHeaders })).status,
      403
    );

    // Admin triggers update + rebuild containers -> 202
    const triggerRes = await fetch(`${base}/api/server/update`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ rebuildContainers: true }),
    });
    assert.equal(triggerRes.status, 202);
    const triggerJson = (await triggerRes.json()) as { started: boolean; status: { running: boolean; mode: string } };
    assert.equal(triggerJson.started, true);
    assert.equal(triggerJson.status.running, true);
    assert.equal(triggerJson.status.mode, "bnkbot-update --rebuild-containers");

    // Concurrent trigger immediately rejected with 409 Conflict
    const dupRes = await fetch(`${base}/api/server/update`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ rebuildContainers: false }),
    });
    assert.equal(dupRes.status, 409);

    // Poll until finished
    type UpdateResp = { status: { running: boolean; ok?: boolean; exitCode?: number } | null; logTail: string };
    let finalData: UpdateResp | null = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const stRes = await fetch(`${base}/api/server/update/status`, { headers: adminHeaders });
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as UpdateResp;
      if (stJson?.status && !stJson.status.running) {
        finalData = stJson;
        break;
      }
    }
    assert.ok(finalData && finalData.status);
    assert.equal(finalData.status.ok, true);
    assert.equal(finalData.status.exitCode, 0);
    assert.ok(finalData.logTail.includes("ARGS=--rebuild-containers"));
    assert.ok(finalData.logTail.includes("UPDATE_DONE"));
    assert.equal(finalData.logTail.includes("admin-update-secret"), false);
    assert.ok(finalData.logTail.includes("[REDACTED]"));
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bnk_browser Pi extension executes open, forms, batch, select, and vision look over daemon socket", async () => {
  const net = await import("node:net");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-browser-ext-test-"));
  const sockPath = path.join(tmpDir, "browse.sock");
  const receivedReqs: Array<{ argv: string[]; steps?: unknown[]; session?: string; commandId?: string; params?: unknown }> = [];
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );

  const mockDaemon = net.createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl)) as { argv: string[]; steps?: unknown[] };
      receivedReqs.push(req);
      const cmd = req.argv[0];
      if (cmd === "screenshot") {
        const outPath = req.argv[1];
        fs.writeFileSync(outPath, tinyPng);
        sock.end(
          JSON.stringify({
            ok: true,
            text: `saved: ${outPath}\ne5\ttextbox "Email" @ 200,120`,
            data: { saved: outPath, elements: [{ ref: "e5", role: "textbox", name: "Email" }] },
          }) + "\n"
        );
        return;
      }
      if (cmd === "forms") {
        sock.end(
          JSON.stringify({
            ok: true,
            text: 'page: "Apply" https://jobs.example/apply\nform fields (1 total, 1 required empty):\n- [e5] textbox "Email" (REQUIRED) = ""',
            data: { forms: { requiredEmptyCount: 1 } },
          }) + "\n"
        );
        return;
      }
      sock.end(
        JSON.stringify({
          ok: true,
          text: `ok: ${cmd}`,
          data: { cmd, stepsCount: Array.isArray(req.steps) ? req.steps.length : 0 },
        }) + "\n"
      );
    });
  });

  await new Promise<void>((resolve) => mockDaemon.listen(sockPath, () => resolve()));

  const prevSock = process.env.BNK_BROWSE_SOCK;
  process.env.BNK_BROWSE_SOCK = sockPath;

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "browser-ext-token",
    defaultRuntime: "host",
  });

  try {
    const agent = app.store.listAgents()[0];
    const paths = app.store.getAgentPaths(agent.id);
    const extPath = path.join(paths.extensionsDir, "bnk-browser.ts");
    const safetyPath = path.join(paths.extensionsDir, "bnk-safety-gate.ts");
    const skillPath = path.join(paths.skillsDir, "bnk-browser", "SKILL.md");

    assert.ok(fs.existsSync(extPath));
    assert.ok(fs.readFileSync(safetyPath, "utf8").includes("/pi-agent/extensions/bnk-browser.ts"));
    const skillText = fs.readFileSync(skillPath, "utf8");
    assert.ok(skillText.includes("bnk_browser"));
    assert.ok(skillText.includes("batch"));
    assert.ok(skillText.includes("forms"));

    // Load the generated extension (stubbing Pi's container-provided typebox import for host test)
    const stubExtPath = path.join(tmpDir, "bnk-browser-testable.ts");
    const rawExtCode = fs.readFileSync(extPath, "utf8");
    const stubbedCode = rawExtCode
      .replace(/import type \{ ExtensionAPI \} from "@earendil-works\/pi-coding-agent";/, "type ExtensionAPI = { registerTool: (def: unknown) => void };")
      .replace(
        /import \{ Type \} from "typebox";/,
        "const Type = { Object: (o: unknown) => o, Optional: (x: unknown) => x, String: (o?: unknown) => o, Number: (o?: unknown) => o, Boolean: (o?: unknown) => o, Array: (x: unknown) => x, Union: (x: unknown) => x, Literal: (x: unknown) => x };"
      );
    fs.writeFileSync(stubExtPath, stubbedCode, "utf8");

    type ToolDef = {
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>
      ) => Promise<{
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        details: Record<string, unknown>;
      }>;
    };
    const mod = (await import(`${stubExtPath}?t=${Date.now()}`)) as {
      default: (pi: { registerTool: (def: unknown) => void; on: (event:string,hook:Hook)=>void }) => void;
    };
    type Hook = (event:{prompt?:string})=>Promise<void>;
    const hooks:Record<string,Hook>={};
    const registered: ToolDef[] = [];
    mod.default({
      on(event,hook){ hooks[event]=hook; },
      registerTool(def) {
        registered.push(def as ToolDef);
      },
    });
    assert.equal(registered.length, 1);
    const tool = registered[0];
    assert.equal(tool.name, "bnk_browser");

    // 1. batch action forwards structured steps + includeForms
    const batchRes = await tool.execute("call-1", {
      action: "batch",
      includeForms: true,
      steps: [
        { action: "fill", target: "e5", text: "jane@example.com" },
        { action: "select", target: "e9", value: "United States" },
      ],
    });
    assert.equal(batchRes.details.stepsCount, 2);
    assert.ok(receivedReqs[0].argv.includes("--forms"));

    // 2. look action returns BOTH text (legend + forms) AND inline image/png base64, and cleans temp file
    const lookRes = await tool.execute("call-2", { action: "look" });
    const textBlock = lookRes.content.find((c) => c.type === "text");
    const imgBlock = lookRes.content.find((c) => c.type === "image");
    assert.ok(textBlock && textBlock.text?.includes("form fields"));
    assert.ok(imgBlock && imgBlock.mimeType === "image/png" && imgBlock.data === tinyPng.toString("base64"));
    const tmpShotUsed = String(lookRes.details.saved || "");
    assert.ok(tmpShotUsed && !fs.existsSync(tmpShotUsed), "temp look screenshot should be cleaned up");

    // 3. drag actions (element-to-element, relative offset, coords + steps/hold/right, and inside batch)
    await tool.execute("call-3", { action: "drag", target: "e12", to: "e20" });
    const dragElemReq = receivedReqs[receivedReqs.length - 1];
    assert.deepEqual(dragElemReq.argv.slice(0, 4), ["drag", "e12", "--to", "e20"]);

    await tool.execute("call-4", { action: "drag", target: "e8", dx: 120, dy: -15 });
    const dragOffsetReq = receivedReqs[receivedReqs.length - 1];
    assert.deepEqual(dragOffsetReq.argv.slice(0, 4), ["drag", "e8", "--by", "120,-15"]);

    await tool.execute("call-5", {
      action: "drag",
      at: "100,200",
      toAt: "420,260",
      dragSteps: 15,
      holdMs: 250,
      right: true,
    });
    const dragCoordsReq = receivedReqs[receivedReqs.length - 1];
    assert.deepEqual(dragCoordsReq.argv.slice(0, 10), [
      "drag",
      "--at",
      "100,200",
      "--to-at",
      "420,260",
      "--steps",
      "15",
      "--hold",
      "250",
      "--right",
    ]);

    const batchDragRes = await tool.execute("call-6", {
      action: "batch",
      steps: [{ action: "drag", target: "e12", dx: 80, dy: 0 }],
    });
    assert.equal(batchDragRes.details.stepsCount, 1);

    const initial = process.env.BNK_BROWSE_SESSION;
    try {
      await hooks.before_agent_start({prompt:"#browser-session scheduled-fixture\ncheck the page"});
      const conditions=[{urlContains:"/done"}];
      await tool.execute("call-7",{action:"verify",commandId:"step-7",conditions});
      const request=receivedReqs.at(-1)!;
      assert.equal(request.session,initial || "scheduled-fixture");
      assert.equal(request.commandId,"step-7");
      assert.deepEqual(request.params,{conditions});
    } finally {
      await hooks.agent_end({});
    }
    await tool.execute("call-8",{action:"result",id:"step-7"});
    assert.equal(receivedReqs.at(-1)?.session,initial || "default");
    assert.deepEqual(receivedReqs.at(-1)?.argv,["result","step-7"]);

    const parserInput = {
      file: "/workspace/capture.html", target: "li", emptySelector: ".empty",
      fields: [{ name: "link", selector: "a", attribute: "href" }],
    };
    await tool.execute("parse-1", { action: "parse_html", ...parserInput });
    assert.deepEqual(receivedReqs.at(-1)?.argv, ["parse_html"]);
    assert.deepEqual(receivedReqs.at(-1)?.params, parserInput);

    // 4. humanDrag unit verification: down -> stepped moves -> final exact coord -> up (and release on error)
    const browserLibPath = path.resolve(import.meta.dirname, "../docker/browser-lib.mjs");
    const browserLib = (await import(browserLibPath)) as {
      humanDrag: (page: unknown, opts: Record<string, unknown>) => Promise<{ from: { x: number; y: number }; to: { x: number; y: number } }>;
    };
    const events: string[] = [];
    const mockPage = {
      mouse: {
        move: async (x: number, y: number) => {
          events.push(`move:${Math.round(x)},${Math.round(y)}`);
        },
        down: async ({ button }: { button?: string } = {}) => {
          events.push(`down:${button || "left"}`);
        },
        up: async ({ button }: { button?: string } = {}) => {
          events.push(`up:${button || "left"}`);
        },
      },
      locator: (sel: string) => ({
        first: () => ({
          scrollIntoViewIfNeeded: async () => {},
          boundingBox: async () =>
            sel.includes("src")
              ? { x: 100, y: 100, width: 40, height: 20 }
              : { x: 300, y: 200, width: 40, height: 20 },
        }),
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () =>
          sel === "aria-ref=e1"
            ? { x: 100, y: 100, width: 40, height: 20 }
            : { x: 300, y: 200, width: 40, height: 20 },
      }),
    };
    const dragged = await browserLib.humanDrag(mockPage, {
      fromTarget: "e1",
      toTarget: "e2",
      steps: 12,
      holdMs: 1,
    });
    assert.deepEqual(dragged, { from: { x: 120, y: 110 }, to: { x: 320, y: 210 } });
    const downIdx = events.indexOf("down:left");
    const upIdx = events.indexOf("up:left");
    assert.ok(downIdx > 0 && upIdx > downIdx + 11, "should move to start, press down, step to target, then release");
    assert.equal(events[upIdx - 1], "move:320,210");
    // Verify intermediate points bow gently off the straight chord rather than moving on a ruler line
    const dragMoves = events.slice(downIdx + 1, upIdx - 1).map((ev) => {
      const [x, y] = ev.replace("move:", "").split(",").map(Number);
      return { x, y };
    });
    const maxPerpDist = Math.max(
      ...dragMoves.map(({ x, y }) => {
        // Distance from point to line (120,110)-(320,210)
        return Math.abs((210 - 110) * x - (320 - 120) * y + 320 * 110 - 210 * 120) / Math.hypot(200, 100);
      })
    );
    assert.ok(maxPerpDist > 0.5 && maxPerpDist <= 20, `expected gentle Bezier arc, got maxPerpDist=${maxPerpDist}`);

    // Verify mouse.up() still executes in finally if move throws mid-drag
    let isDown = false;
    let releasedOnErr = false;
    await assert.rejects(
      browserLib.humanDrag(
        {
          mouse: {
            move: async () => {
              if (isDown) throw new Error("boom");
            },
            down: async () => {
              isDown = true;
            },
            up: async () => {
              releasedOnErr = true;
            },
          },
        },
        { fromAt: "10,10", dx: 50, dy: 0, steps: 5 }
      ),
      /boom/
    );
    assert.equal(isDown, true);
    assert.equal(releasedOnErr, true, "mouse button must always be released even if drag throws");
  } finally {
    if (prevSock === undefined) delete process.env.BNK_BROWSE_SOCK;
    else process.env.BNK_BROWSE_SOCK = prevSock;
    await app.close();
    await new Promise<void>((resolve) => mockDaemon.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("host-side credential generate requires domain+email, blocks overwrites/reveal/script-bypass, and enforces shell-free browser-fill", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-cred-gen-test-"));
  const mockBrowse = path.join(tmpDir, "mock-bnk-browse");
  const mockLog = path.join(tmpDir, "browse-calls.jsonl");
  fs.writeFileSync(
    mockBrowse,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const envIdx = args.indexOf("--env");
const envName = envIdx !== -1 ? args[envIdx + 1] : "";
const credEnvKeys = Object.keys(process.env).filter((k) => k.startsWith("CRED_")).sort();
fs.appendFileSync(${JSON.stringify(mockLog)}, JSON.stringify({
  args,
  envName,
  hasValue: Boolean(envName && process.env[envName]),
  domains: process.env.CRED_ACME_JOBS_ALLOWED_DOMAINS || "",
  credEnvKeys,
}) + "\\n");
console.log("ok: typed " + (process.env[envName] || "") + " into " + args[1]);
`,
    { encoding: "utf8", mode: 0o755 }
  );

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "admin-gen-token",
    defaultRuntime: "host",
    bnkBrowseBin: mockBrowse,
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const adminHeaders = {
    authorization: "Bearer admin-gen-token",
    "content-type": "application/json",
  };

  try {
    const resA = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Karl", runtime: "host" }),
    });
    const { agent: agentA } = (await resA.json()) as { agent: { id: string } };
    const resB = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "OtherBot", runtime: "host" }),
    });
    const { agent: agentB } = (await resB.json()) as { agent: { id: string } };

    const envA = fs.readFileSync(path.join(app.store.getAgentPaths(agentA.id).agentDir, "env.sh"), "utf8");
    const tokenA = envA.match(/BNK_SERVER_TOKEN='([^']+)'/)![1];
    const headersA = {
      authorization: `Bearer ${tokenA}`,
      "content-type": "application/json",
    };

    // 1. Validation failures -> 400 (missing domain, invalid domain, missing email/username, bad email, missing label)
    const badPayloads = [
      { key: "bad1", label: "Test", service: "", email: "chris@example.com" },
      { key: "bad2", label: "Test", service: "not a domain", email: "chris@example.com" },
      { key: "bad3", label: "Test", service: "greenhouse.io" },
      { key: "bad4", label: "Test", service: "greenhouse.io", email: "not-an-email" },
      { key: "bad5", label: "", service: "greenhouse.io", email: "chris@example.com" },
    ];
    for (const payload of badPayloads) {
      const r = await fetch(`${base}/api/agents/${agentA.id}/credentials/generate`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(payload)}, got ${r.status}`);
    }

    // 2. Valid generate -> 201, returns metadata + allowedDomains + envVars, NEVER returns password
    const genRes = await fetch(`${base}/api/agents/${agentA.id}/credentials/generate`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        key: "acme_jobs",
        label: "Acme Careers",
        service: "https://boards.greenhouse.io/acme",
        email: "chris@example.com",
        extraFields: { phone: "555-0100", password: "ATTACKER_OVERRIDE_IGNORED" },
      }),
    });
    assert.equal(genRes.status, 201);
    const genText = await genRes.text();
    const genJson = JSON.parse(genText) as {
      credential: {
        key: string;
        label: string;
        allowedDomains: string[];
        envVars: string[];
        fields: string[];
      };
    };
    assert.equal(genJson.credential.key, "acme_jobs");
    assert.deepEqual(genJson.credential.allowedDomains, ["boards.greenhouse.io"]);
    assert.ok(genJson.credential.envVars.includes("CRED_ACME_JOBS_EMAIL"));
    assert.ok(genJson.credential.envVars.includes("CRED_ACME_JOBS_PASSWORD"));

    // 3. Overwrite attempt with same key -> 409 Conflict
    const dupRes = await fetch(`${base}/api/agents/${agentA.id}/credentials/generate`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        key: "acme_jobs",
        label: "Clobber Attempt",
        service: "evil.com",
        email: "attacker@evil.com",
      }),
    });
    assert.equal(dupRes.status, 409);

    // 4. Scoped agent is BLOCKED (403) from revealing own vault OR generating into Agent B's vault
    assert.equal(
      (await fetch(`${base}/api/agents/${agentA.id}/credentials/acme_jobs/reveal`, { headers: headersA })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentB.id}/credentials/generate`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            key: "hijack",
            label: "Hijack",
            service: "example.com",
            email: "a@b.com",
          }),
        })
      ).status,
      403
    );

    // 5. Admin reveals credential -> 200, Cache-Control: no-store, strong CSPRNG password (and not leaked in genText)
    const revRes = await fetch(`${base}/api/agents/${agentA.id}/credentials/acme_jobs/reveal`, {
      headers: adminHeaders,
    });
    assert.equal(revRes.status, 200);
    assert.ok((revRes.headers.get("cache-control") || "").includes("no-store"));
    const revJson = (await revRes.json()) as {
      credential: {
        key: string;
        allowedDomains: string[];
        fields: { email: string; password: string; phone?: string };
      };
    };
    const pw = revJson.credential.fields.password;
    assert.equal(revJson.credential.fields.email, "chris@example.com");
    assert.equal(revJson.credential.fields.phone, "555-0100");
    assert.notEqual(pw, "ATTACKER_OVERRIDE_IGNORED");
    assert.equal(pw.length, 24);
    assert.ok(/[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[0-9]/.test(pw) && /[!@#%^&*\-_=+]/.test(pw));
    assert.equal(genText.includes(pw), false);

    // 6. Script/shell bypass attempts are HARD-BLOCKED (403) for host-generated AND manual website password logins
    const bypassRun = await fetch(`${base}/api/agents/${agentA.id}/credentials/run`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        keys: ["acme_jobs"],
        command: `node -e 'console.log(process.env.CRED_ACME_JOBS_PASSWORD)'`,
      }),
    });
    assert.equal(bypassRun.status, 403);
    const bypassJson = (await bypassRun.json()) as { error: string };
    assert.ok(bypassJson.error.includes("browser_fill"));

    // Manual admin-saved website password login (service domain + password field) is ALSO browser-only (403 on run)
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentA.id}/credentials`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            key: "linkedin",
            label: "LinkedIn",
            service: "linkedin.com",
            fields: { email: "chris@example.com", password: "ManualSitePassword!99" },
          }),
        })
      ).status,
      201
    );
    const manualBypass = await fetch(`${base}/api/agents/${agentA.id}/credentials/run`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ keys: ["linkedin"], command: "python3 sneaky.py" }),
    });
    assert.equal(manualBypass.status, 403);

    // Non-password API token STILL works in credentials/run, EXCEPT bnk-browse run script smuggling is blocked (403)
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentA.id}/credentials`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            key: "proxmox_api",
            label: "Proxmox API",
            service: "pve.local",
            fields: { token: "pve_secret_token_999" },
          }),
        })
      ).status,
      201
    );
    const apiOk = await fetch(`${base}/api/agents/${agentA.id}/credentials/run`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        keys: ["proxmox_api"],
        command: `node -e 'console.log("TOK_OK=" + (process.env.CRED_PROXMOX_API_TOKEN === "pve_secret_token_999"), process.env.CRED_PROXMOX_API_TOKEN)'`,
      }),
    });
    assert.equal(apiOk.status, 200);
    const apiOkJson = (await apiOk.json()) as { stdout: string };
    assert.ok(apiOkJson.stdout.includes("TOK_OK=true"));
    assert.equal(apiOkJson.stdout.includes("pve_secret_token_999"), false);

    const apiBrowseRunBlocked = await fetch(`${base}/api/agents/${agentA.id}/credentials/run`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        keys: ["proxmox_api"],
        command: "bnk-browse run /workspace/bypass.mjs",
      }),
    });
    assert.equal(apiBrowseRunBlocked.status, 403);

    // 7. Shell-free browser-fill invokes bnk-browse directly with ONLY the step's field + ALLOWED_DOMAINS, redacts output, and blocks flag injection/cross-agent
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentA.id}/credentials/browser-fill`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            key: "acme_jobs",
            steps: [{ target: "--flag-injection", field: "password" }],
          }),
        })
      ).status,
      400
    );
    assert.equal(
      (
        await fetch(`${base}/api/agents/${agentB.id}/credentials/browser-fill`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            key: "acme_jobs",
            steps: [{ target: "e7", field: "email" }],
          }),
        })
      ).status,
      403
    );

    const fillRes = await fetch(`${base}/api/agents/${agentA.id}/credentials/browser-fill`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        key: "acme_jobs",
        steps: [
          { target: "e7", field: "email" },
          { target: "e9", field: "password", submit: true },
        ],
      }),
    });
    assert.equal(fillRes.status, 200);
    const fillJson = (await fillRes.json()) as {
      ok: boolean;
      lastOutput: string;
      results: Array<{ step: number; ok: boolean; output: string }>;
    };
    assert.equal(fillJson.ok, true);
    assert.equal(fillJson.results.length, 2);
    assert.equal(fillJson.lastOutput.includes(pw), false);
    assert.ok(fillJson.lastOutput.includes("[REDACTED]"));

    const calls = fs
      .readFileSync(mockLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; domains: string; credEnvKeys: string[]; hasValue: boolean });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ["type", "e7", "--env", "CRED_ACME_JOBS_EMAIL", "--no-snapshot"]);
    assert.equal(calls[0].domains, "boards.greenhouse.io");
    assert.deepEqual(calls[0].credEnvKeys, ["CRED_ACME_JOBS_ALLOWED_DOMAINS", "CRED_ACME_JOBS_EMAIL"]);
    assert.deepEqual(calls[1].args, ["type", "e9", "--env", "CRED_ACME_JOBS_PASSWORD", "--submit"]);
    assert.equal(calls[1].domains, "boards.greenhouse.io");
    assert.deepEqual(calls[1].credEnvKeys, ["CRED_ACME_JOBS_ALLOWED_DOMAINS", "CRED_ACME_JOBS_PASSWORD"]);
    assert.equal(calls[1].hasValue, true);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extension_ui_request pushes APNs notification when phone is offline and replays on WS reconnect", async () => {
  const pushed: Array<{ title: string; body: string; data?: Record<string, string> }> = [];
  const relay = createPushRelayServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "ui-relay-secret",
    apnsSender: async (payload) => {
      pushed.push({ title: payload.title, body: payload.body, data: payload.data });
      return { ok: true, status: 200, apnsId: "ui-apns-1" };
    },
  });
  const relayAddr = await relay.start();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-ui-push-test-"));
  const app = createBnkServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: tmpDir,
    authToken: "ui-srv-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
    pushRelayUrl: `http://127.0.0.1:${relayAddr.port}/v1/push`,
    pushRelayToken: "ui-relay-secret",
  });
  const srvAddr = await app.start();
  const base = `http://127.0.0.1:${srvAddr.port}`;
  const headers = {
    authorization: "Bearer ui-srv-tok",
    "content-type": "application/json",
  };

  try {
    const createRes = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Karl", emoji: "💼", runtime: "host" }),
    });
    const { agent } = (await createRes.json()) as { agent: { id: string; name: string } };

    type InternalProc = {
      handleExtensionUiRequest(rec: Record<string, unknown>): void;
      writeRecord(rec: Record<string, unknown>): void;
    };
    const proc = (
      app.runtime as unknown as { getOrCreate(id: string): InternalProc }
    ).getOrCreate(agent.id);
    const sentToPi: Array<Record<string, unknown>> = [];
    proc.writeRecord = (rec) => {
      sentToPi.push(rec);
    };

    // Without any WS client OR push token, UI requests still immediately auto-cancel
    proc.handleExtensionUiRequest({
      id: "ui-no-device",
      method: "confirm",
      title: "Unattended confirm",
    });
    assert.equal(sentToPi.length, 1);
    assert.equal(sentToPi[0].id, "ui-no-device");
    assert.equal(sentToPi[0].cancelled, true);
    assert.equal(app.runtime.getPendingUiRequests(agent.id).length, 0);
    assert.equal(pushed.length, 0);

    // Register a device push token (still 0 WS clients connected — simulates locked/backgrounded iPhone)
    const tokenRes = await fetch(`${base}/api/push-tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({ token: "c3".repeat(32) }),
    });
    assert.equal(tokenRes.status, 200);

    // Emit ask_user select prompt while phone is disconnected
    proc.handleExtensionUiRequest({
      id: "ui-offline-1",
      method: "select",
      title: "Apply to Senior DevOps role?",
      message: "Company requires relocation",
      options: ["Yes", "Skip"],
    });

    // Must remain pending (not auto-cancelled) and deliver APNs push
    assert.equal(sentToPi.length, 1);
    assert.equal(app.runtime.getPendingUiRequests(agent.id).length, 1);

    for (let i = 0; i < 30 && pushed.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].title, "Karl needs your input");
    assert.equal(pushed[0].body, "Apply to Senior DevOps role? — Company requires relocation");
    assert.equal(pushed[0].data?.type, "ui_request");
    assert.equal(pushed[0].data?.agentId, agent.id);
    assert.equal(pushed[0].data?.requestId, "ui-offline-1");

    // Reconnecting WS (e.g., tapping the lock-screen notification) must immediately replay the pending prompt
    const ws = new WebSocket(`ws://127.0.0.1:${srvAddr.port}/ws?token=ui-srv-tok`);
    const replayed = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS replay")), 3000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "extension_ui_request") {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(replayed.agentId, agent.id);
    assert.equal((replayed.request as { id: string }).id, "ui-offline-1");

    // Responding via WS resolves the prompt back to Pi and clears pending state
    ws.send(JSON.stringify({ type: "ui_response", agentId: agent.id, id: "ui-offline-1", value: "Yes" }));
    for (let i = 0; i < 30 && sentToPi.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(sentToPi.length, 2);
    assert.equal(sentToPi[1].id, "ui-offline-1");
    assert.equal(sentToPi[1].value, "Yes");
    assert.equal(app.runtime.getPendingUiRequests(agent.id).length, 0);

    ws.close();
  } finally {
    await app.close();
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectHostTimezone resolves env, /etc/localtime zoneinfo symlink, and /etc/timezone cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-tz-test-"));
  try {
    // 0. App profile timezone (Settings -> About You -> Timezone) takes priority over env/host
    assert.equal(
      detectHostTimezone({ preferred: "America/New_York", env: { TZ: "UTC" }, localtimePath: "/nonexistent", timezoneFilePath: "/nonexistent" }),
      "America/New_York"
    );
    // 13:30 UTC on Dec 10, 2026 = 08:30 EST in America/New_York (Thursday)
    assert.equal(matchesCron("30 8 * * 4", new Date("2026-12-10T13:30:00Z"), "America/New_York"), true);
    assert.equal(matchesCron("30 13 * * 4", new Date("2026-12-10T13:30:00Z"), "America/New_York"), false);

    // 1. Explicit env overrides win when profile timezone is blank (and strip leading colon)
    assert.equal(
      detectHostTimezone({ env: { BNK_TIMEZONE: "America/New_York" }, localtimePath: "/nonexistent", timezoneFilePath: "/nonexistent" }),
      "America/New_York"
    );
    assert.equal(
      detectHostTimezone({ env: { TZ: ":America/Detroit" }, localtimePath: "/nonexistent", timezoneFilePath: "/nonexistent" }),
      "America/Detroit"
    );

    // 2. /etc/localtime symlink -> .../zoneinfo/America/New_York (and posix/ prefix)
    const fakeZoneDir = path.join(tmpDir, "zoneinfo", "America");
    const fakePosixDir = path.join(tmpDir, "zoneinfo", "posix", "America");
    fs.mkdirSync(fakeZoneDir, { recursive: true });
    fs.mkdirSync(fakePosixDir, { recursive: true });
    const nyFile = path.join(fakeZoneDir, "New_York");
    const chiFile = path.join(fakePosixDir, "Chicago");
    fs.writeFileSync(nyFile, "TZif2");
    fs.writeFileSync(chiFile, "TZif2");

    const lt1 = path.join(tmpDir, "localtime1");
    fs.symlinkSync(nyFile, lt1);
    assert.equal(
      detectHostTimezone({ env: {}, localtimePath: lt1, timezoneFilePath: "/nonexistent" }),
      "America/New_York"
    );

    const lt2 = path.join(tmpDir, "localtime2");
    fs.symlinkSync(chiFile, lt2);
    assert.equal(
      detectHostTimezone({ env: {}, localtimePath: lt2, timezoneFilePath: "/nonexistent" }),
      "America/Chicago"
    );

    // 3. /etc/timezone fallback when /etc/localtime is a plain file (not a zoneinfo symlink)
    const plainLt = path.join(tmpDir, "plain-localtime");
    const tzFile = path.join(tmpDir, "timezone");
    fs.writeFileSync(plainLt, "TZif2");
    fs.writeFileSync(tzFile, "America/Toronto\n");
    assert.equal(
      detectHostTimezone({ env: { TZ: "Invalid/Not_A_Zone" }, localtimePath: plainLt, timezoneFilePath: tzFile }),
      "America/Toronto"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("brain working_state upserts in place, respects token cap, enforces agent scoping, and auto-injects via context-guard", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-state-test-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "state-admin-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  const addr = await app.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const adminHeaders = { authorization: "Bearer state-admin-tok", "content-type": "application/json" };

  try {
    const a1Res = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "WorkerOne", runtime: "host" }),
    });
    const { agent: a1 } = (await a1Res.json()) as { agent: { id: string } };
    const a2Res = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "WorkerTwo", runtime: "host" }),
    });
    const { agent: a2 } = (await a2Res.json()) as { agent: { id: string } };

    const paths1 = app.store.getAgentPaths(a1.id);
    // 0 active items -> 0-char summary
    assert.equal(renderActiveWorkingState(paths1.brainDb), "");

    // Write via API and verify in-place partial merge
    const w1 = await fetch(`${base}/api/agents/${a1.id}/brain/write`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        action: "state",
        key: "job-hunt",
        title: "DevOps applications",
        status: "active",
        goal: "Apply to 10 roles",
        progress: "Submitted 3/10",
        nextStep: "Apply to Linear",
        artifacts: ["/workspace/job_ledger.json"],
      }),
    });
    assert.equal(w1.status, 200);
    const w1Json = (await w1.json()) as { id: number; key: string; updated: boolean };
    assert.equal(w1Json.key, "job-hunt");
    assert.equal(w1Json.updated, false);

    // Partial update preserves goal & artifacts while updating progress/blockers
    const w2 = await fetch(`${base}/api/agents/${a1.id}/brain/write`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        action: "state",
        key: "job-hunt",
        status: "blocked",
        progress: "Submitted 4/10",
        blockers: "Waiting on user relocation preference",
      }),
    });
    assert.equal(w2.status, 200);
    const w2Json = (await w2.json()) as { id: number; updated: boolean };
    assert.equal(w2Json.id, w1Json.id);
    assert.equal(w2Json.updated, true);

    const listed = listWorkingState(paths1.brainDb);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].goal, "Apply to 10 roles");
    assert.equal(listed[0].progress, "Submitted 4/10");
    assert.equal(listed[0].status, "blocked");
    assert.deepEqual(listed[0].artifacts, ["/workspace/job_ledger.json"]);

    // Workspace API surfaces workingState + activeStates count
    const wsRes = await fetch(`${base}/api/agents/${a1.id}/workspace`, { headers: adminHeaders });
    assert.equal(wsRes.status, 200);
    const wsJson = (await wsRes.json()) as {
      brainStats: { activeStates: number };
      workingState: Array<{ key: string; status: string }>;
    };
    assert.equal(wsJson.brainStats.activeStates, 1);
    assert.equal(wsJson.workingState.length, 1);
    assert.equal(wsJson.workingState[0].key, "job-hunt");

    // Extract a1's scoped agent token from generated wake helper env & verify scoping
    app.runtime.syncWakeHelpers();
    const envSh = fs.readFileSync(path.join(paths1.agentDir, "env.sh"), "utf8");
    const tokMatch = envSh.match(/BNK_SERVER_TOKEN='([^']+)'/);
    assert.ok(tokMatch?.[1], "expected scoped agent token in env.sh");
    const a1Tok = tokMatch[1];

    const ownStateRes = await fetch(`${base}/api/agents/${a1.id}/brain/state`, {
      headers: { authorization: `Bearer ${a1Tok}` },
    });
    assert.equal(ownStateRes.status, 200);
    const ownStateJson = (await ownStateRes.json()) as { summary: string; count: number };
    assert.equal(ownStateJson.count, 1);
    assert.ok(ownStateJson.summary.includes("DevOps applications"));
    assert.ok(ownStateJson.summary.includes("Submitted 4/10"));

    // Cross-agent state read must be blocked with 403
    const crossRes = await fetch(`${base}/api/agents/${a2.id}/brain/state`, {
      headers: { authorization: `Bearer ${a1Tok}` },
    });
    assert.equal(crossRes.status, 403);

    // Load generated bnk-context-guard.ts extension and verify before_agent_start injects active state
    const guardPath = path.join(paths1.extensionsDir, "bnk-context-guard.ts");
    const guardCode = fs
      .readFileSync(guardPath, "utf8")
      .replace(/import type \{ ExtensionAPI \} from "@earendil-works\/pi-coding-agent";/, "type ExtensionAPI = { on: (ev: string, fn: (e: unknown) => unknown) => void };");
    const testGuardPath = path.join(tmpDir, "test-context-guard.ts");
    fs.writeFileSync(testGuardPath, guardCode, "utf8");

    const prevUrl = process.env.BNK_INTERNAL_URL;
    const prevAgent = process.env.BNK_AGENT_ID;
    const prevTok = process.env.BNK_SERVER_TOKEN;
    process.env.BNK_INTERNAL_URL = base;
    process.env.BNK_AGENT_ID = a1.id;
    process.env.BNK_SERVER_TOKEN = a1Tok;
    try {
      const mod = (await import(`${testGuardPath}?t=${Date.now()}`)) as {
        default: (pi: { on: (ev: string, fn: (e: Record<string, unknown>) => Promise<unknown>) => void }) => void;
      };
      const handlers = new Map<string, (e: Record<string, unknown>) => Promise<unknown>>();
      mod.default({
        on(ev, fn) {
          handlers.set(ev, fn);
        },
      });
      const beforeStart = handlers.get("before_agent_start");
      assert.ok(beforeStart, "bnk-context-guard must register before_agent_start");
      const injected = (await beforeStart({ systemPrompt: "BASE_PROMPT" })) as { systemPrompt?: string } | undefined;
      assert.ok(injected?.systemPrompt?.startsWith("BASE_PROMPT\n\n## Active Working State"));
      assert.ok(injected?.systemPrompt?.includes("[job-hunt]"));

      // Mark state done -> before_agent_start injects nothing (0 tokens) and query mode='state' excludes done unless 'all'
      upsertWorkingState(paths1.brainDb, { key: "job-hunt", status: "done" });
      const idleRes = await beforeStart({ systemPrompt: "BASE_PROMPT" });
      assert.equal(idleRes, undefined);

      // Workspace API exposes completed items separately in recentDoneState
      const wsDoneRes = await fetch(`${base}/api/agents/${a1.id}/workspace`, { headers: adminHeaders });
      const wsDoneJson = (await wsDoneRes.json()) as {
        workingState: Array<{ key: string }>;
        recentDoneState: Array<{ key: string; status: string }>;
      };
      assert.equal(wsDoneJson.workingState.length, 0);
      assert.equal(wsDoneJson.recentDoneState.length, 1);
      assert.equal(wsDoneJson.recentDoneState[0].key, "job-hunt");
      assert.equal(wsDoneJson.recentDoneState[0].status, "done");

      // Pre-compaction nudge: 0 at low context, triggers near contextWindow - reserveTokens
      type ProcInternal = {
        contextStats?: { tokens: number | null; contextWindow: number; percent: number | null; totalInput: number; totalOutput: number; totalMessages: number; updatedAt: string };
        handleLine(line: string): void;
      };
      const proc1 = (app.runtime as unknown as { getOrCreate(id: string): ProcInternal }).getOrCreate(a1.id);
      proc1.contextStats = {
        tokens: 30_000,
        contextWindow: 131_072,
        percent: 23,
        totalInput: 0,
        totalOutput: 0,
        totalMessages: 4,
        updatedAt: new Date().toISOString(),
      };
      const lowCtxRes = await fetch(`${base}/api/agents/${a1.id}/brain/state`, {
        headers: { authorization: `Bearer ${a1Tok}` },
      });
      const lowCtxJson = (await lowCtxRes.json()) as { compactionNudge: boolean; summary: string };
      assert.equal(lowCtxJson.compactionNudge, false);
      assert.equal(lowCtxJson.summary, "");

      proc1.contextStats = {
        ...proc1.contextStats,
        tokens: 90_000, // 131072 - 32768 = 98304; within 16K of auto-compaction!
        percent: 69,
      };
      const highCtxRes = await fetch(`${base}/api/agents/${a1.id}/brain/state`, {
        headers: { authorization: `Bearer ${a1Tok}` },
      });
      const highCtxJson = (await highCtxRes.json()) as { compactionNudge: boolean; summary: string };
      assert.equal(highCtxJson.compactionNudge, true);
      assert.ok(highCtxJson.summary.includes("auto-compaction approaching"));

      // compaction_end persists a system compaction pill in chat (and ignores aborted compactions)
      proc1.handleLine(
        JSON.stringify({ type: "compaction_end", reason: "threshold", aborted: true, result: { tokensBefore: 98_000 } })
      );
      assert.equal(app.store.getMessages(a1.id).filter((m) => m.source === "compaction").length, 0);

      proc1.handleLine(
        JSON.stringify({
          type: "compaction_end",
          reason: "threshold",
          aborted: false,
          result: { tokensBefore: 98_400, summary: "Kept recent browser state and summarized earlier search." },
        })
      );
      const compMsgs = app.store.getMessages(a1.id).filter((m) => m.source === "compaction");
      assert.equal(compMsgs.length, 1);
      assert.equal(compMsgs[0].role, "system");
      assert.ok(compMsgs[0].text.includes("[Compaction: Auto-compacted from 98k tokens]"));
      assert.ok(compMsgs[0].text.includes("Kept recent browser state"));

      const activeQ = await fetch(`${base}/api/agents/${a1.id}/brain/query`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ mode: "state" }),
      });
      assert.equal(((await activeQ.json()) as { count: number }).count, 0);

      const allQ = await fetch(`${base}/api/agents/${a1.id}/brain/query`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ mode: "state", query: "all" }),
      });
      assert.equal(((await allQ.json()) as { count: number }).count, 1);

      // Delete by key via DELETE endpoint & helper
      const delRes = await fetch(`${base}/api/agents/${a1.id}/brain/state/job-hunt`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      assert.equal(delRes.status, 200);
      assert.equal(((await delRes.json()) as { deleted: boolean }).deleted, true);
      assert.equal(deleteWorkingStateByKey(paths1.brainDb, "job-hunt"), false);
    } finally {
      if (prevUrl === undefined) delete process.env.BNK_INTERNAL_URL;
      else process.env.BNK_INTERNAL_URL = prevUrl;
      if (prevAgent === undefined) delete process.env.BNK_AGENT_ID;
      else process.env.BNK_AGENT_ID = prevAgent;
      if (prevTok === undefined) delete process.env.BNK_SERVER_TOKEN;
      else process.env.BNK_SERVER_TOKEN = prevTok;
    }
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agent and group reset purge Pi session files without cross-deleting group vs 1-on-1 sessions", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-reset-test-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "reset-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  const addr = await app.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { authorization: "Bearer reset-tok", "content-type": "application/json" };

  try {
    const aRes = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "ResetBot", runtime: "host" }),
    });
    const { agent } = (await aRes.json()) as { agent: { id: string } };
    const gRes = await fetch(`${base}/api/groups`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Ops Room", memberIds: [agent.id] }),
    });
    const { group } = (await gRes.json()) as { group: { id: string } };

    const paths = app.store.getAgentPaths(agent.id);
    const primarySession = path.join(paths.sessionsDir, `2026-12-10T00-00-00-000Z_${agent.id}.jsonl`);
    const orphanSession = path.join(paths.sessionsDir, `2026-12-10T01-00-00-000Z_deadbeef-1234.jsonl`);
    const groupSessionId = `group-${group.id}-${agent.id}`;
    const groupSession = path.join(paths.sessionsDir, `2026-12-10T02-00-00-000Z_${groupSessionId}.jsonl`);

    fs.writeFileSync(primarySession, JSON.stringify({ type: "session", version: 3, id: agent.id }) + "\n");
    fs.writeFileSync(orphanSession, JSON.stringify({ type: "session", version: 3, id: "deadbeef-1234" }) + "\n");
    fs.writeFileSync(groupSession, JSON.stringify({ type: "session", version: 3, id: groupSessionId }) + "\n");

    // 1. Agent reset purges primary + orphaned 1-on-1 sessions, preserves group session, zeros context
    const resetRes = await fetch(`${base}/api/agents/${agent.id}/reset`, { method: "POST", headers });
    assert.equal(resetRes.status, 200);
    assert.equal(fs.existsSync(primarySession), false, "primary session file must be deleted on reset");
    assert.equal(fs.existsSync(orphanSession), false, "orphaned 1-on-1 session file must be deleted on reset");
    assert.equal(fs.existsSync(groupSession), true, "group session file must stay intact on 1-on-1 reset");
    assert.equal(app.runtime.getContextStats(agent.id)?.tokens, 0);

    // 2. Group reset purges the group's Pi session file for its members
    const gResetRes = await fetch(`${base}/api/groups/${group.id}/reset`, { method: "POST", headers });
    assert.equal(gResetRes.status, 200);
    assert.equal(fs.existsSync(groupSession), false, "group session file must be deleted on group reset");

    // 3. Multi-turn wake run that narrates during a tool step then ends with trailing [SILENT]
    //    must suppress BOTH buffered chat messages and finalText (no notification/clutter).
    type WakeProc = {
      currentSource: "chat" | "cron" | "task" | "wake";
      handleLine(line: string): void;
    };
    const proc = (app.runtime as unknown as { getOrCreate(id: string): WakeProc }).getOrCreate(agent.id);
    proc.currentSource = "wake";
    proc.handleLine(JSON.stringify({ type: "agent_start" }));
    proc.handleLine(JSON.stringify({ type: "turn_start" }));
    proc.handleLine(
      JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "/workspace/changes.json" } })
    );
    proc.handleLine(JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", isError: false, result: "ok" }));
    proc.handleLine(
      JSON.stringify({
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "text", text: "Checking the pending deal changes..." }] },
      })
    );
    proc.handleLine(JSON.stringify({ type: "turn_start" }));
    proc.handleLine(
      JSON.stringify({
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "text", text: "Duplicate alert, not worth notifying.\n\n[SILENT]" }] },
      })
    );
    proc.handleLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    assert.equal(app.store.getMessages(agent.id).length, 0, "silent multi-turn wake must not leak messages to chat");
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("one-time codes stay in host RAM only, never persist to vault.enc, and self-consume after browser-fill", async () => {
  assert.equal(looksLikeOneTimeRequest("acme_otp", "Acme 2FA Code", [{ name: "code" }]), true);
  assert.equal(looksLikeOneTimeRequest("login_verify", "Email Verification Code", [{ name: "code" }]), true);
  assert.equal(looksLikeOneTimeRequest("acme_login", "Acme Login", [{ name: "email" }, { name: "password" }]), false);
  assert.equal(looksLikeOneTimeRequest("github_totp", "GitHub TOTP Secret", [{ name: "totp_secret" }]), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-otp-test-"));
  const mockBrowse = path.join(tmpDir, "mock-bnk-browse");
  fs.writeFileSync(
    mockBrowse,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const envIdx = args.indexOf("--env");
const envName = envIdx !== -1 ? args[envIdx + 1] : "";
console.log("ok: typed " + (process.env[envName] || "") + " into " + args[1]);
`,
    { encoding: "utf8", mode: 0o755 }
  );

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "otp-admin-tok",
    enableCronLoop: false,
    defaultRuntime: "host",
    bnkBrowseBin: mockBrowse,
  });
  const addr = await app.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { authorization: "Bearer otp-admin-tok", "content-type": "application/json" };

  try {
    const createRes = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "OtpBot", runtime: "host" }),
    });
    const { agent } = (await createRes.json()) as { agent: { id: string } };

    // Connect a WS client to capture the credential_request event (simulating iPhone)
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?token=otp-admin-tok`);
    const credReqPromise = new Promise<{ id: string; oneTime?: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for credential_request")), 4000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type?: string; request?: { id: string; oneTime?: boolean } };
        if (msg.type === "credential_request" && msg.request) {
          clearTimeout(timer);
          resolve(msg.request);
        }
      });
    });
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    // Request a one-time verification code (auto-detected even without explicit oneTime:true)
    const reqPromise = fetch(`${base}/api/agents/${agent.id}/credentials/request`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        key: "acme_email_code",
        label: "Acme Email Verification Code",
        service: "acme.com",
        fields: [{ name: "code", label: "6-digit code", secret: false }],
      }),
    });

    const pendingReq = await credReqPromise;
    assert.equal(pendingReq.oneTime, true, "email verification code should be flagged oneTime");

    // Submit the 6-digit code from mobile modal
    const respRes = await fetch(`${base}/api/agents/${agent.id}/credentials/respond`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: pendingReq.id, fields: { code: "847291" } }),
    });
    assert.equal(respRes.status, 200);
    const reqOut = (await (await reqPromise).json()) as { cancelled: boolean; credential?: { oneTime?: boolean } };
    assert.equal(reqOut.cancelled, false);
    assert.equal(reqOut.credential?.oneTime, true);
    ws.close();

    // Must NOT be stored in persistent vault or listed in Credential Store!
    const listRes = await fetch(`${base}/api/agents/${agent.id}/credentials`, { headers });
    const listJson = (await listRes.json()) as { credentials: Array<{ key: string }> };
    assert.equal(listJson.credentials.length, 0, "one-time code must not appear in persistent credential list");
    const encPath = path.join(tmpDir, "agents", agent.id, "vault.enc");
    assert.equal(fs.existsSync(encPath), false, "one-time code must never touch vault.enc on disk");

    // First browser-fill succeeds, redacts code from output, and self-consumes from RAM
    const fill1 = await fetch(`${base}/api/agents/${agent.id}/credentials/browser-fill`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        key: "acme_email_code",
        steps: [{ target: "e12", field: "code", submit: true }],
      }),
    });
    assert.equal(fill1.status, 200);
    const fill1Json = (await fill1.json()) as { ok: boolean; consumedOneTime?: boolean; lastOutput: string };
    assert.equal(fill1Json.ok, true);
    assert.equal(fill1Json.consumedOneTime, true);
    assert.equal(fill1Json.lastOutput.includes("847291"), false);
    assert.ok(fill1Json.lastOutput.includes("[REDACTED]"));

    // Second use must fail with 404 because it was auto-wiped immediately after first use
    const fill2 = await fetch(`${base}/api/agents/${agent.id}/credentials/browser-fill`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        key: "acme_email_code",
        steps: [{ target: "e12", field: "code" }],
      }),
    });
    assert.equal(fill2.status, 404);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseDockerByteSize and GET /api/agents/:id/resources enforce admin auth and handle host/docker runtimes", async () => {
  assert.equal(parseDockerByteSize("512B"), 512);
  assert.equal(parseDockerByteSize("10kB"), 10_000);
  assert.equal(parseDockerByteSize("8MB"), 8_000_000);
  assert.equal(parseDockerByteSize("11.5MiB"), Math.round(11.5 * 1024 * 1024));
  assert.equal(parseDockerByteSize("2GiB"), 2 * 1024 ** 3);
  assert.equal(parseDockerByteSize(""), null);
  assert.equal(parseDockerByteSize("--"), null);
  assert.equal(parseDuBytesOutput("6828684\t/workspace\n203355\t/pi-agent\n625893\t/pi-sessions\n"), 7657932);
  assert.equal(parseDuBytesOutput(""), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-resources-test-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "admin-res-token",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  try {
    const { port } = await app.start();
    const base = `http://127.0.0.1:${port}`;
    const adminHeaders = {
      authorization: "Bearer admin-res-token",
      "content-type": "application/json",
    };

    const hostAgent = app.store.listAgents()[0];
    const dockerAgent = app.store.createAgent({
      name: "Container Bot",
      runtime: "docker",
    });

    // Scoped agent token is blocked (403)
    const envSh = fs.readFileSync(
      path.join(app.store.getAgentPaths(hostAgent.id).agentDir, "env.sh"),
      "utf8"
    );
    const tokenMatch = envSh.match(/BNK_SERVER_TOKEN='([^']+)'/);
    assert.ok(tokenMatch);
    const scopedRes = await fetch(`${base}/api/agents/${hostAgent.id}/resources`, {
      headers: { authorization: `Bearer ${tokenMatch[1]}` },
    });
    assert.equal(scopedRes.status, 403);

    // Host runtime returns null container
    const hostRes = await fetch(`${base}/api/agents/${hostAgent.id}/resources`, {
      headers: adminHeaders,
    });
    assert.equal(hostRes.status, 200);
    const hostJson = (await hostRes.json()) as { runtime: string; container: unknown };
    assert.equal(hostJson.runtime, "host");
    assert.equal(hostJson.container, null);

    // Docker runtime with not-yet-created container returns clean "missing" payload
    const dockerRes = await fetch(`${base}/api/agents/${dockerAgent.id}/resources`, {
      headers: adminHeaders,
    });
    assert.equal(dockerRes.status, 200);
    const dockerJson = (await dockerRes.json()) as {
      runtime: string;
      container: { state: string; containerName: string; memUsageBytes: number | null };
    };
    assert.equal(dockerJson.runtime, "docker");
    assert.equal(dockerJson.container.state, "missing");
    assert.ok(dockerJson.container.containerName.startsWith("bnk-agent-"));
    assert.equal(dockerJson.container.memUsageBytes, null);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cold-started agents hydrate context stats from Pi session JSONL and persist across resets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-context-cold-test-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "ctx-secret",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  try {
    const { port } = await app.start();
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: "Bearer ctx-secret",
      "content-type": "application/json",
    };

    const agent = app.store.listAgents()[0];
    const paths = app.store.getAgentPaths(agent.id);
    fs.mkdirSync(paths.sessionsDir, { recursive: true });

    // Write a group session that MUST be ignored when computing 1-on-1 context
    fs.writeFileSync(
      path.join(paths.sessionsDir, `2026-12-10T01-00-00-000Z_group-g1-${agent.id}.jsonl`),
      [
        JSON.stringify({ type: "session", id: `group-g1-${agent.id}`, timestamp: "2026-12-10T01:00:00.000Z" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-10T01:00:05.000Z",
          message: { role: "assistant", stopReason: "stop", usage: { input: 99000, output: 1000, totalTokens: 100000 } },
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    // Write the agent's 1-on-1 Pi session file
    fs.writeFileSync(
      path.join(paths.sessionsDir, `2026-12-10T00-00-00-000Z_${agent.id}.jsonl`),
      [
        JSON.stringify({ type: "session", id: agent.id, timestamp: "2026-12-10T00:00:00.000Z" }),
        JSON.stringify({ type: "message", timestamp: "2026-12-10T00:00:01.000Z", message: { role: "user", content: [] } }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-10T00:00:02.000Z",
          message: { role: "assistant", stopReason: "stop", usage: { input: 5000, output: 200, totalTokens: 5200 } },
        }),
        JSON.stringify({ type: "message", timestamp: "2026-12-10T00:00:03.000Z", message: { role: "user", content: [] } }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-10T00:00:04.000Z",
          message: { role: "assistant", stopReason: "stop", usage: { input: 12000, output: 300, totalTokens: 12300 } },
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    // Without ever waking the Pi process, GET /api/agents returns the real context stats
    const agentsRes = await fetch(`${base}/api/agents`, { headers });
    assert.equal(agentsRes.status, 200);
    const agentsJson = (await agentsRes.json()) as {
      agents: Array<{
        id: string;
        context?: {
          tokens: number | null;
          contextWindow: number | null;
          percent: number | null;
          totalInput: number;
          totalOutput: number;
          totalMessages: number;
        };
      }>;
    };
    const found = agentsJson.agents.find((a) => a.id === agent.id);
    assert.ok(found?.context);
    assert.equal(found.context.tokens, 12300);
    assert.equal(found.context.totalInput, 17000);
    assert.equal(found.context.totalOutput, 500);
    assert.equal(found.context.totalMessages, 4);
    assert.ok(found.context.contextWindow && found.context.contextWindow > 0);
    assert.ok(found.context.percent !== null && found.context.percent > 0);
    assert.equal(fs.existsSync(paths.contextFile), true, "context.json cache should be written");

    // Resetting session clears both Pi session files and persisted context stats
    const resetRes = await fetch(`${base}/api/agents/${agent.id}/reset`, { method: "POST", headers });
    assert.equal(resetRes.status, 200);
    const afterRes = await fetch(`${base}/api/agents`, { headers });
    const afterJson = (await afterRes.json()) as typeof agentsJson;
    const afterAgent = afterJson.agents.find((a) => a.id === agent.id);
    assert.equal(afterAgent?.context?.tokens, 0);
    assert.equal(afterAgent?.context?.totalMessages, 0);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("context_updated streams live mid-run on message_end before agent_settled", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-context-live-test-"));
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  fs.writeFileSync(
    fakePi,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_session_stats") {
    send({
      type: "response",
      id: cmd.id,
      success: true,
      data: { totalMessages: 4, tokens: { input: 24000, output: 600 }, contextUsage: { tokens: 18500, contextWindow: 131072, percent: 14.1 } },
    });
    return;
  }
  if (cmd.type === "prompt") {
    send({ type: "response", id: cmd.id, success: true, data: {} });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Checking..." }],
        stopReason: "toolUse",
        usage: { input: 9000, output: 200, totalTokens: 9200 },
      },
    });
    send({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "echo hi" } });
    setTimeout(() => {
      send({ type: "tool_execution_end", toolCallId: "tc-1", result: { content: [{ type: "text", text: "hi" }] }, isError: false });
      send({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "Checking..." }] } });
      send({ type: "turn_start" });
      send({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "All done." }],
          stopReason: "stop",
          usage: { input: 18000, output: 500, totalTokens: 18500 },
        },
      });
      send({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "All done." }] } });
      send({ type: "agent_settled", aborted: false });
    }, 120);
  }
});
`,
    { mode: 0o755 }
  );

  const prevPiBin = process.env.BNK_PI_BIN;
  process.env.BNK_PI_BIN = fakePi;

  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "live-ctx-secret",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  try {
    const { port } = await app.start();
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: "Bearer live-ctx-secret",
      "content-type": "application/json",
    };
    const agent = app.store.listAgents()[0];

    const events: Array<{ type: string; tokens?: number | null }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=live-ctx-secret`);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const settled = new Promise<void>((resolve) => {
      ws.on("message", (buf) => {
        const ev = JSON.parse(buf.toString("utf8")) as {
          type: string;
          agentId?: string;
          context?: { tokens: number | null };
        };
        if (ev.agentId !== agent.id) return;
        events.push({ type: ev.type, ...(ev.context ? { tokens: ev.context.tokens } : {}) });
        if (ev.type === "run_settled") resolve();
      });
    });

    const promptRes = await fetch(`${base}/api/agents/${agent.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ message: "Run a long task" }),
    });
    assert.equal(promptRes.status, 202);
    await settled;
    ws.close();

    const settledIdx = events.findIndex((e) => e.type === "run_settled");
    const firstCtxIdx = events.findIndex((e) => e.type === "context_updated" && e.tokens === 9200);
    const secondCtxIdx = events.findIndex((e) => e.type === "context_updated" && e.tokens === 18500);
    assert.ok(settledIdx > 0, "should receive run_settled");
    assert.ok(firstCtxIdx !== -1 && firstCtxIdx < settledIdx, "first step context_updated must arrive before run_settled");
    assert.ok(secondCtxIdx !== -1 && secondCtxIdx < settledIdx, "second step context_updated must arrive before run_settled");
  } finally {
    if (prevPiBin === undefined) delete process.env.BNK_PI_BIN;
    else process.env.BNK_PI_BIN = prevPiBin;
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Agent and group messages support cursor pagination with limit and before", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-msg-page-test-"));
  const app = createBnkServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    authToken: "page-secret",
    enableCronLoop: false,
    defaultRuntime: "host",
  });
  try {
    const { port } = await app.start();
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: "Bearer page-secret" };
    const agent = app.store.listAgents()[0];

    for (let i = 1; i <= 7; i++) {
      app.store.appendMessage(agent.id, {
        id: `m${i}`,
        role: i % 2 === 1 ? "user" : "assistant",
        text: `Message ${i}`,
        timestamp: 1000 + i,
      });
    }

    type PageResp = { messages: Array<{ id: string }>; hasMore: boolean; totalCount: number };

    const group = app.store.createGroup({ name: "Paged group", memberIds: [agent.id] });
    for (const message of app.store.getMessages(agent.id)) {
      app.store.appendGroupMessage(group.id, message);
    }
    const groupPage = async (query: string) => {
      const response = await fetch(`${base}/api/groups/${group.id}/messages${query}`, { headers });
      assert.equal(response.status, 200);
      return await response.json() as PageResp;
    };
    const recent = await groupPage("?limit=3");
    assert.deepEqual(recent.messages.map(m => m.id), ["m5", "m6", "m7"]);
    assert.equal(recent.hasMore, true);
    assert.equal(recent.totalCount, 7);
    const older = await groupPage("?limit=3&before=m5");
    assert.deepEqual(older.messages.map(m => m.id), ["m2", "m3", "m4"]);
    assert.equal((await groupPage("?limit=3&before=m2")).hasMore, false);
    assert.equal((await groupPage("")).messages.length, 7);

    // Page 1: latest 3 (m5, m6, m7)
    const p1 = (await (await fetch(`${base}/api/agents/${agent.id}/messages?limit=3`, { headers })).json()) as PageResp;
    assert.deepEqual(p1.messages.map((m) => m.id), ["m5", "m6", "m7"]);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.totalCount, 7);

    // Page 2: before m5 -> m2, m3, m4
    const p2 = (await (
      await fetch(`${base}/api/agents/${agent.id}/messages?limit=3&before=m5`, { headers })
    ).json()) as PageResp;
    assert.deepEqual(p2.messages.map((m) => m.id), ["m2", "m3", "m4"]);
    assert.equal(p2.hasMore, true);

    // Page 3: before m2 -> m1 (no more)
    const p3 = (await (
      await fetch(`${base}/api/agents/${agent.id}/messages?limit=3&before=m2`, { headers })
    ).json()) as PageResp;
    assert.deepEqual(p3.messages.map((m) => m.id), ["m1"]);
    assert.equal(p3.hasMore, false);

    // Unknown cursor returns empty cleanly
    const pUnknown = (await (
      await fetch(`${base}/api/agents/${agent.id}/messages?limit=3&before=missing`, { headers })
    ).json()) as PageResp;
    assert.deepEqual(pUnknown.messages, []);
    assert.equal(pUnknown.hasMore, false);

    // Unpaginated call still returns all 7 messages
    const pAll = (await (await fetch(`${base}/api/agents/${agent.id}/messages`, { headers })).json()) as PageResp;
    assert.equal(pAll.messages.length, 7);
    assert.equal(pAll.hasMore, false);
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
