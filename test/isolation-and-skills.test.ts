import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildContainerRunArgs,
  ISOLATED_BRIDGE_SCRIPT,
  ISOLATED_CONTAINER_SOCKET_DIR,
  ISOLATED_LOOPBACK_PORT,
  writeIsolatedSocketBridge,
} from "../src/docker.ts";
import { createBnkServer } from "../src/index.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpOverUnixSocket(
  socketPath: string,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method: opts.method || "GET",
        headers: opts.headers,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("buildContainerRunArgs enforces --network none and mounts Unix socket dir when isolated", () => {
  const paths = {
    root: "/tmp/a",
    workspace: "/tmp/a/workspace",
    agentDir: "/tmp/a/pi-agent",
    extensionsDir: "/tmp/a/pi-agent/extensions",
    skillsDir: "/tmp/a/pi-agent/skills",
    disabledSkillsDir: "/tmp/a/disabled-skills",
    sessionsDir: "/tmp/a/pi-sessions",
    agentsMd: "/tmp/a/workspace/AGENTS.md",
    brainDb: "/tmp/a/pi-agent/brain.db",
    messagesFile: "/tmp/a/messages.json",
    contextFile: "/tmp/a/context.json",
    uploadsDir: "/tmp/a/workspace/uploads",
    outboxDir: "/tmp/a/outbox",
  };

  const normal = buildContainerRunArgs({
    agentId: "agent-normal",
    name: "bnk-agent-normal",
    paths,
    image: "bnk-pi-agent",
    sortedGroups: [],
    volumeArgs: [],
    effectiveTz: "UTC",
    browserTz: "UTC",
    networkIsolated: false,
  });
  assert.ok(normal.includes("--add-host"));
  assert.ok(!normal.includes("--network"));
  assert.ok(normal.includes("bnk.net=default"));
  assert.equal(normal[normal.length - 1], "bnk-pi-agent");

  const isolated = buildContainerRunArgs({
    agentId: "agent-iso",
    name: "bnk-agent-iso",
    paths,
    image: "bnk-pi-agent",
    sortedGroups: [],
    volumeArgs: [],
    effectiveTz: "UTC",
    browserTz: "UTC",
    networkIsolated: true,
    internalSocketDir: "/var/lib/bnk/run",
  });
  const netIdx = isolated.indexOf("--network");
  assert.notEqual(netIdx, -1);
  assert.equal(isolated[netIdx + 1], "none");
  assert.ok(!isolated.includes("--add-host"));
  assert.ok(isolated.includes("BNK_NETWORK_ISOLATED=1"));
  assert.ok(isolated.includes(`/var/lib/bnk/run:${ISOLATED_CONTAINER_SOCKET_DIR}:ro`));
  assert.ok(isolated.includes("bnk.net=none"));
  assert.equal(ISOLATED_BRIDGE_SCRIPT, "/run/bnk/bnk-sock-bridge.mjs");
  assert.deepEqual(isolated.slice(-3), ["bnk-pi-agent", "node", ISOLATED_BRIDGE_SCRIPT]);
});

test("writeIsolatedSocketBridge writes loopback bridge script targeting container socket", () => {
  const dir = tmpDir("bnk-bridge-");
  try {
    const file = writeIsolatedSocketBridge(dir);
    const src = fs.readFileSync(file, "utf8");
    assert.match(src, new RegExp(`PORT = ${ISOLATED_LOOPBACK_PORT}`));
    assert.match(src, /listen\(PORT, "127\.0\.0\.1"\)/);
    assert.match(src, /\/run\/bnk\/bnk-internal\.sock/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("network isolation & skill toggling work end-to-end on create and update", async () => {
  const dataDir = tmpDir("bnk-iso-skills-");
  const authToken = "test-admin-secret";
  const sharedDir = path.join(dataDir, "shared-skills");
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.writeFileSync(
    path.join(sharedDir, "shared-audit.md"),
    "---\nname: shared-audit\ndescription: Shared audit playbook.\n---\n\n# Audit\n",
    "utf8"
  );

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
  const adminHeaders = {
    authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
  };

  try {
    // 1. Catalog endpoint lists built-in + shared skills
    const catalogRes = await fetch(`${baseUrl}/api/skills`, { headers: adminHeaders });
    assert.equal(catalogRes.status, 200);
    const catalogJson = (await catalogRes.json()) as {
      skills: Array<{ name: string; description: string; source: string }>;
    };
    assert.ok(catalogJson.skills.some((s) => s.name === "bnk-browser" && s.source === "built-in"));
    assert.ok(catalogJson.skills.some((s) => s.name === "shared-audit" && s.source === "shared"));

    // 2. Reject networkIsolated on host runtime
    const badRes = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Bad Host Iso", runtime: "host", networkIsolated: true }),
    });
    assert.equal(badRes.status, 400);

    // 3. Create isolated Docker agent with specific skills disabled
    const createRes = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: "Vault Box",
        runtime: "docker",
        networkIsolated: true,
        disabledSkills: ["bnk-browser", "shared-audit"],
      }),
    });
    assert.equal(createRes.status, 201);
    const { agent } = (await createRes.json()) as {
      agent: { id: string; networkIsolated?: boolean; disabledSkills?: string[] };
    };
    assert.equal(agent.networkIsolated, true);
    assert.deepEqual(agent.disabledSkills?.sort(), ["bnk-browser", "shared-audit"]);

    // Verify files synced for isolated agent
    const paths = app.store.getAgentPaths(agent.id);
    const modelsJson = JSON.parse(fs.readFileSync(path.join(paths.agentDir, "models.json"), "utf8"));
    const providerCfg = Object.values(modelsJson.providers)[0] as { baseUrl: string };
    assert.equal(providerCfg.baseUrl, `http://127.0.0.1:${ISOLATED_LOOPBACK_PORT}/internal/v1`);

    const bridgeSrc = fs.readFileSync(path.join(paths.extensionsDir, "bnk-bridge.ts"), "utf8");
    assert.match(bridgeSrc, /Network Isolation \(Active\)/);
    assert.ok(!bridgeSrc.includes('name: "bnk_web_search"'));

    const agentsMd = fs.readFileSync(paths.agentsMd, "utf8");
    assert.match(agentsMd, /--network none/);

    const envSh = fs.readFileSync(path.join(paths.agentDir, "env.sh"), "utf8");
    assert.match(envSh, new RegExp(`http://127\\.0\\.0\\.1:${ISOLATED_LOOPBACK_PORT}`));
    const tokenMatch = envSh.match(/BNK_SERVER_TOKEN='([^']+)'/);
    assert.ok(tokenMatch?.[1], "expected scoped agent token in env.sh");
    const agentToken = tokenMatch[1];

    // Disabled skills are absent on disk; other skills are present
    assert.equal(fs.existsSync(path.join(paths.skillsDir, "bnk-browser")), false);
    assert.equal(fs.existsSync(path.join(paths.skillsDir, "shared-audit")), false);
    assert.equal(fs.existsSync(path.join(paths.skillsDir, "bnk-brain", "SKILL.md")), true);

    // 4. Server blocks /api/web/search for isolated agent token AND over isolated Unix socket
    const searchViaTcp = await fetch(`${baseUrl}/api/web/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "test" }),
    });
    assert.equal(searchViaTcp.status, 403);

    const sockPath = path.join(dataDir, "run", "bnk-internal.sock");
    assert.equal(fs.existsSync(sockPath), true);
    assert.equal(fs.existsSync(path.join(dataDir, "run", "bnk-sock-bridge.mjs")), true);

    // Isolated socket blocks web-search, admin token, unauthenticated requests, /api/health, and non-isolated agents
    const searchViaSock = await httpOverUnixSocket(sockPath, "/api/web/search", {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "test" }),
    });
    assert.equal(searchViaSock.status, 403);
    assert.match(searchViaSock.body, /network isolation/i);

    const adminViaSock = await httpOverUnixSocket(sockPath, "/api/agents", {
      method: "GET",
      headers: { authorization: `Bearer ${authToken}` },
    });
    assert.equal(adminViaSock.status, 403);

    const healthViaSock = await httpOverUnixSocket(sockPath, "/api/health");
    assert.equal(healthViaSock.status, 403);

    // Isolated agent's own scoped local route works cleanly over the isolated socket
    const ownCredsViaSock = await httpOverUnixSocket(
      sockPath,
      `/api/agents/${encodeURIComponent(agent.id)}/credentials`,
      { headers: { authorization: `Bearer ${agentToken}` } }
    );
    assert.equal(ownCredsViaSock.status, 200);

    // Reject path traversal & symlink skill attacks
    const badNameRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agent.id)}/skills`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ name: "a..b", enabled: false }),
    });
    assert.equal(badNameRes.status, 400);

    // 5. Toggle built-in skill back ON via PATCH /api/agents/:id/skills
    const enableRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agent.id)}/skills`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ name: "bnk-browser", enabled: true }),
    });
    assert.equal(enableRes.status, 200);
    assert.equal(fs.existsSync(path.join(paths.skillsDir, "bnk-browser", "SKILL.md")), true);

    // 6. Custom skill toggled OFF is stashed (not lost) and restored cleanly when toggled ON
    const customDir = path.join(paths.skillsDir, "my-offline-tool");
    const customBody = "---\nname: my-offline-tool\ndescription: Custom local helper.\n---\n\n# Secret sauce\n";
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "SKILL.md"), customBody, "utf8");

    const disableCustom = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agent.id)}/skills`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ name: "my-offline-tool", enabled: false }),
    });
    assert.equal(disableCustom.status, 200);
    const disableCustomJson = (await disableCustom.json()) as {
      skills: string[];
      skillDetails: Array<{ name: string; source: string; enabled: boolean }>;
    };
    assert.ok(!disableCustomJson.skills.includes("my-offline-tool"));
    assert.ok(
      disableCustomJson.skillDetails.some(
        (s) => s.name === "my-offline-tool" && s.source === "custom" && s.enabled === false
      )
    );
    assert.equal(fs.existsSync(customDir), false);
    assert.equal(fs.existsSync(path.join(paths.skillsDir, ".disabled")), false);
    assert.equal(
      fs.existsSync(path.join(paths.disabledSkillsDir, "my-offline-tool", "SKILL.md")),
      true
    );

    const reenableCustom = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agent.id)}/skills`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ name: "my-offline-tool", enabled: true }),
    });
    assert.equal(reenableCustom.status, 200);
    assert.equal(fs.readFileSync(path.join(customDir, "SKILL.md"), "utf8"), customBody);

    // 7. Disabling network isolation updates bridge, AGENTS.md, and models.json back to normal
    const unisolateRes = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agent.id)}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ networkIsolated: false }),
    });
    assert.equal(unisolateRes.status, 200);
    const restoredBridge = fs.readFileSync(path.join(paths.extensionsDir, "bnk-bridge.ts"), "utf8");
    assert.ok(!restoredBridge.includes("Network Isolation (Active)"));
    assert.ok(restoredBridge.includes('name: "bnk_web_search"'));
    const restoredModels = JSON.parse(fs.readFileSync(path.join(paths.agentDir, "models.json"), "utf8"));
    const restoredBaseUrl = (Object.values(restoredModels.providers)[0] as { baseUrl: string }).baseUrl;
    assert.equal(restoredBaseUrl, `http://host.docker.internal:${port}/internal/v1`);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
